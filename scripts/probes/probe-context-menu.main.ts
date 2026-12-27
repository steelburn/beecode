/**
 * Probe (run by `scripts/probes/probe-context-menu.mjs`): when a page handles `contextmenu`
 * itself, does Electron still emit `context-menu` on its WebContents?
 *
 * That answer decides how the dock's right-click menu is built: `host.ts` listens for
 * `context-menu` and pops a native menu whose rows are `pageMenu.ts`. The thing that could
 * make a native menu worse than no menu is the pages that draw their own - Docs, Figma,
 * Notion, a Monaco editor - so the question is whether one menu can double up with theirs.
 * editor: if `context-menu` fires even after the page called `preventDefault()`, our menu and
 * the page's DOM menu land on screen together. A page view has no preload (`sandbox: true`),
 * so the host cannot ask the page whether it handled the event — only Chromium can tell us, by
 * not asking the browser for a menu in the first place.
 *
 * The pages run in the host's real `webPreferences` (from `attachView`: sandboxed, context
 * isolated, no preload, devTools off), because "does the renderer still ask for a menu" is
 * exactly what is under test.
 *
 * Input is `sendInputEvent`. `probe-popup` already pinned that it is delivered even to a window
 * that is not shown, and it travels the same `before-mouse-event` hook a real mouse does — so
 * this run also shows whether a right button arms the user-gesture window a menu row would
 * have to gate on.
 *
 * The menu the host builds for each right click is captured, not shown (`Menu.prototype.popup`
 * is stubbed): a real popup grabs input for the rest of the run, and the captured rows are the
 * answer to "does a right click inside the page get the right menu?"
 *
 * Cases (each name is a key of the report, and the runner judges them by those names):
 *   control      the route `/plain`: no listener at all. Does `context-menu` fire for this
 *                input at all?
 *   own          THE question — a `contextmenu` listener that calls `preventDefault()` and
 *                draws a DOM menu. Does `context-menu` fire anyway?
 *   ownNoPrevent the same listener that leaves the default alone (baseline).
 *   editable     right-click in a text field holding a selection — are the edit flags there?
 *   link         right-click on `<a href>` — is `linkURL` there?
 *   cdp          a right click over the debugger protocol, i.e. what an agent-driven right
 *                click would be (`input.ts` is left-button only today).
 *
 * The gate that proves input reaches the page is reported as `warmup`: not a case, but the
 * precondition every case above rests on.
 *
 * `Menu.popup()` is never called: a native menu is modal-ish and needs a human to dismiss it.
 * Whether the event fires is the finding; a second menu on screen follows directly from it.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, BrowserWindow, Menu, webContents, type ContextMenuParams, type WebContents } from 'electron';
import { BrowserHost } from '../../src/main/browser/host';
import type { Tab } from '../../src/main/browser/tabs';
import { defaultConfig } from '../../src/shared/defaults';

const flag = (name: string): string => {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : '';
};

const workspace = flag('workspace');
const reportPath = flag('report') || join(workspace, 'report.json');

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(check: () => T | undefined, timeoutMs: number): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) return undefined;
    await sleep(100);
  }
}

interface Page {
  type: string;
  body: string;
}

const PAGE_HEAD = `<!doctype html><meta charset="utf-8"><title>context menu probe</title>
<style>
  body { font: 16px/1.4 sans-serif; margin: 0; padding: 16px; }
  p { margin: 0 0 24px; }
  #text { padding: 12px; background: #eef; }
  #link { padding: 12px; background: #efe; display: inline-block; }
  #field { font: inherit; padding: 12px; width: 380px; }
</style>`;

/**
 * A recorder for what the page's own DOM saw. Registered in the capture phase and without
 * `preventDefault`, so it never changes the answer it is observing — it is how "the click never
 * arrived" is told apart from "the click arrived and Chromium kept its menu to itself".
 */
const PAGE_BODY = `<p id="text">right click this paragraph</p>
<p><a id="link" href="/plain">a link</a></p>
<p><input id="field" value="selectable text that runs past the middle of the field"></p>
<script>
  window.__events = [];
  for (const type of ['mousedown', 'mouseup', 'click', 'contextmenu']) {
    document.addEventListener(type, (event) => {
      window.__events.push(type + ':' + event.button + ':' + Math.round(event.clientX) + ',' + Math.round(event.clientY));
    }, true);
  }
</script>`;

