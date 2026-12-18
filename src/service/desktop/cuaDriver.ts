/**
 * The desktop driver that hands beeCode's calls to an external `cua-driver`.
 *
 * beeCode's own driver is Windows-only (PowerShell + UI Automation). On macOS and Linux the
 * controller fell back to `MockDriver`, so the whole `desktop_*` tool family could only
 * pretend. [trycua/cua](https://github.com/trycua/cua) ships a driver that does the same job
 * on all three platforms, and — usefully — exposes it over MCP (`cua-driver mcp`), which this
 * adapter speaks through the same `McpClient` the MCP tool layer already uses.
 *
 * Nothing here is privileged: beeCode keeps the outer ring. The controller still resolves the
 * target window, asks the `PolicyEngine` whether that executable may take this action, keeps
 * the approval previews and writes the audit log. Only the last hop — "deliver a click to this
 * window" — leaves the process.
 *
 * Three things differ from `WindowsDriver` and are reported rather than hidden:
 *
 *  - **Focus.** cua-driver has no activation tool: it delivers input to a window in the
 *    background. `capabilities.activate` is false, so `focus` is refused instead of reported
 *    as a change that never happened.
 *  - **Close / launch.** There is no such tool over MCP either; both throw a clear
 *    `CuaCapabilityError` naming what was looked for.
 *  - **Verification.** A mutation is reported from cua-driver's own `ActionResult`
 *    (`effect`, `route`), not from a text read-back: `verified` is `effect === 'confirmed'`.
 *
 * The tool names below were read from cua-driver's published contract manifest
 * (`libs/cua-driver/contract/manifest.json`, 28 tools) — the aliases exist because a driver
 * build may name the same capability slightly differently, and a build that exposes none of
 * them is reported as a capability gap instead of a mysterious failure.
 */
import { readFile } from 'node:fs/promises';
import type { McpServerConfig } from '../../shared/protocol';
import type { Logger } from '../logger';
import { McpClient, type McpCallResult } from '../mcp/client';
import { TEXT_PREFIX_LIMIT } from './types';
import type {
  DesktopDriver,
  ElementSelector,
  LaunchResult,
  ScreenshotResult,
  TextReadback,
  TypeResult,
  UiNode,
  UiTreeResult,
  WindowBounds,
  WindowInfo,
} from './types';

/** A driver-side failure (the child never started, or the tool answered `isError`). */
export class CuaDriverError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CuaDriverError';
  }
}

