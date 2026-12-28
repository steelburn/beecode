/**
 * The desktop driver that hands beeCode's calls to an external `cua-driver`.
 *
 * beeCode's own driver is Windows-only (PowerShell + UI Automation). On macOS and Linux the
 * controller fell back to `MockDriver`, so the whole `desktop_*` tool family could only
 * pretend. [trycua/cua](https://github.com/trycua/cua) ships a driver that does the same job
 * on all three platforms, and — usefully — exposes it over MCP (`cua-driver mcp`), which this
 * adapter speaks through the same `McpClient` beeCode already uses for other MCP servers.
 *
 * **The surface this speaks is the 0.84 one** (`apps` + `computer`), verified against the
 * binary rather than the README:
 *
 * - `apps {}` lists the apps that own visible windows (frontmost first);
 * - `apps {"select": pid}` points `computer` at one of them, `apps {"launch": "name"}` starts
 *   (and selects) an app;
 * - `computer {}` observes the selected app: the ids, titles and bounds of all its windows, a
 *   screenshot, and the accessibility rows of the frontmost one;
 * - `computer {"view": n, "actions": [...]}` performs input and answers with a fresh view.
 *
 * Three rules of that surface shape everything below:
 *
 * 1. **Windows belong to a selection.** Only one app is selected at a time, so a handle is
 *    `cua:<pid>:<window_id>` and every call re-selects the owning app when it is not current —
 *    which is also why a list of windows costs one observe per app.
 * 2. **A view is single use.** Input must carry the view id from the last observation, and the
 *    answer to any call carries a new one; the adapter therefore keeps the newest view as its
 *    state, and re-observes once when the driver reports the view went stale.
 * 3. **Rows, not tokens.** Controls are addressed by the row number printed in the view, so
 *    beeCode's `ElementSelector` is resolved against the parsed rows.
 * 4. **The window table comes once per selection.** `computer {}` prints the `Windows: {...}`
 *    line on the first observe after a selection and omits it on every later view of the same
 *    app, so the adapter keeps that table per app — without it a handle could no longer be
 *    resolved to a title and bounds as soon as a second view arrives.
 *
 * 5. **Input goes in through the foreground.** The client starts `cua-driver mcp --foreground`,
 *    which is what lets `computer` move the real pointer and take focus; without the flag a
 *    `shortcut` answers `background_unavailable` and only the navigation keys can be sent.
 *
 * What 0.84 cannot do, and therefore what this adapter refuses with a `CuaCapabilityError`:
 * raise a window (the surface has no focus action, and selecting an app does not raise it),
 * resize a window, pass a command line to `launch`, and any key beyond the fourteen navigation
 * keys or the four shortcuts the surface publishes.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { McpServerConfig } from '../../shared/protocol';
import type { Logger } from '../logger';
import { McpClient, type McpCallResult } from '../mcp/client';
import { parseJsonOutput, runPowerShell } from './powershell';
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

/** The two tools of the 0.84 surface this adapter is built on. */
const APPS = 'apps';
const COMPUTER = 'computer';

/** App and window lists are re-read at most this often; an observe costs a screenshot. */
const LIST_TTL_MS = 3_000;

/** How many apps `foregroundWindow` observes before giving up on finding a previewable one. */
const FOREGROUND_ATTEMPTS = 3;

/** A roll of the driver's own words for "that view is gone" — worth exactly one retry. */
const STALE_VIEW = /stale|missing view|no such view|unknown view|expired/i;

/**
 * 0.84 refuses an action whose window shifted under it ("Stopped before action 1: pixels changed")
 * and hands back a fresh view with the refusal — the same one retry a stale view gets.
 */
const SHIFTED_VIEW = /pixels changed|screen changed/i;

/** The driver is reachable but the call did not do what was asked. */
export class CuaDriverError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CuaDriverError';
  }
}

/** The connected driver does not publish what this call needs. */
export class CuaCapabilityError extends CuaDriverError {
  constructor(capability: string, detail: string, version = '') {
    super(`cua-driver${version ? ` ${version}` : ''} cannot ${capability}: ${detail}`);
    this.name = 'CuaCapabilityError';
  }
}

/**
 * The slice of `McpClient` this adapter uses.
 *
 * Production passes nothing and `open()` spawns `cua-driver` itself; a test hands in an object
 * with these five members, which keeps the adapter's own logic (view bookkeeping, row parsing,
 * refusals) testable without a 20 MB binary on the machine.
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
  /** Arguments for the MCP endpoint. `['mcp', '--foreground', '--grant', 'existing-profile']` by default — see the header. */
  args?: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
  log?: Logger;
  /** Brings a window to the front; defaults to `cua-driver call bring_to_front`. */
  raise?: (pid: number, windowId: number) => Promise<void>;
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

/** A handle is `cua:<pid>:<window_id>` — the two facts every cua-driver call needs. */
export function cuaHandle(pid: number, windowId: number | string): string {
  return `cua:${pid}:${windowId}`;
}

export function parseCuaHandle(handle: string): { pid: number; windowId: string } | undefined {
  const match = /^cua:(\d+):(.+)$/.exec(handle ?? '');
  if (!match) return undefined;
  return { pid: Number(match[1]), windowId: match[2] };
}

