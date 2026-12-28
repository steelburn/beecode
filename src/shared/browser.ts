/**
 * Contract for the internal browser: the sandboxed, app-owned browser view the agent
 * drives directly instead of synthesising mouse and keyboard input on the real desktop.
 *
 * The service decides *what* to do (tools + policy + audit); the Electron main process
 * owns the view and *does* it. They talk over the same JSON-RPC pipe as everything else,
 * with the flow reversed: the service sends a `browser/exec` host request and the main
 * process answers. Nothing here imports Electron, so the service stays host-agnostic and
 * a headless transport can report the browser as unavailable.
 *
 * Why a host request and not a desktop action: this browser is sandboxed — a separate
 * in-memory session, no Node, no shell, no downloads, no popups — so driving it cannot
 * reach the operating system the way `desktop_*` can. It is the cheap, safe tier: use it
 * first, fall back to the desktop driver only for pages the user is logged into on their
 * own profile or for native apps.
 */

/** Everything the agent can ask the internal browser to do. */
import type { AnnotationEvent, BrowserAnnotation } from './browserAnnotation';

export type BrowserAction =
  | 'open'
  | 'navigate'
  | 'snapshot'
  | 'click'
  | 'type'
  | 'key'
  | 'scroll'
  | 'hover'
  | 'wait'
  | 'back'
  | 'forward'
  | 'reload'
  | 'user-agent'
  | 'screenshot'
  | 'tabs'
  | 'close'
  | 'clear';

export const BROWSER_ACTIONS: BrowserAction[] = [
  'open',
  'navigate',
  'snapshot',
  'click',
  'type',
  'key',
  'scroll',
  'hover',
  'wait',
  'back',
  'forward',
  'reload',
  'user-agent',
  'screenshot',
  'tabs',
  'close',
  'clear',
];

/** Actions that change the page or the user's session — audited as `browser-act`. */
export const BROWSER_MUTATING_ACTIONS: BrowserAction[] = [
  'open',
  'navigate',
  'click',
  'type',
  'key',
  'scroll',
  'back',
  'forward',
  'reload',
  'user-agent',
  'close',
  'clear',
];

export function isMutatingBrowserAction(action: BrowserAction): boolean {
  return BROWSER_MUTATING_ACTIONS.includes(action);
}

/* ----------------------------------------------------------------- user agent */

/**
 * User-agent presets the dock may present.
 *
 * The string itself is built here rather than passed in by the model: a free-form UA would
 * be a header-injection surface, and the one thing that actually needs fixing is that
 * Electron appends `Electron/31.0.0` and `<app>/0.1.5` to its own UA — exactly the tokens
 * bot walls key on. So `chrome` is the default and `native` is the way back.
 */
export type BrowserUserAgentPreset = 'chrome' | 'chrome-mobile' | 'native';

export const BROWSER_USER_AGENT_PRESETS: BrowserUserAgentPreset[] = ['chrome', 'chrome-mobile', 'native'];

export function isBrowserUserAgentPreset(value: unknown): value is BrowserUserAgentPreset {
  return typeof value === 'string' && BROWSER_USER_AGENT_PRESETS.includes(value as BrowserUserAgentPreset);
}

/** Chrome reports `<major>.0.0.0`; the full Chromium build number would give itself away. */
function chromeMajor(): string {
  const version = typeof process === 'undefined' ? '' : (process.versions?.chrome ?? '');
  const major = version.split('.')[0];
  return /^\d+$/.test(major) ? major : '126';
}

/** The platform token a real Chrome on this machine would send. */
function platformToken(): string {
  const platform = typeof process === 'undefined' ? 'win32' : process.platform;
  if (platform === 'darwin') return 'Macintosh; Intel Mac OS X 10_15_7';
  if (platform === 'linux') return 'X11; Linux x86_64';
  return 'Windows NT 10.0; Win64; x64';
}

/**
 * The UA string a preset presents. `native` returns `fallback` untouched, i.e. Electron's
 * own string — what a site that actually wants `Electron/…` would expect.
 */
export function browserUserAgent(preset: BrowserUserAgentPreset, fallback: string): string {
  if (preset === 'native') return fallback;
  const chrome = `AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor()}.0.0.0`;
  if (preset === 'chrome-mobile') {
    return `Mozilla/5.0 (Linux; Android 14; Pixel 8) ${chrome} Mobile Safari/537.36`;
  }
  return `Mozilla/5.0 (${platformToken()}) ${chrome} Safari/537.36`;
}