/** The driver is running but does not expose the tool this call needs. */
export class CuaCapabilityError extends CuaDriverError {
  constructor(
    readonly capability: string,
    looked: string[],
    private readonly offered: string[],
    version: string,
  ) {
    super(
      `cua-driver${version ? ` ${version}` : ''} has no "${capability}" tool: looked for ` +
        `${looked.map((name) => `\`${name}\``).join(', ')} — it offers ` +
        `${offered.length ? offered.slice(0, 24).join(', ') : '(nothing)'}`,
    );
    this.name = 'CuaCapabilityError';
  }
}

/**
 * The slice of `McpClient` this adapter uses.
 *
 * Production passes nothing and `open()` spawns `cua-driver` itself; a test hands in an object
 * with these five members, which keeps the adapter's own logic (tool aliases, structured
 * payloads, refusals) testable without a 20 MB binary on the machine.
 */
export interface CuaMcpClient {
  readonly info: { version?: string };
  connect(): Promise<void>;
  listTools(): Promise<Array<{ name: string }>>;
  callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult>;
  close(): Promise<void>;
}

export interface CuaDriverOptions {
  /** Executable on PATH (or an absolute path). `cua-driver` by default. */
  command?: string;
  /** Arguments for the MCP endpoint. `['mcp']` by default — `cua-driver mcp`. */
  args?: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
  log?: Logger;
  /** Stand-in for the spawned client; tests only. */
  client?: CuaMcpClient;
}

/** Swallow what the client would log when the caller wired no logger. */
const SILENT_LOG: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** What the adapter can ask for, independent of what the driver calls it. */
export type CuaCapability =
  | 'listWindows'
  | 'getWindowState'
  | 'listApps'
  | 'getScreenSize'
  | 'click'
  | 'typeText'
  | 'pressKey'
  | 'hotkey'
  | 'scroll'
  | 'drag'
  | 'moveCursor'
  | 'setWindowFrame';

/**
 * Capability → the tool names a cua-driver build has used for it. The first name is the one
 * in the 0.28 manifest; the rest are spelling variants an older or refactored build may use.
 */
const TOOL_ALIASES: Record<CuaCapability, string[]> = {
  listWindows: ['list_windows', 'windows_list', 'get_windows'],
  getWindowState: ['get_window_state', 'window_state'],
  listApps: ['list_apps', 'get_apps'],
  getScreenSize: ['get_screen_size'],
  click: ['click', 'mouse_click'],
  typeText: ['type_text', 'type', 'write_text'],
  pressKey: ['press_key', 'key_press', 'key'],
  hotkey: ['hotkey', 'hot_key', 'key_combo'],
  scroll: ['scroll'],
  drag: ['drag'],
  moveCursor: ['move_cursor', 'move_mouse'],
  setWindowFrame: ['set_window_frame', 'resize_window'],
};

/** Tools the adapter needs but which no driver build exposes — named so the error can say so. */
const UNSUPPORTED: Record<'activate' | 'closeWindow' | 'launch', string[]> = {
  activate: ['activate_window', 'focus_window', 'activate_app'],
  closeWindow: ['close_window', 'quit_app'],
  launch: ['launch_app', 'open_app'],
};

/** One row of `list_windows`. */
interface CuaWindow {
  window_id: number | string;
  pid: number;
  app_name?: string;
  title?: string;
  bounds?: WindowBounds;
  is_on_screen?: boolean;
  minimized?: boolean | null;
  z_index?: number | null;
  on_current_space?: boolean | null;
  kind?: string | null;
}

interface CuaElement {
  element_index?: number;
  element_token?: string;
  role?: string;
  label?: string;
  name?: string;
  value?: string;
  automation_id?: string | null;
  enabled?: boolean;
  depth?: number;
  actions?: string[];
  frame?: { x?: number; y?: number; w?: number; h?: number; width?: number; height?: number };
}

interface CuaWindowState {
  elements?: CuaElement[];
  element_count?: number;
  truncated?: boolean;
  observations_truncated?: boolean;
  screenshot_file_path?: string | null;
  screenshot_width?: number | null;
  screenshot_height?: number | null;
  window_title?: string | null;
  app_name?: string | null;
}

/** `ActionResult`, as cua-driver's contract describes it. */
interface CuaActionResult {
  effect?: string;
  route?: string;
  delivery?: { mode?: string; delivered_count?: number | null } | null;
  summary?: string | null;
  escalation?: unknown;
}

/** A handle is `cua:<pid>:<window_id>` — the two facts every cua-driver call needs. */
export function cuaHandle(pid: number, windowId: number | string): string {
  return `cua:${pid}:${windowId}`;
}

export function parseCuaHandle(handle: string): { pid: number; windowId: string } | undefined {
  const match = /^cua:(\d+):(.+)$/.exec(handle ?? '');
  if (!match) return undefined;
  return { pid: Number(match[1]), windowId: match[2] };
}

export class CuaDriver implements DesktopDriver {
  readonly name = 'cua';
  /** See the header: cua-driver delivers input in the background and cannot raise a window. */
  readonly capabilities = { activate: false };

  private client?: CuaMcpClient;
  private starting?: Promise<CuaMcpClient>;
  private tools = new Map<string, string>();
  private version = '';

  constructor(private readonly options: CuaDriverOptions = {}) {}

  /** What the driver reported about itself — for the log line and a readiness probe. */
  get info(): { version: string; tools: string[] } {
    return { version: this.version, tools: [...this.tools.values()] };
  }

  /* ------------------------------------------------------------- connection */

  private serverConfig(): McpServerConfig {
    return {
      enabled: true,
      transport: 'stdio',
      command: this.options.command ?? 'cua-driver',
      args: this.options.args ?? ['mcp'],
      env: this.options.env,
      timeoutMs: this.options.timeoutMs ?? 30_000,
    };
  }

  private async ensure(): Promise<CuaMcpClient> {
    if (this.client) return this.client;
    if (!this.starting) {
      this.starting = this.open().catch((err: unknown) => {
        this.starting = undefined; // a driver that was not installed yet can be started later
        throw err;
      });
    }
    return this.starting;
  }

  private async open(): Promise<CuaMcpClient> {
    const client: CuaMcpClient =
      this.options.client ?? new McpClient('cua-driver', this.serverConfig(), this.options.log ?? SILENT_LOG);
    await client.connect();
    try {
      const listed = await client.listTools();
      this.tools = new Map(listed.map((tool) => [tool.name, tool.name]));
      this.version = client.info.version ?? '';
    } catch (err) {
      await client.close().catch(() => undefined);
      throw err;
    }
    this.client = client;
    this.options.log?.info?.('cua-driver connected', {
      version: this.version,
      tools: this.tools.size,
    });
    return client;
  }

  /** Stop the child. The next call starts a new one. */
  async dispose(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.starting = undefined;
    this.tools = new Map();
    await client?.close().catch(() => undefined);
  }

  /* ---------------------------------------------------------------- calling */

  private toolName(capability: CuaCapability): string {
    const aliases = TOOL_ALIASES[capability];
    const found = aliases.find((alias) => this.tools.has(alias));
    if (found) return found;
    throw new CuaCapabilityError(capability, aliases, [...this.tools.keys()], this.version);
  }

  private unsupported(kind: keyof typeof UNSUPPORTED): never {
    const offered = [...this.tools.keys()];
    const message = new CuaCapabilityError(kind, UNSUPPORTED[kind], offered, this.version).message;
    const why =
      kind === 'activate'
        ? ' — it delivers input to a window in the background, so there is no focus to change'
        : '';
    throw new CuaDriverError(`${message}${why}`);
  }

  private async call<T>(capability: CuaCapability, args: Record<string, unknown>): Promise<T> {
    const client = await this.ensure();
    const tool = this.toolName(capability);
    const result = await client.callTool(tool, args);
    if (result.isError) {
      throw new CuaDriverError(`cua-driver ${tool} failed: ${result.text.slice(0, 400)}`);
    }
    // cua-driver's own text is diagnostic, not a parsing API: the contract is the structured
    // payload. JSON in the text is only accepted as a fallback for a build without it.
    const structured = result.structured;
    if (structured && typeof structured === 'object') return structured as T;
    try {
      return JSON.parse(result.text) as T;
    } catch {
      throw new CuaDriverError(`cua-driver ${tool} returned no structured content`);
    }
  }

  private async windows(): Promise<CuaWindow[]> {
    const state = await this.call<{ windows?: CuaWindow[] }>('listWindows', {});
    return Array.isArray(state.windows) ? state.windows : [];
  }

  private async require(handle: string): Promise<{ window: WindowInfo; target: CuaWindow }> {
    const parsed = parseCuaHandle(handle);
    if (!parsed) throw new CuaDriverError(`"${handle}" is not a cua-driver window handle`);
    const windows = await this.windows();
    const target = windows.find(
      (candidate) => String(candidate.window_id) === parsed.windowId && candidate.pid === parsed.pid,
    );
    if (!target) throw new CuaDriverError(`window ${handle} is gone — re-list the windows`);
    return { window: toWindowInfo(target, frontOf(windows)), target };
  }

  /** The `target` every action tool takes. */
  private static pointer(target: CuaWindow): Record<string, unknown> {
    return { kind: 'window', pid: target.pid, window_id: target.window_id };
  }

  /* -------------------------------------------------------------- discovery */

  async listWindows(): Promise<WindowInfo[]> {
    const windows = await this.windows();
    const front = frontOf(windows);
    return windows.map((window) => toWindowInfo(window, front));
  }

  async foregroundWindow(): Promise<WindowInfo | undefined> {
    const windows = await this.listWindows();
    return windows.find((window) => window.isForeground);
  }

  async resolveWindow(handle: string): Promise<WindowInfo | undefined> {
    const parsed = parseCuaHandle(handle);
    if (!parsed) return undefined;
    const windows = await this.windows();
    const target = windows.find(
      (candidate) => String(candidate.window_id) === parsed.windowId && candidate.pid === parsed.pid,
    );
    return target ? toWindowInfo(target, frontOf(windows)) : undefined;
  }

  /**
   * cua-driver cannot raise a window, so this returns the window as it is. `capabilities` says
   * so and the controller refuses `focus` — the other callers (invoke, setValue) only need the
   * live window back.
   */
  async activate(handle: string): Promise<WindowInfo> {
    const { window } = await this.require(handle);
    return window;
  }

  async close(handle: string): Promise<void> {
    void handle;
    this.unsupported('closeWindow');
  }

  /* ------------------------------------------------------------ observation */

  private async state(
    target: CuaWindow,
    options: { tree?: boolean; screenshot?: boolean; maxDepth?: number; maxElements?: number } = {},
  ): Promise<CuaWindowState> {
    const args: Record<string, unknown> = {
      pid: target.pid,
      window_id: target.window_id,
      include_accessibility_tree: options.tree === true,
      include_screenshot: options.screenshot === true,
    };
    if (options.tree) {
      if (options.maxDepth !== undefined) args.max_depth = options.maxDepth;
      if (options.maxElements !== undefined) args.max_elements = options.maxElements;
    }
    return this.call<CuaWindowState>('getWindowState', args);
  }

  async uiTree(handle: string, maxDepth: number, maxNodes: number): Promise<UiTreeResult> {
    const { window, target } = await this.require(handle);
    const state = await this.state(target, {
      tree: true,
      maxDepth: Math.max(1, maxDepth),
      maxElements: Math.max(1, maxNodes),
    });
    const nodes: UiNode[] = (state.elements ?? []).map((element, index) => toUiNode(element, index));
    return {
      window,
      nodes,
      truncated: state.truncated === true || state.observations_truncated === true,
      expanded: nodes.length,
    };
  }

  async readText(handle: string, selector?: ElementSelector): Promise<TextReadback> {
    const { target } = await this.require(handle);
    const state = await this.state(target, { tree: true });
    const element = pickElement(state.elements ?? [], selector);
    const text = (element?.value ?? element?.label ?? '').toString();
    const clipped = text.length > TEXT_PREFIX_LIMIT;
    return {
      handle,
      controlType: element?.role ?? '',
      automationId: element?.automation_id ?? undefined,
      name: element?.label ?? element?.name ?? undefined,
      text: clipped ? text.slice(0, TEXT_PREFIX_LIMIT) : text,
      length: text.length,
      truncated: clipped,
      // There is no text-pattern read-back to distinguish; the tree's own value is the text.
      source: 'value',
    };
  }

  async screenshot(handle: string): Promise<ScreenshotResult> {
    const { target } = await this.require(handle);
    const state = await this.state(target, { screenshot: true });
    const file = state.screenshot_file_path;
    if (!file) {
      throw new CuaDriverError(
        'cua-driver answered get_window_state without a screenshot_file_path — capture needs a build that writes the frame to disk',
      );
    }
    const png = (await readFile(file)).toString('base64');
    return {
      png,
      width: Number(state.screenshot_width ?? 0),
      height: Number(state.screenshot_height ?? 0),
      source: 'window',
      handle,
    };
  }

  /* --------------------------------------------------------------- mutation */

  async invoke(handle: string, selector: ElementSelector): Promise<{ ok: boolean; detail: string }> {
    const { target } = await this.require(handle);
    const state = await this.state(target, { tree: true });
    const element = pickElement(state.elements ?? [], selector);
    if (!element?.element_token) {
      return { ok: false, detail: `no element matched ${selectorLabel(selector)}` };
    }
    const result = await this.call<CuaActionResult>('click', {
      target: CuaDriver.pointer(target),
      element_token: element.element_token,
    });
    return { ok: succeeded(result), detail: actionDetail(result, `click on ${selectorLabel(selector)}`) };
  }

  async setValue(
    handle: string,
    selector: ElementSelector,
    value: string,
  ): Promise<{ ok: boolean; detail: string }> {
    const { target } = await this.require(handle);
    const state = await this.state(target, { tree: true });
    const element = pickElement(state.elements ?? [], selector);
    if (!element?.element_token) {
      return { ok: false, detail: `no element matched ${selectorLabel(selector)}` };
    }
    const result = await this.call<CuaActionResult>('typeText', {
      target: CuaDriver.pointer(target),
      element_token: element.element_token,
      text: value,
      clear: true,
    });
    return { ok: succeeded(result), detail: actionDetail(result, `set ${selectorLabel(selector)}`) };
  }

  async typeText(handle: string, text: string): Promise<TypeResult> {
    const { target } = await this.require(handle);
    const result = await this.call<CuaActionResult>('typeText', {
      target: CuaDriver.pointer(target),
      text,
    });
    return {
      typed: text.length,
      appended: false,
      verified: result.effect === 'confirmed',
      delta: undefined,
      lengthBefore: undefined,
      lengthAfter: undefined,
    };
  }

  async sendKeys(handle: string, keys: string): Promise<TypeResult> {
    const { target } = await this.require(handle);
    const chord = parseSendKeys(keys);
    if (!chord.length) throw new CuaDriverError(`"${keys}" is not a SendKeys chord`);
    let confirmed = true;
    for (const step of chord) {
      const result = step.modifiers.length
        ? await this.call<CuaActionResult>('hotkey', {
            target: CuaDriver.pointer(target),
            keys: [...step.modifiers, step.key],
          })
        : await this.call<CuaActionResult>('pressKey', {
            target: CuaDriver.pointer(target),
            key: step.key,
          });
      confirmed = confirmed && result.effect === 'confirmed';
    }
    return {
      typed: chord.length,
      appended: false,
      verified: confirmed,
      delta: undefined,
      lengthBefore: undefined,
      lengthAfter: undefined,
    };
  }

  async click(handle: string, x: number, y: number): Promise<{ x: number; y: number }> {
    const { target } = await this.require(handle);
    const result = await this.call<CuaActionResult>('click', {
      target: CuaDriver.pointer(target),
      x,
      y,
    });
    if (!succeeded(result)) throw new CuaDriverError(actionDetail(result, `click at ${x},${y}`));
    return { x, y };
  }

  async resize(handle: string, width: number, height: number): Promise<{ width: number; height: number }> {
    const { target } = await this.require(handle);
    const bounds = target.bounds ?? { x: 0, y: 0, width, height };
    await this.call<unknown>('setWindowFrame', {
      pid: target.pid,
      window_id: target.window_id,
      x: bounds.x,
      y: bounds.y,
      width,
      height,
    });
    return { width, height };
  }

  async launch(exePath: string, args: string[], cwd?: string): Promise<LaunchResult> {
    void exePath;
    void args;
    void cwd;
    this.unsupported('launch');
  }
}

/* ------------------------------------------------------------------ mapping */

function frontOf(windows: CuaWindow[]): CuaWindow | undefined {
  // cua-driver reports stacking order, not a focus bit: the front-most window on this space is
  // the closest thing to a foreground window. An unknown z-index forfeits the guess.
  let best: CuaWindow | undefined;
  for (const window of windows) {
    if (window.on_current_space === false || window.minimized === true) continue;
    if (typeof window.z_index !== 'number') continue;
    if (!best || window.z_index > (best.z_index ?? Number.NEGATIVE_INFINITY)) best = window;
  }
  return best;
}

function toWindowInfo(window: CuaWindow, front: CuaWindow | undefined): WindowInfo {
  const bounds = window.bounds;
  const minimized = window.minimized === true;
  const onScreen = window.is_on_screen !== false;
  return {
    handle: cuaHandle(window.pid, window.window_id),
    title: window.title ?? '',
    processId: window.pid ?? 0,
    // cua-driver names the application, not the executable path: `Calculator`, not
    // `CalculatorApp.exe`. A policy rule matched on `exe` therefore needs the app name.
    exe: window.app_name ?? '',
    className: window.kind ?? '',
    isForeground: front !== undefined && front === window,
    isVisible: onScreen && !minimized,
    isMinimized: minimized,
    isCloaked: false,
    isOffscreen: !onScreen,
    virtualDesktop: window.on_current_space === false ? 'other' : onScreen ? 'current' : 'unknown',
    bounds: bounds ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height } : undefined,
  };
}

function toUiNode(element: CuaElement, index: number): UiNode {
  const frame = element.frame;
  return {
    index: element.element_index ?? index,
    depth: element.depth ?? 0,
    name: (element.label ?? element.name ?? '').trim(),
    controlType: element.role ?? '',
    automationId: element.automation_id ?? '',
    // cua-driver's tree carries no class name; empty means "the driver does not say".
    className: '',
    enabled: element.enabled !== false,
    isOffscreen: false,
    patterns: Array.isArray(element.actions) ? element.actions : [],
    value: element.value ?? undefined,
    bounds: frame
      ? {
          x: frame.x ?? 0,
          y: frame.y ?? 0,
          width: frame.w ?? frame.width ?? 0,
          height: frame.h ?? frame.height ?? 0,
        }
      : undefined,
  };
}

/** The same selector semantics the Windows driver applies to its UI Automation nodes. */
function pickElement(elements: CuaElement[], selector?: ElementSelector): CuaElement | undefined {
  if (!selector || Object.values(selector).every((value) => value === undefined)) return elements[0];
  const matches = elements.filter((element) => {
    if (selector.automationId && (element.automation_id ?? '') !== selector.automationId) return false;
    if (selector.name && !(element.label ?? element.name ?? '').includes(selector.name)) return false;
    if (selector.controlType && (element.role ?? '') !== selector.controlType) return false;
    return true;
  });
  if (selector.index !== undefined) return matches[selector.index];
  return matches[0];
}

function selectorLabel(selector: ElementSelector | undefined): string {
  const parts = Object.entries(selector ?? {})
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${String(value)}`);
  return parts.length ? parts.join(' ') : 'the first element';
}

