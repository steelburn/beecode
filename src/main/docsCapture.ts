/**
 * Screenshot capture for the README (`npm run docs:screenshots`).
 *
 * The images committed under `docs/images/` are produced from a real Electron run, not
 * mockups: the app boots normally, a local fixture page is served over 127.0.0.1 and opened
 * in the internal browser, the AI cursor is parked on a control with the normal `hover`
 * action, and the window is captured with `capturePage`.
 *
 * First, the README pair:
 *   - `app-window.png`  the whole window, composited from the renderer capture plus the
 *                       browser-view capture placed at the dock's rectangle (a child
 *                       `WebContentsView` is a separate surface and is NOT part of the
 *                       renderer's `capturePage`);
 *   - `ai-cursor.png`   the browser surface alone, so the cursor ring and label are legible.
 *
 * And the surfaces that no longer live in the side panel (captured with the dock
 * closed, so they are the app alone):
 *   - `settings-dialog.png`  General open in the settings dialog: run setup again, the
 *     background service and developer mode.
 *   - `settings-models.png`  the same dialog on Models: a card per preset, with the provider
 *     sign-in row where the provider offers one.
 *   - `settings-mcp-skills.png`  the same dialog on its MCP & skills section.
 *   - `settings-search.png`  the dialog's search box with a query typed into the nav column:
 *     the hits standing where the section list was.
 *   - `terminal-panel.png`  the terminal panel with a real command in the scrollback.
 *   - `knowledge-sources.png`  the knowledge section of the Files panel: an attached folder
 *     next to a mirrored remote source, with the "add remote" form open on a WebDAV source.
 *   - `panel-pinned.png`  the side panel's pin while the panel owns its column: upright,
 *     solid head, muted.
 *   - `panel-unpinned.png`  the same pin while the panel floats over the chat: tilted,
 *     hollow head, amber. Both are the panel's own band so the glyph stays legible at
 *     README width, and the pair exists because the states must read as two controls.
 *
 * And the first-run wizard's last pages, opened the way a user opens them — Settings →
 * "Run setup again". Every page reads live state, so they record this profile's own workspace,
 * model, mode and colour scheme instead of a fixture:
 *   - `setup-permissions.png`  how much the agent may do without asking.
 *   - `setup-appearance.png`  the colour schemes as a grid, each applied when it is pressed.
 *   - `setup-ready.png`  every decision repeated back before the wizard closes.
 *
 * `capture-report.json` records the dimensions and pixel statistics of every image, which is
 * how CI — and a blind agent — can tell a real capture from a blank one.
 */
import { BrowserWindow, nativeImage } from 'electron';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import type { BrowserHost } from './browser/host';

