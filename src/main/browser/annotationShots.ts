/**
 * Turning finished marks into what the model receives.
 *
 * Two surfaces render a real page in beeCode — the internal browser and the live slate stage —
 * and both turn a mark the same way: `capturePage` for every marked rectangle, a PNG kept on
 * disk for the chip row, and the comment carried verbatim. A failed crop keeps the words, so a
 * text-only mark still says what is wrong.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { WebContents } from 'electron';
import { app } from 'electron';

import {
  ANNOTATION_MAX_MARKS,
  annotationCropRect,
  type AnnotationDraft,
  type BrowserAnnotation,
} from '../../shared/browserAnnotation';
import type { PromptImage } from '../../shared/promptImages';

type Log = (level: 'info' | 'warn' | 'error', message: string) => void;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Keep the crop on disk so the chip row and the file tools can point at one real file. */
export function storeAnnotationShot(png: Buffer, origin: string, log?: Log): string | undefined {
  try {
    const dir = join(app.getPath('temp'), 'beecode-annotations');
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const suffix = Math.random().toString(36).slice(2, 6);
    const file = join(dir, `annotation-${stamp}-${suffix}.png`);
    writeFileSync(file, png);
    return file;
  } catch (error) {
    log?.('warn', `[${origin}] could not store the annotation crop: ${messageOf(error)}`);
    return undefined;
  }
}

export interface CropMarksOptions {
  /** The page zoom: a CSS-pixel drag is not the view's own pixels when the page is zoomed. */
  zoom: number;
  /** Which host is cropping, for the log lines: `browser` or `slate`. */
  origin: string;
  log?: Log;
}

/**
 * Crop every mark of a finished draft, in the order the user drew them, so the numbering in the
 * prompt matches the badges inside the pictures.
 *
 * The overlay is still painted when the caller runs this — without its dimming, so the crop is
 * the page itself, but with the number badges. A failed crop is logged and skipped: the mark
 * still travels with its comment.
 */
export async function cropMarks(
  contents: WebContents,
  draft: Extract<AnnotationDraft, { ok: true }>,
  options: CropMarksOptions,
): Promise<BrowserAnnotation[]> {
  const at = new Date().toISOString();
  const annotations: BrowserAnnotation[] = [];
  for (const mark of draft.marks.slice(0, ANNOTATION_MAX_MARKS)) {
    let image: PromptImage | undefined;
    let stored: string | undefined;
    try {
      const shot = await contents.capturePage(annotationCropRect(mark.rect, options.zoom));
      const png = shot.toPNG();
      if (!png.length) throw new Error('the page produced an empty crop');
      image = { mime: 'image/png', data: png.toString('base64') };
      stored = storeAnnotationShot(png, options.origin, options.log);
    } catch (error) {
      options.log?.('warn', `[${options.origin}] annotation crop failed: ${messageOf(error)}`);
    }
    annotations.push({
      image,
      path: stored,
      comment: mark.comment,
      url: draft.url,
      title: draft.title,
      rect: mark.rect,
      at,
    });
    options.log?.(
      'info',
      `[${options.origin}] marked ${mark.rect.width}x${mark.rect.height} on ${draft.url}`,
    );
  }
  return annotations;
}