function succeeded(result: CuaActionResult): boolean {
  return result.effect !== 'refused' && result.effect !== 'suspected_noop';
}

function actionDetail(result: CuaActionResult, what: string): string {
  const parts = [`${what}: effect ${result.effect ?? 'unknown'}`];
  if (result.route) parts.push(`route ${result.route}`);
  if (result.delivery?.mode) parts.push(`delivery ${result.delivery.mode}`);
  if (result.summary) parts.push(result.summary);
  return parts.join(' — ');
}

/**
 * Turn a SendKeys chord (`^s`, `{ENTER}`, `%{TAB}`) into cua-driver's key steps.
 *
 * SendKeys is what the desktop tools already take (`desktop_keys`), so the translation belongs
 * here rather than in the tool schema. A chord with modifiers becomes one `hotkey`; a run of
 * plain keys becomes one `press_key` each, in order.
 */
export function parseSendKeys(keys: string): Array<{ modifiers: string[]; key: string }> {
  const modifiers: string[] = [];
  let rest = (keys ?? '').trim();
  for (;;) {
    const symbol = rest[0];
    if (symbol === '^') modifiers.push('ctrl');
    else if (symbol === '%') modifiers.push('alt');
    else if (symbol === '+') modifiers.push('shift');
    else break;
    rest = rest.slice(1);
  }
  const tokens: string[] = [];
  for (let i = 0; i < rest.length; ) {
    if (rest[i] === '{') {
      const end = rest.indexOf('}', i);
      if (end === -1) break;
      tokens.push(rest.slice(i + 1, end));
      i = end + 1;
      continue;
    }
    // `^-` style chords are how SendKeys spells Ctrl-something for letters; anything else is
    // one character per token.
    tokens.push(rest[i]);
    i += 1;
  }
  return tokens
    .filter((token) => token.length > 0)
    .map((token) => ({ modifiers, key: keyName(token) }));
}

const KEY_NAMES: Record<string, string> = {
  enter: 'enter',
  tab: 'tab',
  esc: 'escape',
  escape: 'escape',
  backspace: 'backspace',
  bs: 'backspace',
  del: 'delete',
  delete: 'delete',
  space: 'space',
  up: 'up',
  down: 'down',
  left: 'left',
  right: 'right',
  home: 'home',
  end: 'end',
  pgup: 'page_up',
  pgdn: 'page_down',
  insert: 'insert',
  ins: 'insert',
  capslock: 'caps_lock',
  printscreen: 'print_screen',
};

function keyName(token: string): string {
  const lower = token.toLowerCase();
  if (KEY_NAMES[lower]) return KEY_NAMES[lower];
  if (/^f([1-9]|1[0-2])$/.test(lower)) return lower;
  return lower.length === 1 ? lower : token;
}
