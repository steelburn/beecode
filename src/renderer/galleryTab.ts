/**
 * The gallery tab, remembered across restarts.
 *
 * The gallery is a tab on the main area rather than a settings section, and it can be closed
 * again (the topbar icon, Ctrl+Shift+G, or the tab's own close button). While that flag only
 * lived in memory the tab vanished on the next launch, so the only way back was a shortcut the
 * user had to know about. Display preferences belong in localStorage beside the split and column
 * widths (`beecode.*`), and so does this one: it is a layout choice, not a service setting.
 *
 * Two keys, because they answer two different questions: whether the tab exists in the strip,
 * and whether it was the tab on screen when the window went away. The second only remembers the
 * stable tabs — a document tab is opened from a file or a session and cannot be replayed.
 */

/** `on` while the gallery tab is in the strip, `off` once the user closes it. */
export const GALLERY_OPEN_KEY = 'beecode.gallery.open';

/** `on` while the gallery was the last main-area tab on screen (chat sets it back to `off`). */
export const GALLERY_RETURN_KEY = 'beecode.gallery.return';

/** A stored flag, tolerant of an older build's value or a hand-edited one. */
export function parseFlag(raw: string | null): boolean {
  return raw === 'on' || raw === '1' || raw === 'true';
}

/** Whether the gallery tab should exist at startup. */
export function readGalleryOpen(): boolean {
  return readFlag(GALLERY_OPEN_KEY);
}

export function writeGalleryOpen(open: boolean): void {
  writeFlag(GALLERY_OPEN_KEY, open);
}

/** Whether the gallery should also be the tab the window opens on. */
export function readGalleryReturn(): boolean {
  return readFlag(GALLERY_RETURN_KEY);
}

export function writeGalleryReturn(galleryOnScreen: boolean): void {
  writeFlag(GALLERY_RETURN_KEY, galleryOnScreen);
}

function readFlag(key: string): boolean {
  try {
    return parseFlag(localStorage.getItem(key));
  } catch {
    // A window with storage disabled simply forgets the tab.
    return false;
  }
}

function writeFlag(key: string, on: boolean): void {
  try {
    localStorage.setItem(key, on ? 'on' : 'off');
  } catch {
    /* a window with storage disabled simply forgets the tab */
  }
}