/* ------------------------------------------------------------------ the surface */

/** One entry of the `apps {}` list. */
interface CuaApp {
  app: string;
  pid: number;
  title: string;
  /** How many windows the driver says this app owns. */
  windows: number;
}

/** One window of the selected app, as the `Windows: {...}` line reports it. */
interface CuaWindowRef {
  id: string;
  title: string;
  bounds?: WindowBounds;
}

/** One accessibility row of a view. */
/** The row that holds a document's text, as opposed to a control that merely has a label. */
function isEditorRow(row: CuaRow | undefined): boolean {
  return row !== undefined && /^(document|edit)$/i.test(row.role);
}

/**
 * The row `readText` reads when no selector is given. A Document/Edit row wins even when it is
 * empty — otherwise an empty editor falls through to the title bar and reports the window title.
 */
function textRow(rows: CuaRow[]): CuaRow | undefined {
  return (
    rows.find(isEditorRow) ??
    rows.find((candidate) => candidate.value !== undefined) ??
    rows[0]
  );
}

interface CuaRow {
  /** The number input is addressed by. */
  row: number;
  depth: number;
  role: string;
  name: string;
  value?: string;
  /** The driver's own element id, when the row carries one. */
  id: string;
  /** What the driver says it can do here — `set_value`, `text`, `scroll`, `select`. */
  actions: string[];
  disabled: boolean;
}

/** Everything one `computer` answer says about the selected app. */
interface CuaSnapshot {
  pid: number;
  /** The single-use view id the next action must carry. */
  view?: number;
  windowId?: string;
  windows: CuaWindowRef[];
  rows: CuaRow[];
  screenshot?: { mimeType: string; data: string };
  text: string;
}

/* -------------------------------------------------------------------- parsing */

function parseApps(text: string): CuaApp[] {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is CuaApp => typeof (entry as CuaApp | undefined)?.pid === 'number')
      .map((entry) => ({
        app: String(entry.app ?? ''),
        pid: entry.pid,
        title: String(entry.title ?? ''),
        windows: Number(entry.windows ?? 0),
      }));
  } catch {
    return [];
  }
}

const WINDOWS_LINE = /Windows:\s*(\{[^\n]*\})/;

function parseWindows(text: string): CuaWindowRef[] {
  const match = WINDOWS_LINE.exec(text);
  if (!match) return [];
  try {
    const table = JSON.parse(match[1]) as Record<
      string,
      { title?: string; bounds?: Partial<WindowBounds> }
    >;
    return Object.entries(table).map(([id, raw]) => ({
      id,
      title: String(raw?.title ?? ''),
      bounds: raw?.bounds
        ? {
            x: Number(raw.bounds.x ?? 0),
            y: Number(raw.bounds.y ?? 0),
            width: Number(raw.bounds.width ?? 0),
            height: Number(raw.bounds.height ?? 0),
          }
        : undefined,
    }));
  } catch {
    return [];
  }
}

/** A node starts at the beginning of a line with `- `, an optional `[n]` and its role. */
const NODE_START = /(^|\n)([ \t]*)- (?:\[(\d+)\]\s+)?([A-Za-z][A-Za-z0-9_]*)/g;

const VALUE_ATTR = /\bvalue="((?:[^"\\]|\\.)*)"/s;
const ACTIONS_ATTR = /actions=\[([^\]]*)\]/;
const ID_ATTR = /\bid=([^\s\]]+)/;
const QUOTED = /^"((?:[^"\\]|\\.)*)"/s;

/**
 * Read the numbered rows out of a view.
 *
 * The rows are prose, not JSON: `- [12] TabItem "name" [selected=false actions=[select]]`. A
 * name may contain a newline (a Notepad document's text does), so a node's name is read as a
 * quoted string and only the attributes after it are matched by pattern. The window root and
 * the tab strip carry no `[n]` — they are context, not targets.
 */
function parseRows(text: string): CuaRow[] {
  const nodes: Array<{ at: number; after: number; indent: number; row?: number; role: string }> = [];
  NODE_START.lastIndex = 0;
  for (let match = NODE_START.exec(text); match; match = NODE_START.exec(text)) {
    nodes.push({
      at: match.index,
      after: match.index + match[0].length,
      indent: match[2].length,
      row: match[3] === undefined ? undefined : Number(match[3]),
      role: match[4],
    });
  }
  const rows: CuaRow[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (node.row === undefined) continue;
    const tail = text.slice(node.after, i + 1 < nodes.length ? nodes[i + 1].at : text.length);
    const quoted = QUOTED.exec(tail.replace(/^[ \t]+/, ''));
    const name = quoted ? unescape(quoted[1]) : '';
    const rest = quoted ? tail.replace(/^([ \t]+)/, '').slice(quoted[0].length) : tail;
    const value = VALUE_ATTR.exec(rest);
    rows.push({
      row: node.row,
      depth: Math.max(1, Math.round(node.indent / 2)),
      role: node.role,
      name,
      value: value ? unescape(value[1]) : undefined,
      id: ID_ATTR.exec(rest)?.[1] ?? '',
      actions: (ACTIONS_ATTR.exec(rest)?.[1] ?? '')
        .split(',')
        .map((action) => action.trim())
        .filter(Boolean),
      disabled: /\bdisabled\b/.test(rest),
    });
  }
  return rows;
}

