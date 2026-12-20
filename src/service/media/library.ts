import { Dirent } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { MediaLibraryEntry, MediaLibraryKind, MediaLibraryState } from '../../shared/protocol';
import { paths } from '../../shared/tools';

/**
 * The media library: everything the app has produced or collected, in one list.
 *
 * Three sources, scanned in this order and de-duplicated by absolute path:
 *
 *   1. `<home>/media`            — where the media tools write by default.
 *   2. `media.outputDir`         — a folder the user configured instead.
 *   3. the open workspace(s)     — media files the project itself carries, found by a
 *                                  bounded walk so a `node_modules` cannot stall the list.
 *
 * The list is metadata only: the renderer plays an entry through the same `app://beecode/file`
 * route the document viewers use, so no bytes cross the JSON-RPC channel.
 */

/** Hard cap on entries returned, and on directories visited while walking. */
const MAX_ENTRIES = 500;
const MAX_DIRS = 400;
/** How deep the workspace walk goes before it stops. */
const MAX_DEPTH = 4;

const KIND_BY_EXTENSION: Record<string, MediaLibraryKind> = {
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.gif': 'image',
  '.webp': 'image',
  '.bmp': 'image',
  '.svg': 'image',
  '.mp3': 'audio',
  '.wav': 'audio',
  '.ogg': 'audio',
  '.oga': 'audio',
  '.m4a': 'audio',
  '.aac': 'audio',
  '.flac': 'audio',
  '.opus': 'audio',
  '.mp4': 'video',
  '.m4v': 'video',
  '.webm': 'video',
  '.mov': 'video',
  '.mkv': 'video',
  '.avi': 'video',
};

/** The kind of a media file, or undefined for anything that is not media. */
export function mediaKind(name: string): MediaLibraryKind | undefined {
  return KIND_BY_EXTENSION[extname(name).toLowerCase()];
}

/** Folders the workspace walk never descends into. */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'out',
  'build',
  'release',
  '.next',
  '.venv',
  '__pycache__',
]);

export interface LibraryOptions {
  /** `media.outputDir` from the config; resolved against the first workspace root. */
  outputDir?: string;
  /** The open workspace roots. */
  roots: string[];
}

/** Every folder the library scans, most specific first. */
export function libraryRoots(options: LibraryOptions): string[] {
  const roots: string[] = [paths().media];
  const configured = options.outputDir?.trim();
  if (configured) {
    const base = options.roots[0] ?? process.cwd();
    roots.push(isAbsolute(configured) ? resolve(configured) : resolve(base, configured));
  }
  for (const root of options.roots) roots.push(resolve(root));
  return [...new Set(roots)];
}

async function readDir(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * List the library.
 *
 * The media folders are read flat (they are generation output, not projects); a workspace
 * root is walked to `MAX_DEPTH`, skipping build and dependency folders, and only files with
 * a media extension are kept. Bounded in both directions — entries and visited directories —
 * so a huge tree costs a bounded amount of time.
 */
export async function listLibrary(options: LibraryOptions): Promise<MediaLibraryState> {
  const seen = new Set<string>();
  const entries: MediaLibraryEntry[] = [];
  let truncated = false;

  const add = async (file: string): Promise<void> => {
    const absolute = resolve(file);
    if (seen.has(absolute)) return;
    const kind = mediaKind(absolute);
    if (!kind) return;
    if (entries.length >= MAX_ENTRIES) {
      truncated = true;
      return;
    }
    let info;
    try {
      info = await stat(absolute);
    } catch {
      return;
    }
    if (!info.isFile()) return;
    seen.add(absolute);
    entries.push({
      path: absolute,
      name: absolute.slice(absolute.lastIndexOf(sep) + 1),
      kind,
      bytes: info.size,
      modified: info.mtime.toISOString(),
    });
  };

  const roots = libraryRoots(options);
  const mediaFolders = new Set(roots.slice(0, options.outputDir?.trim() ? 2 : 1));
  let visited = 0;

  for (const root of roots) {
    if (mediaFolders.has(root)) {
      for (const entry of await readDir(root)) {
        if (entry.isFile()) await add(join(root, entry.name));
      }
      continue;
    }
    await walk(root, 0);
  }

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH || entries.length >= MAX_ENTRIES) {
      if (entries.length >= MAX_ENTRIES) truncated = true;
      return;
    }
    for (const entry of await readDir(dir)) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        visited += 1;
        if (visited > MAX_DIRS) {
          truncated = true;
          return;
        }
        await walk(join(dir, entry.name), depth + 1);
        continue;
      }
      if (entry.isFile()) await add(join(dir, entry.name));
    }
  }

  entries.sort((a, b) => b.modified.localeCompare(a.modified));
  return { entries, truncated, roots };
}

/** True when `target` is inside one of the folders the library owns. */
export function inLibrary(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return Boolean(rel) && !rel.startsWith('..') && !rel.includes(`..${sep}`);
}

/**
 * Delete one entry.
 *
 * Only a file the library would have listed can be removed: it must sit inside one of the
 * scanned folders *and* carry a media extension. That keeps `media.remove` from becoming a
 * general delete-by-path call over the renderer boundary.
 */
export async function removeFromLibrary(
  options: LibraryOptions,
  target: string,
): Promise<{ removed: boolean; reason?: string }> {
  const absolute = resolve(target);
  if (!mediaKind(absolute)) return { removed: false, reason: 'not a media file' };
  const roots = libraryRoots(options);
  if (!roots.some((root) => inLibrary(root, absolute))) {
    return { removed: false, reason: 'not inside the media library' };
  }
  try {
    await rm(absolute, { force: false });
    return { removed: true };
  } catch (error) {
    return { removed: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
