/**
 * Probe (run by `scripts/probes/probe-restore.mjs`): does a restart bring a workspace's tab set
 * back — and within `maxTabs`?
 *
 * Both halves came from a live app. Opening the dock after a restart showed an empty strip until
 * the workspace was switched away from and back, because adoption only ran on a workspace
 * *change*; and once it did run the strip held more tabs than `maxTabs` allowed, because the
 * records were sliced by the cap without counting the tabs already in it.
 *
 * The quit path is part of the claim. `dispose` used to close every tab and `closeTab` deletes the
 * record, so a graceful quit wiped the very files the next run reads — only a killed process left
 * any behind. So this probe parks the way a quit does (dispose), then starts a *second* host over
 * the same workspace root and asks only for its state: no workspace switch, no `resetWorkspace`.
 */
import { app, BrowserWindow } from 'electron';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { BrowserHost } from '../../src/main/browser/host';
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
  if (reportPath) writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
};

const FIXTURE = `<!doctype html><html><head><title>Restore Fixture</title></head>
<body><h1>restore fixture</h1></body></html>`;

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

    const host = (maxTabs: number): BrowserHost => {
      const config = { ...defaultConfig().browser, hibernateInactiveWorkspaces: true, maxTabs };
      const made = new BrowserHost({
        getWindow: () => window,
        config: () => config,
        workspaceRoot: () => alpha,
        onState: () => undefined,
        log: () => undefined,
      });
      made.setBounds({ x: 0, y: 0, width: 900, height: 600 });
      return made;
    };

    // Six tabs under a cap of six, so all of them are live and all six have to survive the quit.
    const first = host(6);
    for (let i = 0; i < 6; i++) await first.exec({ action: 'open', url: `${url}?tab=${i}` });
    report.tabsOnFirstRun = first.state().tabs.length;
    report.recordsWhileRunning = records();
    first.dispose();
    report.recordsAfterQuit = records();

    // A second host over the same workspace root: this is the restart, with a lower cap.
    const second = host(4);
    const restored = second.state();
    report.tabsOnRestart = restored.tabs.length;
    report.restoredParked = restored.tabs.filter((tab) => tab.hibernated).length;
    report.restoredUrls = restored.tabs.map((tab) => tab.url).sort();
    report.overflowed = restored.tabs.length > 4;

    // …and a tab opened after the restart still has to respect the cap.
    await second.exec({ action: 'open', url: `${url}?after=1` });
    report.tabsAfterOpen = second.state().tabs.length;
    second.dispose();
    report.recordsAfterSecondQuit = records();

    // Scenario three, the one the user actually hit: a workspace that is *not* empty when its
    // records are read — a tab opened before anything read the set. Adoption has to count the
    // tabs already in the strip, not just the records, or the set comes back over `maxTabs`.
    // This is also the case that tells "room for N more" apart from "the first N records".
    const third = host(4);
    await third.exec({ action: 'open', url: `${url}?live=1` });
    const afterOpenBeforeRead = third.state();
    report.tabsAfterOpenBeforeRead = afterOpenBeforeRead.tabs.length;
    report.parkedAfterOpenBeforeRead = afterOpenBeforeRead.tabs.filter(
      (tab) => tab.hibernated,
    ).length;
    report.beforeReadOverflowed = afterOpenBeforeRead.tabs.length > 4;

    write();
    server.close();
    app.exit(0);
  })
  .catch((error: unknown) => {
    report.error = String((error as Error)?.stack ?? error);
    write();
    app.exit(1);
  });
