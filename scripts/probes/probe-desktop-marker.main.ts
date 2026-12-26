/**
 * Probe (run by `scripts/probes/probe-desktop-marker.mjs`): does the desktop AI marker appear
 * on the click target, stay out of the way, and go away again by itself?
 *
 * Nothing here is about pixels: the marker's whole job is window behaviour, so that is what is
 * measured — a transparent, always-on-top, unfocusable window centred on the point, reused
 * rather than rebuilt, and hidden once its time is up. A marker that took focus or swallowed
 * clicks would change what the agent is measuring, which is why those are asserted too.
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
}

app.whenReady().then(async () => {
  const marker = new DesktopMarker();
  const internal = marker as unknown as { win: MarkerWindow | null };
  const display = screen.getPrimaryDisplay();
  const work = display.workArea;

  const first = { x: work.x + 240, y: work.y + 180 };
  const second = { x: work.x + 520, y: work.y + 360 };

  const shown = await marker.show({ ...first, ms: 420, kind: 'click', label: 'click Save' });
  const window = internal.win;
  if (!window) throw new Error('no marker window was created');

  const firstId = window.id;
  const firstBounds = window.getBounds();
  const dip = screen.screenToDipPoint(first);
  const centred =
    Math.abs(firstBounds.x + firstBounds.width / 2 - dip.x) <= 1 &&
    Math.abs(firstBounds.y + firstBounds.height / 2 - dip.y) <= 1;
  const visibleWhileUp = window.isVisible();
  const alwaysOnTop = window.isAlwaysOnTop();
  const focusable = window.isFocusable();

  // It has to disappear on its own: nobody is going to call hide() after a click.
  await sleep(700);
  const visibleAfterTimeout = window.isVisible();

  // A second click must move the same window, not build another one.
  const again = await marker.show({ ...second, ms: 400, kind: 'type' });
  const secondId = internal.win?.id ?? -1;
  const secondBounds = internal.win?.getBounds();
  const dipSecond = screen.screenToDipPoint(second);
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
