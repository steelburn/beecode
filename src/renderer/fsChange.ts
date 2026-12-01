import type { FsChange, FsListing } from '../shared/protocol';

/**
 * Reacting to `fs.changed` without making the Files tab twitch.
 *
 * The watcher reports *that* something moved under a workspace root, not what the listing looks
 * like afterwards, so the only honest reaction is to re-read the folder on screen. Two
 * questions decide whether that costs anything visible: is the folder on screen affected at
 * all, and did the answer actually differ from what is already painted? Without the second one
 * a formatter that rewrites a file on every save would repaint — and drop the scroll position —
 * once per keystroke burst.
 */

/** One form for both sides of a comparison: forward slashes, no trailing one, lower case. */
function normalise(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** True when `path` is `folder` itself or sits somewhere below it. Case-insensitive: Windows. */
export function isInside(path: string, folder: string): boolean {
  const normal = normalise(folder);
  const candidate = normalise(path);
  if (candidate === normal) return true;
  // `C:/work/beecode-2` starts with `c:/work/beecode` but is not inside it.
  return candidate.startsWith(normal + '/');
}

/**
 * Does this batch touch the folder the panel is showing? A truncated batch cannot say, so the
 * caller re-lists — the cost of a needless `fs.list` is one readdir.
 */
export function changeTouchesFolder(change: FsChange, folder: string): boolean {
  if (change.truncated) return true;
  return change.paths.some((path) => isInside(path, folder));
}

/** Same folder, same entries, same order — repainting would only lose the scroll position. */
export function sameListing(before: FsListing | undefined, after: FsListing): boolean {
  if (!before || before.path !== after.path) return false;
  if (before.entries.length !== after.entries.length) return false;
  return before.entries.every((entry, index) => {
    const next = after.entries[index];
    return (
      next.name === entry.name &&
      next.dir === entry.dir &&
      next.size === entry.size &&
      next.link === entry.link
    );
  });
}
