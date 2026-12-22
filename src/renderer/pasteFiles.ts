/**
 * What a paste carries, sorted before anything touches the disk.
 *
 * A file copied in Explorer arrives with its path still on the clipboard, so attaching it is
 * only a matter of naming it. A screenshot — or an image copied out of a browser — arrives
 * as bytes and no path at all, and those have to be written down first. A picture is worth
 * more than the file it becomes: its pixels travel with the prompt, the way a marked area of
 * a page does, so a vision model sees it without spending a tool call on it.
 *
 * Everything here is pure (no DOM, no bridge): the composer wires `pathsForFiles` and the
 * main process to it, and the tests drive it with plain `File` objects.
 */
import type { PastedFile } from '../shared/bridge';
import { PROMPT_IMAGE_MIMES, type PromptImage } from '../shared/promptImages';

/** The two things the clipboard hands over: its file list, and its items. */
export interface ClipboardDataLike {
  files?: ArrayLike<File> | null;
  items?: ArrayLike<{ kind: string; getAsFile(): File | null }> | null;
}

/** A picture pasted into the composer, kept the way a mark is: pixels plus the file. */
export interface PastedImage {
  /** Name on the chip — the file it was saved as. */
  name: string;
  /** Where the copy lives, handed to the agent beside the pixels. */
  path: string;
  /** The pixels themselves, so a vision model sees it without a tool call. */
  image: PromptImage;
}

/** The clipboard's files, whichever of its two lists carries them; text carries neither. */
export function clipboardFiles(data: ClipboardDataLike | null | undefined): File[] {
  if (!data) return [];
  const items = Array.from(data.items ?? [])
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
  return items.length ? items : Array.from(data.files ?? []);
}

/** Clipboard bytes → base64, the shape the bridge carries; chunked because a shot is big. */
export function base64Of(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(binary);
}

/** A picture the model can see, or undefined when the mime is not one it takes. */
function pictureOf(mime: string, base64: string): PromptImage | undefined {
  const wire = mime.toLowerCase().trim();
  return (PROMPT_IMAGE_MIMES as readonly string[]).includes(wire) ? { mime: wire, data: base64 } : undefined;
}

/** What a paste turned into: paths to attach, and the bytes that need writing down first. */
export interface PastedSplit {
  /** Files that kept their path — nothing to write, they can be attached as they stand. */
  paths: string[];
  /** Bytes with no path, in clipboard order — what `savePastedFiles` has to write. */
  bytes: PastedFile[];
  /** Parallel to `bytes`: the pixels, when those bytes are a picture. */
  pictures: (PromptImage | undefined)[];
}

/**
 * Sort the clipboard's files into the ones with a path and the ones that are only bytes.
 * `pathsForFiles` is the preload's `webUtils.getPathForFile` helper: it answers for files the
 * file system knows and says nothing about an in-memory screenshot.
 */
export async function splitPastedFiles(
  files: File[],
  pathsForFiles: (files: File[]) => string[],
): Promise<PastedSplit> {
  const split: PastedSplit = { paths: [], bytes: [], pictures: [] };
  for (const file of files) {
    const known = pathsForFiles([file])[0];
    if (known) {
      split.paths.push(known);
      continue;
    }
    const base64 = base64Of(await file.arrayBuffer());
    if (!base64) continue;
    split.bytes.push({ name: file.name, mime: file.type, base64 });
    split.pictures.push(pictureOf(file.type, base64));
  }
  return split;
}

/** The pixels of each written picture, keyed by the scratch path they were written to. */
export function pastedPictures(
  written: string[],
  pictures: (PromptImage | undefined)[],
): Map<string, PromptImage> {
  const map = new Map<string, PromptImage>();
  written.forEach((path, index) => {
    const image = pictures[index];
    if (image) map.set(path, image);
  });
  return map;
}

/** The imported attachments, split into the pictures and the files that are only files. */
export interface AttachedSplit {
  pastes: PastedImage[];
  plain: string[];
}

/**
 * Which of the imported attachments are pasted pictures. `sources` is what the import was
 * asked for, `attached` what it answered with, in the same order; a picture is recognised by
 * where it started. When the two disagree — the import dropped something — nothing is called
 * a picture, so a file never ends up with somebody else's pixels.
 */
export function partitionAttached(
  sources: string[],
  attached: string[],
  pictures: Map<string, PromptImage>,
  label: (path: string) => string,
): AttachedSplit {
  const split: AttachedSplit = { pastes: [], plain: [] };
  const aligned = attached.length === sources.length;
  attached.forEach((path, index) => {
    const image = aligned ? pictures.get(sources[index] ?? '') : undefined;
    if (image) split.pastes.push({ name: label(path), path, image });
    else split.plain.push(path);
  });
  return split;
}