/** A page's own menu. `prevent` decides whether the page claims the event from the browser. */
const ownMenu = (prevent: boolean): string => `<script>
  window.__ownMenu = false;
  document.addEventListener('contextmenu', (event) => {
    ${prevent ? 'event.preventDefault();' : ''}
    window.__ownMenu = true;
    const menu = document.createElement('div');
    menu.id = 'own-menu';
    menu.textContent = 'page-drawn menu';
    menu.style.cssText = 'position:fixed;left:0;top:0;padding:8px;background:#222;color:#fff;z-index:9';
    document.body.appendChild(menu);
  });
</script>`;

const PAGES: Record<string, Page> = {
  '/plain': { type: 'text/html; charset=utf-8', body: `${PAGE_HEAD}${PAGE_BODY}` },
  '/own': { type: 'text/html; charset=utf-8', body: `${PAGE_HEAD}${PAGE_BODY}${ownMenu(true)}` },
  '/own-noprevent': { type: 'text/html; charset=utf-8', body: `${PAGE_HEAD}${PAGE_BODY}${ownMenu(false)}` },
  // Distinct URLs so every case gets its own tab and its own listeners.
  '/plain-cdp': { type: 'text/html; charset=utf-8', body: `${PAGE_HEAD}${PAGE_BODY}` },
};