/* --------------------------------------------------------------- observations */

export interface BrowserRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * One interactive element from a snapshot. `ref` is only valid for the snapshot that
 * produced it — the agent passes it back to `browser_click` / `browser_type`, and the
 * main process re-resolves it against a fresh snapshot so a stale ref can never click the
 * wrong thing silently (it fails instead).
 */
export interface BrowserElement {
  ref: string;
  role: string;
  name: string;
  tag: string;
  value?: string;
  rect: BrowserRect;
  disabled?: boolean;
  editable?: boolean;
}

export interface BrowserSnapshot {
  tabId: string;
  url: string;
  title: string;
  loading: boolean;
  /** Visible text, condensed — this is what the model reads instead of raw HTML. */
  text: string;
  elements: BrowserElement[];
  viewport: { width: number; height: number; scrollX: number; scrollY: number };
  /** Set when text or elements were cut to stay inside the token budget. */
  truncated?: boolean;
}

export interface BrowserTabInfo {
  id: string;
  url: string;
  title: string;
  loading: boolean;
  /** True for the tab the agent is currently driving. */
  active: boolean;
  /**
   * Flushed to disk and holding no renderer process: the tab keeps its place, title and url,
   * and is rebuilt the moment something needs the page itself.
   */
  hibernated?: boolean;
  /** Last navigation failure for this tab; absent once a load succeeds. */
  error?: string;
  /**
   * The chat session whose run opened the tab. Absent for a page the user opened by hand,
   * which belongs to the workspace rather than to a conversation — and so is unmarked in
   * the rail.
   */
  sessionId?: string;
}

/**
 * A tab set parked in a workspace that is not on screen.
 *
 * Tabs never move between workspaces — a tab's workspace fixes its cookie partition and its
 * download folder when it is created — so the way back to a parked tab is the workspace it
 * belongs to. The set travels whole for that reason: the dock draws one entry per set, and
 * `tabs` is there so the entry says what is inside instead of only how many.
 */
export interface BrowserParkedSet {
  /** Workspace folder the set belongs to: what a workspace switch is asked for. */
  workspace: string;
  /** The folder's own name, because a full path would crowd out the tabs it leads back to. */
  label: string;
  tabs: BrowserTabInfo[];
  /** Tab that was in front when the workspace was left — what the entry opens. */
  activeTabId?: string;
}

/**
 * Who brought the internal browser up. The layout that suits the page depends on it: the agent
 * opens one *because* the conversation continues, the user opens one to browse instead of it.
 */
export type BrowserReveal = 'agent' | 'user';

/**
 * Who is driving the page.
 *
 * `agent` is the default and the only state the agent can put a tab back into. `user` is set
 * when the user takes the page over from the dock: the address bar becomes editable, an AI
 * cursor is hidden, and the agent's own clicks/typing are refused with a reason rather than
 * fighting the user for the same field.
 */
export type BrowserDriver = 'agent' | 'user';

/** Shown under the dock's toolbar when Google has refused to sign in from this browser. */
export const GOOGLE_SIGNIN_REFUSED_NOTICE =
  "Google does not allow sign-in from this built-in browser. Go back and use the site's own " +
  'email or username and password (use "Forgot password" if you have none).';

/**
 * True for a provider's sign-in step. The site being signed in to is the one that sent the tab
 * there, so these pages must not replace it.
 */
export function isIdentityProviderStep(url: string): boolean {
  try {
    const { hostname, pathname, searchParams } = new URL(url);
    if (['accounts.google.com', 'login.microsoftonline.com', 'login.live.com'].includes(hostname)) return true;
    // github.com is also a site of its own: only its OAuth steps belong to somebody else.
    return hostname === 'github.com' && (pathname.startsWith('/login/oauth/') ||
      pathname.startsWith('/sessions/') || (pathname === '/login' && searchParams.has('client_id')));
  } catch {
    return false;
  }
}

/** True for the "Couldn't sign you in" page Google serves to embedded browsers. */
export function isGoogleSignInRefused(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const { protocol, hostname, pathname } = new URL(url);
    return protocol === 'https:' && hostname === 'accounts.google.com' && /\/signin\/rejected\/?$/.test(pathname);
  } catch {
    return false;
  }
}

