/**
 * Keeping a native page on the DOM box that reserved it.
 *
 * The internal browser and the slate live previews are `WebContentsView`s: the compositor
 * paints them above the renderer, so they do not scroll, clip, reflow or stack with the
 * document. What they cover is decided entirely by the rectangle the renderer reports — which
 * makes two situations invisible to a `ResizeObserver`:
 *
 *   - a *move* with the size unchanged: a panel opening above the box (the goal panel, the
 *     approval or question slot) slides it down without resizing it;
 *   - an overlay (the Settings dialog, any `.modal-backdrop`) painted over the box, which the
 *     native page would otherwise cover, because it sits above every element in this document.
 *
 * So the box is sampled once a frame while the page is on screen: the rectangle is reported
 * when it changes, and a zero rectangle is reported while something else covers its centre —
 * that zero is what makes the host detach the view. Only the centre point is sampled, on
 * purpose: a corner chip (the download note, a status dot) must not count as a cover.
 */

/** A rectangle in window coordinates — what a host needs to place a view. */
export interface StageBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Just enough of a `DOMRect` to place a view, so tests can pass plain objects. */
export interface StageBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface StageOptions {
  /** The box the page must cover; sampled again every frame. */
  rect: () => StageBox | null | undefined;
  /** What the page belongs to; anything else over the centre of the box covers it. */
  own: () => Element | null;
  /** Hand the rectangle to main. A zero rectangle means "take the page off the window". */
  report: (bounds: StageBounds) => void;
  /** A permanent reason to stand down: the pane left the document, the tab is gone. */
  hidden?: () => boolean;
}

export interface StageWatcher {
  /** Sample on the next frame rather than waiting for a change, and (re)start sampling. */
  start(): void;
  /** Stop sampling: the page is off screen and has no rectangle to keep. */
  stop(): void;
}

/**
 * Round a box for the host — or zero it, because the page has nothing to cover: it is empty,
 * or an overlay stands in front of it. Zero is the signal a host reads as "detach the view".
 */
