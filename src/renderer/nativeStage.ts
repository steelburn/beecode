/**
 * Keeping a native page on the DOM box that reserved it.
 *
 * The internal browser and the slate live previews are `WebContentsView`s: the compositor
 * paints them above the renderer, so they do not scroll, clip, reflow or stack with the
 * document. What they cover is decided entirely by the rectangle the renderer reports — which
 * makes two situations invisible to a `ResizeObserver`:
 *
 *   - a *move* with the size unchanged: a panel opening above the box (the goal panel, the
 *     approval or question slot, the terminal drawer) slides it down without resizing it;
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

/** Watch one native page's box for moves and covers until `stop()`. */
export function watchStage(opts: StageOptions): StageWatcher {
  let frame = 0;
  /** The last rectangle handed to main, keyed so a frame that changes nothing costs nothing. */
  let sent = '';
  const sample = (): void => {
    frame = 0;
    if (opts.hidden?.() === true) return;
    frame = requestAnimationFrame(sample);
    const rect = opts.rect();
    const next = stageBoundsOf(rect, stageCovered(rect, opts.own()));
    const key = `${next.x},${next.y},${next.width},${next.height}`;
    if (key === sent) return;
    sent = key;
    opts.report(next);
  };
  return {
    start(): void {
      // Forget the last report: after a render the body has just moved under a page that does
      // not reflow with the document, and the host has to hear about it even if the numbers
      // round to the same key as before.
      sent = '';
      if (!frame) frame = requestAnimationFrame(sample);
    },
    stop(): void {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    },
  };
}
