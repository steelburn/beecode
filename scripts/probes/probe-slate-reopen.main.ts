/**
 * Probe (run by `scripts/probes/probe-slate-reopen.mjs`): does a live slate page come back after it
 * was put away?
 *
 * Behind it is a report: "Run v1 in the Slates tab, the app shows; switch to Chat, switch
 * back, Run v1 again — nothing shows." A page is put away by `hide()` the moment the surface
 * that started it leaves the screen, so the interesting sequence is show → hide → show of the
 * *same* version. The window here is a real Electron one, so the page is a real sandboxed
 * `slate://` document: the report records the state the host answers with, whether the view
 * is on the window again, and what the page itself holds after the second load.
 */
import { app, BrowserWindow, webContents } from 'electron';
import { writeFileSync } from 'node:fs';
import { SlateLiveHost } from '../../src/main/slate/host';
import type { SlateLiveState } from '../../src/shared/slateSandbox';

const flag = (name: string): string => {
  const hit = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : '';
};

const reportPath = flag('report');
const bounds = { x: 40, y: 60, width: 640, height: 420 };
const sessionId = 's1';
const slateId = 'demo';

const PAGE = [
  '<!doctype html><html><body><h1 id="h">starting</h1><script>',
  "document.getElementById('h').textContent = 'live-ran';",
  '</script></body></html>',
].join('');

const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** What the page inside the sandboxed view holds right now, read from the main process. */
async function readPage(): Promise<{ url: string; heading: string }> {
  const view = webContents.getAllWebContents().find((wc) => wc.getURL().startsWith('slate://live/'));
  if (!view) return { url: '', heading: '' };
  const url = view.getURL();
  const heading = await view
    .executeJavaScript("document.getElementById('h')?.textContent || ''")
    .catch(() => '');
  return { url, heading: String(heading) };
}

async function main(): Promise<void> {
  const win = new BrowserWindow({ show: false, width: 1280, height: 900 });
  const states: SlateLiveState[] = [];
  const logs: string[] = [];
  const host = new SlateLiveHost({
    readSlate: async () => ({ version: 1, text: PAGE, origins: [], live: true }),
    getWindow: () => win,
    onState: (state) => states.push(state),
    log: (level, message) => logs.push(`${level}: ${message}`),
    // The probe never submits a slate, but the dependency became required when submissions were
    // added — without it this file stopped compiling. It was never typechecked either: tsconfig
    // only included `src/`, which is how the broken `../src/...` imports went unnoticed.
    recordSubmission: async () => ({ ok: false, errors: [] }),
  });

  const show = (): Promise<SlateLiveState> =>
    host.run({ kind: 'show', sessionId, id: slateId, version: 1, bounds });

  const record = async (state: SlateLiveState) => {
    await wait(900);
    return { state, attached: host.boundsNow(), page: await readPage() };
  };

  const report: Record<string, unknown> = { logs };

  // 1. Run v1 — the page shows.
  report.first = await record(await show());

  // 2. Switch to Chat: the surface that started the page left the screen, so it is put away.
  host.hide();
  report.afterHide = { state: host.getState(), attached: host.boundsNow() };

  // 3. Back on the Slates tab: Run v1 is clicked again, for the same version.
  report.second = await record(await show());

  // 4. Once more, for good measure — the same sequence the user repeated seven times.
  host.hide();
  report.third = await record(await show());

  // 5. The renderer's stale bounds watcher: while the pane is hidden it keeps reporting the
  //    empty rectangle it measures, which stands the page down as "covered". If that report
  //    lands after the hide, the next show finds the host under an overlay that is not there.
  host.hide();
  host.run({ kind: 'bounds', bounds: { x: 0, y: 0, width: 0, height: 0 } });
  report.afterCoughed = { state: host.getState(), attached: host.boundsNow() };
  report.afterCovered = await record(await show());
  host.run({ kind: 'bounds', bounds });
  report.afterRealBounds = await record(host.getState());

  report.states = states.map((state) => ({
    visible: state.visible,
    error: state.error ?? '',
    url: state.url ?? '',
  }));

  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  app.exit(0);
}

app.whenReady().then(main).catch((error: unknown) => {
  writeFileSync(reportPath, `${JSON.stringify({ error: String(error) }, null, 2)}\n`, 'utf8');
  app.exit(1);
});