/** A page that looks like something a user would ask the agent to work on. */
const FIXTURE_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Northwind Support — Tickets</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 "Segoe UI", system-ui, sans-serif; color: #1f2430; background: #fff; }
  header { display: flex; align-items: center; gap: 12px; padding: 14px 22px; border-bottom: 1px solid #e5e8ef; }
  header .mark { width: 26px; height: 26px; border-radius: 7px; background: #2f6bff; color: #fff;
    font-weight: 600; display: grid; place-items: center; }
  header h1 { font-size: 15px; margin: 0; font-weight: 600; }
  nav { margin-left: auto; display: flex; gap: 18px; color: #5b6577; font-size: 13px; }
  nav b { color: #2f6bff; font-weight: 600; }
  main { display: grid; grid-template-columns: 190px 1fr; min-height: calc(100vh - 55px); }
  aside { border-right: 1px solid #e5e8ef; padding: 16px 12px; background: #fafbfd; }
  aside a { display: block; padding: 7px 10px; border-radius: 6px; color: #4a5468; text-decoration: none; font-size: 13px; }
  aside a.on { background: #eaf0ff; color: #2049bf; font-weight: 600; }
  section { padding: 20px 24px; }
  .bar { display: flex; align-items: center; gap: 12px; margin-bottom: 18px; }
  .bar h2 { font-size: 17px; margin: 0; font-weight: 600; }
  .bar .spacer { flex: 1; }
  .pill { font-size: 11px; padding: 3px 9px; border-radius: 999px; background: #eef1f7; color: #556077; }
  button { font: inherit; border-radius: 7px; border: 1px solid #d3daea; background: #fff; color: #33405a;
    padding: 7px 13px; cursor: pointer; }
  button.primary { background: #2f6bff; border-color: #2f6bff; color: #fff; font-weight: 600;
    box-shadow: 0 1px 2px rgba(47, 107, 255, .35); }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th { text-align: left; font-weight: 600; color: #6b7488; font-size: 12px;
    text-transform: uppercase; letter-spacing: .03em; padding: 8px 10px; border-bottom: 1px solid #e5e8ef; }
  td { padding: 11px 10px; border-bottom: 1px solid #f0f2f7; }
  td.id { color: #8b93a5; font-variant-numeric: tabular-nums; }
  .tag { font-size: 11px; padding: 2px 8px; border-radius: 999px; }
  .tag.open { background: #e7f0ff; color: #1d4ed8; }
  .tag.rev { background: #fff3dc; color: #96631a; }
  .tag.done { background: #e6f7ec; color: #1c7a42; }
  .meta { color: #8b93a5; font-size: 12px; }
</style>
</head>
<body>
<header>
  <div class="mark">N</div>
  <h1>Northwind Support</h1>
  <nav><span>Dashboard</span><b>Tickets</b><span>Customers</span><span>Reports</span></nav>
</header>
<main>
  <aside>
    <a class="on" href="#">Open tickets</a>
    <a href="#">Assigned to me</a>
    <a href="#">Waiting on customer</a>
    <a href="#">Closed this week</a>
  </aside>
  <section>
    <div class="bar">
      <h2>Open tickets</h2>
      <span class="pill">12 open</span>
      <span class="spacer"></span>
      <button>Filter</button>
      <button class="primary" id="cta">Create ticket</button>
    </div>
    <table>
      <thead>
        <tr><th>Ticket</th><th>Subject</th><th>Priority</th><th>Status</th><th>Updated</th></tr>
      </thead>
      <tbody>
        <tr><td class="id">#4812</td><td>Invoice PDF renders a blank second page</td><td>High</td>
          <td><span class="tag open">Open</span></td><td class="meta">2 min ago</td></tr>
        <tr><td class="id">#4811</td><td>SSO login loop for the Contoso tenant</td><td>Urgent</td>
          <td><span class="tag rev">In review</span></td><td class="meta">18 min ago</td></tr>
        <tr><td class="id">#4809</td><td>Bulk import times out above 5k rows</td><td>Normal</td>
          <td><span class="tag open">Open</span></td><td class="meta">1 h ago</td></tr>
        <tr><td class="id">#4804</td><td>Weekly digest email missing totals</td><td>Normal</td>
          <td><span class="tag done">Done</span></td><td class="meta">3 h ago</td></tr>
        <tr><td class="id">#4801</td><td>API key rotation instructions unclear</td><td>Low</td>
          <td><span class="tag open">Open</span></td><td class="meta">yesterday</td></tr>
      </tbody>
    </table>
  </section>
</main>
</body>
</html>`;

export interface CaptureOptions {
  window: BrowserWindow;
  browser: BrowserHost;
  /** Directory the PNGs are written to (usually `docs/images`). */
  outDir: string;
  /** Extra settle time after the window loads, ms. */
  settleMs?: number;
}

export interface ImageStats {
  file: string;
  width: number;
  height: number;
  bytes: number;
  /** Fraction of sampled pixels that are near-black — a blank capture scores ~1. */
  darkShare: number;
  /** Distinct RGB values among sampled pixels. */
  distinctColors: number;
  /** Share of sampled pixels that differ from the dominant background colour. */
  inkShare: number;
  /** SHA-1 of the PNG bytes — two shots with the same sha are the same picture. */
  sha: string;
  blank: boolean;
}

export interface CaptureReport {
  ok: boolean;
  images: ImageStats[];
  /** What was on screen when a UI surface was captured (card and line counts). */
  surfaces?: Record<string, number>;
  hovered: boolean;
  /** True when moving the cursor changes the captured pixels. */
  cursorPaints?: boolean;
  /** Fraction of sampled points inside the dock rectangle that match the surface pixels. */
  regionMatch?: number;
  /** Points (`fx,fy` inside the rectangle) that did not match, for diagnosis. */
  regionMismatch?: string[];
  /** Which API produced the screenshots: `debugger` (fresh frames) or `capturePage`. */
  captureVia?: string;
  errors: string[];
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  /** Which path the screenshots took (`debugger` or `capturePage`) — recorded in the report. */
const captureVia: { path?: string } = {};

/** Wait for the renderer to produce the next frame after a DOM change. */
async function settleFrame(win: BrowserWindow): Promise<void> {
  await win.webContents
    .executeJavaScript(
      'new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))',
      true,
    )
    .catch(() => undefined);
}

/**
 * Take a shot through the debugger instead of `capturePage`.
 *
 * `capturePage` hands back the frame the window painted *before* the DOM change that preceded
 * it: the two settings sections came out byte-identical, so did the two wizard pages, and the
 * knowledge crop was pure white while its rows were in the DOM. `Page.captureScreenshot`
 * rasterises the renderer's current state on demand; `capturePage` stays as the fallback for a
 * build where the debugger will not attach, and the report says which path was used.
 */
async function capturePng(
  win: BrowserWindow,
  rect?: { x: number; y: number; width: number; height: number },
  via?: { path?: string },
): Promise<Buffer> {
  await settleFrame(win);
  try {
    const dbg = win.webContents.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    const params: Record<string, unknown> = { format: 'png', fromSurface: true };
    if (rect) params.clip = { ...rect, scale: 1 };
    const shot = (await dbg.sendCommand('Page.captureScreenshot', params)) as { data?: string };
    if (shot?.data) {
      const png = Buffer.from(shot.data, 'base64');
      if (measure('probe', png).width > 0) {
        if (via) via.path = 'debugger';
        return png;
      }
    }
  } catch {
    // No debugger: fall through to capturePage and let the report record the difference.
  }
  if (via) via.path = 'capturePage';
  return (await win.webContents.capturePage(rect)).toPNG();
}

function startFixtureServer(): Promise<{ url: string; server: Server }> {
  return new Promise((resolve, reject) => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(FIXTURE_PAGE);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('the fixture server did not report a port'));
        return;
      }
      resolve({ url: `http://127.0.0.1:${address.port}/`, server });
    });
  });
}

function measure(file: string, png: Buffer): ImageStats {
  const image = nativeImage.createFromBuffer(png);
  const { width, height } = image.getSize();
  const bitmap = image.toBitmap(); // BGRA
  const pixels = Math.max(1, Math.floor(bitmap.length / 4));
  let dark = 0;
  let sampled = 0;
  const colors = new Set<number>();
  const lums: number[] = [];
  // Sample on a stride so a 2560x1600 capture stays fast but keeps its distribution.
  const stride = Math.max(1, Math.floor(pixels / 40000));
  for (let i = 0; i < pixels; i += stride) {
    const offset = i * 4;
    const b = bitmap[offset];
    const g = bitmap[offset + 1];
    const r = bitmap[offset + 2];
    if (r + g + b < 24) dark += 1;
    colors.add((r << 16) | (g << 8) | b);
    lums.push(0.2126 * r + 0.7152 * g + 0.0722 * b);
    sampled += 1;
  }
  // The dominant luminance is the background; everything far from it is ink (text, borders,
  // controls). A surface that painted but rendered nothing is one flat colour, so ink ~0 —
  // which is how the white-only settings dialog and the empty knowledge crop were caught.
  const buckets = new Map<number, number>();
  for (const value of lums) {
    const key = Math.round(value / 8) * 8;
    buckets.set(key, (buckets.get(key) ?? 0) + 1);
  }
  let background = 0;
  let mostCommon = -1;
  for (const [key, count] of buckets) {
    if (count > mostCommon) {
      mostCommon = count;
      background = key;
    }
  }
  let inked = 0;
  for (const value of lums) if (Math.abs(value - background) > 24) inked += 1;
  const inkShare = sampled ? inked / sampled : 0;
  const darkShare = sampled ? dark / sampled : 1;
  return {
    file,
    width,
    height,
    bytes: png.length,
    darkShare: Math.round(darkShare * 1000) / 1000,
    distinctColors: colors.size,
    inkShare: Math.round(inkShare * 1000) / 1000,
    sha: createHash('sha1').update(png).digest('hex'),
    blank: darkShare > 0.9 || colors.size < 8 || inkShare < 0.004,
  };
}

/**
 * Compare a grid of points inside the dock rectangle of the composited window against the
 * browser-surface image itself. 1 means the surface is exactly where the dock asked for it.
 */
function sampleRegion(windowPng: Buffer, overlayPng: Buffer, rect: Rect, scale: number, out: string[] = []): number {
  const win = nativeImage.createFromBuffer(windowPng);
  const over = nativeImage.createFromBuffer(overlayPng);
  const winSize = win.getSize();
  const overSize = over.getSize();
  if (!winSize.width || !winSize.height || !overSize.width || !overSize.height) return 0;
  const winBits = win.toBitmap();
  const overBits = over.toBitmap();
  const x0 = Math.round(rect.x * scale);
  const y0 = Math.round(rect.y * scale);
  // Same integers the compositor used, otherwise a half-pixel shift shows up as
  // antialiasing noise on every text row.
  const dw = Math.round(rect.width * scale);
  const dh = Math.round(rect.height * scale);
  let same = 0;
  let total = 0;
  for (let i = 1; i < 10; i += 1) {
    for (let j = 1; j < 6; j += 1) {
      const fx = i / 10;
      const fy = j / 6;
      const wx = Math.round(x0 + fx * dw);
      const wy = Math.round(y0 + fy * dh);
      const ox = Math.round(fx * overSize.width);
      const oy = Math.round(fy * overSize.height);
      total += 1;
      if (wx < 0 || wy < 0 || wx >= winSize.width || wy >= winSize.height) continue;
      const wi = (wy * winSize.width + wx) * 4;
      const oi = (oy * overSize.width + ox) * 4;
      const diff =
        Math.abs(winBits[wi] - overBits[oi]) +
        Math.abs(winBits[wi + 1] - overBits[oi + 1]) +
        Math.abs(winBits[wi + 2] - overBits[oi + 2]);
      if (diff <= 12) same += 1;
      else out.push(`${fx.toFixed(2)},${fy.toFixed(2)}`);
    }
  }
  return total ? Math.round((same / total) * 1000) / 1000 : 0;
}

/** Poll the renderer until the dock has reported a real rectangle. */async function surfaceRect(window: BrowserWindow, timeoutMs = 8000): Promise<Rect | null> {
  const script = `(() => {
    const el = document.querySelector('.browser-surface');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (!r || r.width < 40 || r.height < 40) return null;
    return { x: r.x, y: r.y, width: r.width, height: r.height, dpr: window.devicePixelRatio || 1 };
  })()`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rect = (await window.webContents.executeJavaScript(script, true)) as Rect | null;
    if (rect) return rect;
    await delay(120);
  }
  return null;
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
  dpr: number;
}

/**
 * The content size every shot is taken at, pinned instead of inherited from the window.
 *
 * The app opens at 1280x840 and the OS draws the frame around it, so the content area — and
 * with it every full-window image — depended on the desktop: 1264x801 on a 1x display, but
 * 1258x784 when a 150% scaled desktop magnifies the native frame. Pinning it keeps the set
 * identical from one machine to the next. 1264x801 is the size the committed images under
 * `docs/images/` were captured at.
 */
const SHOT_SIZE = { width: 1264, height: 801 };

export async function runDocsCapture(opts: CaptureOptions): Promise<CaptureReport> {
  const errors: string[] = [];
  const images: ImageStats[] = [];
      const surfaces: Record<string, number> = {};
    const report: CaptureReport = { ok: false, images, surfaces, hovered: false, errors };

  await mkdir(opts.outDir, { recursive: true });
  if (opts.window.isMinimized()) opts.window.restore();
  opts.window.show();
  opts.window.focus();
  opts.window.setContentSize(SHOT_SIZE.width, SHOT_SIZE.height);
  const pinned = opts.window.getContentSize();
  if (pinned[0] !== SHOT_SIZE.width || pinned[1] !== SHOT_SIZE.height) {
    errors.push(
      `captured at ${pinned[0]}x${pinned[1]} instead of the pinned ${SHOT_SIZE.width}x${SHOT_SIZE.height}`,
    );
  }
  await delay(opts.settleMs ?? 1800);

  const { url, server } = await startFixtureServer();
  try {
    // Seed a transcript so the hero shot shows real content instead of the empty state.
    await opts.window.webContents
      .executeJavaScript(`window.__renderDocsSample && window.__renderDocsSample()`, true)
      .catch((error: unknown) => {
        errors.push(`sample transcript: ${String(error)}`);
        return undefined;
      });

    // The hook is silently no-op when the renderer bundle is stale: prove it rendered.
    const seeded = (await opts.window.webContents
      .executeJavaScript(`document.getElementById('transcript') ? document.getElementById('transcript').children.length : 0`, true)
      .catch(() => 0)) as number;
    if (seeded < 3) errors.push(`the demo transcript rendered ${seeded} entries, expected 3`);

    const opened = await opts.browser.exec({ action: 'open', url });
    if (!opened.ok) errors.push(`browser open: ${opened.error ?? 'unknown error'}`);
    await delay(600);

    const rect = await surfaceRect(opts.window);
    if (!rect) errors.push('the browser dock never reported a rectangle (is it open?)');

    // Park the AI cursor on the primary action — the same `hover` action the agent uses.
    const hover = await opts.browser.exec({ action: 'hover', selector: '#cta', label: 'click Create ticket' }).catch((error: unknown) => ({
      ok: false,
      action: 'hover' as const,
      error: String(error),
    }));
    if (!hover.ok) errors.push(`cursor hover: ${'error' in hover ? hover.error : 'failed'}`);
    report.hovered = hover.ok === true;
    await delay(700); // let the cursor animation settle on target

    // The browser surface on its own: the cursor ring and label are the point of this one.
    const shot = await opts.browser.exec({ action: 'screenshot' });
    const shotData = shot.screenshot;
    if (shot.ok && shotData?.dataBase64) {
      const png = Buffer.from(shotData.dataBase64, 'base64');
      await writeFile(join(opts.outDir, 'ai-cursor.png'), png);
      images.push(measure('ai-cursor.png', png));
    } else {
      errors.push(`browser screenshot: ${shot.error ?? 'no image returned'}`);
    }

    // Two surfaces that differ only in where the cursor sits must not be byte-identical —
    // that is the only way to prove the AI cursor really painted into the page.
    if (shotData?.dataBase64) {
      const moved = await opts.browser.exec({ action: 'hover', selector: 'thead th:first-child', label: 'read column' });
      await delay(500);
      const again = await opts.browser.exec({ action: 'screenshot' });
      if (moved.ok && again.screenshot?.dataBase64) {
        report.cursorPaints =
          Buffer.from(shotData.dataBase64, 'base64').equals(Buffer.from(again.screenshot.dataBase64, 'base64')) === false;
        if (!report.cursorPaints) errors.push('the AI cursor did not show up in the page capture');
        // Put it back on the primary action for the composite below.
        await opts.browser.exec({ action: 'hover', selector: '#cta', label: 'click Create ticket' });
        await delay(400);
      }
    }

    // The whole window: renderer capture plus the browser surface painted at its rectangle.
    const base = nativeImage.createFromBuffer(await capturePng(opts.window, undefined, captureVia));
    const basePng = base.toPNG();
    let composed = basePng;
    let composite: { url: string; scale: number } | null = null;
    if (rect && shot.ok && shotData?.dataBase64) {
      const overlayUrl = `data:image/png;base64,${shotData.dataBase64}`;
      composite = (await opts.window.webContents.executeJavaScript(
        `(async () => {
          const load = (src) => new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = () => reject(new Error('image load failed'));
            img.src = src;
          });
          const [base, overlay] = await Promise.all([load(${JSON.stringify(base.toDataURL())}), load(${JSON.stringify(overlayUrl)})]);
          const canvas = document.createElement('canvas');
          canvas.width = base.naturalWidth;
          canvas.height = base.naturalHeight;
          const ctx = canvas.getContext('2d');
          if (!ctx) return null;
          ctx.drawImage(base, 0, 0);
          const scale = base.naturalWidth / Math.max(1, window.innerWidth);
          const rect = ${JSON.stringify({ x: rect.x, y: rect.y, width: rect.width, height: rect.height })};
          const dx = Math.round(rect.x * scale);
          const dy = Math.round(rect.y * scale);
          ctx.drawImage(overlay, dx, dy, Math.round(rect.width * scale), Math.round(rect.height * scale));
          return { url: canvas.toDataURL('image/png'), scale };
        })()`,
        true,
      )) as { url: string; scale: number } | null;
      const comma = composite ? composite.url.indexOf(',') : -1;
      if (composite && comma > 0) composed = Buffer.from(composite.url.slice(comma + 1), 'base64');
      else errors.push('window composite returned no image');
    }
    await writeFile(join(opts.outDir, 'app-window.png'), composed);
    images.push(measure('app-window.png', composed));

    // Prove the surface was painted inside the dock rectangle and not somewhere else.
    if (rect && shotData?.dataBase64 && composite) {
      report.regionMatch = sampleRegion(
        composed,
        Buffer.from(shotData.dataBase64, 'base64'),
        rect,
        composite.scale,
        (report.regionMismatch = []),
      );
      if (report.regionMatch < 0.98) {
        errors.push(`the browser surface did not land in the dock (region match ${report.regionMatch})`);
      }
    }

    await opts.browser.exec({ action: 'close' }).catch(() => undefined);

    // The two surfaces that used to be side-panel tabs. The dock is closed by now, so a
    // plain window capture is the app itself — no compositing needed.
    const shoot = async (file: string): Promise<void> => {
      await delay(400);
      const png = await capturePng(opts.window, undefined, captureVia);
      await writeFile(join(opts.outDir, file), png);
      images.push(measure(file, png));
    };
    const poll = async (script: string, ready: (n: number) => boolean): Promise<boolean> => {
      const deadline = Date.now() + 15000;
      for (;;) {
        const n = Number(await opts.window.webContents.executeJavaScript(script).catch(() => 0)) || 0;
        if (ready(n)) return true;
        if (Date.now() > deadline) return false;
        await delay(150);
      }
    };

    // Settings dialog — General, opened the way a user opens it.
    await opts.window.webContents
      .executeJavaScript(`(() => { document.getElementById('open-settings')?.click(); return true; })()`)
      .catch(() => undefined);
    const dialogOpen = await poll(
      `(() => { const m = document.getElementById('settings-modal'); if (!m || m.classList.contains('hidden')) return 0; return document.querySelectorAll('#settings-body .card').length; })()`,
      (n) => n > 0,
    );
    if (!dialogOpen) errors.push('settings dialog never rendered a card');
    surfaces['settings.cards'] = Number(
      await opts.window.webContents
        .executeJavaScript(`document.querySelectorAll('#settings-body .card').length`)
        .catch(() => 0),
    );
    // A dialog that painted but rendered no rows is a blank white card — exactly the failure
    // that shipped two settings shots with the same bytes. Ink in the body crop is the proof.
    const bodyRect = (await opts.window.webContents
      .executeJavaScript(
        `(() => {
          const el = document.getElementById('settings-body');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return {
            x: Math.round(r.x),
            y: Math.round(r.y),
            width: Math.round(r.width),
            height: Math.round(r.height),
          };
        })()`,
      )
      .catch(() => null)) as Rect | null;
    if (!bodyRect || bodyRect.width < 40 || bodyRect.height < 40) {
      errors.push('the settings body reported no rectangle');
    } else {
      const bodyStats = measure('settings-body', await capturePng(opts.window, bodyRect, captureVia));
      if (bodyStats.inkShare < 0.004) {
        errors.push(`the settings body painted blank (ink share ${bodyStats.inkShare})`);
      }
    }
    await shoot('settings-dialog.png');

    // Models next: the section that holds the model cards and the provider sign-in row.
    await opts.window.webContents
      .executeJavaScript(
        `(() => { document.querySelector('#settings-nav [data-settings="models"]')?.click(); return true; })()`,
      )
      .catch(() => undefined);
    const modelsSection = await poll(
      `(() => {
        const nav = document.querySelector('#settings-nav [data-settings="models"]');
        if (!nav || !nav.classList.contains('active')) return 0;
        return document.querySelectorAll('#settings-body .card').length;
      })()`,
      (n) => n > 0,
    );
    if (!modelsSection) errors.push('settings dialog never switched to Models');
    surfaces['settings.modelCards'] = Number(
      await opts.window.webContents
        .executeJavaScript(`document.querySelectorAll('#settings-body .card').length`)
        .catch(() => 0),
    );
    surfaces['settings.signInControls'] = Number(
      await opts.window.webContents
        .executeJavaScript(
          `[...document.querySelectorAll('#settings-body button')].filter((b) => (b.textContent || '').trim() === 'Sign in').length`,
        )
        .catch(() => 0),
    );
    await shoot('settings-models.png');

    // The same dialog on its MCP & skills section — docs/mcp-and-skills.md points at it.
    await opts.window.webContents
      .executeJavaScript(
        `(() => { document.querySelector('#settings-nav [data-settings="integrations"]')?.click(); return true; })()`,
      )
      .catch(() => undefined);
    const mcpSection = await poll(
      `(() => {
        const nav = document.querySelector('#settings-nav [data-settings="integrations"]');
        if (!nav || !nav.classList.contains('active')) return 0;
        return document.querySelectorAll('#settings-body .card').length;
      })()`,
      (n) => n > 0,
    );
    if (!mcpSection) errors.push('settings dialog never switched to MCP & skills');
    surfaces['settings.mcpCards'] = Number(
      await opts.window.webContents
        .executeJavaScript(`document.querySelectorAll('#settings-body .card').length`)
        .catch(() => 0),
    );
    await shoot('settings-mcp-skills.png');

    // The search box: one query typed into the nav column, the hits standing where the
    // section list was. Nothing is picked, so the dialog is still on MCP & skills when the
    // Escape below closes it.
    await opts.window.webContents
      .executeJavaScript(
        `(() => {
           const input = document.getElementById('settings-search');
           if (!input) return false;
           input.value = 'browser';
           input.dispatchEvent(new Event('input', { bubbles: true }));
           return true;
         })()`,
      )
      .catch(() => false);
    const hitsScript = `document.querySelectorAll('#settings-search-results .settings-search-hit').length`;
    const searchHits = await poll(hitsScript, (n) => n >= 3);
    surfaces['settings.searchHits'] = Number(
      await opts.window.webContents.executeJavaScript(hitsScript).catch(() => 0),
    );
    if (!searchHits) {
      errors.push(`the settings search listed ${surfaces['settings.searchHits']} browser hits`);
    }
    await shoot('settings-search.png');
    // Empty the box before the dialog's own Escape: while there is a query the box swallows
    // the first Escape to clear itself, and the dialog would stay open behind it.
    await opts.window.webContents
      .executeJavaScript(
        `(() => {
           const input = document.getElementById('settings-search');
           if (input) {
             input.value = '';
             input.dispatchEvent(new Event('input', { bubbles: true }));
           }
           return true;
         })()`,
      )
      .catch(() => undefined);
    await opts.window.webContents
      .executeJavaScript(
        `(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true; })()`,
      )
      .catch(() => undefined);
    const dialogClosed = await poll(
      `document.getElementById('settings-modal')?.classList.contains('hidden') ? 1 : 0`,
      (n) => n > 0,
    );
    if (!dialogClosed) errors.push('settings dialog did not close on Escape');

    // Terminal panel — opened from the topbar, then a real command is run through it.
    await opts.window.webContents
      .executeJavaScript(`(() => { document.getElementById('toggle-terminal')?.click(); return true; })()`)
      .catch(() => undefined);
    const terminalOpen = await poll(
      `document.querySelectorAll('#doc-pane .term-input').length`,
      (n) => n > 0,
    );
    if (!terminalOpen) errors.push('terminal panel never rendered its command line');
    await opts.window.webContents
      .executeJavaScript(
        `(() => {
          const body = document.getElementById('doc-pane');
          const input = body?.querySelector('.term-input');
          const run = body?.querySelector('.term-form .btn.primary');
          if (!input || !run) return false;
          input.value = 'git status --short';
          run.click();
          return true;
        })()`,
      )
      .catch(() => undefined);
    // Output is a nicety, not a gate: a box without a workspace still has a panel. The shot
    // wants the command's whole output, so it waits for the run to come back — the status
    // stops reading busy — before it counts the scrollback.
    await poll(
      `(() => {
         const status = document.querySelector('#doc-pane .term-status');
         const lines = document.querySelectorAll('#doc-pane .term-line').length;
         return status && !status.classList.contains('busy') && lines > 0 ? 1 : 0;
       })()`,
      (n) => n > 0,
    );
    surfaces['terminal.lines'] = Number(
      await opts.window.webContents
        .executeJavaScript(`document.querySelectorAll('#doc-pane .term-line').length`)
        .catch(() => 0),
    );
    await shoot('terminal-panel.png');
    // Knowledge — the Files panel with a real mirror attached. Everything below goes through
    // the service the way a click does: a workspace is set, a folder is attached and the
    // fixture page is mirrored as a remote source, so the image shows rows the service
    // actually produced rather than a mock-up. The form is then opened on a WebDAV source —
    // the kind with credentials — so the whole surface fits in one shot.
    // `.local/dist-test/` is the one scratch root (AGENTS.md); resolving from `docs/images`
    // without the `.local` segment dropped a `dist-test/` folder in the repository root.
    const fixtureRoot = resolve(opts.outDir, '..', '..', '.local', 'dist-test', 'docs-workspace');
    const shelfDir = join(fixtureRoot, 'design-notes');
    await rm(fixtureRoot, { recursive: true, force: true });
    await mkdir(join(fixtureRoot, 'src'), { recursive: true });
    await mkdir(shelfDir, { recursive: true });
    await writeFile(join(fixtureRoot, 'README.md'), '# Northwind support\n', 'utf8');
    await writeFile(join(fixtureRoot, 'src', 'tickets.ts'), 'export const open = 3;\n', 'utf8');
    await writeFile(join(shelfDir, 'house-style.md'), '# House style\n\nShort sentences.\n', 'utf8');

    const call = async (method: string, args: Record<string, unknown>): Promise<unknown> => {
      const script = `window.beeCode.invoke(${JSON.stringify(method)}, ${JSON.stringify(args)})`;
      return opts.window.webContents.executeJavaScript(script).catch((error: unknown) => {
        errors.push(`knowledge ${method}: ${(error as Error).message}`);
        return undefined;
      });
    };
    // The capture runs against the real service and the developer's own profile, so whatever
    // it attaches here has to be handed back: a workspace root or a shelf swapped in
    // permanently would outlive the run and show up in their app.
    type OriginEntry = { path: string; label?: string; source?: Record<string, unknown> };
    const origin = (await call('config.get', {})) as
      | { workspace?: { root?: string; knowledge?: OriginEntry[] } }
      | undefined;
    /** Detach every shelf the profile currently has: the developer's own, plus leftovers. */
    const detachAll = async (): Promise<void> => {
      const attached = (await call('config.get', {})) as
        | { workspace?: { knowledge?: { path: string }[] } }
        | undefined;
      for (const entry of attached?.workspace?.knowledge ?? []) {
        await call('knowledge.remove', { path: entry.path });
      }
    };
    /** Put the profile back as it was: same root, same shelves, same labels. */
    const restoreOrigin = async (): Promise<void> => {
      await detachAll();
      if (origin?.workspace?.root) await call('workspace.set', { path: origin.workspace.root });
      for (const entry of origin?.workspace?.knowledge ?? []) {
        if (entry.source) {
          await call('knowledge.addSource', { ...entry.source, label: entry.label });
        } else {
          await call('knowledge.add', { path: entry.path, label: entry.label });
        }
      }
    };
    // A shelf the developer already has mounted must not end up in a published image, so the
    // list is emptied for the shot and handed back in the `finally` at the end of this step.
    try {
      await detachAll();
      // Only when the profile has no folder open: the repo itself is a fine workspace, and
      // switching it would push the developer's own root out of their recent list.
      if (!origin?.workspace?.root) await call('workspace.set', { path: fixtureRoot });
      await call('knowledge.add', { path: shelfDir, label: 'Design notes' });
      await call('knowledge.addSource', { kind: 'url', url: `${url}handbook.html`, label: 'Support handbook' });

      await opts.window.webContents
        .executeJavaScript(
          `(() => { document.querySelector('[data-panel="explorer"]')?.click(); return true; })()`,
        )
        .catch(() => undefined);
      await poll(`document.querySelectorAll('.explorer-knowledge-row').length`, (n) => n >= 2);
      // The row has to be the mirror the service made, not just any row: an add that failed
      // still leaves the shelf behind, so the label is what proves the remote path worked.
      const rowLabels = (await opts.window.webContents
        .executeJavaScript(
          `[...document.querySelectorAll('.explorer-knowledge-row')].map((row) => row.textContent.trim())`,
        )
        .catch(() => [])) as string[];
      surfaces['knowledge.rows'] = rowLabels.length;
      if (!rowLabels.some((label) => label.includes('Support handbook'))) {
        errors.push(`the mirrored source is not in the panel: ${rowLabels.join(' | ')}`);
      }

      // Open the form and make it a WebDAV source; the kind repaints the fields it needs.
      await opts.window.webContents
        .executeJavaScript(
          `(() => {
            const add = [...document.querySelectorAll('.explorer-knowledge button')]
              .find((button) => button.textContent?.trim() === 'add remote');
            add?.click();
            return Boolean(add);
          })()`,
        )
        .catch(() => undefined);
      await delay(200);
      await opts.window.webContents
        .executeJavaScript(
          `(() => {
            const select = document.querySelector('.explorer-source-form select');
            if (!select) return false;
            select.value = 'webdav';
            select.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          })()`,
        )
        .catch(() => undefined);
      await delay(200);
      const typed = (await opts.window.webContents
        .executeJavaScript(
          `(() => {
            const fill = (placeholder, value) => {
              const input = document.querySelector(
                '.explorer-source-form input[placeholder="' + placeholder + '"]',
              );
              if (!input) return 0;
              input.value = value;
              input.dispatchEvent(new Event('input', { bubbles: true }));
              return 1;
            };
            return [
              fill('https://dav.example.com/knowledge/', 'https://dav.example.com/team/handbook/'),
              fill('label (optional)', 'Team handbook'),
              fill('user (optional)', 'ada'),
              fill('password', 'Sup3r-Secret!'),
            ].reduce((sum, filled) => sum + filled, 0);
          })()`,
        )
        .catch(() => 0)) as number;
      if (typed !== 4) errors.push(`only ${typed} of the 4 WebDAV fields were on screen`);

      // A crop of the panel rather than the whole window: at 1200px wide the form's fields are
      // unreadable in a README.
      await opts.window.webContents
        .executeJavaScript(
          `(() => { document.querySelector('.explorer-knowledge')?.scrollIntoView({ block: 'center' }); return true; })()`,
        )
        .catch(() => undefined);
      await delay(250);
      const crop = (await opts.window.webContents
        .executeJavaScript(
          `(() => {
            const section = document.querySelector('.explorer-knowledge');
            const host = document.getElementById('panel-body');
            if (!section || !host) return null;
            const a = section.getBoundingClientRect();
            const b = host.getBoundingClientRect();
            const pad = 12;
            const x = Math.max(0, Math.round(Math.max(a.left, b.left) - pad));
            const y = Math.max(0, Math.round(Math.max(a.top, b.top) - pad));
            const right = Math.min(window.innerWidth, Math.round(Math.min(a.right, b.right) + pad));
            const bottom = Math.min(
              window.innerHeight,
              Math.round(Math.min(a.bottom, b.bottom) + pad),
            );
            if (bottom - y < 80 || right - x < 80) return null;
            return { x, y, width: right - x, height: bottom - y, sectionHeight: Math.round(a.height) };
          })()`,
        )
        .catch(() => null)) as
        | { x: number; y: number; width: number; height: number; sectionHeight: number }
        | null;
      // A section taller than the column would be silently cut off, and the form's buttons
      // are the interesting part, so the shot fails rather than shipping a clipped panel.
      if (crop && crop.sectionHeight + 24 > crop.height + 2) {
        errors.push(
          `the knowledge section (${crop.sectionHeight}px) does not fit the panel crop (${crop.height}px)`,
        );
      }
      if (!crop) {
        errors.push('the knowledge section was not on screen');
      } else {
        const png = await capturePng(opts.window, crop, captureVia);
        await writeFile(join(opts.outDir, 'knowledge-sources.png'), png);
        images.push(measure('knowledge-sources.png', png));
      }
    } finally {
      // Hand the profile back its own workspace and shelves before the last shot.
      await restoreOrigin();
    }

    // The panel's pin in both states, as a pair: pinned the panel owns its grid column,
    // unpinned it floats over the chat. The two have to READ as different buttons — upright,
    // solid-headed and muted against tilted, hollow-headed and amber — so each shot is the
    // panel's own band (tab row plus the first rows of the body) where the glyph is legible
    // at README width, and the computed style is read back as proof rather than assumed.
    for (const unpinned of [false, true]) {
      const staged = (await opts.window.webContents
        .executeJavaScript(
          `(() => {
            const app = document.getElementById('app');
            const pin = document.getElementById('panel-pin');
            const reveal = document.getElementById('reveal-panel');
            if (!app || !pin) return false;
            if (app.classList.contains('panel-hidden') && reveal) reveal.click();
            if (app.classList.contains('panel-float') !== ${unpinned}) pin.click();
            return true;
          })()`,
          true,
        )
        .catch(() => false)) as boolean;
      if (!staged) {
        errors.push(`the panel pin was not on screen for the ${unpinned ? 'unpinned' : 'pinned'} shot`);
        continue;
      }
      // The head tilts over 140ms and the sheet fades over 160ms: read the settled frame.
      await delay(400);
      const band = (await opts.window.webContents
        .executeJavaScript(
          `(() => {
            const app = document.getElementById('app');
            const pin = document.getElementById('panel-pin');
            const panel = document.getElementById('panel');
            const tabs = panel?.querySelector('.panel-tabs');
            const glyph = pin?.querySelector('svg');
            const head = glyph?.querySelector('path');
            if (!app || !pin || !panel || !tabs || !glyph || !head) return null;
            const p = panel.getBoundingClientRect();
            const t = tabs.getBoundingClientRect();
            const pad = 12;
            const x = Math.max(0, Math.round(p.left - pad));
            const y = Math.max(0, Math.round(t.top - pad));
            const right = Math.min(window.innerWidth, Math.round(p.right + pad));
            const bottom = Math.min(window.innerHeight, Math.round(t.bottom + 96));
            if (bottom - y < 40 || right - x < 80) return null;
            return {
              rect: { x, y, width: right - x, height: bottom - y },
              floating: app.classList.contains('panel-float'),
              pressed: pin.getAttribute('aria-pressed'),
              tilt: getComputedStyle(glyph).transform,
              headFill: getComputedStyle(head).fill,
              color: getComputedStyle(pin).color,
            };
          })()`,
          true,
        )
        .catch(() => null)) as {
        rect: { x: number; y: number; width: number; height: number };
        floating: boolean;
        pressed: string | null;
        tilt: string;
        headFill: string;
        color: string;
      } | null;
      if (!band) {
        errors.push(`the panel band could not be measured for the ${unpinned ? 'unpinned' : 'pinned'} shot`);
        continue;
      }
      const name = unpinned ? 'panel-unpinned.png' : 'panel-pinned.png';
      if (band.floating !== unpinned) {
        errors.push(`${name}: the panel reports floating=${band.floating}`);
      }
      if (band.pressed !== String(!unpinned)) {
        errors.push(`${name}: the pin reports aria-pressed=${band.pressed}`);
      }
      // The glyph itself: tilted with an empty head unpinned, upright and solid pinned.
      if (unpinned === (band.tilt === 'none')) {
        errors.push(`${name}: the glyph transform is ${band.tilt}`);
      }
      if (unpinned !== (band.headFill === 'none')) {
        errors.push(`${name}: the head fill is ${band.headFill}`);
      }
      const png = await capturePng(opts.window, band.rect, captureVia);
      await writeFile(join(opts.outDir, name), png);
      const stats = measure(name, png);
      images.push(stats);
      if (stats.blank) errors.push(`${name} painted blank`);
    }

    // A collapsed side column must leave its way back on screen: the panel folds away by
    // being unpinned and clicked away from, so the shot proves the edge handle exists where
    // the column used to be. The terminal lives in a main-area tab now, so the shell behind it is bare.
    await opts.window.webContents
      .executeJavaScript(`(() => {
        const app = document.getElementById('app');
        if (!app) return false;
        if (!app.classList.contains('panel-float')) document.getElementById('panel-pin')?.click();
        document.querySelector('.workspace')?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        return true;
      })()`)
      .catch(() => undefined);
    const collapsed = await poll(
      `document.getElementById('app')?.classList.contains('panel-hidden') ? 1 : 0`,
      (n) => n > 0,
    );
    if (!collapsed) errors.push('the side panel did not collapse');
    surfaces['columns.handle'] = Number(
      await opts.window.webContents
        .executeJavaScript(
          `(() => { const el = document.getElementById('reveal-panel'); return !!el && !el.hidden && getComputedStyle(el).display !== 'none' ? 1 : 0; })()`,
        )
        .catch(() => 0),
    );
    if (!surfaces['columns.handle']) errors.push('no edge handle to restore the collapsed panel');
    await shoot('panel-collapsed.png');
    // Leave the shell open again for whatever runs next.
    await opts.window.webContents
      .executeJavaScript(`(() => {
        const app = document.getElementById('app');
        document.getElementById('reveal-panel')?.click();
        if (app?.classList.contains('panel-float')) document.getElementById('panel-pin')?.click();
        return true;
      })()`)
      .catch(() => undefined);
    await poll(
      `document.getElementById('app')?.classList.contains('panel-hidden') ? 0 : 1`,
      (n) => n > 0,
    );
    // Last of all, the first-run wizard's two decision pages. Setup is opened the way a user
    // opens it — Settings → "Run setup again" — and every page reads live state, so these shots
    // record this profile's own workspace, model and mode instead of a fixture. A workspace or
    // model that is not set up leaves Continue disabled; the report then says so rather than
    // quietly shipping a page the README does not describe.
    const wizardEval = async <T>(script: string, fallback: T): Promise<T> =>
      (await opts.window.webContents.executeJavaScript(script).catch(() => fallback)) as T;

    await wizardEval(
      `(() => { const el = document.getElementById('open-settings'); if (!el) return false; el.click(); return true; })()`,
      false,
    );
    const settingsForWizard = await poll(
      `(() => { const m = document.getElementById('settings-modal'); return m && !m.hidden ? 1 : 0; })()`,
      (n) => n > 0,
    );
    if (!settingsForWizard) errors.push('settings did not open for the setup card');

    const findRerun = `(() => {
      const btn = [...document.querySelectorAll('#settings-body button, #settings-modal button')]
        .find((b) => (b.textContent || '').trim() === 'Run setup again');
      if (!btn) return 0;
      btn.click();
      return 1;
    })()`;
    // The card sits in one settings section; a profile that opened on another one has to walk
    // the navigation before the button exists in the DOM.
    let rerun = 0;
    const sectionCount = await wizardEval(`document.querySelectorAll('.modal-nav-item').length`, 0);
    for (let index = 0; index < Math.max(1, sectionCount) && !rerun; index += 1) {
      rerun = await wizardEval(findRerun, 0);
      if (rerun) break;
      await wizardEval(
        `(() => {
           const item = document.querySelectorAll('.modal-nav-item')[${index}];
           if (!item) return false;
           item.click();
           return true;
         })()`,
        false,
      );
      await delay(250);
    }
    if (!rerun) errors.push('Settings offered no "Run setup again" button');

    const wizardOpen = await poll(
      `document.querySelectorAll('.onboarding-steps .onboarding-step').length`,
      (n) => n >= 5,
    );
    if (!wizardOpen) errors.push('the setup wizard did not open from Settings');

    const currentStep = async (): Promise<string> =>
      await wizardEval(
        `(() => {
           const el = document.querySelector('.onboarding-step.current');
           return el ? (el.textContent || '').trim() : '';
         })()`,
        '',
      );
    const clickNext = async (): Promise<boolean> =>
      await wizardEval(
        `(() => {
           const current = document.querySelector('.onboarding-step.current');
           const root = current ? current.closest('.modal-backdrop') : null;
           if (!root) return false;
           const btn = [...root.querySelectorAll('button')]
             .find((b) => /^(Continue|Start)$/.test((b.textContent || '').trim()));
           if (!btn || btn.disabled) return false;
           btn.click();
           return true;
         })()`,
        false,
      );

    // Welcome → workspace → model → permissions, one click per page.
    for (let guard = 0; guard < 4 && !(await currentStep()).startsWith('4.'); guard += 1) {
      if (!(await clickNext())) break;
      await delay(350);
    }
    if (!(await currentStep()).startsWith('4.')) {
      errors.push('the wizard did not reach the permissions page — is a workspace and a model set up?');
    }
    surfaces['wizard.permissions.choices'] = await wizardEval(
      `document.querySelectorAll('.modal-backdrop input[name="onboarding-mode"]').length`,
      0,
    );
    if (surfaces['wizard.permissions.choices'] !== 4) {
      errors.push(
        `the permissions page rendered ${surfaces['wizard.permissions.choices']} modes, expected 4`,
      );
    }
    await shoot('setup-permissions.png');

    // Continue keeps the mode the page already shows, so the capture changes nothing, and lands
    // on the Appearance page — the same grid Settings → Appearance paints.
    if (await clickNext()) await delay(400);
    if (!(await currentStep()).startsWith('5.')) errors.push('the wizard did not reach the appearance page');
    surfaces['wizard.appearance.schemes'] = await wizardEval(
      `document.querySelectorAll('.modal-backdrop .theme-grid .theme-option').length`,
      0,
    );
    if (surfaces['wizard.appearance.schemes'] < 10) {
      errors.push(
        `the appearance page showed ${surfaces['wizard.appearance.schemes']} schemes, expected the catalogue`,
      );
    }
    await shoot('setup-appearance.png');

    // Pressing the scheme already in force keeps the profile's own colour scheme, so the capture
    // changes nothing, and lands on the page that repeats every decision back.
    if (await clickNext()) await delay(400);
    if (!(await currentStep()).startsWith('6.')) errors.push('the wizard did not reach the ready page');
    surfaces['wizard.ready.rows'] = await wizardEval(
      `document.querySelectorAll('.modal-backdrop .onboarding-summary dt').length`,
      0,
    );
    if (surfaces['wizard.ready.rows'] < 5) {
      errors.push('the ready page did not repeat all five decisions');
    }
    await shoot('setup-ready.png');

    // Escape is the wizard's own "Do this later", and a capture run's onboarding store is quiet,
    // so neither the wizard nor the settings dialog leaves a mark on the profile.
    await wizardEval(
      `(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true; })()`,
      false,
    );
    await poll(
      `document.querySelectorAll('.onboarding-steps .onboarding-step').length`,
      (n) => n === 0,
    );
    await wizardEval(
      `(() => { const el = document.getElementById('close-settings'); if (!el) return false; el.click(); return true; })()`,
      false,
    );
    await poll(`(() => { const m = document.getElementById('settings-modal'); return m && !m.hidden ? 1 : 0; })()`, (n) => n === 0);

  } finally {
    server.close();
  }

  report.ok =
    images.length >= 2 &&
    images.every((image) => !image.blank) &&
    errors.length === 0 &&
    (report.regionMatch ?? 0) >= 0.98;
  // Two shots that come out byte-identical mean the capture froze before the surface changed,
  // so the README would show one picture under two names.
  const shaOf = (name: string): string => report.images.find((img) => img.file === name)?.sha ?? '';
  for (const [first, second] of [
    ['settings-dialog.png', 'settings-models.png'],
    ['settings-models.png', 'settings-mcp-skills.png'],
    ['settings-mcp-skills.png', 'settings-search.png'],
    ['setup-permissions.png', 'setup-appearance.png'],
    ['setup-appearance.png', 'setup-ready.png'],
    ['panel-pinned.png', 'panel-unpinned.png'],
  ]) {
    if (shaOf(first) && shaOf(first) === shaOf(second)) {
      report.errors.push(`${second} is byte-identical to ${first}: the capture froze before it changed`);
    }
  }
  report.captureVia = captureVia.path ?? 'unknown';
  if (report.errors.length > 0) report.ok = false;
  await writeFile(join(opts.outDir, 'capture-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return report;
}
