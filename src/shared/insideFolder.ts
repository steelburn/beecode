import { resolve, sep } from 'node:path';

/** Windows paths compare case-insensitively; POSIX ones do not. */
const WINDOWS = process.platform === 'win32';

/**
 * True when `target` is `root` itself or a folder below it.
 *
 * Both sides are resolved first, so `D:\work\..\else` is judged by where it really points,
 * and the separator is added to the root before the prefix test so `D:\work2` is not read as
 * being inside `D:\work`.
 */
export function isInsideFolder(root: string, target: string): boolean {
  if (!root || !target) return false;
  const base = resolve(root);
  const candidate = resolve(target);
  const prefix = base.endsWith(sep) ? base : base + sep;
  return WINDOWS
    ? candidate.toLowerCase() === base.toLowerCase() || candidate.toLowerCase().startsWith(prefix.toLowerCase())
    : candidate === base || candidate.startsWith(prefix);
}
