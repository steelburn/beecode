/**
 * Marked-area feedback for the pages beeCode shows: the internal browser and the live slate
 * stage.
 *
 * The user drags a rectangle over the page, writes what is wrong with it, and the crop plus
 * the comment go to the model as one user message — the same loop as pointing at a screen
 * and saying "this bit". Everything in this module is pure so the geometry and the wording
 * can be tested without Electron.
 */

import type { PromptImage } from './promptImages';

export interface AnnotationPoint {
  x: number;
  y: number;
}

export interface AnnotationRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A drag smaller than this is a click that missed, not a marked area. */
export const ANNOTATION_MIN_SIZE = 8;

/** How many areas one send may carry — past that the numbers stop being readable. */
export const ANNOTATION_MAX_MARKS = 12;

/** One marked area in the draft: the rectangle the user dragged and what they said about it. */
export interface AnnotationMarkDraft {
  rect: AnnotationRect;
  comment: string;
}

/**
 * What the page-side annotator hands back to the main process.
 *
 * Multi-mark by construction: the overlay stays up while the user keeps drawing, so nothing is
 * reported until they send, and the draft then carries every rectangle in drawing order —
 * `marks[0]` is the area badged 1 inside its own crop.
 */
export type AnnotationDraft =
  | { ok: true; marks: AnnotationMarkDraft[]; url: string; title: string }
  /**
   * `cancelled` — the user pressed Esc or hit Cancel; `lost` — the page navigated or the
   * overlay was torn down underneath the drag, so there is nothing to report.
   */
  | { ok: false; reason: 'cancelled' | 'lost' };

/** One mark as the renderer receives it: the crop plus the words that go with it. */
export interface BrowserAnnotation {
  /** The crop. Absent when the page refused to be captured — the comment still stands. */
  image?: PromptImage;
  /** Absolute path of the PNG on disk, for the chip row and the file tools. */
  path?: string;
  comment: string;
  /** Page the mark was made on, so the model knows which window it is looking at. */
  url: string;
  title: string;
  rect: AnnotationRect;
  at: string;
}

/**
 * What a surface reports about a mark: the areas arrived — one event for the whole send, in the
 * order the user drew them — or nothing came back at all. `ended` is also what a host says when
 * a mark was armed and then torn down (Esc, a navigation, the page going away), so the button
 * that armed it drops its state instead of waiting forever.
 *
 * Both surfaces share this: the internal browser reports it to the dock, the live slate stage to
 * its own bar.
 */
export type AnnotationEvent =
  | { kind: 'ready'; annotations: BrowserAnnotation[] }
  | { kind: 'ended' };

/**
 * The rectangle between two drag points, in viewport CSS pixels.
 *
 * Coordinates are clamped to the viewport when it is known, because a drag that ends past
 * the window edge would otherwise produce a crop Electron refuses. Returns `undefined` for
 * a degenerate drag so the caller can treat it as "user clicked, nothing marked".
 */
export function normalizeAnnotationRect(
  start: AnnotationPoint,
  end: AnnotationPoint,
  viewport?: { width: number; height: number },
): AnnotationRect | undefined {
  const left = Math.max(0, Math.min(start.x, end.x));
  const top = Math.max(0, Math.min(start.y, end.y));
  const right = Math.max(0, Math.max(start.x, end.x));
  const bottom = Math.max(0, Math.max(start.y, end.y));
  const maxWidth = viewport?.width ?? Number.POSITIVE_INFINITY;
  const maxHeight = viewport?.height ?? Number.POSITIVE_INFINITY;
  const x = Math.round(left);
  const y = Math.round(top);
  const width = Math.round(Math.min(right, maxWidth) - x);
  const height = Math.round(Math.min(bottom, maxHeight) - y);
  if (width < ANNOTATION_MIN_SIZE || height < ANNOTATION_MIN_SIZE) return undefined;
  return { x, y, width, height };
}

/**
 * The rectangle `capturePage` should take for a mark.
 *
 * A drag is in page CSS pixels; `capturePage` wants device-independent pixels of the view, and
 * those differ by the page zoom factor. Never smaller than one pixel, because Electron refuses
 * an empty crop outright.
 */
export function annotationCropRect(rect: AnnotationRect, zoom: number): AnnotationRect {
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return {
    x: Math.round(rect.x * scale),
    y: Math.round(rect.y * scale),
    width: Math.max(1, Math.round(rect.width * scale)),
    height: Math.max(1, Math.round(rect.height * scale)),
  };
}

/**
 * The prompt a mark turns into. The comment stays verbatim below a one-line header that
 * says *what* the picture is, because the model sees the crop out of context otherwise.
 */
export function annotationPromptText(annotation: {
  comment: string;
  url: string;
  title: string;
  rect: AnnotationRect;
}): string {
  const title = annotation.title.trim();
  const url = annotation.url.trim();
  const size = `${Math.round(annotation.rect.width)}×${Math.round(annotation.rect.height)} px`;
  const where = title ? `“${title}”` : 'the page';
  const head = `Feedback on a marked area (${size}) of ${where}${url ? ` — ${url}` : ''}:`;
  const comment = annotation.comment.trim();
  return comment ? `${head}\n\n${comment}` : head;
}

/**
 * The prompt one send turns into, for a single mark or for several.
 *
 * A lone mark keeps the plain wording. Several become a numbered list whose numbers are the
 * ones drawn inside the crops and the order the crops are attached in, so the model can put
 * "3. the totals row is cut off" next to picture 3 instead of guessing.
 */
export function annotationsPromptText(
  annotations: readonly {
    comment: string;
    url: string;
    title: string;
    rect: AnnotationRect;
  }[],
): string {
  const first = annotations[0];
  if (!first) return '';
  if (annotations.length === 1) return annotationPromptText(first);
  const url = first.url.trim();
  const where = first.title.trim() ? `“${first.title.trim()}”` : 'the page';
  const head =
    `Feedback on ${annotations.length} marked areas of ${where}${url ? ` — ${url}` : ''}.` +
    ' Each numbered crop is attached in the same order as the numbers:';
  const items = annotations.map((annotation, index) => {
    const { rect } = annotation;
    const size =
      `${Math.round(rect.width)}×${Math.round(rect.height)} px at ` +
      `${Math.round(rect.x)},${Math.round(rect.y)}`;
    const comment = annotation.comment.trim();
    return comment ? `${index + 1}. ${size}\n   ${comment}` : `${index + 1}. ${size}`;
  });
  return `${head}\n\n${items.join('\n')}`;
}
