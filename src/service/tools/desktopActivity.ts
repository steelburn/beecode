/**
 * The very short line the user sees while a desktop tool runs.
 *
 * Only the verb and the permitted app id: typed text, values and window titles can be private
 * and a tray pop-up is visible to anyone looking at the screen.
 */
const VERBS: Record<string, string> = {
  desktop_list_windows: 'Looking at open windows',
  desktop_launch: 'Opening',
  desktop_focus: 'Switching to',
  desktop_close: 'Closing',
  desktop_ui_tree: 'Reading',
  desktop_click: 'Clicking in',
  desktop_invoke: 'Clicking in',
  desktop_drag: 'Dragging in',
  desktop_resize: 'Resizing',
  desktop_set_value: 'Filling in',
  desktop_type: 'Typing in',
  desktop_hotkey: 'Pressing keys in',
  desktop_screenshot: 'Taking a screenshot of',
};

/** `null` for a tool that does not touch the desktop. */
export function desktopActivityMessage(tool: string, args: Record<string, unknown>): string | null {
  if (tool === 'desktop_list_apps') return null;
  const verb = VERBS[tool] ?? 'Working in';
  if (tool === 'desktop_list_windows') return verb;
  const app = typeof args.app === 'string' ? args.app.trim().slice(0, 30) : '';
  return `${verb} ${app || 'an app'}`;
}
