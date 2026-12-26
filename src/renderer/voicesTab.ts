/**
 * The Voice Gallery tab, remembered across restarts.
 *
 * The gallery is a page on the main area — the same place the Skills & MCP gallery lives —
 * rather than a settings section, and it can be closed again (the topbar button, the tab's
 * own close button). While that flag only lived in memory the page vanished on the next
 * launch. Display preferences belong in localStorage beside the split and column widths
 * (`beecode.*`), and so does this one: it is a layout choice, not a config value.
 *
 * Whether the page may be *offered* at all is not decided here: a TTS engine with no voice
 * catalogue (an endpoint, or a pack like kokoro that ships its voices in one file) has
 * nothing to browse, and `main.ts` hides the button in that case.
 */

const OPEN_KEY = 'beecode.voices.open';
const RETURN_KEY = 'beecode.voices.return';

/** Whether the tab is shown: on unless the user closed it (or never had it). */
export function readVoicesOpen(): boolean {
  return parseFlag(OPEN_KEY, true);
}

export function writeVoicesOpen(on: boolean): void {
  writeFlag(OPEN_KEY, on);
}

/** Whether the page was on screen when the app last shut down, so it comes back. */
export function readVoicesReturn(): boolean {
  return parseFlag(RETURN_KEY, false);
}

export function writeVoicesReturn(on: boolean): void {
  writeFlag(RETURN_KEY, on);
}

function parseFlag(key: string, fallback: boolean): boolean {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(key);
  } catch {
    return fallback;
  }
  if (stored === null) return fallback;
  return stored === 'on';
}

function writeFlag(key: string, on: boolean): void {
  try {
    localStorage.setItem(key, on ? 'on' : 'off');
  } catch {
    /* a window with storage disabled simply forgets the tab */
  }
}
