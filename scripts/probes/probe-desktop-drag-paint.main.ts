/**
 * Probe (run by `scripts/probes/probe-desktop-drag-paint.mjs`): in the real Paint window, does
 * `desktop_drag` leave a stroke — and does the AI marker announce it with the drag glyph?
 *
 * probe-desktop-drag judges the gesture against a WinForms form whose canvas the probe owns.
 * This one is the real subject: the Paint window on the desktop, driven through the same
 * WindowsDriver + DesktopMarker the app wires together, with the screen captured before and
 * after — so "a stroke" means ink along the line where a row of clicks left dots.
 *
 * Paint must already be open and blank: the probe never launches, restarts or closes it. It does
 * activate the window it finds (input only reaches the foreground window) and sweep the pointer
 * across the canvas, so a run is visible on screen — run it deliberately, not in a loop.
 * `--dry=1` only reports the window and the two points, which is what you want when Paint's
 * ribbon has grown.
 */
import type { BrowserWindow, WebContents } from 'electron';
import { app, desktopCapturer, screen } from 'electron';
import { writeFileSync } from 'node:fs';
import { DesktopMarker } from '../../src/main/desktopMarker';
import { MARKER_ACCENTS } from '../../src/main/desktopMarkerPage';
import type { WindowsDriverOptions } from '../../src/service/desktop/windowsDriver';
import { WindowsDriver } from '../../src/service/desktop/windowsDriver';

const flag = (name: string): string => {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : '';
};
const reportPath = flag('report') || 'probe-desktop-drag-paint.json';
const dry = process.argv.includes('--dry');
/** A single click instead of a drag — the control case when no stroke shows up. */
const clickOnly = process.argv.includes('--click');
/** Control case: the same gesture with the marker never raised. */
const noMarker = process.argv.includes('--nomarker');

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** How many places along the line are sampled, and how wide a box each one accepts. */
const SAMPLES = 60;
const INK_RADIUS = 3;
/** Below this luminance a pixel is ink. Paint's blank canvas is white, the pencil is black. */
const INK_LUMA = 128;
/** The control line runs this far to the side of the stroke and must stay blank. */
const CONTROL_OFFSET = 90;

/** What the marker page is asked, while it is up. */
const READ_GLYPH = `(() => {
  const root = document.getElementById('root');
  if (!root) return null;
  const shown = Array.from(document.querySelectorAll('.glyph'))
    .filter((g) => getComputedStyle(g).display !== 'none')
    .map((g) => g.getAttribute('data-k') || '');
  return {
    kind: root.dataset.kind || '',
    glyphs: shown,
    accent: getComputedStyle(root).getPropertyValue('--accent').trim().toLowerCase(),
    label: (document.getElementById('label') || {}).textContent || '',
  };
})()`;

interface MarkerSample {
  kind: string;
  glyphs: string[];
  accent: string;
  label: string;
}

/** A screen grabbed from the display the drag happens on, in that display's own pixels. */
interface Capture {
  width: number;
  height: number;
  data: Buffer;
  phys: { x: number; y: number; width: number; height: number };
}

function dark(cap: Capture, vx: number, vy: number): boolean {
  const sx = cap.width / cap.phys.width;
  const sy = cap.height / cap.phys.height;
  const px = Math.round((vx - cap.phys.x) * sx);
  const py = Math.round((vy - cap.phys.y) * sy);
  if (px < 0 || py < 0 || px >= cap.width || py >= cap.height) return false;
  const i = (py * cap.width + px) * 4;
  const luma = 0.299 * cap.data[i + 2] + 0.587 * cap.data[i + 1] + 0.114 * cap.data[i];
  return luma < INK_LUMA;
}

/** Every dark pixel in the capture, in virtual-desktop pixels — where the ink actually landed. */
function inkBox(cap: Capture): { count: number; x0: number; y0: number; x1: number; y1: number } {
  let count = 0;
  let x0 = Number.POSITIVE_INFINITY;
  let y0 = Number.POSITIVE_INFINITY;
  let x1 = -1;
  let y1 = -1;
  const sx = cap.phys.width / cap.width;
  const sy = cap.phys.height / cap.height;
  for (let py = 0; py < cap.height; py += 2) {
    for (let px = 0; px < cap.width; px += 2) {
      const i = (py * cap.width + px) * 4;
      const luma = 0.299 * cap.data[i + 2] + 0.587 * cap.data[i + 1] + 0.114 * cap.data[i];
      if (luma >= INK_LUMA) continue;
      count++;
      const vx = cap.phys.x + px * sx;
      const vy = cap.phys.y + py * sy;
      if (vx < x0) x0 = vx;
      if (vy < y0) y0 = vy;
      if (vx > x1) x1 = vx;
      if (vy > y1) y1 = vy;
    }
  }
  return { count, x0: Math.round(x0), y0: Math.round(y0), x1: Math.round(x1), y1: Math.round(y1) };
}

