/**
 * Probe (run by `scripts/probes/probe-desktop-marker.mjs`): does the desktop AI marker travel to
 * the click target, stay out of the way, and go away again by itself?
 *
 * The marker is the agent's own cursor: it has to be seen crossing the screen, so the crossing is
 * sampled — the window starts where it was told to, walks toward the target, lands on it, and only
 * then does the glyph change from the move arrow to the action's own. The rest is window
 * behaviour: transparent, always-on-top, unfocusable, reused rather than rebuilt, and hidden once
 * its time is up. A marker that took focus or swallowed clicks would change what the agent is
 * measuring, which is why those are asserted too.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { app, screen } from 'electron';
import type { BrowserWindow } from 'electron';
import { DesktopMarker } from '../../src/main/desktopMarker';
import { MARKER_ACCENTS } from '../../src/main/desktopMarkerPage';
import type { DesktopMarkerKind } from '../../src/shared/browser';

const flag = (name: string): string => {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : '';
};
const reportPath = flag('report') || 'probe-desktop-marker.json';
const workspace = flag('workspace') || process.cwd();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The marker window as the probe sees it; `DesktopMarker` keeps its window private. */
interface MarkerWindow {
  id: number;
  isVisible: () => boolean;
  getBounds: () => { x: number; y: number; width: number; height: number };
  isAlwaysOnTop: () => boolean;
  isFocusable: () => boolean;
  isDestroyed: () => boolean;
  webContents: BrowserWindow['webContents'];
}

/** Is the marker window's centre on this DIP point, to the pixel? */
function onPoint(
  bounds: { x: number; y: number; width: number; height: number } | undefined,
  dip: { x: number; y: number },
): boolean {
  return (
    !!bounds &&
    Math.abs(bounds.x + bounds.width / 2 - dip.x) <= 1 &&
    Math.abs(bounds.y + bounds.height / 2 - dip.y) <= 1
  );
}

/** Which `.glyph` the marker page is displaying right now, and in what accent. */
async function readDisplayed(
  win: MarkerWindow,
): Promise<{ glyphs: string[]; accent: string } | undefined> {
  return (await win.webContents.executeJavaScript(`(() => {
    const root = document.getElementById('root');
    if (!root) return null;
    const glyphs = Array.from(document.querySelectorAll('.glyph'))
      .filter((g) => getComputedStyle(g).display !== 'none')
      .map((g) => g.getAttribute('data-k'));
    return { glyphs, accent: getComputedStyle(root).getPropertyValue('--accent').trim() };
  })()`)) as { glyphs: string[]; accent: string } | undefined;
}

