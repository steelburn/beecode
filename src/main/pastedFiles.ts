/**
 * Saving what the clipboard carries as bytes.
 *
 * A file copied in Explorer still knows where it lives, so pasting it is just an attach of
 * its path. A screenshot — or an image copied out of a browser — arrives as pixels with no
 * path at all, and the renderer has no file system to put them on. Those bytes are written
 * to a scratch folder here and then travel through `importAttachments` like any other
 * attachment, so the composer, the copy into the workspace and the transcript chips all
 * stay on one path.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PastedFile } from '../shared/bridge';

/** Stand-in extensions for the mimes a clipboard actually produces. */
const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
};

/**
 * The renderer is the one that says how big a paste is, so the size is checked here too:
 * nothing that large belongs in a prompt, and it would be copied twice.
 */
export const PASTED_FILE_MAX_BYTES = 32 * 1024 * 1024;

/** The scratch folder pasted bytes land in before they are imported. */
export function pasteFolder(): string {
  return path.join(tmpdir(), 'beecode-paste');
}

/** Only the shape the renderer can actually send; anything else is dropped silently. */
export function coercePastedFiles(value: unknown): PastedFile[] {
  if (!Array.isArray(value)) return [];
  const out: PastedFile[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const { name, mime, base64 } = entry as Partial<PastedFile>;
    if (typeof base64 !== 'string' || !base64) continue;
    out.push({
      name: typeof name === 'string' ? name : '',
      mime: typeof mime === 'string' ? mime : '',
      base64,
    });
  }
  return out;
}

/**
 * The name the file keeps once it reaches the workspace. A screenshot has no name of its
 * own, and a stable one is what makes pasting the same picture twice reuse one copy
 * instead of littering the folder with `pasted-image (2).png`.
 */
function fileNameFor(file: PastedFile): string {
  const leaf = (file.name || '').split(/[\\/]/).pop() ?? '';
  const raw = leaf.replace(/[^\w.\- ()]+/g, '').trim();
  const own = path.extname(raw);
  const stem = (own ? raw.slice(0, -own.length) : raw).trim() || 'pasted-image';
  const extension = (own ? own.slice(1) : EXTENSIONS[file.mime.toLowerCase().trim()]) || 'bin';
  return `${stem}.${extension}`;
}

/** Two pastes in one call may collide by name — the second gets the drop's ` (2)` suffix. */
function uniqueName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) {
    taken.add(name);
    return name;
  }
  const extension = path.extname(name);
  const stem = extension ? name.slice(0, -extension.length) : name;
  for (let n = 2; ; n += 1) {
    const candidate = `${stem} (${n})${extension}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}

/**
 * Write pasted bytes into one fresh scratch folder and answer with their paths, ready for
 * `importAttachments`. The folder is per call so that two pastes of the same picture
 * cannot overwrite each other before they are imported.
 */
export function savePastedFiles(files: PastedFile[], stamp: number = Date.now()): string[] {
  if (!files.length) return [];
  const folder = path.join(pasteFolder(), `paste-${stamp}`);
  mkdirSync(folder, { recursive: true });
  const taken = new Set<string>();
  const paths: string[] = [];
  for (const file of files) {
    const bytes = Buffer.from(file.base64, 'base64');
    if (!bytes.length) continue;
    if (bytes.length > PASTED_FILE_MAX_BYTES) {
      throw new Error('that pasted file is too large to attach');
    }
    const target = path.join(folder, uniqueName(fileNameFor(file), taken));
    writeFileSync(target, bytes);
    paths.push(target);
  }
  return paths;
}