/** Where the canvas starts: per row of the window, the fraction of near-white pixels. */
function whiteProfile(
  cap: Capture,
  rect: { x: number; y: number; width: number; height: number },
): { y: number; white: number }[] {
  const rows: { y: number; white: number }[] = [];
  const sx = cap.width / cap.phys.width;
  const sy = cap.height / cap.phys.height;
  for (let vy = rect.y; vy < rect.y + rect.height; vy += 24) {
    let total = 0;
    let white = 0;
    for (let vx = rect.x; vx < rect.x + rect.width; vx += 16) {
      const px = Math.round((vx - cap.phys.x) * sx);
      const py = Math.round((vy - cap.phys.y) * sy);
      if (px < 0 || py < 0 || px >= cap.width || py >= cap.height) continue;
      const i = (py * cap.width + px) * 4;
      const luma = 0.299 * cap.data[i + 2] + 0.587 * cap.data[i + 1] + 0.114 * cap.data[i];
      total++;
      if (luma > 235) white++;
    }
    rows.push({ y: vy, white: total ? Number((white / total).toFixed(2)) : 0 });
  }
  return rows;
}

/** The pure-white block inside the window — Paint's canvas, as opposed to its pasteboard. */
function canvasBox(
  cap: Capture,
  rect: { x: number; y: number; width: number; height: number },
): { x0: number; y0: number; x1: number; y1: number } {
  let x0 = Number.POSITIVE_INFINITY;
  let y0 = Number.POSITIVE_INFINITY;
  let x1 = -1;
  let y1 = -1;
  const sx = cap.width / cap.phys.width;
  const sy = cap.height / cap.phys.height;
  // Below the ribbon: a real canvas never starts in the top third of the window.
  const top = rect.y + Math.round(rect.height * 0.34);
  for (let vy = top; vy < rect.y + rect.height; vy += 2) {
    for (let vx = rect.x; vx < rect.x + rect.width; vx += 2) {
      const px = Math.round((vx - cap.phys.x) * sx);
      const py = Math.round((vy - cap.phys.y) * sy);
      if (px < 0 || py < 0 || px >= cap.width || py >= cap.height) continue;
      const i = (py * cap.width + px) * 4;
      const luma = 0.299 * cap.data[i + 2] + 0.587 * cap.data[i + 1] + 0.114 * cap.data[i];
      if (luma < 252) continue;
      if (vx < x0) x0 = vx;
      if (vy < y0) y0 = vy;
      if (vx > x1) x1 = vx;
      if (vy > y1) y1 = vy;
    }
  }
  return { x0: Math.round(x0), y0: Math.round(y0), x1, y1 };
}

/** Ink inside a small box, so a line the compositor rounded by a pixel still counts. */
function inkNear(cap: Capture, vx: number, vy: number): boolean {
  for (let dy = -INK_RADIUS; dy <= INK_RADIUS; dy++) {
    for (let dx = -INK_RADIUS; dx <= INK_RADIUS; dx++) {
      if (dark(cap, vx + dx, vy + dy)) return true;
    }
  }
  return false;
}

function linePoints(
  from: { x: number; y: number },
  to: { x: number; y: number },
  offset: number,
): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = [];
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy) || 1;
  // Perpendicular unit vector, for the control line.
  const nx = (-dy / len) * offset;
  const ny = (dx / len) * offset;
  for (let i = 0; i < SAMPLES; i++) {
    const t = (i + 0.5) / SAMPLES;
    out.push({
      x: Math.round(from.x + dx * t + nx),
      y: Math.round(from.y + dy * t + ny),
    });
  }
  return out;
}

async function grab(dipPoint: { x: number; y: number }): Promise<Capture> {
  const display = screen.getDisplayNearestPoint(dipPoint);
  const phys = screen.dipToScreenRect(null, display.bounds);
  const want = { width: Math.round(phys.width), height: Math.round(phys.height) };
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: want });
  const source = sources.find((s) => s.display_id === String(display.id)) ?? sources[0];
  const image = source.thumbnail;
  const size = image.getSize();
  return {
    width: size.width,
    height: size.height,
    data: image.toBitmap(),
    phys: {
      x: Math.round(phys.x),
      y: Math.round(phys.y),
      width: want.width,
      height: want.height,
    },
  };
}