function unescape(raw: string): string {
  return raw.replace(/\\(["\\])/g, '$1');
}

function parseSnapshot(pid: number, res: McpCallResult): CuaSnapshot {
  const text = res.text ?? '';
  const live = (res.meta?.['ai.cua/live'] ?? {}) as {
    view?: number | null;
    window?: number | string | null;
  };
  const printed = /Current view (\d+)\D+window (\S+)/.exec(text);
  const view = typeof live.view === 'number' ? live.view : printed ? Number(printed[1]) : undefined;
  const windowId =
    live.window !== undefined && live.window !== null ? String(live.window) : printed?.[2];
  const image = (res.blocks ?? []).find((block) => block.type === 'image' && block.data);
  return {
    pid,
    view,
    windowId,
    windows: parseWindows(text),
    rows: parseRows(text),
    screenshot: image?.data ? { mimeType: image.mimeType ?? 'image/png', data: image.data } : undefined,
    text,
  };
}

/* ------------------------------------------------------------------- mapping */

function toWindowInfo(
  app: CuaApp | undefined,
  ref: CuaWindowRef,
  snapshot: CuaSnapshot,
  frontmostApp: boolean,
): WindowInfo {
  const pid = app?.pid ?? snapshot.pid;
  return {
    handle: cuaHandle(pid, ref.id),
    title: ref.title || app?.title || '',
    processId: pid,
    exe: app?.app,
    className: '',
    isForeground: frontmostApp && ref.id === snapshot.windowId,
    isVisible: true,
    isMinimized: false,
    isCloaked: false,
    isOffscreen: false,
    virtualDesktop: 'unknown',
    bounds: ref.bounds,
  };
}

function toUiNode(row: CuaRow): UiNode {
  const text = row.value ?? row.name;
  return {
    index: row.row,
    depth: row.depth,
    name: row.name,
    controlType: row.role,
    automationId: row.id,
    className: '',
    enabled: !row.disabled,
    isOffscreen: false,
    patterns: row.actions,
    value: row.value,
    text,
    textLength: text.length,
    textTruncated: false,
  };
}

/** The row a beeCode selector points at — the same precedence the Windows driver applies. */
function findRow(rows: CuaRow[], selector: ElementSelector): CuaRow | undefined {
  let candidates = rows;
  if (selector.controlType) {
    const wanted = selector.controlType.toLowerCase();
    candidates = candidates.filter((row) => row.role.toLowerCase() === wanted);
  }
  if (selector.automationId) {
    candidates = candidates.filter((row) => row.id === selector.automationId);
  }
  if (selector.name) {
    const wanted = selector.name.trim().toLowerCase();
    const exact = candidates.filter((row) => row.name.trim().toLowerCase() === wanted);
    candidates = exact.length
      ? exact
      : candidates.filter((row) => row.name.toLowerCase().includes(wanted));
  }
  return candidates[selector.index ?? 0];
}

function selectorLabel(selector: ElementSelector): string {
  const parts: string[] = [];
  if (selector.controlType) parts.push(selector.controlType);
  if (selector.name) parts.push(`"${selector.name}"`);
  if (selector.automationId) parts.push(`#${selector.automationId}`);
  if (selector.index !== undefined) parts.push(`#${selector.index}`);
  return parts.join(' ') || 'the default row';
}

/** The navigation keys of the 0.84 `key` action — no function keys, no modifiers. */
const KEY_ACTIONS: Record<string, string> = {
  enter: 'enter',
  tab: 'tab',
  escape: 'escape',
  space: 'space',
  backspace: 'backspace',
  delete: 'delete',
  home: 'home',
  end: 'end',
  pageup: 'pageup',
  pagedown: 'pagedown',
  up: 'up',
  down: 'down',
  left: 'left',
  right: 'right',
};

/** beeCode's spelling of a key → the name the driver publishes for it. */
const KEY_ALIASES: Record<string, string> = {
  esc: 'escape',
  return: 'enter',
  bs: 'backspace',
  del: 'delete',
  page_up: 'pageup',
  page_down: 'pagedown',
  pgup: 'pageup',
  pgdn: 'pagedown',
};

/** The shortcuts of the 0.84 `shortcut` action, spelled the way beeCode spells them. */
const SHORTCUTS: Record<string, string> = {
  'ctrl+a': 'select_all',
  'ctrl+s': 'save',
  'ctrl+z': 'undo',
  'ctrl+f': 'find',
};

  /**
   * A screen point in the coordinates 0.84's `click: {point}` speaks: pixels of the current view
   * image, measured from the window's top-left corner. The tool layer works in absolute screen
   * coordinates — the same space as `UiNode.bounds` — so the window's origin is subtracted and
   * the frame scaled back to the window's bounds (a capture can be a pixel or two narrower than
   * the frame it came from). Undefined when the point misses the window altogether.
   */
function framePoint(
  snapshot: CuaSnapshot,
  x: number,
  y: number,
): { x: number; y: number } | undefined {
  const rect = snapshot.windows.find((candidate) => candidate.id === snapshot.windowId)?.bounds;
  const frame = snapshot.screenshot ? pngSize(snapshot.screenshot.data) : undefined;
  if (!rect || !frame || !rect.width || !rect.height) return undefined;
  const px = ((x - rect.x) * frame.width) / rect.width;
  const py = ((y - rect.y) * frame.height) / rect.height;
  if (px < 0 || py < 0 || px >= frame.width || py >= frame.height) return undefined;
  return { x: Math.round(px), y: Math.round(py) };
}

function keyAction(
  chord: { modifiers: string[]; key: string },
  version: string,
): Record<string, unknown> {
  const key = chord.key.toLowerCase();
  if (chord.modifiers.length === 0) {
    // Not a key press to 0.84, but it can be inserted as text.
    if (chord.key.length === 1) return { insert: chord.key };
    const name = KEY_ACTIONS[KEY_ALIASES[key] ?? key];
    if (!name) {
      throw new CuaCapabilityError(
        `press "${chord.key}"`,
        `0.84 knows the navigation keys only (${[...new Set(Object.values(KEY_ACTIONS))].join(', ')}) — function keys are not on its surface`,
        version,
      );
    }
    return { key: name };
  }
  const combo = [...chord.modifiers.map((modifier) => modifier.toLowerCase()).sort(), KEY_ALIASES[key] ?? key].join('+');
  const shortcut = SHORTCUTS[combo];
  if (!shortcut) {
    throw new CuaCapabilityError(
      `send ${combo}`,
      `0.84 publishes ${Object.keys(SHORTCUTS).join(', ')} only`,
      version,
    );
  }
  return { shortcut };
}

/** `C:\Windows\notepad.exe` → `notepad`: `apps {"launch": ...}` takes an app name. */
function appName(exePath: string): string {
  const base = exePath.replace(/\\/g, '/').split('/').pop() ?? exePath;
  return base.replace(/\.exe$/i, '');
}

/** Width and height straight out of the PNG header, so a screenshot needs no bounds. */
function pngSize(data: string): { width: number; height: number } | undefined {
  let head: Buffer;
  try {
    head = Buffer.from(data.slice(0, 64), 'base64');
  } catch {
    return undefined;
  }
  if (head.length < 24 || head.readUInt32BE(0) !== 0x89504e47) return undefined;
  return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
}

/* -------------------------------------------------------------------- driver */

export class CuaDriver implements DesktopDriver {
  readonly name = 'cua';
  /** Raising goes through the CLI: the MCP surface has no tool for it. */
  readonly capabilities = { activate: true };

  private client?: CuaMcpClient;
  private starting?: Promise<CuaMcpClient>;
  private tools = new Set<string>();
  private version = '';

  /** The app `computer` is pointed at; the surface selects one app at a time. */
  private selected?: number;
  /** The newest view — single use, so it doubles as the parsed row cache. */
  private view?: CuaSnapshot;
  /**
   * 0.84 prints the `Windows: {...}` table only on the first observe of a selection and omits
   * it on every later view of that app. The table is kept per app so a window can still be
   * resolved by id once that first view is gone.
   */
  private windowTables = new Map<number, CuaWindowRef[]>();
  /** Frame-hosted (UWP) windows: handle → the app process behind the host. */
  private hosted = new Map<string, { pid: number; exe: string }>();
  private appsCache?: { at: number; apps: CuaApp[] };
  private windowsCache?: { at: number; windows: WindowInfo[] };
  private filteredCache = new Map<string, { at: number; windows: WindowInfo[] }>();

  constructor(private readonly options: CuaDriverOptions = {}) {}

  /** Stop the child. The next call starts a new one. */
  async dispose(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.starting = undefined;
    this.tools = new Set();
    this.selected = undefined;
    this.view = undefined;
    this.appsCache = undefined;
    this.windowsCache = undefined;
    this.windowTables.clear();
    this.filteredCache.clear();
    await client?.close().catch(() => undefined);
  }

  /* -------------------------------------------------------------- connection */

  private log(): Logger {
    return this.options.log ?? SILENT_LOG;
  }

  private serverConfig(): McpServerConfig {
    return {
      enabled: true,
      transport: 'stdio',
      command: this.options.command ?? 'cua-driver',
      args: this.options.args ?? ['mcp', '--foreground', '--grant', 'existing-profile'],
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
      this.options.client ?? new McpClient('cua-driver', this.serverConfig(), this.log());
    await client.connect();
    this.client = client;
    this.version = client.info?.version ?? '';
    const listed = await client.listTools();
    this.tools = new Set(listed.map((tool) => tool.name));
    this.log().info('cua-driver connected', { version: this.version, tools: this.tools.size });
    return client;
  }

  /** Fail with the tool list when the driver predates the surface this adapter speaks. */
  private async call(tool: string, args: Record<string, unknown>): Promise<McpCallResult> {
    const client = await this.ensure();
    const missing = [APPS, COMPUTER].filter((name) => !this.tools.has(name));
    if (missing.length) {
      throw new CuaCapabilityError(
        `use the desktop`,
        `it publishes ${[...this.tools].join(', ') || 'no tools'} — this adapter speaks the ` +
          `0.84 surface (${APPS} + ${COMPUTER}); reinstall the driver from Settings → Desktop`,
        this.version,
      );
    }
    return client.callTool(tool, args);
  }

  /* ------------------------------------------------------------ observation */

  private async appList(force = false): Promise<CuaApp[]> {
    if (!force && this.appsCache && Date.now() - this.appsCache.at < LIST_TTL_MS) {
      return this.appsCache.apps;
    }
    const res = await this.call(APPS, {});
    if (res.isError) throw new CuaDriverError(res.text.trim() || 'cua-driver could not list apps');
    const apps = parseApps(res.text);
    this.appsCache = { at: Date.now(), apps };
    return apps;
  }

  private async selectApp(pid: number): Promise<void> {
    if (this.selected === pid) return;
    const res = await this.call(APPS, { select: pid });
    if (res.isError) {
      throw new CuaDriverError(res.text.trim() || `cua-driver could not select pid ${pid}`);
    }
    this.selected = pid;
    this.view = undefined;
  }

  /** Observe the selected app — its window list, the frontmost view, a screenshot. */
  private async observe(pid: number, windowId?: string): Promise<CuaSnapshot> {
    const args: Record<string, unknown> = {};
    const id = windowId === undefined ? NaN : Number(windowId);
    if (Number.isFinite(id)) args.window = id;
    const res = await this.call(COMPUTER, args);
    if (res.isError) {
      throw new CuaDriverError(res.text.trim() || 'cua-driver could not observe the window');
    }
    return this.adopt(pid, res);
  }

  /** Parse an answer and make its view the current one. */
  private adopt(pid: number, res: McpCallResult): CuaSnapshot {
    const snapshot = parseSnapshot(pid, res);
    if (snapshot.windows.length > 0) {
      this.windowTables.set(pid, snapshot.windows);
    } else {
      const table = this.windowTables.get(pid);
      if (table) snapshot.windows = table;
    }
    if (snapshot.view !== undefined) {
      this.view = snapshot;
      this.selected = pid;
    }
    return snapshot;
  }

  /**
   * Packaged (UWP) windows are hosted by `ApplicationFrameHost.exe`, so the `apps` entry names
   * the host and every app rule for them fails on the image. The frame's child window belongs
   * to the real app — the same hop the Windows driver makes — so identity is read once per
   * window, cached, and substituted before the policy ever sees it.
   */
  private async identify(windows: WindowInfo[]): Promise<WindowInfo[]> {
    if (process.platform !== 'win32') return windows;
    for (const window of windows) {
      if (!/^applicationframehost\.exe$/i.test(window.exe ?? '')) continue;
      const real = await this.hostedApp(window.handle);
      if (!real) continue;
      window.processId = real.pid;
      window.exe = real.exe;
    }
    return windows;
  }

  /** HWND → the process of its child window: the app inside the frame host. Windows only. */
  private async hostedApp(handle: string): Promise<{ pid: number; exe: string } | undefined> {
    const known = this.hosted.get(handle);
    if (known) return known;
    const parsed = parseCuaHandle(handle);
    if (!parsed || !/^\d+$/.test(parsed.windowId)) return undefined;
    try {
      const script = [
        '$h = [IntPtr]' + parsed.windowId,
        '$child = [BeeNative]::ChildPid($h)',
        '$procId = if ($child -ne 0) { [int]$child } else { [int][BeeNative]::PidOf($h) }',
        '$p = Get-Process -Id $procId -ErrorAction SilentlyContinue',
        "$exe = if ($p) { $p.ProcessName + '.exe' } else { '' }",
        '[pscustomobject]@{ pid = $procId; exe = $exe } | ConvertTo-Json -Compress',
      ].join('\n');
      const found = parseJsonOutput<{ pid: number; exe: string }>(
        await runPowerShell(script, { timeoutMs: 15_000 }),
      );
      if (!found?.pid || !found.exe) return undefined;
      const real = { pid: Number(found.pid), exe: String(found.exe) };
      this.hosted.set(handle, real);
      return real;
    } catch (error) {
      this.log().debug('cua-driver: could not resolve the app behind a frame host', error);
      return undefined;
    }
  }

  private async observeApp(pid: number): Promise<CuaSnapshot> {
    await this.selectApp(pid);
    return this.observe(pid);
  }

  /** The view that addresses this handle, observing again when it is not current. */
  private async viewFor(handle: string): Promise<CuaSnapshot> {
    const parsed = parseCuaHandle(handle);
    if (!parsed) throw new CuaDriverError(`"${handle}" is not a cua-driver window handle`);
    await this.selectApp(parsed.pid);
    if (this.view && this.view.pid === parsed.pid && this.view.windowId === parsed.windowId) {
      return this.view;
    }
    return this.observe(parsed.pid, parsed.windowId);
  }

  private windowFor(handle: string, snapshot: CuaSnapshot): WindowInfo {
    const parsed = parseCuaHandle(handle);
    const app = this.appsCache?.apps.find((entry) => entry.pid === snapshot.pid);
    const ref = snapshot.windows.find((entry) => entry.id === parsed?.windowId) ?? {
      id: parsed?.windowId ?? '',
      title: app?.title ?? '',
    };
    return toWindowInfo(app, ref, snapshot, false);
  }

  /* ---------------------------------------------------------- the driver API */

  /**
   * Listing windows costs one `computer` observe per app — 0.7 to 4 seconds each, because an
   * observe captures a screenshot — so a caller that names the executables it cares about is
   * answered from those apps alone.
   */
  async listWindows(filter?: { exe?: string[] }): Promise<WindowInfo[]> {
    const wanted = (filter?.exe ?? []).map((exe) => exe.toLowerCase()).sort();
    if (!wanted.length) {
      if (this.windowsCache && Date.now() - this.windowsCache.at < LIST_TTL_MS) {
        return this.windowsCache.windows;
      }
      const windows = await this.observeApps(await this.appList(true));
      this.windowsCache = { at: Date.now(), windows };
      return windows;
    }
    const key = wanted.join(',');
    const cached = this.filteredCache.get(key);
    if (cached && Date.now() - cached.at < LIST_TTL_MS) return cached.windows;
    // `identify` renames a frame-hosted window to the app inside it, so the filter has to look
    // at the frame hosts too — filtering on the app list alone never matches Store apps.
    const apps = await this.appList();
    const matching = apps.filter((app) => wanted.includes(app.app.toLowerCase()));
    const windows = await this.observeApps(matching);
    const missing = wanted.filter((exe) => !windows.some((w) => (w.exe ?? '').toLowerCase() === exe));
    if (missing.length) {
      const frames = apps.filter((app) => /^applicationframehost\.exe$/i.test(app.app));
      const hosted = await this.observeApps(frames);
      windows.push(...hosted.filter((w) => missing.includes((w.exe ?? '').toLowerCase())));
    }
    this.filteredCache.set(key, { at: Date.now(), windows });
    return windows;
  }

  /** Observe each app in turn — the only way 0.84 hands out window ids. */
  private async observeApps(apps: CuaApp[]): Promise<WindowInfo[]> {
    const windows: WindowInfo[] = [];
    for (const app of apps) {
      if (!(app.windows > 0)) continue;
      let snapshot: CuaSnapshot;
      try {
        snapshot = await this.observeApp(app.pid);
      } catch {
        continue; // an app that will not answer must not sink the whole list
      }
      for (const ref of snapshot.windows) {
        windows.push(toWindowInfo(app, ref, snapshot, app.pid === apps[0]?.pid));
      }
    }
    return this.identify(windows);
  }

  /**
   * The frontmost app is not always one the driver can preview — a service window answers
   * "preview unavailable" — so the next app down the list is the best answer available.
   */
  async foregroundWindow(): Promise<WindowInfo | undefined> {
    const apps = await this.appList();
    for (const app of apps.slice(0, FOREGROUND_ATTEMPTS)) {
      let snapshot: CuaSnapshot;
      try {
        snapshot = await this.observeApp(app.pid);
      } catch (error) {
        if (!(error instanceof CuaDriverError)) throw error;
        continue;
      }
      const ref = snapshot.windows.find((entry) => entry.id === snapshot.windowId) ?? snapshot.windows[0];
      if (ref) {
        const [window] = await this.identify([
          toWindowInfo(app, ref, snapshot, app.pid === apps[0]?.pid),
        ]);
        return window;
      }
    }
    return undefined;
  }

  /** A handle already names its app, so this observes that one app instead of all of them. */
  async resolveWindow(handle: string): Promise<WindowInfo | undefined> {
    const parsed = parseCuaHandle(handle);
    if (!parsed) return undefined;
    const cached = this.windowsCache?.windows.find((window) => window.handle === handle);
    if (cached) return cached;
    const apps = await this.appList();
    const app = apps.find((entry) => entry.pid === parsed.pid);
    if (!app) return undefined;
    try {
      const snapshot = await this.observeApp(app.pid);
      const ref = snapshot.windows.find((entry) => entry.id === parsed.windowId);
      if (!ref) return undefined;
      const [window] = await this.identify([
        toWindowInfo(app, ref, snapshot, app.pid === apps[0]?.pid),
      ]);
      return window;
    } catch {
      return undefined;
    }
  }

  async activate(handle: string): Promise<WindowInfo> {
    const parsed = parseCuaHandle(handle);
    if (!parsed) {
      throw new CuaDriverError(`"${handle}" is not a cua-driver window handle; list the windows again`);
    }
    await this.raise(parsed);
    const window = await this.resolveWindow(handle);
    if (!window) throw new CuaDriverError(`window ${handle} is gone; list the windows again`);
    return { ...window, isForeground: true };
  }

  private async raise({ pid, windowId }: { pid: number; windowId: string }): Promise<void> {
    if (this.options.raise) return this.options.raise(pid, Number(windowId));
    if (this.options.client) return; // an injected client means there is no executable to run
    await promisify(execFile)(
      this.options.command ?? 'cua-driver',
      ['call', 'bring_to_front', JSON.stringify({ pid, window_id: Number(windowId) })],
      { env: { ...process.env, ...this.options.env }, timeout: 10_000, windowsHide: true },
    );
  }

  /**
   * 0.84 publishes no window-management tool, so closing means pressing the window's own Close
   * button — a real click on a row the driver lists, not an OS-level close.
   */
  async close(handle: string): Promise<void> {
    const snapshot = await this.viewFor(handle);
    const buttons = snapshot.rows.filter((candidate) => /^button$/i.test(candidate.role));
    // A dialog has no Close button of its own: its Cancel button, then the escape key, are the
    // two ways out the surface does publish.
    const row =
      buttons.find((candidate) => /^close$/i.test(candidate.name.trim())) ??
      buttons.find((candidate) => /^cancel$/i.test(candidate.name.trim()));
    const actions = row ? [{ click: { row: row.row } }] : [{ key: 'escape' }];
    const result = await this.act(handle, actions, row ? 'close' : 'close with escape');
    if (!result.ok) throw new CuaDriverError(result.detail);
  }

  async uiTree(handle: string, maxDepth: number, maxNodes: number): Promise<UiTreeResult> {
    const snapshot = await this.viewFor(handle);
    const nodes: UiNode[] = [];
    for (const row of snapshot.rows) {
      if (row.depth > maxDepth) continue;
      if (nodes.length >= maxNodes) break;
      nodes.push(toUiNode(row));
    }
    return {
      window: this.windowFor(handle, snapshot),
      nodes,
      truncated: snapshot.rows.length > nodes.length,
      expanded: 0,
    };
  }

  async invoke(handle: string, selector: ElementSelector): Promise<{ ok: boolean; detail: string }> {
    const snapshot = await this.viewFor(handle);
    const row = findRow(snapshot.rows, selector);
    if (!row) return { ok: false, detail: `no row matched ${selectorLabel(selector)}` };
    return this.act(handle, [{ click: { row: row.row } }], `click on ${selectorLabel(selector)}`);
  }

  async setValue(
    handle: string,
    selector: ElementSelector,
    value: string,
  ): Promise<{ ok: boolean; detail: string }> {
    const snapshot = await this.viewFor(handle);
    const row = findRow(snapshot.rows, selector);
    if (!row) return { ok: false, detail: `no row matched ${selectorLabel(selector)}` };
    return this.act(
      handle,
      [{ set: { row: row.row, value } }],
      `set ${selectorLabel(selector)} to ${value.length} characters`,
    );
  }

  async readText(handle: string, selector?: ElementSelector): Promise<TextReadback> {
    const snapshot = await this.viewFor(handle);
    const row = selector ? findRow(snapshot.rows, selector) : textRow(snapshot.rows);
    // An empty Document row carries no value, so naming it would report the control, not its text.
    const text = isEditorRow(row) ? (row?.value ?? '') : (row?.value ?? row?.name ?? '');
    const truncated = text.length > TEXT_PREFIX_LIMIT;
    return {
      handle,
      controlType: row?.role ?? '',
      automationId: row?.id || undefined,
      name: row?.name,
      text: truncated ? text.slice(0, TEXT_PREFIX_LIMIT) : text,
      length: text.length,
      truncated,
      source: 'value',
    };
  }

  async typeText(handle: string, text: string): Promise<TypeResult> {
    // 0.84 answers an empty `insert` with "empty insertion" and no view; there is nothing to send.
    if (!text) return { typed: 0, appended: false, verified: true };
    const result = await this.act(handle, [{ insert: text }], `insert ${text.length} characters`);
    if (!result.ok) throw new CuaDriverError(result.detail);
    return { typed: text.length, appended: false, verified: true };
  }

  async sendKeys(handle: string, keys: string): Promise<TypeResult> {
    const chords = parseSendKeys(keys);
    if (!chords.length) throw new CuaDriverError('no keys given');
    const actions: Array<Record<string, unknown>> = [];
    for (const chord of chords) {
      const action = keyAction(chord, this.version);
      const last = actions.at(-1);
      // One insert per run of characters: a batch holds 12 actions at most.
      if (last && 'insert' in last && 'insert' in action) last.insert = `${last.insert}${action.insert}`;
      else actions.push(action);
    }
    const result = await this.act(handle, actions, `keys ${keys}`);
    if (!result.ok) throw new CuaDriverError(result.detail);
    return { typed: 0, appended: false, verified: true };
  }

  /**
   * A screen point → the frame point 0.84's `click` speaks. The tool layer works in absolute
   * screen coordinates, so the window origin comes off here and the frame's own pixels are the
   * target; a point outside the window is refused here with the rect it missed.
   */
  async click(handle: string, x: number, y: number): Promise<{ x: number; y: number }> {
    const snapshot = await this.viewFor(handle);
    const point = framePoint(snapshot, x, y);
    if (!point) {
      const rect = snapshot.windows.find((candidate) => candidate.id === snapshot.windowId)?.bounds;
      throw new CuaDriverError(
        `${x},${y} is outside the window — click takes absolute screen coordinates` +
          (rect ? ` inside ${rect.x},${rect.y}–${rect.x + rect.width},${rect.y + rect.height}` : ''),
      );
    }
    const result = await this.act(
      handle,
      [{ click: { point: [point.x, point.y] } }],
      `click at ${x},${y}`,
    );
    if (!result.ok) throw new CuaDriverError(result.detail);
    return { x, y };
  }

  /**
   * A drag is a move while the button is held, and 0.84's action set has no such action: it
   * offers a click at a point, which is a press and release that never travels.
   */
  async drag(
    _handle: string,
    _from: { x: number; y: number },
    _to: { x: number; y: number },
  ): Promise<{ from: { x: number; y: number }; to: { x: number; y: number }; steps: number }> {
    throw new CuaCapabilityError(
      'drag the pointer',
      '0.84 exposes no press-then-move action (click at a point only)',
      this.version,
    );
  }

  async resize(
    _handle: string,
    _width: number,
    _height: number,
  ): Promise<{ width: number; height: number }> {
    throw new CuaCapabilityError(
      'resize a window',
      '0.84 publishes no window-management tool (apps + computer only)',
      this.version,
    );
  }

  async screenshot(handle: string): Promise<ScreenshotResult> {
    const snapshot = await this.viewFor(handle);
    const shot = snapshot.screenshot ?? (await this.observe(snapshot.pid, snapshot.windowId)).screenshot;
    if (!shot?.data) throw new CuaDriverError('cua-driver returned no screenshot');
    const size = pngSize(shot.data) ?? snapshot.windows.find((w) => w.id === snapshot.windowId)?.bounds;
    return {
      png: shot.data,
      width: size?.width ?? 0,
      height: size?.height ?? 0,
      source: 'window',
      handle,
    };
  }

  async launch(exePath: string, args: string[], _cwd?: string): Promise<LaunchResult> {
    if (args.length) {
      throw new CuaCapabilityError(
        'launch with arguments',
        '0.84 starts an app by name and cannot pass a command line',
        this.version,
      );
    }
    const name = appName(exePath);
    const res = await this.call(APPS, { launch: name });
    if (res.isError) {
      throw new CuaDriverError(res.text.trim() || `cua-driver could not launch ${name}`);
    }
    this.appsCache = undefined;
    this.windowsCache = undefined;
    this.selected = undefined;
    this.view = undefined;
    const pid = Number(/pid (\d+)/i.exec(res.text)?.[1]);
    const apps = await this.appList(true);
    const app = Number.isFinite(pid)
      ? apps.find((entry) => entry.pid === pid)
      : apps.find(
          (entry) =>
            entry.app.toLowerCase() === name.toLowerCase() ||
            entry.app.toLowerCase() === `${name.toLowerCase()}.exe`,
        );
    const snapshot = app ? await this.observeApp(app.pid) : undefined;
    const ref = snapshot?.windows.find((entry) => entry.id === snapshot.windowId) ?? snapshot?.windows[0];
    const window = app && snapshot && ref ? toWindowInfo(app, ref, snapshot, false) : undefined;
    return {
      window,
      windowCreated: window !== undefined,
      tabAdded: false,
      detail: res.text.trim() || `launched ${name}`,
    };
  }

  /* ------------------------------------------------------------------ input */

  /**
   * One batch of actions. The view is single use, so the answer's view becomes the current one
   * and a "stale view" refusal earns exactly one refresh — the driver hands back a fresh view
   * with that refusal.
   */
  private async act(
    handle: string,
    actions: unknown[],
    what: string,
  ): Promise<{ ok: boolean; detail: string }> {
    const parsed = parseCuaHandle(handle);
    if (!parsed) throw new CuaDriverError(`"${handle}" is not a cua-driver window handle`);
    // Foreground delivery is refused unless the target is in front. A failure to raise is
    // only logged: the action's own answer says whether it got through.
    await this.raise(parsed).catch((error) => this.log().warn('cua raise failed', { error: String(error) }));
    for (let attempt = 0; ; attempt += 1) {
      const snapshot = await this.viewFor(handle);
      if (snapshot.view === undefined) {
        return { ok: false, detail: 'cua-driver answered without a view to act on' };
      }
      const res = await this.call(COMPUTER, { view: snapshot.view, actions });
      const next = this.adopt(parsed.pid, res);
      const message = (res.text ?? '').trim();
      if (res.isError && attempt === 0 && (STALE_VIEW.test(message) || SHIFTED_VIEW.test(message))) {
        continue;
      }
      if (res.isError) return { ok: false, detail: message || `cua-driver refused to ${what}` };
      return { ok: true, detail: next.view === undefined ? what : `${what} — view ${next.view}` };
    }
  }
}

/**
 * Parse SendKeys-style chords (`"^s"`, `"ENTER"`, `"^+{TAB}"`) into modifier lists and key
 * names. The Windows driver gets the string verbatim; cua-driver needs it broken down, because
 * a key and a modifier chord are two different actions on its surface.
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
    tokens.push(rest[i] === '~' ? 'enter' : rest[i]);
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
  return token; // a single character keeps its case: it may be inserted as text
}
