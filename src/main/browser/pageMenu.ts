/**
 * The page's right-click menu, as data.
 *
 * Same split as `tabMenu.ts`: Electron's `Menu` cannot be imported by a test, so which rows
 * exist and when a row would be a lie live here, and `host.ts` only maps them onto a template.
 *
 * Chromium hands the host one `context-menu` event carrying every fact a row needs — the link
 * under the pointer, the media type, whether the click landed in a field, whether text is
 * selected. A row is offered only when its fact is there: a disabled "Copy" on a page with
 * nothing to copy is a puzzle, not a feature. Navigation is the exception and always present,
 * which is what keeps the menu from ever being empty. There is deliberately no "Inspect" row
 * (devtools are a non-goal) and no "Save image as…" (a download already has one home).
 */
export interface PageMenuInput {
  /** The link under the pointer; empty when the click missed one. */
  linkURL: string;
  /** Chromium's `mediaType`: 'image', 'video', 'audio', 'canvas', 'plugin', 'file' or ''. */
  mediaType: string;
  /** Text is selected, so Copy has something to take. */
  hasSelection: boolean;
  /** The click landed in an editable field. */
  isEditable: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

export type PageMenuCommand =
  | 'cut'
  | 'copy'
  | 'paste'
  | 'select-all'
  | 'open-link-tab'
  | 'copy-link'
  | 'copy-image'
  | 'back'
  | 'forward'
  | 'reload';

export type PageMenuRow =
  | { kind: 'separator' }
  | { kind: 'item'; command: PageMenuCommand; label: string; enabled: boolean };

const item = (command: PageMenuCommand, label: string, enabled = true): PageMenuRow => ({
  kind: 'item',
  command,
  label,
  enabled,
});

/** The rows a right-click inside the page should show, in order. */
export function pageMenuItems(input: PageMenuInput): PageMenuRow[] {
  const groups: PageMenuRow[][] = [];

  // Editing first, the way a desktop browser puts it: a right-click in a field is about the
  // field, and Cut only exists where there is a selection to cut.
  const editing: PageMenuRow[] = [];
  if (input.isEditable) {
    if (input.hasSelection) editing.push(item('cut', 'Cut'));
    if (input.hasSelection) editing.push(item('copy', 'Copy'));
    editing.push(item('paste', 'Paste'));
    editing.push(item('select-all', 'Select all'));
  } else if (input.hasSelection) {
    editing.push(item('copy', 'Copy'));
  }
  groups.push(editing);

  if (input.linkURL) {
    groups.push([item('open-link-tab', 'Open link in new tab'), item('copy-link', 'Copy link address')]);
  }
  if (input.mediaType === 'image') groups.push([item('copy-image', 'Copy image')]);

  // Navigation is always there, so the menu is never empty.
  groups.push([
    item('back', 'Back', input.canGoBack),
    item('forward', 'Forward', input.canGoForward),
    item('reload', 'Reload'),
  ]);

  const rows: PageMenuRow[] = [];
  for (const group of groups) {
    if (!group.length) continue;
    if (rows.length) rows.push({ kind: 'separator' });
    rows.push(...group);
  }
  return rows;
}