app.whenReady().then(async () => {
  const marker = new DesktopMarker();
  const internal = marker as unknown as { win: MarkerWindow | null };
  const display = screen.getPrimaryDisplay();
  const work = display.workArea;

  const first = { x: work.x + 240, y: work.y + 180 };
  const second = { x: work.x + 520, y: work.y + 360 };

  // The marker is the agent's own cursor, so it is not dropped on the target — it *travels*
  // there. Give the journey a roomy budget, sample the crossing, then read where it landed.
  const origin = { x: work.x + 60, y: work.y + 60 };
  const dipOrigin = screen.screenToDipPoint(origin);
  const dip = screen.screenToDipPoint(first);
  const travelMs = 360;
  const shown = await marker.show({
    ...first,
    ms: 420,
    kind: 'click',
    label: 'click Save',
    from: origin,
    travelMs,
  });
  const window = internal.win;
  if (!window) throw new Error('no marker window was created');

  const firstId = window.id;
  const startBounds = window.getBounds();
  const startedAtOrigin =
    Math.abs(startBounds.x + startBounds.width / 2 - dipOrigin.x) <= 2 &&
    Math.abs(startBounds.y + startBounds.height / 2 - dipOrigin.y) <= 2;

  // Sample the crossing: it must walk to the target in steps, not appear on it.
  const crossing: { x: number; y: number }[] = [];
  const watchUntil = Date.now() + travelMs + 1500;
  while (Date.now() < watchUntil) {
    const b = window.getBounds();
    const at = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    crossing.push(at);
    if (Math.abs(at.x - dip.x) <= 1 && Math.abs(at.y - dip.y) <= 1) break;
    await sleep(20);
  }
  const firstBounds = window.getBounds();
  const centred =
    Math.abs(firstBounds.x + firstBounds.width / 2 - dip.x) <= 1 &&
    Math.abs(firstBounds.y + firstBounds.height / 2 - dip.y) <= 1;
  // Progress: the boxes taken, and how often the gap to the target grew instead of shrinking.
  const gaps = crossing.map((p) => Math.hypot(p.x - dip.x, p.y - dip.y));
  const backedUp = gaps.filter((g, i) => i > 0 && g > gaps[i - 1]! + 3).length;
  const lead = crossing[0];
  const startedAway = !!lead && Math.hypot(lead.x - dip.x, lead.y - dip.y) >= 40;
  const visibleWhileUp = window.isVisible();
  const alwaysOnTop = window.isAlwaysOnTop();
  const focusable = window.isFocusable();

  // The move arrow rides the crossing; once it lands the glyph is the action's own.
  // "Landed" above allows 1px, which the eased crossing reaches a frame or so before its last
  // one — the frame that swaps the glyph. Give the swap a moment rather than racing it.
  const swapUntil = Date.now() + 250;
  let arrival = await readDisplayed(window);
  while (arrival?.glyphs.includes('move') && Date.now() < swapUntil) {
    await sleep(10);
    arrival = await readDisplayed(window);
  }
  const arrivedGlyphs = arrival?.glyphs ?? [];
  const arrivedAccent = (arrival?.accent ?? '').toLowerCase();

  // It has to disappear on its own: nobody is going to call hide() after a click.
  await sleep(travelMs + 700);
  const visibleAfterTimeout = window.isVisible();

  // A second click must move the same window, not build another one.
  const again = await marker.show({ ...second, ms: 400, kind: 'type' });
  const secondId = internal.win?.id ?? -1;
  const dipSecond = screen.screenToDipPoint(second);
  // That one travels too — from where the first left it — so wait for it to land before reading.
  const secondUntil = Date.now() + 2500;
  while (Date.now() < secondUntil && !onPoint(internal.win?.getBounds(), dipSecond)) {
    await sleep(20);
  }
  const secondBounds = internal.win?.getBounds();
  const moved =
    !!secondBounds &&
    Math.abs(secondBounds.x + secondBounds.width / 2 - dipSecond.x) <= 1 &&
    Math.abs(secondBounds.y + secondBounds.height / 2 - dipSecond.y) <= 1;

  await sleep(600);
  const hiddenAfterSecond = internal.win ? !internal.win.isVisible() : true;

  /* The glyph is the point of a kind: read back which `.glyph` the page actually displays,
     and in what accent — computed display, so a CSS rule that never matched fails here. */
  const page = (internal.win as unknown as BrowserWindow | null)?.webContents;
  type Seen = { glyphs: string[]; box: number[]; size: number[]; accent: string; expected: string };
  const drawn: Record<string, Seen> = {};
  for (const [kind, accent] of Object.entries(MARKER_ACCENTS)) {
    await marker.show({ ...second, ms: 300, kind: kind as DesktopMarkerKind });
    const read = (await page?.executeJavaScript(
      `(() => { const root = document.getElementById('root');
        const shown = [...document.querySelectorAll('.glyph')]
          .filter((g) => getComputedStyle(g).display !== 'none');
        const first = shown[0];
        const r = first ? first.getBoundingClientRect() : null;
        return {
          glyphs: shown.map((g) => g.getAttribute('data-k')),
          box: r ? [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)] : [],
          size: [innerWidth, innerHeight],
          accent: getComputedStyle(root).getPropertyValue('--accent').trim() }; })()`,
    )) as { glyphs: string[]; box: number[]; size: number[]; accent: string } | undefined;
    drawn[kind] = {
      glyphs: read?.glyphs ?? [],
      box: read?.box ?? [],
      size: read?.size ?? [],
      accent: read?.accent ?? '',
      expected: accent,
    };
  }
  /* The glyph must also paint inside the window: one drawn outside it is a marker nobody sees. */
  const inWindow = (seen: Seen): boolean =>
    seen.box.length === 4 &&
    seen.size.length === 2 &&
    seen.box[0]! >= 0 &&
    seen.box[1]! >= 0 &&
    seen.box[2]! > seen.box[0]! &&
    seen.box[3]! > seen.box[1]! &&
    seen.box[2]! <= seen.size[0]! &&
    seen.box[3]! <= seen.size[1]!;
  const shaped = Object.entries(drawn).every(
    ([kind, seen]) =>
      seen.glyphs.length === 1 &&
      seen.glyphs[0] === kind &&
      seen.accent === seen.expected &&
      inWindow(seen),
  );

  marker.dispose();
  const destroyed = window.isDestroyed();

  const report = {
    display: { id: display.id, scaleFactor: display.scaleFactor, workArea: work },
    // The crossing: it started on the point it was told to, walked, and landed on the target.
    travel: {
      origin,
      target: first,
      budgetMs: travelMs,
      startedAtOrigin,
      startedAway,
      boxes: crossing.length,
      backedUp,
      landed: centred,
      arrivalGlyphs: arrivedGlyphs,
      arrivalAccent: arrivedAccent,
      expectedArrival: 'click',
      expectedAccent: (MARKER_ACCENTS.click || '').toLowerCase(),
    },
    first: { point: first, bounds: firstBounds, centred, visibleWhileUp, alwaysOnTop, focusable },
    reusedWindow: firstId === secondId,
    second: { point: second, bounds: secondBounds ?? null, moved },
    hiddenAfterTimeout: !visibleAfterTimeout,
    hiddenAfterSecond,
    disposed: destroyed,
    glyphs: drawn,
    shaped,
    ok:
      shown.ok &&
      again.ok &&
      // It travelled: it began on the origin, took more than one box to get there, never backed
      // away from the target, and only showed the action's glyph once it had landed.
      startedAtOrigin &&
      startedAway &&
      crossing.length >= 3 &&
      backedUp === 0 &&
      arrivedGlyphs.length === 1 &&
      arrivedGlyphs[0] === 'click' &&
      arrivedAccent === (MARKER_ACCENTS.click || '').toLowerCase() &&
      centred &&
      visibleWhileUp &&
      alwaysOnTop &&
      !focusable &&
      !visibleAfterTimeout &&
      firstId === secondId &&
      moved &&
      hiddenAfterSecond &&
      shaped &&
      destroyed,
  };

  mkdirSync(workspace, { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  app.exit(report.ok ? 0 : 1);
});

const watchdog = setTimeout(() => {
  writeFileSync(reportPath, `${JSON.stringify({ error: 'probe timed out after 40s' }, null, 2)}\n`, 'utf8');
  app.exit(1);
}, 40_000);
watchdog.unref?.();

for (const event of ['uncaughtException', 'unhandledRejection'] as const) {
  process.on(event, (error) => {
    writeFileSync(reportPath, `${JSON.stringify({ error: String(error) }, null, 2)}\n`, 'utf8');
    app.exit(1);
  });
}