function startServer(): Promise<{ server: ReturnType<typeof createServer>; url: string }> {
  const server = createServer((request, response) => {
    const page = PAGES[(request.url ?? '').split('?')[0]];
    if (!page) {
      response.writeHead(404).end('not found');
      return;
    }
    response.writeHead(200, {
      'Content-Type': page.type,
      'Content-Length': Buffer.byteLength(page.body),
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

/** What `context-menu` tells us. `x`/`y` are page (CSS px) coordinates of the click. */
interface MenuHit {
  pageURL: string;
  linkURL: string;
  selectionText: string;
  isEditable: boolean;
  misspelledWord: string;
  x: number;
  y: number;
  editFlags: Record<string, boolean>;
}

const summarize = (params: ContextMenuParams): MenuHit => ({
  pageURL: params.pageURL,
  linkURL: params.linkURL,
  selectionText: params.selectionText,
  isEditable: params.isEditable,
  misspelledWord: params.misspelledWord,
  x: params.x,
  y: params.y,
  editFlags: { ...params.editFlags },
});

interface CaseResult {
  fired: boolean;
  params: MenuHit | null;
  pageOwnMenuShown: boolean;
  domEvents: string[];
  beforeInput: string[];
  clickAt: {
    x: number;
    y: number;
    hit: string | null;
    viewport: { width: number; height: number };
  } | null;
  gestureArmedBefore: boolean;
  gestureArmedAfter: boolean;
  armedByThisClick: boolean;
  error?: string;
}

/** The host keeps its tabs private; probes read them the way `probe-popup` does. */
const tabsOf = (host: BrowserHost): Map<string, Tab> =>
  (host as unknown as { tabs: Map<string, Tab> }).tabs;

const gestureArmed = (host: BrowserHost): boolean =>
  [...tabsOf(host).values()].some((tab) => tab.userGestureUntil > Date.now());

/** Wait out a gesture window a previous case opened, so the next click is measured on its own. */
async function waitGestureClear(host: BrowserHost): Promise<void> {
  for (let i = 0; i < 60 && gestureArmed(host); i += 1) await sleep(100);
}

async function openCase(host: BrowserHost, target: string, marker: string): Promise<WebContents> {
  const result = await host.exec({ action: 'open', url: target });
  if (!result?.ok) throw new Error(`open ${target} failed: ${JSON.stringify(result)}`);
  const page = await waitFor(
    () => webContents.getAllWebContents().find((entry) => entry.getURL().includes(marker)),
    10_000,
  );
  if (!page) throw new Error(`no page for ${target}`);
  return page;
}

/** Where to click: the middle of `selector`, plus what the page says is under that point. */
async function clickPoint(
  page: WebContents,
  selector: string,
  prepare = '',
): Promise<{ x: number; y: number; hit: string | null; viewport: { width: number; height: number } } | null> {
  return (await page.executeJavaScript(`(() => {
    ${prepare}
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const x = Math.round(r.left + r.width / 2);
    const y = Math.round(r.top + r.height / 2);
    const hit = document.elementFromPoint(x, y);
    return {
      x,
      y,
      hit: hit ? (hit.id || hit.tagName) : null,
      viewport: { width: window.innerWidth, height: window.innerHeight },
    };
  })()`)) as { x: number; y: number; hit: string | null; viewport: { width: number; height: number } } | null;
}

/**
 * Right-click `selector` and report what the host and the page each saw.
 *
 * `prepare` runs in the page first (to seat a selection, for the editable case). It goes
 * through `executeJavaScript` *without* `userGesture`, so page script cannot plant the very
 * activation a menu is meant to require.
 */
async function rightClick(
  host: BrowserHost,
  page: WebContents,
  selector: string,
  prepare = '',
): Promise<CaseResult> {
  const seen: MenuHit[] = [];
  page.on('context-menu', (_event, params) => seen.push(summarize(params)));
  const beforeInput: string[] = [];
  page.on('before-mouse-event', (_event, mouse) => beforeInput.push(`${mouse.type}:${mouse.button ?? ''}`));

  await page.executeJavaScript('window.__events = []');
  const point = await clickPoint(page, selector, prepare);
  if (!point) {
    return {
      fired: false,
      params: null,
      pageOwnMenuShown: false,
      domEvents: [],
      beforeInput,
      clickAt: null,
      gestureArmedBefore: false,
      gestureArmedAfter: false,
      armedByThisClick: false,
      error: `no element for ${selector}`,
    };
  }

  const armedBefore = gestureArmed(host);
  page.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button: 'right', clickCount: 1 });
  page.sendInputEvent({ type: 'mouseUp', x: point.x, y: point.y, button: 'right', clickCount: 1 });
  // The menu event is delivered after the release, and the host reports it on the next turn.
  await sleep(600);

  const armedAfter = gestureArmed(host);
  return {
    fired: seen.length > 0,
    params: seen[0] ?? null,
    pageOwnMenuShown: (await page.executeJavaScript('window.__ownMenu === true')) as boolean,
    domEvents: (await page.executeJavaScript('window.__events')) as string[],
    beforeInput,
    clickAt: point,
    gestureArmedBefore: armedBefore,
    gestureArmedAfter: armedAfter,
    armedByThisClick: armedAfter && !armedBefore,
  };
}

/** A right click over the debugger protocol — the channel `input.ts` drives the agent through. */
async function cdpRightClick(
  host: BrowserHost,
  page: WebContents,
  selector: string,
): Promise<CaseResult> {
  const seen: MenuHit[] = [];
  page.on('context-menu', (_event, params) => seen.push(summarize(params)));
  const beforeInput: string[] = [];
  page.on('before-mouse-event', (_event, mouse) => beforeInput.push(`${mouse.type}:${mouse.button ?? ''}`));

  await page.executeJavaScript('window.__events = []');
  const point = await clickPoint(page, selector);
  if (!point) throw new Error(`no element for ${selector}`);

  const armedBefore = gestureArmed(host);
  let attached = false;
  try {
    page.debugger.attach();
    attached = true;
    await page.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: point.x,
      y: point.y,
      button: 'right',
      buttons: 2,
      clickCount: 1,
    });
    await page.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: point.x,
      y: point.y,
      button: 'right',
      buttons: 0,
      clickCount: 1,
    });
    await sleep(600);
  } catch (error) {
    return {
      fired: seen.length > 0,
      params: seen[0] ?? null,
      pageOwnMenuShown: false,
      domEvents: [],
      beforeInput,
      clickAt: point,
      gestureArmedBefore: armedBefore,
      gestureArmedAfter: gestureArmed(host),
      armedByThisClick: false,
      error: `debugger: ${String(error)}`,
    };
  } finally {
    if (attached) page.debugger.detach();
  }

  const armedAfter = gestureArmed(host);
  return {
    fired: seen.length > 0,
    params: seen[0] ?? null,
    pageOwnMenuShown: (await page.executeJavaScript('window.__ownMenu === true')) as boolean,
    domEvents: (await page.executeJavaScript('window.__events')) as string[],
    beforeInput,
    clickAt: point,
    gestureArmedBefore: armedBefore,
    gestureArmedAfter: armedAfter,
    armedByThisClick: armedAfter && !armedBefore,
  };
}

/**
 * Prove synthetic input reaches the page before trusting any "no event" below.
 *
 * Measured the hard way: the first `sendInputEvent` to a view that has never been on screen is
 * dropped — the browser-side `before-mouse-event` fires, the renderer gets nothing — and it
 * starts working only once the window has been shown and the event loop has turned. Without
 * this gate a dropped click reads exactly like "Electron suppressed the menu".
 */
