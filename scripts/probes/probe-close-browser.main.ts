/**
 * Probe (run by `scripts/probes/probe-close-browser.mjs`): the tab-strip ✕ on the browser tab.
 *
 * What it proves end-to-end, against a real Electron main process:
 *
 * 1. "Hibernate pages" writes a record per live tab under `<userData>/browser-tabs/`, closes the
 *    views and keeps the tabs in the strip, asleep — the dock itself is gone.
 * 2. Opening the dock again shows that same set (no home tab piled on top) and wakes the active
 *    tab, whose record disappears as the page comes back.
 * 3. "Close browser" drops the tabs and their records — nothing left to rehydrate.
 * 4. A tab whose session is still working is not flushed by the ✕: the dock hides, the page
 *    stays in memory, and the retry finishes the flush when the session lets go.
 *
 * The scroll round trip inside `hibernate()` makes each flush asynchronous, so every step waits
 * for the state it expects instead of sleeping a fixed time.
 */
import { app, BrowserWindow } from 'electron';
import { createServer } from 'node:http';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BrowserHost } from '../../src/main/browser/host';
import type { CloseBrowserChoice } from '../../src/main/browser/closePrompt';
import { defaultConfig } from '../../src/shared/defaults';

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const hit = args.find((arg) => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
};

const workspace = flag('workspace') ?? '';
const reportPath = flag('report') ?? '';
const report: Record<string, unknown> = {};
const write = (): void => {
  writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
};

const FIXTURE = `<!doctype html><html><head><title>Close Fixture</title></head><body><h1>close fixture</h1></body></html>`;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until `check` holds, or the budget runs out. */
async function until(check: () => boolean, budgetMs = 8000): Promise<boolean> {
  const end = Date.now() + budgetMs;
  while (Date.now() < end) {
    if (check()) return true;
    await sleep(50);
  }
  return check();
}

app
  .whenReady()
  .then(async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(FIXTURE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/page`;

    const alpha = join(workspace, 'alpha');
    mkdirSync(alpha, { recursive: true });
    const window = new BrowserWindow({ width: 900, height: 600, show: false });

    // The store sits under userData, which the runner points at a scratch directory.
    const storeRoot = join(app.getPath('userData'), 'browser-tabs');
    const records = (): number => {
      try {
        return readdirSync(storeRoot).reduce(
          (count, digest) => count + readdirSync(join(storeRoot, digest)).length,
          0,
        );
      } catch {
        return 0;
      }
    };

    let answer: CloseBrowserChoice = 'hibernate';
    let busy = false;
    const config = { ...defaultConfig().browser, hibernateInactiveWorkspaces: true, maxTabs: 6 };
    const host = new BrowserHost({
      getWindow: () => window,
      config: () => config,
      workspaceRoot: () => alpha,
      onState: () => undefined,
      // Only the session named below is "working": the ✕ has to notice it and hold the flush.
      sessionBusy: (sessionId) => busy && sessionId === 's-busy',
      askCloseBrowser: async () => answer,
      log: () => undefined,
    });
    host.setBounds({ x: 0, y: 0, width: 900, height: 600 });

    // Three live pages.
    for (let i = 0; i < 3; i++) {
      await host.exec({ action: 'open', url: `${url}?tab=${i}`, sessionId: 's-1' });
    }
    report.tabsBeforeClose = host.state().tabs.length;

    // 1 — the ✕, answered with "Hibernate pages".
    host.command({ kind: 'close-browser' });
    await until(() => records() === 3);
    const asleep = host.state();
    report.afterHibernate = {
      visible: asleep.visible,
      tabs: asleep.tabs.length,
      hibernated: asleep.tabs.filter((tab) => tab.hibernated).length,
      records: records(),
    };

    // 2 — the dock comes back to the same set, waking the tab it was on.
    host.command({ kind: 'open' });
    await until(() => host.state().tabs.some((tab) => !tab.hibernated));
    const reopened = host.state();
    report.afterReopen = {
      visible: reopened.visible,
      tabs: reopened.tabs.length,
      awake: reopened.tabs.filter((tab) => !tab.hibernated).length,
      asleep: reopened.tabs.filter((tab) => tab.hibernated).length,
      records: records(),
    };

    // 3 — the ✕, answered with "Close browser".
    answer = 'close';
    host.command({ kind: 'close-browser' });
    await until(() => host.state().tabs.length === 0);
    const closed = host.state();
    report.afterClose = {
      visible: closed.visible,
      tabs: closed.tabs.length,
      records: records(),
    };

    // 4 — a tab its session is still working in is held in memory until the run lets go.
    answer = 'hibernate';
    busy = true;
    await host.exec({ action: 'open', url: `${url}?busy=1`, sessionId: 's-busy' });
    host.command({ kind: 'close-browser' });
    await sleep(500);
    const deferred = host.state();
    report.busyDeferred = {
      visible: deferred.visible,
      tabs: deferred.tabs.length,
      hibernated: deferred.tabs.filter((tab) => tab.hibernated).length,
      records: records(),
    };

    busy = false;
    // The retry re-arms every HIBERNATE_RETRY_MS (5 s): give it two rounds.
    await until(() => records() === 1, 12_000);
    const flushed = host.state();
    report.busyThenFlushed = {
      hibernated: flushed.tabs.filter((tab) => tab.hibernated).length,
      records: records(),
    };

    host.dispose();
    server.close();
    write();
    app.exit(0);
  })
  .catch((error: unknown) => {
    report.error = String((error as Error)?.stack ?? error);
    write();
    app.exit(1);
  });