app.whenReady().then(async () => {
  try {
    const marker = new DesktopMarker();
    const internal = marker as unknown as {
      win: (BrowserWindow & { webContents: WebContents }) | null;
    };

    const options: WindowsDriverOptions = {
      pointerGlide: true,
      ...(noMarker
        ? {}
        : {
            marker: async (point, ms, kind) => {
              await marker.show({ x: point.x, y: point.y, ms, kind });
            },
          }),
    };
    const driver = new WindowsDriver(options);

    const windows = await driver.listWindows();
    const paint =
      windows.find((w) => /paint/i.test(w.title) && /paint/i.test(w.exe ?? '')) ??
      windows.find((w) => /paint/i.test(w.title));
    if (!paint || !paint.bounds) {
      throw new Error(
        `no Paint window — open Paint first. Windows seen: ${windows
          .map((w) => `${w.exe ?? '?'}:${w.title}`)
          .join(' | ')}`,
      );
    }
    const b = paint.bounds;

    const activated = dry ? null : await driver.activate(paint.handle);
    if (!dry) await sleep(400);

    // The canvas is found, not guessed. Paint's canvas is pure white while the pasteboard around
    // it is off-white, so the pure-white block below the ribbon is the only place ink can land —
    // guessing fractions of the window put the drag on the pasteboard, which draws nothing.
    const before = await grab({
      x: Math.round(b.x + b.width / 2),
      y: Math.round(b.y + b.height / 2),
    });
    const canvas = canvasBox(before, screen.dipToScreenRect(null, b));
    if (canvas.x1 < 0) {
      throw new Error('no pure-white canvas in the Paint window — is Paint visible and blank?');
    }

    // Two spots inside the canvas, in the display's own pixels; the driver speaks the DIP space
    // the cursor is reported in, so they are converted once, here.
    const cx = Math.round((canvas.x0 + canvas.x1) / 2);
    const cy = Math.round((canvas.y0 + canvas.y1) / 2);
    const halfW = Math.min(220, Math.round((canvas.x1 - canvas.x0) / 4));
    const halfH = Math.min(90, Math.round((canvas.y1 - canvas.y0) / 5));
    const fromPx = { x: cx - halfW, y: cy - halfH };
    const toPx = clickOnly ? fromPx : { x: cx + halfW, y: cy + halfH };
    const from = screen.screenToDipPoint(fromPx);
    const to = screen.screenToDipPoint(toPx);

    const base = {
      paint: { handle: paint.handle, title: paint.title, exe: paint.exe ?? '', bounds: b },
      canvas,
      from,
      to,
      fromPx,
      toPx,
      expected: {
        kind: clickOnly ? 'click' : 'drag',
        accent: (MARKER_ACCENTS[clickOnly ? 'click' : 'drag'] || '').toLowerCase(),
      },
    };

    if (dry) {
      writeFileSync(
        reportPath,
        `${JSON.stringify({ ...base, ok: true, dry: true }, null, 2)}\n`,
        'utf8',
      );
      console.log(
        `[probe-desktop-drag-paint] paint ${paint.title} ${b.x},${b.y} ${b.width}x${b.height}`,
      );
      console.log(`[probe-desktop-drag-paint] canvas ${JSON.stringify(canvas)}`);
      console.log(`[probe-desktop-drag-paint] drag ${from.x},${from.y} -> ${to.x},${to.y}`);
      marker.dispose();
      app.exit(0);
      return;
    }

    // Watch the marker while the gesture runs: it is raised before the pointer travels and
    // hidden once its time is up, so the glyph is only readable in that window. Each sample also
    // carries the window's box, because the marker is supposed to *cross* the screen first.
    const seen: MarkerSample[] = [];
    const boxes: { x: number; y: number }[] = [];
    let polling = true;
    const poller = (async () => {
      while (polling) {
        const win = internal.win;
        if (win && !win.isDestroyed() && win.isVisible()) {
          const b = win.getBounds();
          boxes.push({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
          try {
            const read = (await win.webContents.executeJavaScript(READ_GLYPH, true)) as
              | MarkerSample
              | null;
            if (read && read.kind) seen.push(read);
          } catch {
            /* the window went away between the check and the read */
          }
        }
        await sleep(20);
      }
    })();

    let dragError = '';
    let dragResult: unknown = null;
    try {
      dragResult = clickOnly
        ? await driver.click(paint.handle, from.x, from.y)
        : await driver.drag(paint.handle, from, to);
    } catch (error) {
      dragError = String(error);
    }
    polling = false;
    await poller;

    // Where the pointer ended, in DIP — the driver's own space is read back the other way to
    // prove the two agree before a missing stroke is blamed on anything else.
    const cursorDip = screen.getCursorScreenPoint();

    // Let the marker finish its time, so the overlay is not the ink the capture finds.
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      const win = internal.win;
      if (!win || win.isDestroyed() || !win.isVisible()) break;
      await sleep(50);
    }
    await sleep(150);

    const after = await grab(screen.screenToDipPoint(from));

    const added = (point: { x: number; y: number }): boolean =>
      inkNear(after, point.x, point.y) && !inkNear(before, point.x, point.y);

    const line = linePoints(fromPx, toPx, 0);
    const control = linePoints(fromPx, toPx, CONTROL_OFFSET);
    const onLine = line.filter(added).length;
    const offLine = control.filter(added).length;

    const kinds = [...new Set(seen.map((s) => s.kind))];
    const glyphs = [...new Set(seen.flatMap((s) => s.glyphs))];
    const accents = [...new Set(seen.map((s) => s.accent))];
    // How far the marker travelled: the boxes it was seen at, and the widest gap between two.
    const travelSpan = boxes.length
      ? Math.round(
          Math.hypot(
            boxes[boxes.length - 1].x - boxes[0].x,
            boxes[boxes.length - 1].y - boxes[0].y,
          ),
        )
      : 0;

    const checks = {
      paintActivated: !!activated && activated.isForeground && activated.handle === paint.handle,
      dragCompleted: !dragError,
      markerShown: seen.length > 0,
      markerKindDrag: kinds.includes('drag'),
      markerGlyphDrag: glyphs.includes('drag') && glyphs.every((g) => g === 'drag' || g === 'move'),
      // The marker crossed the screen to get there rather than appearing on the target.
      markerTravelled: boxes.length >= 4 && travelSpan >= 24,
      markerAccentDrag: accents.includes((MARKER_ACCENTS.drag || '').toLowerCase()),      strokePainted: onLine / SAMPLES >= 0.9,
      controlClean: offLine === 0,
    };
    const wanted = clickOnly ? { kind: 'click', accent: (MARKER_ACCENTS.click || '').toLowerCase() } : { kind: 'drag', accent: (MARKER_ACCENTS.drag || '').toLowerCase() };
    if (clickOnly) {
      checks.markerKindDrag = kinds.includes('click');
      checks.markerGlyphDrag =
        glyphs.includes('click') && glyphs.every((g) => g === 'click' || g === 'move');
      checks.markerAccentDrag = accents.includes(wanted.accent);
    }

    writeFileSync(
      reportPath,
      `${JSON.stringify(
        {
          ...base,
          ok: Object.values(checks).every(Boolean),
          drag: { result: dragResult, error: dragError },
          activated: activated
            ? { handle: activated.handle, title: activated.title, isForeground: activated.isForeground }
            : null,
          cursorDip,
          marker: { samples: seen.length, kinds, glyphs, accents, boxes: boxes.length, travelSpan },
          displays: screen.getAllDisplays().map((d) => ({
            id: d.id,
            bounds: d.bounds,
            scaleFactor: d.scaleFactor,
            phys: screen.dipToScreenRect(null, d.bounds),
          })),
          saw: {
            capture: {
              width: after.width,
              height: after.height,
              phys: after.phys,
            },
            inkBefore: inkBox(before),
            inkAfter: inkBox(after),
            whiteRows: whiteProfile(before, screen.dipToScreenRect(null, b)),
          },
          stroke: {
            onLine,
            offLine,
            samples: SAMPLES,
            ratio: Number((onLine / SAMPLES).toFixed(2)),
            inkRadius: INK_RADIUS,
            controlOffset: CONTROL_OFFSET,
          },
          checks,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    marker.dispose();
    app.exit(0);
  } catch (error) {
    writeFileSync(reportPath, `${JSON.stringify({ error: String(error) }, null, 2)}\n`, 'utf8');
    app.exit(1);
  }
});

process.on('uncaughtException', (error) => {
  writeFileSync(reportPath, `${JSON.stringify({ error: String(error) }, null, 2)}\n`, 'utf8');
  app.exit(1);
});
