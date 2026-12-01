/**
 * The main-side half of the native-page rule.
 *
 * A `WebContentsView` is not DOM: it is painted above the renderer, at a rectangle only the
 * main process can set. That leaves main with two questions per frame — where the page goes,
 * and whether something is painted over it — and the renderer answers both in one report: a
 * real rectangle means "place it here", a degenerate one means "something covers me, come
 * off the window". `renderer/nativeStage.ts` owns the deciding half (per-frame sampling and
 * the centre hit-test); this module owns the applying half.
 *
 * It is the ONE place that turns a report into attachment. Every host that constructs a
 * `WebContentsView` — the browser dock, the slate live page, and any host added later — must
 * route through `stageRect`/`stageCovered` and `attachStage`/`detachStage`; the guard in
 * `nativeStage.test.ts` fails when a construction site does not import this module. Without
 * that check the rule gets re-implemented per surface, which is how the dock and the slate
 * pane drifted apart in the first place.
 */
import type { BaseWindow, WebContentsView } from 'electron';

export interface StageRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * At or below this size a rectangle is a cover signal, never a 1px page: no real pane is that
 * small, and clamping it up to 1x1 would paint a sliver over the overlay it is hiding under.
 */
export const STAGE_COVERED_MAX = 1;

/** Clamp a reported rectangle to whole, non-negative pixels. Zeros are preserved. */
export function stageRect(bounds: StageRect): StageRect {
  const pixel = (value: number): number => {
    const n = Number.isFinite(value) ? Math.floor(value) : 0;
    return n < 0 ? 0 : n;
  };
  return {
    x: pixel(bounds.x),
    y: pixel(bounds.y),
    width: pixel(bounds.width),
    height: pixel(bounds.height),
  };
}

/** True when the renderer is reporting that something covers the page. */
export function stageCovered(bounds: StageRect): boolean {
  const rect = stageRect(bounds);
  return rect.width <= STAGE_COVERED_MAX || rect.height <= STAGE_COVERED_MAX;
}

/** Put `view` above the renderer, once. Returns whether the view is attached afterwards. */
export function attachStage(win: BaseWindow, view: WebContentsView): boolean {
  if (win.isDestroyed()) return false;
  if (!win.contentView.children.includes(view)) win.contentView.addChildView(view);
  return true;
}

/** Take `view` off the window, once. Returns whether the view is attached afterwards. */
export function detachStage(win: BaseWindow, view: WebContentsView): boolean {
  if (win.isDestroyed()) return false;
  if (!win.contentView.children.includes(view)) return false;
  try {
    win.contentView.removeChildView(view);
  } catch {
    // The window went away first; there is nothing left to detach from.
  }
  return false;
}
