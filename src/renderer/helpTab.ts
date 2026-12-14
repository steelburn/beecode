/**
 * The Help tab, remembered across restarts — the gallery's twin.
 *
 * Help is a main-area tab rather than a dialog, so it can be closed again (the topbar `?`,
 * `Ctrl+Shift+H`, or the tab's own Close). That flag has to survive a restart, or the only
 * way back would be a shortcut the user had to know about — which is a poor property for
 * the thing that exists to explain the shortcuts. Display preferences belong in
 * localStorage beside the split and column widths (`beecode.*`), so this lives there too.
 *
 * Two keys, because they answer two different questions: whether the tab exists in the
 * strip, and whether it was the tab on screen when the window went away.
 */

import { parseFlag } from './galleryTab';

/** `on` while the Help tab is in the strip, `off` once the user closes it. */
export const HELP_OPEN_KEY = 'beecode.help.open';

/** `on` while Help was the last main-area tab on screen (chat sets it back to `off`). */
export const HELP_RETURN_KEY = 'beecode.help.return';

/** Whether the Help tab should exist at startup. */
export function readHelpOpen(): boolean {
  return readFlag(HELP_OPEN_KEY);
}

export function writeHelpOpen(open: boolean): void {
  writeFlag(HELP_OPEN_KEY, open);
}

/** Whether Help should also be the tab the window opens on. */
export function readHelpReturn(): boolean {
  return readFlag(HELP_RETURN_KEY);
}

export function writeHelpReturn(helpOnScreen: boolean): void {
  writeFlag(HELP_RETURN_KEY, helpOnScreen);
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
