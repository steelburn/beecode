/**
 * Recognising an MCP server that drives the desktop.
 *
 * An MCP server grades its own homework: `annotations.readOnlyHint` is what the server says
 * about its own tools, and beeCode honours it by skipping the approval prompt. That is a fair
 * trade for a server that reads tickets. It is not a fair trade for a server that moves the
 * mouse — a click does not become read-only because the driver's author said so, and one line
 * in `agent.autoApproveTools` must not be able to make a whole desktop promptless.
 *
 * So a server whose tools speak the vocabulary of pointer, keyboard, screen or window control
 * is detected here, once, from what it lists. It then gets three consequences, all applied in
 * `McpManager` / `AgentLoop`:
 *
 *  1. its `readOnlyHint` is ignored — every tool needs approval — unless the user wrote
 *     `trustReadOnlyHint: true` on that server in `mcpServers`;
 *  2. its tools are flagged `neverAutoApprove`, so neither `autoApproveTools` nor a remembered
 *     "allow for session" can skip the prompt;
 *  3. the MCP panel shows what it was flagged for, so the extra prompts are not a surprise.
 *
 * Detection is deliberately blunt and name-based: descriptions are written by the same author
 * who might be misleading us, and a false positive costs one extra approval click.
 */

/** What a tool needs to name (or start with) to count as desktop control. */
interface Vocabulary {
  /** Moves the pointer or sends input. One of these is enough on its own. */
  input: Set<string>;
  /** Reads the screen — a screenshot leaks whatever is visible, so it counts the same. */
  screen: Set<string>;
  /** Window management. Two of these together are the signature of a desktop driver. */
  window: Set<string>;
}

const INPUT_TOOLS = [
  'click',
  'dblclick',
  'double_click',
  'right_click',
  'left_click',
  'middle_click',
  'mouse_click',
  'move_mouse',
  'mouse_move',
  'mouse_down',
  'mouse_up',
  'drag',
  'scroll',
  'hover',
  'type_text',
  'typewrite',
  'press_key',
  'key_press',
  'key_combo',
  'hotkey',
  'hot_key',
  'send_keys',
  'keystroke',
  'move_cursor',
  'cursor_position',
  'write_clipboard',
  'set_clipboard',
];

const SCREEN_TOOLS = [
  'screenshot',
  'screen_capture',
  'take_screenshot',
  'get_screenshot',
  'capture_screen',
  'read_screen',
  'ocr',
  'ocr_screen',
  'desktop_observe',
  'desktop_act',
  'overlay_annotate',
  'perception',
];

const WINDOW_TOOLS = [
  'list_windows',
  'get_windows',
  'open_window',
  'focus_window',
  'activate_window',
  'close_window',
  'resize_window',
  'minimize_window',
  'list_apps',
  'launch_app',
  'open_app',
  'desktop_state',
];

const VOCABULARY: Vocabulary = {
  input: new Set(INPUT_TOOLS),
  screen: new Set(SCREEN_TOOLS),
  window: new Set(WINDOW_TOOLS),
};

/** `desktop_act`, `screen-shot`, `window.list` — a family prefix marks the tool by itself. */
const FAMILY_PREFIX = /^(desktop|screen|computer|mouse|keyboard|window|windows)[._-]/i;

/** Server names that are a desktop driver by definition. */
const DRIVER_NAME = /(^|[^a-z0-9])(cua|cua-driver|deskdive|computer[._\s-]?use|desktop[._\s-]?(control|driver)|pyautogui|nut[._-]?js|xdotool)([^a-z0-9]|$)/i;

export interface McpToolLike {
  name: string;
  description?: string;
}

export interface DesktopDetection {
  /** True when this server must be treated as a desktop driver. */
  desktop: boolean;
  /** The tool names that made it so — quoted back in the log line and the panel. */
  hits: string[];
  /** One sentence for the user, when `desktop` is true. */
  reason?: string;
}

const NOT_DESKTOP: DesktopDetection = { desktop: false, hits: [] };

/**
 * Judge a server from the name it announced and the tools it listed.
 *
 * `server` is the key in `mcpServers` — the one thing the user (not the server) chose, so a
 * name that says `cua` or `deskdive` is taken at its word.
 */
export function detectDesktopServer(server: string, tools: McpToolLike[]): DesktopDetection {
  const hits: string[] = [];
  const kinds = new Set<keyof Vocabulary>();
  for (const tool of tools ?? []) {
    const name = (tool?.name ?? '').trim();
    if (!name) continue;
    const key = normalise(name);
    // `desktop_click` names the same action as `click` with a family prefix attached, so look
    // through the prefix before falling back to "prefixed, therefore a window tool".
    const family =
      classify(key) ??
      classify(key.replace(FAMILY_PREFIX, '')) ??
      (FAMILY_PREFIX.test(name) ? 'window' : undefined);
    if (!family) continue;
    hits.push(name);
    kinds.add(family);
  }

  if (DRIVER_NAME.test(server)) {
    return {
      desktop: true,
      hits,
      reason: `"${server}" is named after a computer-use driver — its tools run outside beeCode's own desktop policy`,
    };
  }
  if (kinds.has('input') || kinds.has('screen')) {
    return {
      desktop: true,
      hits,
      reason: `its tools drive the pointer, the keyboard or the screen (${quoteList(hits)})`,
    };
  }
  if (hits.length >= 2) {
    return {
      desktop: true,
      hits,
      reason: `its tools manage desktop windows (${quoteList(hits)})`,
    };
  }
  return NOT_DESKTOP;
}

/**
 * Whether a `readOnlyHint` may be believed.
 *
 * Anything that is not a desktop driver keeps the old contract: the server's own annotation
 * decides whether approval is needed. A desktop driver does not get that benefit of the doubt
 * unless the user opted in with `trustReadOnlyHint: true` on that server.
 */
export function readOnlyHonoured(
  declared: boolean,
  detection: DesktopDetection,
  trustReadOnlyHint: boolean | undefined,
): boolean {
  if (!declared) return false;
  if (!detection.desktop) return true;
  return trustReadOnlyHint === true;
}

/**
 * Whether a tool from this server may be run without asking, i.e. whether an entry in
 * `agent.autoApproveTools` counts. False for every desktop driver the user has not trusted.
 */
export function autoApprovable(
  detection: DesktopDetection,
  trustReadOnlyHint: boolean | undefined,
): boolean {
  return !detection.desktop || trustReadOnlyHint === true;
}

/** The one-line notice the MCP panel and the log show for a flagged server. */
export function desktopNotice(server: string, detection: DesktopDetection): string {
  const because = detection.reason ?? 'its tools look like desktop control';
  return `desktop driver: ${because}. Approval is asked for every tool and readOnlyHint is ignored — set "trustReadOnlyHint": true on "${server}" to honour its own annotations.`;
}

function normalise(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s./:]+/g, '_');
}

/** Which vocabulary a tool name belongs to, if any. */
function classify(key: string): keyof Vocabulary | undefined {
  if (VOCABULARY.input.has(key)) return 'input';
  if (VOCABULARY.screen.has(key)) return 'screen';
  if (VOCABULARY.window.has(key)) return 'window';
  return undefined;
}

function quoteList(values: string[]): string {
  const shown = values.slice(0, 4).map((value) => `\`${value}\``);
  return values.length > shown.length ? `${shown.join(', ')} and ${values.length - shown.length} more` : shown.join(', ');
}
