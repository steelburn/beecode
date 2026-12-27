/**
 * Probe (run by `scripts/probes/probe-page-menu.mjs`): does a right click inside the docked page
 * build the menu `pageMenu.ts` describes, and does a tab that is not the view on screen stay
 * out of it?
 *
 * The menu is captured, not popped: a real popup grabs input for the rest of the run, and the
 * rows it would have shown are the thing under test. Electron's `popup` sits on
 * `Menu.prototype`, so the host's build-then-popup call routes through this stub.
 *
 * Input is CDP (`Input.dispatchMouseEvent`): a view that has never been on screen drops the
 * first `sendInputEvent` before the renderer, and this harness cannot show its window. CDP
 * reaches the same `before-mouse-event` hook and arms the same gesture window, which
 * `probe-context-menu` measured. Each case reports whether the page saw the click, so "no
 * menu" can be told apart from "no input".
 *
 * The four cases:
 *   1. a plain right click on the page    -> the navigation rows
 *   2. on `<a href>`                      -> the link rows on top
 *   3. in a field with a selection        -> the edit rows on top
 *   4. the same click on a parked tab      -> no host menu (it is not the view on screen)
 *
 * A page that draws its own menu is `probe-context-menu`'s question, and its answer is that
 * Electron never asks the host at all.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, BrowserWindow, Menu, webContents, type WebContents } from 'electron';
import { BrowserHost } from '../../src/main/browser/host';
import { defaultConfig } from '../../src/shared/defaults';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(read: () => T | undefined, timeoutMs: number): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await sleep(50);
  }
  return undefined;
}

const PAGE_BODY = `<h1 id="title">right click</h1>
<p id="text">plain text that is not going to be selected by itself</p>
<p><a id="link" href="https://example.test/target">a link to somewhere else</a></p>
<p><input id="field" value="selectable text that runs past the middle of the field"></p>
<script>
  window.__events = [];
  for (const type of ['mousedown', 'mouseup', 'contextmenu']) {
    document.addEventListener(type, (event) => {
      window.__events.push(type + ':' + event.button);
    }, true);
  }
</script>`;

/** The second tab: a page with its own menu, so parking the first one draws nothing on top. */
const OWN_BODY = `${PAGE_BODY}<script>
  document.addEventListener('contextmenu', (event) => event.preventDefault());
</script>`;

const PAGES: Record<string, { type: string; body: string }> = {
  '/plain': { type: 'text/html; charset=utf-8', body: PAGE_BODY },
  '/own': { type: 'text/html; charset=utf-8', body: OWN_BODY },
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
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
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

interface CaseResult {
  name: string;
  rows: string[];
  pageSawContextmenu: boolean;
  url: string;
  events: string[];
  error?: string;
}

function arg(name: string): string {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  if (!hit) throw new Error(`missing --${name}=`);
  return hit.slice(name.length + 3);
}

const reportPath = arg('report');
const workspace = arg('workspace');

app
  .whenReady()
  .then(async () => {
    const { server, url } = await startServer();
    // Shown, not hidden: a hidden window has no compositor surface, so CDP input would never
    // answer (the surface note in `src/main/browser/surface.ts`).
    const window = new BrowserWindow({ show: true, width: 900, height: 600 });
    const config = defaultConfig().browser;
    const host = new BrowserHost({
      getWindow: () => window,
      config: () => config,
      workspaceRoot: () => workspace,
      onState: () => undefined,
      log: () => undefined,
    });
    host.setBounds({ x: 0, y: 0, width: 900, height: 600 });

    // Capture the menu instead of showing it, one entry per popup the host asks for.
    const menus: { labels: string[] }[] = [];
    Menu.prototype.popup = function patched(this: Menu): void {
      menus.push({
        labels: this.items.map((item) =>
          item.type === 'separator' ? '---' : `${item.label}${item.enabled ? '' : ' (off)'}`,
        ),
      });
    } as unknown as typeof Menu.prototype.popup;

    const cases: CaseResult[] = [];
    const rightClick = async (
      name: string,
      page: WebContents,
      selector: string,
      prepare = '',
    ): Promise<void> => {
      const start = menus.length;
      try {
        const point = (await page.executeJavaScript(`(() => {
          ${prepare}
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`)) as { x: number; y: number } | null;
        if (!point) throw new Error(`no element for ${selector}`);
        await page.executeJavaScript('window.__events = []');
        page.debugger.attach('1.3');
        try {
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
        } finally {
          page.debugger.detach();
        }
        await sleep(400);
        const events = (await page.executeJavaScript('window.__events')) as string[];
        cases.push({
          name,
          rows: menus.slice(start).flatMap((entry) => entry.labels),
          pageSawContextmenu: events.some((event) => event.startsWith('contextmenu')),
          url: page.getURL(),
          events,
        });
      } catch (error) {
        cases.push({
          name,
          rows: menus.slice(start).flatMap((entry) => entry.labels),
          pageSawContextmenu: false,
          url: page.getURL(),
          events: [],
          error: String(error),
        });
      }
    };

    const plain = await openCase(host, `${url}/plain`, '/plain');
    await sleep(600);
    await rightClick('plain', plain, '#text');
    await rightClick('link', plain, '#link');
    await rightClick('field', plain, '#field', `const field = document.querySelector('#field'); field.focus(); field.setSelectionRange(0, field.value.length);`);

    // A second tab takes the screen, so the plain tab parks: the same click, now on a tab that
    // is not the view on screen. The page still gets its event; the host must build nothing.
    await openCase(host, `${url}/own`, '/own');
    await sleep(600);
    await rightClick('parked', plain, '#text');

    const report = { hostBounds: host.boundsNow(), cases };
    window.destroy();
    server.close();
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    app.exit(0);
  })
  .catch((error: unknown) => {
    mkdirSync(join(reportPath, '..'), { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify({ error: String(error) }, null, 2)}\n`, 'utf8');
    app.exit(1);
  });