export function stageBoundsOf(rect: StageBox | null | undefined, covered = false): StageBounds {
  if (!rect || covered || !(rect.width >= 1) || !(rect.height >= 1)) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  return {
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

/** Is something other than `own` painted over the centre of the box? */
export function stageCovered(rect: StageBox | null | undefined, own: Element | null): boolean {
  if (!rect || !own || !(rect.width >= 1) || !(rect.height >= 1)) return false;
  const hit = document.elementFromPoint(
    Math.round(rect.left + rect.width / 2),
    Math.round(rect.top + rect.height / 2),
  );
  // A hit inside `own` is the stage's own chrome; `null` means the point is off the window.
  return !!hit && hit !== own && !own.contains(hit);
}

/**
 * Is the box a native page is reported for actually on screen? A pane that is no longer in
 * the document, or one put away with `hidden`, still answers `getBoundingClientRect()` —
 * with an empty rectangle — so a watcher that keeps sampling it reports "covered" forever,
 * for a page nobody asked to see.
 */
export function stageOnScreen(element: HTMLElement | null): boolean {
  return element !== null && element.isConnected && !element.hidden;
}

/** Watch one native page's box for moves and covers until `stop()`. */
/** A page narrower than this has nothing left to show: it stands down instead of shrinking. */
const MIN_FREE_W = 200;

/** Same rule for the height a popup leaves behind. */
const MIN_FREE_H = 120;

/** A collapsed column's edge handle is ~18px wide; allow a couple of pixels of rounding. */
export const CHROME_STRIP_MAX = 24;

/**
 * Marks an open popup so the native page under it steps aside.
 *
 * A menu is DOM, a page is a `WebContentsView`: the compositor paints the page above the whole
 * renderer, so a menu that reaches into one is drawn behind it and no `z-index` lifts it. The
 * page can only move, which is what `popupFreeBox` does for a box carrying this attribute.
 */
export const STAGE_STRIP_ATTRIBUTE = 'data-stage-strip';

/**
 * The collapsed-column handles that are on screen right now, in window coordinates.
 *
 * A collapsed rail or side panel leaves a handle on the window edge — the way back for a column
 * that just travelled several hundred pixels away. It is renderer chrome, and a native page is
 * painted *above* the renderer, so a page that spans the whole workspace swallows it: the handle
 * shows through only where the page happens not to reach, and a click on it drives the page
 * instead of bringing the panel out. The strip belongs to the renderer, so the page keeps out.
 */
export function chromeStrips(doc: Document = document): StageBox[] {
  const strips: StageBox[] = [];
  // A stubbed document in the tests has no query of its own: no handles, no strip.
  const handles = doc?.querySelectorAll?.<HTMLElement>('.col-reveal, .panel-rail');
  for (const el of Array.from(handles ?? [])) {
    if (el.hasAttribute('hidden') || el.getClientRects().length === 0) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    strips.push({ left: rect.left, top: rect.top, width: rect.width, height: rect.height });
  }
  return strips;
}

/**
 * `rect` inset past any edge handle it would otherwise be painted over.
 *
 * A handle sits on the window edge, so only the two horizontal edges matter: a strip that covers
 * the left (or right) edge of `rect` takes its width off that side. If the strip is all the
 * room there is, the page stands down (`null`) rather than keeping a sliver nobody can click.
 */
export function chromeFreeBox(
  rect: StageBox | null | undefined,
  strips: readonly StageBox[],
): StageBox | null {
  if (!rect) return null;
  let left = rect.left;
  let right = rect.left + rect.width;
  for (const strip of strips) {
    const stripRight = strip.left + strip.width;
    if (stripRight <= left || strip.left >= right) continue;
    if (strip.left <= left + 1) left = Math.min(stripRight, right);
    else if (stripRight >= right - 1) right = Math.max(strip.left, left);
  }
  if (right - left < 1) return null;
  return { left, top: rect.top, width: right - left, height: rect.height };
}

/** A floating side sheet in window coordinates — the strip of workspace a native page must give up. */
export interface SheetBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * The bands open popups claim right now, in window coordinates.
 *
 * Only an element that opts in with `data-stage-strip` is read. The rest of the floating
 * chrome — a toast, a download chip, the update badge — is small and anchored to a corner, and
 * a page that stepped aside for one of those would flicker on every notification.
 */
export function popupStrips(doc: Document = document): StageBox[] {
  const strips: StageBox[] = [];
  // A stubbed document in the tests has no query of its own: no popups, no strip.
  const popups = doc?.querySelectorAll?.<HTMLElement>(`[${STAGE_STRIP_ATTRIBUTE}]`);
  for (const el of Array.from(popups ?? [])) {
    if (el.hasAttribute('hidden') || el.getClientRects().length === 0) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    strips.push({ left: rect.left, top: rect.top, width: rect.width, height: rect.height });
  }
  return strips;
}

/**
 * `rect` less the bands open popups cover.
 *
 * A popup hangs off an edge of the window — the topbar, the composer — so its band comes off
 * vertically and the page keeps the taller remainder, the same rule the floating side sheet
 * follows sideways. Only when neither side above or below survives the minimum does the page
 * give up width instead; a popup that leaves no usable side stands the page down (`null`).
 *
 * Every band is weighed against all of them, because giving up the side that leaves more page
 * can hand it straight to the next one: an open menu plus the floating side sheet once shaved
 * the page from both ends and left nothing, where the free column between them was still wide.
 */
export function popupFreeBox(
  rect: StageBox | null | undefined,
  strips: readonly StageBox[],
): StageBox | null {
  if (!rect) return null;
  let box: StageBox = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  for (const strip of strips) {
    const next = clearOf(box, strip, strips);
    if (next === undefined) continue;
    if (next === null) return null;
    box = next;
  }
  return box;
}

/** Do two boxes share any area? */
function overlaps(a: StageBox, b: StageBox): boolean {
  return (
    b.left < a.left + a.width - 1 &&
    a.left < b.left + b.width - 1 &&
    b.top < a.top + a.height - 1 &&
    a.top < b.top + b.height - 1
  );
}

/**
 * `box` with the band `strip` covers taken off it: `undefined` when the two do not meet at
 * all, `null` when no side of it would clear the minimums — nothing left to paint.
 *
 * The side that keeps nothing of `strips` wins over the larger one, which wins over giving up
 * width instead of height.
 */
function clearOf(
  box: StageBox,
  strip: StageBox,
  strips: readonly StageBox[],
): StageBox | undefined | null {
  const left = box.left;
  const right = box.left + box.width;
  const top = box.top;
  const bottom = box.top + box.height;
  const stripRight = strip.left + strip.width;
  const stripBottom = strip.top + strip.height;
  if (!overlaps(box, strip)) return undefined;
  const others = strips.filter((other) => other !== strip);
  const above = { left, top, width: box.width, height: Math.max(0, strip.top - top) };
  const below = {
    left,
    top: Math.min(bottom, stripBottom),
    width: box.width,
    height: Math.max(0, bottom - stripBottom),
  };
  const leftOf = { left, top, width: Math.max(0, strip.left - left), height: box.height };
  const rightOf = {
    left: Math.min(right, stripRight),
    top,
    width: Math.max(0, right - stripRight),
    height: box.height,
  };
  const candidates = [
    { box: above, vertical: true },
    { box: below, vertical: true },
    { box: leftOf, vertical: false },
    { box: rightOf, vertical: false },
  ].filter((candidate) => candidate.box.width >= MIN_FREE_W && candidate.box.height >= MIN_FREE_H);
  const score = (candidate: (typeof candidates)[number]): number[] => [
    others.some((other) => overlaps(candidate.box, other)) ? 0 : 1,
    candidate.vertical ? 1 : 0,
    candidate.box.width * candidate.box.height,
  ];
  candidates.sort((a, b) => {
    const [ax, ay, az] = score(a);
    const [bx, by, bz] = score(b);
    return bx - ax || by - ay || bz - az;
  });
  return candidates[0]?.box ?? null;
}

/**
 * The part of `rect` that a floating side sheet leaves free.
 *
 * The right panel, unpinned, is not part of the grid: it slides *over* the workspace. A
 * `WebContentsView` is painted above the renderer, so a page under the sheet is painted on top
 * of the sheet — it slides out and nothing of it can be seen or clicked, and no `z-index` can
 * lift it. The only cure is to give the sheet's strip up from the page side, which is what this
 * does: keep the wider side, and stand the page down when almost nothing of it would be left.
 */
export function stageFreeBox(
  rect: StageBox | null | undefined,
  sheet: SheetBox | null,
): StageBox | null {
  if (!rect || !sheet) return rect ?? null;
  const right = rect.left + rect.width;
  const sheetRight = sheet.left + sheet.width;
  if (sheetRight <= rect.left || sheet.left >= right) return rect;
  const overlapY =
    Math.min(rect.top + rect.height, sheet.top + sheet.height) - Math.max(rect.top, sheet.top);
  if (!(overlapY > 0)) return rect;
  const keepLeft = sheet.left - rect.left;
  const keepRight = right - sheetRight;
  if (Math.max(keepLeft, keepRight) < MIN_FREE_W) return null;
  return keepLeft >= keepRight
    ? { left: rect.left, top: rect.top, width: keepLeft, height: rect.height }
    : { left: sheetRight, top: rect.top, width: keepRight, height: rect.height };
}

/**
 * The unpinned side sheet's resting box, or `null` while it is in the grid, hidden or tucked
 * away. A sheet caught mid-slide counts as out, at the place it will come to rest: the page
 * then gives the strip up once, instead of reflowing on every frame of the animation.
 */
export function floatingSheet(doc: Document = document): SheetBox | null {
  if (!doc.querySelector('.app.panel-float')) return null;
  const panel = doc.getElementById('panel');
  if (!panel) return null;
  const style = getComputedStyle(panel);
  if (style.display === 'none' || style.visibility === 'hidden') return null;
  const rect = panel.getBoundingClientRect();
  if (!(rect.width >= 1) || !(rect.height >= 1)) return null;
  const view = doc.defaultView ?? window;
  return restingSheetBox(rect, rect.left - translateX(style.transform), view.innerWidth);
}

/**
 * Where a sliding sheet stands, or `null` when it stands over nothing.
 *
 * Two positions decide this, and they are not the same number. `rendered` is where the panel
 * is drawn *now*: a tucked sheet is translated past the window edge, so it covers nothing
 * here even though the place it would come to rest is still on screen. The resting `left`
 * only says where the strip it takes will be. Testing the resting left for both - which
 * this did - reported a sheet nobody can see, so the page kept giving up a strip of itself
 * to a tucked panel, and the strip stayed reserved for as long as the panel was unpinned.
 */
export function restingSheetBox(
  rendered: StageBox,
  restingLeft: number,
  innerWidth: number,
): SheetBox | null {
  if (rendered.left >= innerWidth || rendered.left + rendered.width <= 0) return null;
  return {
    left: restingLeft,
    top: rendered.top,
    width: rendered.width,
    height: rendered.height,
  };
}

/** Horizontal offset of a `transform`, so a sliding sheet can be read where it comes to rest. */
function translateX(transform: string): number {
  if (!transform || transform === 'none') return 0;
  try {
    return new DOMMatrixReadOnly(transform).m41;
  } catch {
    return 0;
  }
}

/**
 * The reserved boxes of the native pages on screen.
 *
 * A page is composited above the document, so a panel that reaches into one is *covered*, not
 * clipped. A popup that does not step the page aside (see `STAGE_STRIP_ATTRIBUTE`) has to stay
 * inside the band that is left, and this is what tells it where that band ends.
 */
const liveStages = new Set<() => StageBox | null>();

/**
 * Lend a native page's box to the popups that have to stay clear of it, for a page that keeps
 * its own sampling loop (the internal browser) instead of a `watchStage` watcher.
 *
 * Returns the call that takes it back: a destroyed dock must not keep lending a rectangle.
 */
export function registerStage(read: () => StageBox | null): () => void {
  liveStages.add(read);
  return () => {
    liveStages.delete(read);
  };
}

/** Every native page currently on screen, as the box it covers. */
export function stageRects(): StageBox[] {
  const out: StageBox[] = [];
  for (const read of liveStages) {
    const box = read();
    if (box && box.width >= 1 && box.height >= 1) out.push(box);
  }
  return out;
}

/**
 * The vertical room a popup has below and above its trigger.
 *
 * With no page in the way the band runs to the edge of the viewport. A page is painted above the
 * document, so the band stops at the first page in the way instead: a panel that reaches into one
 * is covered, never clipped, and a scrollbar over the hidden part is a lie. The horizontal span of
 * the panel is not considered — the pages a popup collides with (the browser dock, a slate live
 * tile, the document preview) all sit below the chrome a popup hangs from.
 */
export function stageBand(
  anchor: { top: number; bottom: number },
  viewportHeight: number,
  gap: number,
  inset: number,
): { down: number; up: number } {
  let below = viewportHeight - inset;
  let above = inset;
  for (const box of stageRects()) {
    const top = box.top;
    const bottom = box.top + box.height;
    if (top >= anchor.bottom + gap - 1 && top < below) below = top;
    if (bottom <= anchor.top - gap + 1 && bottom > above) above = bottom;
  }
  return { down: below - anchor.bottom - gap, up: anchor.top - gap - above };
}

export function watchStage(opts: StageOptions): StageWatcher {
  /** What this page covers right now: nothing while it is hidden or unmounted. */
  const own = (): StageBox | null => (opts.hidden?.() === true ? null : (opts.rect() ?? null));
  let frame = 0;
  /** The last rectangle handed to main, keyed so a frame that changes nothing costs nothing. */
  let sent = '';
  const sample = (): void => {
    frame = 0;
    if (opts.hidden?.() === true) return;
    frame = requestAnimationFrame(sample);
    // A floating side sheet and an open popup are painted above this page, not under it, so
    // the page keeps only the strips they leave free — or stands down altogether.
    const rect = popupFreeBox(
      stageFreeBox(chromeFreeBox(opts.rect(), chromeStrips()), floatingSheet()),
      popupStrips(),
    );
    const next = stageBoundsOf(rect, stageCovered(rect, opts.own()));
    const key = `${next.x},${next.y},${next.width},${next.height}`;
    if (key === sent) return;
    sent = key;
    opts.report(next);
  };
  return {
    start(): void {
      liveStages.add(own);
      // Forget the last report: after a render the body has just moved under a page that does
      // not reflow with the document, and the host has to hear about it even if the numbers
      // round to the same key as before.
      sent = '';
      if (!frame) frame = requestAnimationFrame(sample);
    },
    stop(): void {
      liveStages.delete(own);
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    },
  };
}