async function warmUp(
  host: BrowserHost,
  window: BrowserWindow,
  page: WebContents,
): Promise<{ shownWindow: boolean; attempts: number; domEvents: string[] }> {
  let shownWindow = false;
  let domEvents: string[] = [];
  let attempts = 0;
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    attempts += 1;
    await waitGestureClear(host);
    await page.executeJavaScript('window.__events = []');
    const point = await clickPoint(page, '#text');
    if (!point) throw new Error('no #text element to warm up on');
    page.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button: 'left', clickCount: 1 });
    page.sendInputEvent({ type: 'mouseUp', x: point.x, y: point.y, button: 'left', clickCount: 1 });
    await sleep(600);
    domEvents = (await page.executeJavaScript('window.__events')) as string[];
    if (domEvents.some((event) => event.startsWith('click'))) break;
    if (!shownWindow) {
      shownWindow = true;
      window.show();
    }
    window.focus();
    page.focus();
    await sleep(300);
  }
  return { shownWindow, attempts, domEvents };
}

async function main(): Promise<void> {
  mkdirSync(workspace, { recursive: true });
  const { server, url } = await startServer();

  const window = new BrowserWindow({ show: false, width: 900, height: 600 });
  const logs: string[] = [];
  const config = defaultConfig().browser;
  const host = new BrowserHost({
    getWindow: () => window,
    config: () => config,
    workspaceRoot: () => workspace,
    onState: () => undefined,
    log: (level, message) => logs.push(`${level} ${message}`),
  });
  // The host pops a native menu for a page right-click, so capture it instead of showing it: a
  // real popup grabs input for the rest of the run. Electron's `popup` sits on
  // `Menu.prototype`, so the host's build-then-popup call routes through this stub, and the
  // captured rows are the menu a human would have seen.
  const menus: { labels: string[] }[] = [];
  Menu.prototype.popup = function patched(this: Menu): void {
    menus.push({
      labels: this.items.map((item) =>
        item.type === 'separator' ? '---' : `${item.label}${item.enabled ? '' : ' (off)'}`,
      ),
    });
  } as unknown as typeof Menu.prototype.popup;
  // The page needs a layout box for the element coordinates below to mean anything.
  host.setBounds({ x: 0, y: 0, width: 900, height: 600 });

  // 0 — the gate: a left click has to land in the DOM before the cases mean anything.
  const plain = await openCase(host, `${url}/plain`, '/plain');
  const warmup = await warmUp(host, window, plain);
  if (!warmup.domEvents.some((event) => event.startsWith('click'))) {
    throw new Error(`synthetic input never reached the page after ${warmup.attempts} attempts`);
  }

  // 1 — control: the same right click on a page with no listener of its own.
  await waitGestureClear(host);
  const control = await rightClick(host, plain, '#text');

  // 2 — THE question: the page claims the event and draws its own menu.
  const ownPage = await openCase(host, `${url}/own`, '/own');
  const own = await rightClick(host, ownPage, '#text');

  // 3 — the same page leaving the default alone: the host should still be asked.
  const noPreventPage = await openCase(host, `${url}/own-noprevent`, '/own-noprevent');
  const ownNoPrevent = await rightClick(host, noPreventPage, '#text');

  // 4/5 — the two params a menu row would be built from, on a page with no listener of its own.
  // The host only pops a menu for the view that is on screen, and the two cases below run on
  // the tab opened first - so bring that tab back rather than measuring a background page.
  // (It is also the check that re-activating a tab gets its menu back.)
  const plainId = host.state().tabs.find((entry) => entry.url.includes('/plain'))?.id;
  if (plainId) host.command({ kind: 'activate-tab', tabId: plainId });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const editable = await rightClick(
    host,
    plain,
    '#field',
    `const field = document.querySelector('#field'); field.focus(); field.setSelectionRange(0, field.value.length);`,
  );
  const link = await rightClick(host, plain, '#link');

  // 6 — the agent's channel: a right click a page did not claim. Would it drop a menu in the
  // user's face, and does it arm the gesture window a menu row would gate on?
  const cdpPage = await openCase(host, `${url}/plain-cdp`, '/plain-cdp');
  await waitGestureClear(host);
  const cdp = await cdpRightClick(host, cdpPage, '#text');

  const report = {
    hostBounds: host.boundsNow(),
    warmup,
    control,
    own,
    ownNoPrevent,
    editable,
    link,
    cdp,
    menus: menus.map((entry) => entry.labels),
    tabs: host.state().tabs.map((entry) => ({ url: entry.url, active: entry.active })),
    logs,
  };

  window.destroy();
  server.close();
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  app.exit(0);
}

app
  .whenReady()
  .then(main)
  .catch((error: unknown) => {
    writeFileSync(reportPath, `${JSON.stringify({ error: String(error) }, null, 2)}\n`, 'utf8');
    app.exit(1);
  });
