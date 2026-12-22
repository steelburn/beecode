/**
 * Probe (run by `scripts/probes/probe-popup.mjs`): does the dock's user-gesture `window.open`
 * passthrough really turn a popup into a download?
 *
 * The window-open policy in `host.ts` denied every popup, which is why a "Download document"
 * button on a job board reported success and saved nothing: the request behind the popup died
 * before it could become a download. The policy now lets one through inside the 2 s window a
 * click or key the host injected opens, holds it in a hidden window on the tab's own session,
 * and reaps it. Three cases:
 *   1. gesture     — click a button that calls `window.open('/cv1.txt')` → the attachment lands
 *                    in `<workspace>/Downloads` and the popup is gone again;
 *   2. no download — the same gesture opening a plain page → no file, popup reaped by the grace
 *                    timer, so the button is reported as a page and not a file;
 *   3. no gesture  — the page calls `window.open` from a timer on load → blocked outright.
 *
 * Electron is started by the runner with a scratch workspace on argv; the report is JSON.
 */
import { app, BrowserWindow } from 'electron';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BrowserHost } from '../src/main/browser/host';
import { defaultConfig } from '../src/shared/defaults';

const flag = (name: string): string => {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : '';
};
const reportPath = flag('report');
const workspace = flag('workspace');

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeout: number): Promise<boolean> {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (check()) return true;
    await sleep(100);
  }
  return check();
}

interface Page {
  type: string;
  body: string;
  headers?: Record<string, string>;
}

