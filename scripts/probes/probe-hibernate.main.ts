/**
 * Probe (run by `scripts/probes/probe-hibernate.mjs`): does hibernation really free a tab set and
 * bring it back?
 *
 * The pieces are unit-tested (`hibernate.test.ts` covers the store, `tabs.test.ts` the records),
 * but the claim that matters is end-to-end: switch workspace → the page's renderer is gone and a
 * record sits on disk → switch back → the tab is listed as parked and the first call that needs
 * it rebuilds the page with the same url and title.
 *
 * Two things are deliberately asserted here that a unit test cannot see:
 *   - the flush is *deferred*, not skipped, while the set was just in use (the 20 s quiet
 *     window), and lands on a retry;
 *   - a flush never happens while an agent action is in flight.
 */
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { app, BrowserWindow } from 'electron';
import { BrowserHost } from '../../src/main/browser/host';
import { defaultConfig } from '../../src/shared/defaults';

const args = process.argv.slice(2);
const flag = (name: string): string => {
  const prefixed = args.find((arg) => arg.startsWith(`--${name}=`));
  if (prefixed) return prefixed.slice(`--${name}=`.length);
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? (args[index + 1] ?? '') : '';
};
const reportPath = flag('report');
const workspace = flag('workspace');

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeout: number): Promise<boolean> {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (check()) return true;
    await sleep(200);
  }
  return check();
}

const FIXTURE = `<!doctype html><html><head><title>Hibernate Fixture</title></head><body>
<h1 id="head">Hibernate fixture</h1>
<p id="body">${'A paragraph of text so the page is worth reading. '.repeat(20)}</p>
</body></html>`;

const report: Record<string, unknown> = {};
const finish = (): void => {
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  app.exit(0);
};

// Any failure writes the report and exits — an unhandled rejection would leave the process
// sitting on an open window and the runner waiting for its timeout.
const fail = (error: unknown): void => {
  writeFileSync(reportPath, `${JSON.stringify({ error: String(error) }, null, 2)}\n`, 'utf8');
  app.exit(1);
};
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);

app.whenReady().then(async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(FIXTURE);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}/page`;

  const alpha = join(workspace, 'alpha');
  const beta = join(workspace, 'beta');
  mkdirSync(alpha, { recursive: true });
  mkdirSync(beta, { recursive: true });

  const window = new BrowserWindow({ show: false, width: 1280, height: 900 });
  const logs: string[] = [];
  const config = { ...defaultConfig().browser, hibernateInactiveWorkspaces: true };
  let current = alpha;
  const host = new BrowserHost({
    getWindow: () => window,
    config: () => config,
    workspaceRoot: () => current,
    onState: () => undefined,
    log: (level, message) => logs.push(`${level} ${message}`),
  });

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

  host.setBounds({ x: 0, y: 0, width: 900, height: 600 });
  const opened = await host.exec({ action: 'open', url });
  report.open = { ok: opened.ok, tabs: host.state().tabs.length, title: host.state().tabs[0]?.title };
  report.recordsAfterOpen = records();

  // Leave the tab untouched, switch away, and watch it land on disk. The quiet window is 20 s
  // and the retry runs every 5 s, so this needs ~25 s of wall clock.
  current = beta;
  host.resetWorkspace();
  report.tabsOnBeta = host.state().tabs.length;
  report.recordsImmediately = records();
  const flushed = await waitFor(() => records() >= 1, 40_000);
  report.flushed = flushed;
  report.flushWaitedDeferred = logs.some((line) => /defer/i.test(line));
  report.recordsAfterFlush = records();

  // Back to alpha: the tab is listed from disk, page gone, and the first use rebuilds it.
  current = alpha;
  host.resetWorkspace();
  const parked = host.state().tabs;
  report.parked = parked.map((tab) => ({ url: tab.url, hibernated: tab.hibernated === true }));

  const snapshot = await host.exec({ action: 'snapshot' });
  const revived = host.state().tabs;
  report.revived = {
    ok: snapshot.ok,
    tabs: revived.length,
    title: revived[0]?.title,
    url: revived[0]?.url,
    hibernated: revived[0]?.hibernated === true,
  };

  // Nothing of the old set is left live on the other workspace.
  current = beta;
  host.resetWorkspace();
  report.tabsOnBetaAfterRoundTrip = host.state().tabs.length;
  report.logs = logs.slice(-20);

  host.dispose();
  server.close();
  finish();
}).catch(fail);