/** The external-browser sign-in the dock offers, or is running. */
export interface BrowserExternalSignIn {
  /** Host the cookies will be copied for. */
  site: string;
  browser: string;
  phase: 'offer' | 'waiting' | 'done' | 'failed';
  /** Outcome, for `done` and `failed`. Never contains cookie data. */
  message?: string;
}

export interface BrowserState {
  visible: boolean;
  externalSignIn?: BrowserExternalSignIn;
  /**
   * What made the dock appear, cleared when it goes away. The renderer splits the main area for
   * `agent` even when the user had folded the split away, and leaves that choice alone for
   * `user`.
   */
  revealedBy?: BrowserReveal;
  /**
   * Middle-clicking a dock tab closes it (`config.browser.middleClickClosesTabs`). Carried on
   * the state so the strip needs no second call through the bridge to learn the setting.
   */
  middleClickClosesTabs: boolean;
  /**
   * The tab set this state describes: the tabs of *one* workspace. A tab lives in the workspace
   * it was opened from, so an agent in another workspace gets its own strip, its own cookie
   * partition and its own `<workspace>/Downloads` folder.
   */
  tabs: BrowserTabInfo[];
  activeTabId?: string;
  /**
   * Workspace the tab set belongs to. Absent while the app is workspace-less (first-run setup):
   * those tabs share one unowned set, as they always did.
   */
  workspace?: string;
  /**
   * Tabs alive in *other* workspaces right now. They are never in `tabs` and never painted — the
   * strip only shows the set it belongs to — so this count is how the UI says they exist.
   */
  otherTabs?: number;
  /** Sets parked in other workspaces, one entry each; empty or absent when none is parked. */
  parked?: BrowserParkedSet[];
  /** UA preset the active tab presents, so a switch the agent made is visible here. */
  userAgent?: BrowserUserAgentPreset;
  /** Where the AI cursor overlay is drawn on the current page. */
  cursor: { enabled: boolean; label?: string };
  /** Last action the agent ran, so the UI can say what is happening. */
  lastAction?: { action: BrowserAction; label?: string; at: string };
  /**
   * Last page download. Downloads land in `<workspace>/Downloads` and nowhere else, so this
   * is how the UI — and the agent reading `browser_state` — finds the file that was written.
   */
  lastDownload?: BrowserDownloadInfo;
  /** Who is driving the active tab; `agent` unless the user took the page over. */
  driver: BrowserDriver;
  /** Zoom of the active tab, 1 = 100%. Restored per tab, so a switch keeps it. */
  zoom: number;
  /**
   * Last navigation failure of the active tab (a `did-fail-load` description). Cleared by the
   * next load that succeeds, so its presence means "the page you are looking at is an error
   * page, not the site".
   */
  error?: string;
}

export interface BrowserDownloadInfo {
  /** Name the page proposed. */
  filename: string;
  /** Absolute path actually written — absent when the download was refused or cancelled. */
  path?: string;
  /** `refused` means the page's file was not written at all — `reason` says why. */
  state: 'completed' | 'cancelled' | 'interrupted' | 'refused';
  /**
   * Cause of a refused download, for the dock and the agent: "no workspace" when there is no
   * folder the user agreed to write into, otherwise the write error.
   */
  reason?: string;
  at: string;
}

/* ------------------------------------------------------------------ host RPC */

export interface BrowserExecParams {
  action: BrowserAction;
  tabId?: string;
  /** Absolute http(s) URL for `open` / `navigate`. */
  url?: string;
  /** Snapshot ref (`e12`) — preferred over a raw selector. */
  ref?: string;
  /** CSS selector fallback when the agent wants to be explicit. */
  selector?: string;
  /** Viewport coordinates for a click at a point rather than at an element. */
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  deltaY?: number;
  /** Cursor label, e.g. "click Sign in" — rendered next to the AI cursor. */
  label?: string;
  /** Poll until the condition holds instead of failing immediately. */
  condition?: 'ready' | 'text';
  value?: string;
  timeoutMs?: number;
  /** Set false to skip the automatic post-action snapshot (saves tokens on long pages). */
  includeSnapshot?: boolean;
  /** UA preset for `user-agent`; defaults to `config.browser.userAgent`. */
  userAgent?: BrowserUserAgentPreset;
  /**
   * Workspace the call belongs to. Filled in by the service from the calling session, never by
   * the model: it picks the tab set — and with it the cookie partition and the download folder —
   * the action runs against. Omitted, the call falls back to the set the dock is showing.
   */
  workspace?: string;
  /** Session the call belongs to, so a tab can be traced to the run that opened it. */
  sessionId?: string;
}