function startServer(): Promise<{ server: Server; url: string }> {
  const pages: Record<string, Page> = {
    '/page': {
      type: 'text/html; charset=utf-8',
      body: `<!doctype html><meta charset="utf-8"><title>popup probe</title>
        <button id="noop" style="width:220px;height:60px">noop</button>
        <button id="dl" style="width:220px;height:60px" onclick="window.open('/cv1.txt')">download document</button>
        <button id="slow" style="width:220px;height:60px" onclick="window.open('/slow.bin')">slow document</button>
        <button id="nav" style="width:220px;height:60px" onclick="window.open('/plain')">open page</button>`,
    },
    '/auto': {
      type: 'text/html; charset=utf-8',
      body: `<!doctype html><meta charset="utf-8"><title>auto popup</title>
        <p id="marker">page script opens a window on its own</p>
        <script>setTimeout(function () { window.open('/cv2.txt'); }, 300);</script>`,
    },
    '/plain': {
      type: 'text/html; charset=utf-8',
      body: '<!doctype html><meta charset="utf-8"><title>plain</title><p>plain page</p>',
    },
    '/cv1.txt': {
      type: 'application/octet-stream',
      body: 'POPUP-CV-ONE',
      headers: { 'Content-Disposition': 'attachment; filename="cv1.txt"' },
    },
    '/cv2.txt': {
      type: 'application/octet-stream',
      body: 'POPUP-CV-TWO',
      headers: { 'Content-Disposition': 'attachment; filename="cv2.txt"' },
    },
  };
  const server = createServer((request, response) => {
    if ((request.url ?? '').startsWith('/slow.bin')) {
      // A body that keeps coming for ~20 s: long enough to outlive the fixed grace the reaper
      // used to apply, so only a progress-aware deadline keeps the popup alive that long.
      const chunk = Buffer.alloc(1024, 0x61);
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': chunk.length * 20,
        'Content-Disposition': 'attachment; filename="slow.bin"',
      });
      let sent = 0;
      const tick = setInterval(() => {
        response.write(chunk);
        sent += 1;
        if (sent === 20) {
          clearInterval(tick);
          response.end();
        }
      }, 1_000);
      return;
    }
    const page = pages[(request.url ?? '').split('?')[0]];
    if (!page) {
      response.writeHead(404).end('not found');
      return;
    }
    response.writeHead(200, {
      'Content-Type': page.type,
      'Content-Length': Buffer.byteLength(page.body),
      ...page.headers,
    });
    response.end(page.body);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

async function main(): Promise<void> {
  mkdirSync(workspace, { recursive: true });
  const { server, url } = await startServer();

  const window = new BrowserWindow({ show: false, width: 1280, height: 900 });
  const logs: string[] = [];
  const config = defaultConfig().browser;
  const host = new BrowserHost({
    getWindow: () => window,
    config: () => config,
    workspaceRoot: () => workspace,
    onState: () => undefined,
    log: (level, message) => logs.push(`${level} ${message}`),
  });

  const downloadsDir = join(workspace, 'Downloads');
  const files = (): { name: string; bytes: number }[] =>
    existsSync(downloadsDir)
      ? readdirSync(downloadsDir).map((name) => ({ name, bytes: statSync(join(downloadsDir, name)).size }))
      : [];
  const windows = (): number => BrowserWindow.getAllWindows().length;
  const popupLogs = (): string[] => logs.filter((line) => /popup/i.test(line));

  await host.exec({ action: 'open', url: `${url}/page` });
  // The first surface-bound action materialises the host's offscreen holder window, so it must
  // sit outside the window counts below — otherwise every case looks like a leaked popup.
  await host.exec({ action: 'click', selector: '#noop' });
  await sleep(500);
  const baseline = windows();

  const report: Record<string, unknown> = {
    workspace,
    downloadsDir,
    baselineWindows: baseline,
    folderCreatedByStartup: existsSync(downloadsDir),
  };

  // 1 — gesture, and the popup carries a download.
  const before1 = files();
  const clicked1 = await host.exec({ action: 'click', selector: '#dl' });
  const downloaded1 = await waitFor(() => host.state().lastDownload?.state === 'completed', 20_000);
  await waitFor(() => windows() === baseline, 10_000);
  report.gesture = {
    clickOk: clicked1.ok,
    clickedName: clicked1.message ?? null,
    download: host.state().lastDownload ?? null,
    downloaded: downloaded1,
    newFiles: files().filter((file) => !before1.some((old) => old.name === file.name)),
    windowsBefore: baseline,
    windowsAfter: windows(),
    logs: popupLogs(),
  };

  // 2 — gesture, but the popup opens a page instead of a file.
  const before2 = files();
  const clicked2 = await host.exec({ action: 'click', selector: '#nav' });
  const reaped = await waitFor(() => logs.some((line) => line.includes('no download started')), 25_000);
  await waitFor(() => windows() === baseline, 5_000);
  report.plainPopup = {
    clickOk: clicked2.ok,
    downloaded: host.state().lastDownload?.state ?? null,
    reapedByGrace: reaped,
    newFiles: files().filter((file) => !before2.some((old) => old.name === file.name)),
    windowsAfter: windows(),
    logs: popupLogs(),
  };

  // 3 — gesture, and the transfer outlives the fixed grace the reaper used to have: the deadline
  // has to follow the bytes, otherwise the popup dies mid-flight and takes the download with it.
  const beforeSlow = files();
  const clickedSlow = await host.exec({ action: 'click', selector: '#slow' });
  const popupAppeared = await waitFor(() => windows() === baseline + 1, 10_000);
  await sleep(16_000); // past the old fixed grace, still inside the transfer
  const aliveMidTransfer = windows() === baseline + 1;
  const slowArrived = await waitFor(() => host.state().lastDownload?.filename === 'slow.bin', 25_000);
  await waitFor(() => windows() === baseline, 10_000);
  report.slowDownload = {
    clickOk: clickedSlow.ok,
    popupAppeared,
    aliveMidTransfer,
    download: host.state().lastDownload ?? null,
    slowArrived,
    newFiles: files().filter((file) => !beforeSlow.some((old) => old.name === file.name)),
    windowsAfter: windows(),
    logs: popupLogs(),
  };

  // 4 — no gesture: page script opening a window on its own must never get one.
  // 3 — no gesture: page script opening a window on its own must never get one.
  await sleep(2_500); // let the gesture window from the clicks above lapse
  const before3 = files();
  const popupLogCountBefore = popupLogs().length;
  const opened = await host.exec({ action: 'open', url: `${url}/auto` });
  await sleep(1_500);
  report.noGesture = {
    openOk: opened.ok,
    newFiles: files().filter((file) => !before3.some((old) => old.name === file.name)),
    windowsAfter: windows(),
    newLogs: popupLogs().slice(popupLogCountBefore),
  };

  host.dispose();
  window.destroy();
  server.close();
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  app.exit(0);
}

app.whenReady().then(main).catch((error: unknown) => {
  writeFileSync(reportPath, `${JSON.stringify({ error: String(error) }, null, 2)}\n`, 'utf8');
  app.exit(1);
});
