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
import { BrowserHost } from '../../src/main/browser/host';
import { defaultConfig } from '../../src/shared/defaults';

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
    // A link that asks for a new window, at a fixed spot so a synthesised mouse click can
    // land on it. This is the case a person hits on every search result page.
    // Opens a window on a timer — no click, so only a gesture armed from outside the page can
    // make it a tab.
    '/blankPop': {
      type: 'text/html; charset=utf-8',
      body: `<!doctype html><meta charset="utf-8"><title>blank popup</title>
        <p id="marker">a timer opens a window</p>
        <script>setTimeout(function () { window.open('/plain'); }, 200);</script>`,
    },
    '/links': {
      type: 'text/html; charset=utf-8',
      body: `<!doctype html><meta charset="utf-8"><title>links</title>
        <a id="blank" href="/plain" target="_blank"
          style="display:block;position:absolute;left:40px;top:40px;width:260px;height:70px">open in a new window</a>`,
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

  // 4 — a person clicks a `target="_blank"` link. The click itself opens the window from the
  // page (case 1 proves a real click drives the page, and the app log of the reported bug shows
  // the window-open request arriving), so what is pinned here is the decision: real mouse input
  // on the view arms the gesture window from the main process, and the request that follows is
  // turned into a tab of ours instead of the old blanket `blocked` — which is why the click
  // appeared to do nothing at all.
  //
  // `sendInputEvent` goes through the same `before-mouse-event` hook a real mouse does, and it
  // is delivered even to a window that is not shown, so the case is deterministic.
  const openedIt = await host.exec({ action: 'open', url: `${url}/blankPop` });
  await waitFor(() => {
    const tab = host.state().tabs.find((entry) => entry.active);
    return tab !== undefined && tab.url.endsWith('/blankPop') && !tab.loading;
  }, 15_000);
  // Counted *after* the open above: that call adds a tab of its own, and the page's timer fires
  // a moment after the load settles, so the baseline has to be the post-open state.
  const tabsBefore = host.state().tabs.length;
  const logCountBefore = logs.length;
  const popTab = host.state().tabs.find((entry) => entry.active);
  // `page`/`tabs` are private: the probe reaches in on purpose, there is no public way to get at
  // the WebContents the input has to be sent to.
  const internals = host as unknown as {
    tabs: Map<string, { id: string }>;
    page: (tab: unknown) => {
      webContents: { sendInputEvent: (event: Record<string, unknown>) => void };
    };
  };
  const contents = popTab ? internals.page(internals.tabs.get(popTab.id))?.webContents : undefined;
  if (contents) {
    contents.sendInputEvent({ type: 'mouseDown', x: 20, y: 20, button: 'left', clickCount: 1 });
    contents.sendInputEvent({ type: 'mouseUp', x: 20, y: 20, button: 'left', clickCount: 1 });
  }
  const openedAsTab = await waitFor(() => host.state().tabs.length === tabsBefore + 1, 15_000);
  report.userClick = {
    armInput: contents !== undefined,
    openOk: openedIt.ok,
    tabsBefore,
    tabsAfter: host.state().tabs.length,
    openedAsTab,
    activeUrl: host.state().tabs.find((entry) => entry.active)?.url ?? '',
    tabs: host.state().tabs.map((entry) => ({ url: entry.url, active: entry.active })),
    newLogs: logs.slice(logCountBefore),
  };

  // 5 — the same page with no input at all: the timer's `window.open` must still be refused.
  // The wait comes first: the gesture window the input above opened has to lapse before the page
  // is even loaded, or its timer would ride the same window and this case would prove nothing.
  await sleep(2_500);
  const tabsBeforeNoInput = host.state().tabs.length;
  await host.exec({ action: 'open', url: `${url}/blankPop` });
  await sleep(1_500);
  report.scriptOnly = {
    tabsBefore: tabsBeforeNoInput,
    tabsAfter: host.state().tabs.length,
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