export interface BrowserExecResult {
  ok: boolean;
  action: BrowserAction;
  tabId?: string;
  state?: BrowserState;
  snapshot?: BrowserSnapshot;
  screenshot?: { mimeType: string; dataBase64: string };
  /** Human-readable outcome, shown on the tool card. */
  message?: string;
  /** Set with `ok: false`; the service turns this into an `{ "error": ... }` result. */
  error?: string;
  /**
   * Tabs closed to stay under `config.browser.maxTabs`, reported on the call that caused it.
   * The agent is told instead of finding out when a later call fails on a dead id.
   */
  evicted?: string[];
  /** Description of the last load failure, when the page being read is an error page. */
  loadError?: string;
}

/* ------------------------------------------------------------- plugin host */

export interface PdfOpenParams {
  /** Absolute path to the PDF. */
  path: string;
  /** 1-based page to jump to. */
  page?: number;
  title?: string;
}

export interface PdfOpenResult {
  ok: boolean;
  path: string;
  title?: string;
  error?: string;
}

export type PdfPageSize = 'A3' | 'A4' | 'A5' | 'Letter' | 'Legal' | 'Tabloid';

export interface PdfRenderParams {
  /** Absolute output path; the host writes the PDF there. */
  path: string;
  /** Complete HTML document to print. */
  html: string;
  /** Document title written into the PDF metadata (the plugin reads it off the page). */
  title?: string;
  pageSize?: PdfPageSize;
  landscape?: boolean;
  /** Print background colours and images. Default true — reports shade table headers. */
  background?: boolean;
  marginsMm?: { top?: number; right?: number; bottom?: number; left?: number };
}

export interface PdfRenderResult {
  ok: boolean;
  path: string;
  bytes?: number;
  error?: string;
}

/**
 * Where the desktop AI marker is drawn: a screen point in virtual-desktop pixels.
 *
 * The OS pointer cannot be restyled, so the marker is the only thing on the desktop that says
 * "the agent is about to act here" — it is raised before the pointer travels, not with the click.
 * When a starting point is given the marker *travels* to (x, y) with the move arrow, so the user
 * sees the agent's cursor cross the screen instead of a glyph appearing out of nowhere.
 */
/** The glyphs the desktop marker can draw: the same six the browser's AI cursor draws. */
export type DesktopMarkerKind = 'move' | 'click' | 'drag' | 'type' | 'scroll' | 'key';

export interface DesktopMarkerParams {
  x: number;
  y: number;
  /** How long the marker stays up once it has arrived, in milliseconds. */
  ms?: number;
  /** What is about to happen there, which picks the glyph and its accent. */
  kind?: DesktopMarkerKind;
  label?: string;
  /**
   * The point the AI cursor comes *from*, in the same space as (x, y). Omitted the marker starts
   * where it was left last time, or at the real pointer on its first journey.
   */
  from?: { x: number; y: number };
  /**
   * How long the travel to (x, y) takes. Omitted it follows the pointer glide's own rule — 0.9 ms
   * a pixel, at least 160 ms and at most 520 — and 0 snaps straight to the target.
   */
  travelMs?: number;
}

/** The pointer glide's budget in milliseconds: a full-screen crossing, no more. */
export const DESKTOP_POINTER_GLIDE_MS = 520;
/** Shortest journey worth animating: a click right after the last one should not crawl. */
export const MARKER_MIN_TRAVEL_DIP = 8;
/** Floor for the travel, so even a short hop is a crossing and not a flicker. */
export const MARKER_MIN_TRAVEL_MS = 160;

/**
 * How long the marker takes to travel to its target — the rule the pointer glide uses, so the
 * agent's cursor and the OS pointer cross the screen together: 0.9 ms a DIP pixel, at least
 * 160 ms, at most the budget the driver hands over (520 by default). 0 snaps to the target.
 */
export function markerTravelMs(budget: number | undefined, distance: number): number {
  if (budget === 0) return 0;
  if (!(distance >= MARKER_MIN_TRAVEL_DIP)) return 0;
  const cap = Number(budget) > 0 ? Number(budget) : DESKTOP_POINTER_GLIDE_MS;
  return Math.max(MARKER_MIN_TRAVEL_MS, Math.min(cap, Math.round(distance * 0.9)));
}

export interface DesktopMarkerResult {
  ok: boolean;
  error?: string;
}

