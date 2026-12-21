/**
 * Where a prompt attachment sits relative to the roots the agent may read.
 *
 * The file policy lets a file tool read inside the workspace, the session working
 * directory and the knowledge folders — and nothing else. A file attached from a
 * download folder is therefore a guaranteed refusal, which the user would see as an
 * error card before the model has had a chance to copy it in. These helpers answer the
 * one question the composer has to ask before it sends: *is this path readable as it
 * stands, or does it have to come into the workspace first?*
 *
 * Pure string work on purpose — no `node:path`, no file system: the renderer needs the
 * same answers, and the main process does the copying.
 */

/** Windows-shaped paths (`C:\x`, `\\server\share`) compare without case; POSIX ones do not. */
function isWindowsShaped(path: string): boolean {
  return /^[A-Za-z]:/.test(path) || path.includes('\\');
}

/** A path folded for comparison: `/` separators, Windows case dropped. */
function comparable(path: string): string {
  const slashed = path.replace(/\\/g, '/');
  return isWindowsShaped(path) ? slashed.toLowerCase() : slashed;
}

/** Absolute as far as the string can tell (a drive, a UNC share or a leading slash). */
export function isAbsolutePath(path: string): boolean {
  const trimmed = path.trim();
  return /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\\\');
}

/**
 * True when `target` is `root` itself or sits somewhere below it.
 *
 * Both sides are folded so `C:/work/demo/a.txt` is inside `c:\work\demo`, which is what
 * the user means and what the policy's `path.resolve` comparison decides too.
 */
export function isPathInside(root: string, target: string): boolean {
  const r = comparable(root.trim()).replace(/\/+$/, '');
  if (!r) return false;
  const t = comparable(target.trim()).replace(/\/+$/, '');
  return t === r || t.startsWith(`${r}/`);
}

/**
 * Split attach candidates into the ones the agent can read as they are and the ones
 * that have to be brought inside a root first. Order is preserved on both sides, and a
 * path that is not absolute at all is treated as readable — there is nothing to copy
 * from a string the file system cannot resolve on its own.
 */
export function splitReadable(
  paths: string[],
  roots: string[],
): { readable: string[]; outside: string[] } {
  const usable = roots.map((root) => root.trim()).filter((root) => root.length > 0);
  const readable: string[] = [];
  const outside: string[] = [];
  for (const path of paths) {
    if (!isAbsolutePath(path) || usable.some((root) => isPathInside(root, path))) readable.push(path);
    else outside.push(path);
  }
  return { readable, outside };
}

/**
 * Absolute path of a file reported as `relative` under `root` — the shape
 * `CopyIntoWorkspaceResult.copied[].to` comes back in. The separator comes from the
 * relative half, so a Windows copy stays a Windows path.
 */
export function absoluteInRoot(root: string, relative: string): string {
  const base = root.trim().replace(/[\\/]+$/, '');
  const inner = relative.trim().replace(/^[\\/]+/, '');
  if (!inner) return base;
  const sep = inner.includes('\\') || isWindowsShaped(base) ? '\\' : '/';
  return `${base}${sep}${sep === '\\' ? inner.replace(/\//g, '\\') : inner.replace(/\\/g, '/')}`;
}

/** The last path segment: what a chip and a hint call the file. */
export function attachmentLabel(path: string): string {
  const parts = path.split(/[\\/]/).filter((part) => part.length > 0);
  return parts.length ? (parts[parts.length - 1] as string) : path;
}