/** Service → main requests. Keys are JSON-RPC method names. */
export interface HostRequests {
  'browser/exec': { params: BrowserExecParams; result: BrowserExecResult };
  'desktop/marker': { params: DesktopMarkerParams; result: DesktopMarkerResult };
  'pdf/open': { params: PdfOpenParams; result: PdfOpenResult };
  'pdf/render': { params: PdfRenderParams; result: PdfRenderResult };
}

export type HostMethod = keyof HostRequests;

/**
 * Injected into the service by its transport. The stdio transport implements it over the
 * JSON-RPC pipe (service→main direction); the HTTP transport has no host and rejects.
 */
export type HostCall = <M extends HostMethod>(
  method: M,
  params: HostRequests[M]['params'],
) => Promise<HostRequests[M]['result']>;

/* -------------------------------------------------------------- renderer API */

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Renderer commands for the panel chrome (the AI cursor itself lives inside the page). */
export type BrowserPanelCommand =
  /** Sign in to the current site through an installed Chrome/Edge. User-only. */
  | { kind: 'external-signin' }
  | { kind: 'cancel-external-signin' }
  /** Open a tab because the user asked for one (dock button / shortcut), not the agent. */
  | { kind: 'open'; url?: string }
  /** Load a url in the tab that is on screen — the address bar, once the user has taken over. */
  | { kind: 'navigate'; url: string }
  | { kind: 'focus' }
  | { kind: 'close' }
  | { kind: 'close-all' }
  /**
   * The tab-strip `✕` on the Browser tab: close the browser. With pages still holding a
   * renderer the host asks whether to hibernate them (flushed to disk, back on the next open)
   * or to drop them.
   */
  | { kind: 'close-browser' }
  | { kind: 'activate-tab'; tabId: string; workspace?: string }
  | { kind: 'close-tab'; tabId: string }
  /** Right-click menu on a dock tab; main pops a native menu for it. */
  | { kind: 'tab-menu'; tabId: string }
  | { kind: 'toggle-cursor'; enabled: boolean }
  /**
   * Mark an area of the page and comment on it. Main puts the page into annotation mode;
   * the result arrives on `onAnnotation`, never as a return value.
   */
  | { kind: 'annotate'; enabled: boolean }
  /** Reload (or stop a load) from the dock's own buttons — the user, not the agent. */
  | { kind: 'reload' }
  | { kind: 'stop' }
  /** Step the active tab's zoom; `delta: 0` resets it to 100%. */
  | { kind: 'zoom'; delta: number }
  /** Hand the page to the user (address bar editable) or take it back for the agent. */
  | { kind: 'take-over'; enabled: boolean }
  /** Forget everything this browser session learned: cookies, storage, cache, live sockets. */
  | { kind: 'clear-data' }
  | { kind: 'set-bounds'; bounds: BrowserBounds };

/** Renderer-facing surface exposed on the preload bridge. */
export interface BrowserPanelApi {
  setBounds(bounds: BrowserBounds): void;
  command(command: BrowserPanelCommand): void;
  onState(listener: (state: BrowserState) => void): () => void;
  /**
   * Marked-area feedback. `ready` carries the crop and the comment the user wrote; `ended`
   * means the mark went away without one (Esc, Cancel, a navigation), so the dock can drop
   * its marking state instead of waiting forever.
   */
  onAnnotation(listener: (event: BrowserAnnotationEvent) => void): () => void;
}

/**
 * What the dock learns about a mark: the areas arrived — one event for the whole send, in the
 * order the user drew them — or nothing came back at all.
 */
export type BrowserAnnotationEvent = AnnotationEvent;

/* ------------------------------------------------------------ workspace switch */

/**
 * Service calls that move the workspace folder.
 *
 * They go straight to the service through `beecode:invoke`, which `config.set` — the call the
 * main process watches — never sees. Everything the internal browser is confined to hangs off
 * the workspace (downloads land in `<workspace>/Downloads`, cookies live in a per-workspace
 * partition), so the main process has to re-read its config and drop the stale tabs after one
 * of these returns; otherwise the dock keeps the previous folder's identity and a download is
 * refused as if no workspace had been picked.
 */
const WORKSPACE_CHANGING_METHODS: readonly string[] = ['workspace.set', 'workspace.forget'];

/** True when an RPC method changes the workspace folder the browser is confined to. */
export function changesWorkspace(method: string): boolean {
  return WORKSPACE_CHANGING_METHODS.includes(method);
}
