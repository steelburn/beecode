/**
 * The internal browser host — the only thing in beeCode that owns a web page.
 *
 * One `WebContentsView` per tab, all of them bound to the sandboxed session from
 * `session.ts`, and exactly one of them attached to the window at a time. The renderer
 * reserves a rectangle for it (`browser.setBounds`) and paints the chrome around it; the
 * page itself is a separate, sandboxed view on top, so no amount of page script can reach
 * the chat UI or the preload bridge.
 *
 * Two ways to touch the page, in this order:
 *
 *   1. Trusted input over the Chrome DevTools protocol (`Input.dispatchMouseEvent`,
 *      `Input.insertText`, `Input.dispatchKeyEvent`). Real pointer and key events, which is
 *      what frameworks with synthetic event systems actually react to.
 *   2. DOM manipulation inside the page's isolated world (`agentScript.ts`), used for
 *      reading and as a fallback when CDP is unavailable.
 *
 * The AI cursor is drawn into the page from the isolated world: it moves to the element
 * *before* the input is dispatched, so the user sees what the agent is about to do instead
 * of watching the page change under them.
 */
import {
  app,
  BrowserWindow,
  clipboard,
  Menu,
  WebContentsView,
  type DownloadItem,
  type Event as ElectronEvent,
  type MenuItemConstructorOptions,
  type ContextMenuParams,
  type NativeImage,
  type WebContents,
} from 'electron';
import type {
  BrowserAction,
  BrowserAnnotationEvent,
  BrowserBounds,
  BrowserExecParams,
  BrowserExecResult,
  BrowserExternalSignIn,
  BrowserPanelCommand,
  BrowserParkedSet,
  BrowserSnapshot,
  BrowserState,
  BrowserReveal,
  BrowserTabInfo,
  BrowserUserAgentPreset,
  BrowserDriver,
} from '../../shared/browser';
import { cookiesToImport, findInstalledBrowser, startExternalSignIn, type SignInRun } from './externalSignin';
import { isIdentityProviderStep } from '../../shared/browser';
import { browserUserAgent, isBrowserUserAgentPreset, isMutatingBrowserAction } from '../../shared/browser';
import { OFFSCREEN_ORIGIN, OFFSCREEN_SIZE, SURFACE_ACTIONS, surfaceTarget } from './surface';
import type { BrowserConfig } from '../../shared/protocol';
import { agentBootstrapSource, AGENT_WORLD_ID } from './agentScript';
import { annotateSource, cancelAnnotateSource } from './annotator';
import type { AnnotationDraft } from '../../shared/browserAnnotation';
import { cropMarks } from './annotationShots';
import { decidePopup, popupWantsBackground } from './popups';
import { browserSession, clearBrowserData } from './session';
// The scheme/host policy is Electron-free and lives in its own module (unit-tested there);
// session.ts only *uses* it. Importing it from here directly keeps that split visible.
import { isAllowedNavigation } from './sessionPolicy';
import { HibernateStore } from './hibernate';
import { LoadWatch, loadErrorText } from './loading';
import type { CloseBrowserChoice } from './closePrompt';
import { adoptableRecords, evictionVictims, nextSequence, tabInfo, type Tab } from './tabs';
import { join } from 'node:path';
import { workspaceKey, workspaceLabel } from './workspaceScope';
import { pageMenuItems, type PageMenuCommand } from './pageMenu';
import { tabMenuItems, type TabMenuCommand } from './tabMenu';
import { attachStage, detachStage, stageCovered, stageRect } from '../nativeStage';

export interface BrowserHostOptions {
  getWindow: () => BrowserWindow | null;
  /** Live browser config (tab cap, home page, cursor, scripts, persistence). */
  config: () => BrowserConfig;
  /**
   * Workspace the cookie partition belongs to. Read per tab so a workspace switch inside
   * the running app re-scopes persistence without restarting it.
   */
  workspaceRoot?: () => string | undefined;
  onState: (state: BrowserState) => void;
  /**
   * The user finished (or abandoned) a marked area. Main forwards it to the renderer,
   * which turns it into a prompt — the host itself never talks to the chat.
   */
  onAnnotation?: (event: BrowserAnnotationEvent) => void;
  /**
   * Whether the session that opened a tab is still working. Hibernation waits for `false`:
   * flushing a page to disk reloads it later, and a reload under an agent mid-task would take
   * the page state it is working with (a filled form, an open menu) away from it.
   */
  sessionBusy?: (sessionId: string) => boolean;
  /**
   * Ask what the tab-strip `✕` should do with pages that still hold a renderer. Resolves to
   * the user's answer; without it (tests, headless) the answer is `hibernate`, the one that
   * cannot lose a page.
   */
  askCloseBrowser?: (pages: number) => Promise<CloseBrowserChoice>;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

/**
 * How long a tab waits for a load a click started before the action reports back.
 * The wait itself is event-driven (`loading.ts`); this is only the ceiling.
 */
const LOAD_TIMEOUT_MS = 5000;

/** How long a hibernating tab waits for its scroll position before flushing anyway. */
const SCROLL_PROBE_MS = 250;
/** A tab set is flushed only after its pages have been left alone for this long. */
const HIBERNATE_QUIET_MS = 20_000;
/** How often a deferred flush looks again for a quiet moment. */
const HIBERNATE_RETRY_MS = 5_000;
/**
 * Floor between two "deferred" lines for one tab set. The reason flips as a run moves between
 * an action in flight and its session still working, and deduping on the reason alone put a
 * line in the log every 5 s for the whole run.
 */
const DEFER_LOG_INTERVAL_MS = 60_000;
interface Point {
  x: number;
  y: number;
}

interface Located {
  point: Point;
  rect?: { x: number; y: number; width: number; height: number };
  role?: string;
  name?: string;
  editable?: boolean;
}

/** Which gesture the AI cursor is announcing; the page draws a glyph and accent per kind. */
type CursorKind = 'click' | 'type' | 'move' | 'scroll' | 'key' | 'drag';

/** How long the cursor rests on a target before the input fires, so the move is visible. */
const CURSOR_LEAD_MS = 260;
/** Resolves after `ms`; the browser is a UI, so a few waits are part of the contract. */
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// CdpClient and the KEY_CODES table live in input.ts, where they are unit-tested.
import { keyInfo, sendClick, sendKey, type CdpClient } from './input';

/** Actions whose result carries a fresh snapshot, so the agent sees the effect immediately. */
const SNAPSHOT_ACTIONS = new Set(['open', 'navigate', 'click', 'type', 'key', 'back', 'forward', 'reload', 'user-agent']);

/** How long after a gesture the popup it opens still counts as user-initiated. */
const GESTURE_WINDOW_MS = 2_000;

/** How long a download popup may live without producing a download before it is reaped. */
const POPUP_IDLE_MS = 15_000;

/** How long a started download may go without moving a byte before its popup is reaped. */
const POPUP_STALL_MS = 30_000;

/** Ceiling on the wait for a parked view's first compositor frame (`waitForFrame`). */
const OFFSCREEN_FRAME_TIMEOUT_MS = 500;

/**
 * How often a capture that viz refused for want of a frame is repeated (`capturePage`).
 * Every retry waits for a fresh frame first, so three is already generous.
 */
const CAPTURE_RETRIES = 3;

export class BrowserHost {
  /** Every tab of every workspace; `Tab.owner` decides which tab set one belongs to. */
  private readonly tabs = new Map<string, Tab>();
  private readonly attached = new Set<string>();
  /** Active tab of each tab set, so switching workspaces brings back what was in front. */
  private readonly activeByOwner = new Map<string, string>();
  /**
   * The tab set the dock is showing. Derived from the live workspace root rather than cached, so a
   * switch can never leave the strip pointing at a set the app no longer works in.
   */
  private get owner(): string {
    return workspaceKey(this.opts.workspaceRoot?.());
  }
  /** The tab set the exec call in flight is about: the calling session's workspace. */
  private target = '';

  /**
   * Tab the user aimed at in another workspace. The click switches the workspace in the
   * renderer, which main hears about asynchronously, so the aim waits here instead of being
   * dropped on the way.
   */
  private pendingActivation?: { owner: string; tabId: string };
  /** Active tab of the set on screen. */
  private get activeId(): string | undefined {
    return this.activeByOwner.get(this.owner);
  }
  private bounds: BrowserBounds = { x: 0, y: 0, width: 0, height: 0 };
  private visible = false;
  /** Who brought the dock up last; the renderer splits the main area only for the agent. */
  private revealedBy?: BrowserReveal;
  /** Invisible window that lends a painting surface to a page the app window is not showing. */
  private holder?: BrowserWindow;
  /** Tabs parked on that holder right now; `syncView` must leave them alone. */
  private readonly parked = new Set<string>();
  private cursorOverride?: boolean;

  /** The mark in flight: a second one, a tab switch or a hide tears the first down. */
  private annotation?: { tabId: string; cancel: () => void };
  private sequence = 0;
  private lastAction?: BrowserState['lastAction'];
  private lastDownload?: BrowserState['lastDownload'];
  private disposed = false;
  /** Who is driving each tab set: `user` once the dock hands the page over. */
  private readonly driverByOwner = new Map<string, 'agent' | 'user'>();
  /** Load state per tab — is it loading, did it fail — awaitable instead of polled. */
  private readonly loads = new Map<string, LoadWatch>();
  /** Where a hibernated tab lives while it holds no renderer process. */
  private readonly store = new HibernateStore(join(app.getPath('userData'), 'browser-tabs'));
  /** Workspace that was on screen last, so a switch knows which set just went out of sight. */
  private lastOwner = '';
  /** Tabs closed by the cap during the call in flight, reported on its result. */
  private evictedOnOpen: string[] = [];
  /** Agent actions inside `exec` right now — a page must not be flushed out from under one. */
  private execDepth = 0;
  /** Tab-set flushes put off because something was still using the pages, by owner. */
  private readonly deferredFlush = new Map<string, NodeJS.Timeout>();
  /** Last reason logged per workspace, so a retry loop does not repeat itself. */
  private readonly deferLogged = new Map<string, string>();

  /** When that reason was last logged, so a changing reason cannot flood the log either. */
  private readonly deferLoggedAt = new Map<string, number>();

  /** Tab sets whose flushed records have been read back this run. */
  private readonly adopted = new Set<string>();

  constructor(private readonly opts: BrowserHostOptions) {
    this.target = this.owner;
    this.lastOwner = this.owner;
  }

  /* -------------------------------------------------------- external sign-in */

  /** The one sign-in in flight, or the outcome of the last, tied to the tab that asked. */
  private signIn?: { tabId: string; view: BrowserExternalSignIn; run?: SignInRun };

  private signInState(tab: Tab | undefined): BrowserExternalSignIn | undefined {
    const current = this.signIn;
    // A running sign-in stays visible on every tab, so it can always be cancelled.
    if (current?.run) return current.view;
    if (!tab) return undefined;
    if (current && current.tabId === tab.id) return current.view;
    if (!tab.siteUrl) return undefined;
    const browser = findInstalledBrowser();
    return browser ? { site: new URL(tab.siteUrl).hostname, browser: browser.name, phase: 'offer' } : undefined;
  }

  private async externalSignIn(): Promise<void> {
    const tab = this.activeTab(this.owner);
    const browser = findInstalledBrowser();
    if (this.signIn?.run || !browser || !tab?.view || !tab.siteUrl) return;
    const siteUrl = tab.siteUrl;
    // Taken now: the import must reach this workspace's session even if the user moves on.
    const ses = tab.view.webContents.session;
    const view: BrowserExternalSignIn = { site: new URL(siteUrl).hostname, browser: browser.name, phase: 'waiting' };
    const current: NonNullable<BrowserHost['signIn']> = { tabId: tab.id, view };
    this.signIn = current;
    try {
      current.run = startExternalSignIn(browser, siteUrl, app.getPath('temp'));
      this.emit();
      const cookies = cookiesToImport(await current.run.cookies, siteUrl);
      if (this.signIn !== current) return;
      let imported = 0;
      for (const cookie of cookies) {
        // The reason is dropped on purpose: it can quote the cookie.
        await ses.cookies.set(cookie).then(() => (imported += 1), () => undefined);
      }
      await ses.cookies.flushStore();
      if (!imported) {
        throw new Error('no lasting login cookie was found. Tick "Stay signed in" if the site offers it');
      }
      current.view = { ...view, phase: 'done', message: `Copied the sign-in for ${view.site}.` };
      this.opts.log?.('info', `[browser] external sign-in: imported ${imported} cookie(s) for ${view.site}`);
      await tab.view?.webContents.loadURL(siteUrl).catch(() => undefined);
    } catch (error) {
      if (this.signIn !== current) return;
      current.view = { ...view, phase: 'failed', message: `Sign-in was not copied: ${messageOf(error)}.` };
      this.opts.log?.('warn', `[browser] external sign-in failed: ${messageOf(error)}`);
    }
    current.run = undefined;
    this.emit();
  }

  private cancelExternalSignIn(): void {
    const run = this.signIn?.run;
    this.signIn = undefined;
    run?.cancel();
  }

  /* ------------------------------------------------------------------- state */

  /** State of the tab set the dock is showing. */
  state(): BrowserState {
    // Opening the dock is the first time a workspace is read. The constructor already counts
    // the starting workspace as current, so `resetWorkspace` never fires for it and the set
    // the previous run flushed stayed invisible until the user switched away and back.
    this.ensureAdopted(this.owner);
    return this.stateFor(this.owner);
  }

  /**
   * State of one tab set: its tabs, its active tab, and how many tabs are alive elsewhere.
   *
   * Per set rather than global on purpose. The agent reading `browser_state` must see the tabs of
   * *its* workspace — never a page another session left open, and never a `tabId` it may not use.
   */
  private stateFor(owner: string): BrowserState {
    const active = this.activeByOwner.get(owner);
    const tabs = this.tabsOf(owner).map((tab) => tabInfo(tab, active));
    const shown = active ? this.tabs.get(active) : undefined;
    const root = this.tabs.get(active ?? '')?.root;
    const parked = this.parkedSets(owner);
    return {
      visible: this.visible,
      revealedBy: this.revealedBy,
      middleClickClosesTabs: this.opts.config().middleClickClosesTabs,
      tabs,
      activeTabId: active,
      driver: this.driverByOwner.get(owner) ?? 'agent',
      zoom: shown?.zoom ?? 1,
      ...(shown?.error ? { error: shown.error } : {}),
      ...(root ? { workspace: root } : {}),
      externalSignIn: this.signInState(this.activeTab(owner)),
      otherTabs: this.tabs.size - tabs.length,
      ...(parked.length ? { parked } : {}),
      userAgent: this.tabs.get(active ?? '')?.userAgentPreset ?? this.opts.config().userAgent,
      cursor: { enabled: this.cursorOn(), label: this.lastAction?.label },
      lastAction: this.lastAction,
      lastDownload: this.lastDownload,
    };
  }

  /** Tabs of one set, oldest use first — the order the strip paints. */
  private tabsOf(owner: string): Tab[] {
    return [...this.tabs.values()].filter((tab) => tab.owner === owner);
  }

  /**
   * Sets parked in other workspaces, so the dock can offer a way back to them.
   *
   * A set with no workspace is left out on purpose: the app has no folder to switch to, so an
   * entry could not be honoured — `otherTabs` still counts its tabs.
   */
  private parkedSets(owner: string): BrowserParkedSet[] {
    const byOwner = new Map<string, Tab[]>();
    for (const tab of this.tabs.values()) {
      if (tab.owner === owner) continue;
      const list = byOwner.get(tab.owner);
      if (list) list.push(tab);
      else byOwner.set(tab.owner, [tab]);
    }
    const sets: BrowserParkedSet[] = [];
    for (const [key, tabs] of byOwner) {
      const root = tabs[0]?.root;
      if (!root) continue;
      const activeId = this.activeByOwner.get(key);
      sets.push({
        workspace: root,
        label: workspaceLabel(root),
        tabs: tabs.map((tab) => tabInfo(tab, activeId)),
        ...(activeId && tabs.some((tab) => tab.id === activeId) ? { activeTabId: activeId } : {}),
      });
    }
    // Sorted by name so two identical repaints draw the entries in the same order.
    return sets.sort((a, b) => a.label.localeCompare(b.label));
  }

  /** Apply a parked click once its workspace is on screen; a stale aim is just forgotten. */
  private settlePendingActivation(): void {
    const pending = this.pendingActivation;
    if (!pending || pending.owner !== this.owner) return;
    this.pendingActivation = undefined;
    const tab = this.tabs.get(pending.tabId);
    if (!tab || tab.owner !== this.owner) return;
    this.activate(tab.id);
  }

  /** Active tab id of a set — `this.target` by default: the call in flight. */
  private activeIdOf(owner = this.target): string | undefined {
    return this.activeByOwner.get(owner);
  }

  /** State of the set this exec call is about — the agent's workspace, not necessarily the dock's. */
  private scopedState(): BrowserState {
    return this.stateFor(this.target);
  }

  private emit(): void {
    this.opts.onState(this.state());
  }

  private cursorOn(): boolean {
    return this.cursorOverride ?? this.opts.config().showCursor;
  }

  /* ------------------------------------------------------------------ chrome */

  setBounds(bounds: BrowserBounds): void {
    const next = {
      x: Math.round(Number(bounds?.x) || 0),
      y: Math.round(Number(bounds?.y) || 0),
      width: Math.round(Number(bounds?.width) || 0),
      height: Math.round(Number(bounds?.height) || 0),
    };
    this.bounds = next;
    // Always resync, even when the numbers repeat. A report that arrives while the window is
    // occluded — or while it is coming back from minimized or a resize — can be applied to
    // `bounds` without the attached view following it, and a skipped resync on the next
    // identical report would then leave the page painted over the dock chrome for good.
    this.syncView();
  }

  /**
   * The rectangle the page view is painted into right now, and whether it is attached at all.
   * Read-only: the boot smoke uses it to prove the reported rectangle follows the dock's box.
   */
  boundsNow(): BrowserBounds & { attached: boolean } {
    return { ...this.bounds, attached: this.attached.size > 0 };
  }

  command(command: BrowserPanelCommand): void {
    switch (command.kind) {
      case 'open':
        this.openFromUser(command.url);
        return;
      case 'reload': {
        const tab = this.activeTab(this.owner);
        if (tab) this.page(tab).webContents.reload();
        return;
      }
      case 'stop': {
        const tab = this.activeTab(this.owner);
        if (tab?.view && !tab.hibernated) tab.view.webContents.stop();
        return;
      }
      case 'close-browser': {
        // The tab-strip `✕`: hiding is not enough — the pages still hold a renderer, and what
        // becomes of them is the question `closeBrowser` asks.
        void this.closeBrowser();
        return;
      }
      case 'zoom': {
        const tab = this.activeTab(this.owner);
        if (tab) this.setZoom(tab, command.delta);
        return;
      }
      case 'take-over':
        this.setDriver(this.owner, command.enabled ? 'user' : 'agent');
        return;
      case 'external-signin':
        void this.externalSignIn();
        return;
      case 'cancel-external-signin':
        this.cancelExternalSignIn();
        this.emit();
        return;
      case 'clear-data':
        void this.clearData();
        return;
      case 'navigate': {
        // The address bar, once the user has taken the page over. No tab open means the dock is
        // empty, which is an `open`; otherwise the url replaces the page that is on screen.
        let target: string;
        try {
          target = this.normalizeUrl(command.url.trim());
        } catch (error) {
          this.opts.log?.('warn', `[browser] ${messageOf(error)}`);
          return;
        }
        const tab = this.activeTab(this.owner);
        if (!tab) {
          this.openFromUser(target);
          return;
        }
        void this.load(tab, target)
          .catch((error) => this.opts.log?.('warn', `[browser] ${messageOf(error)}`))
          .finally(() => this.emit());
        this.emit();
        return;
      }
      case 'set-bounds':
        this.setBounds(command.bounds);
        return;
      case 'focus': {
        const tab = this.activeTab(this.owner);
        if (tab) this.page(tab).webContents.focus();
        return;
      }
      case 'close':
        this.hide();
        return;
      case 'close-all':
        this.closeAll();
        return;
      case 'activate-tab':
        // A tab of another workspace cannot come forward on its own: its workspace has to be
        // on screen first, so remember the aim and let the switch settle it.
        if (command.workspace && workspaceKey(command.workspace) !== this.owner) {
          this.pendingActivation = { owner: workspaceKey(command.workspace), tabId: command.tabId };
          return;
        }
        this.activate(command.tabId);
        this.emit();
        return;
      case 'close-tab':
        this.closeTab(command.tabId);
        this.emit();
        return;
      case 'tab-menu':
        this.showTabMenu(command.tabId);
        return;
      case 'annotate':
        this.setAnnotation(command.enabled);
        return;
      case 'toggle-cursor':
        this.cursorOverride = command.enabled;
        for (const tab of this.tabsOf(this.owner)) void this.paintCursor(tab).catch(() => undefined);
        this.emit();
        return;
      default:
        return;
    }
  }

  /** Stop painting the view (the renderer collapsed the dock) without losing the tabs. */
  hide(): void {
    this.cancelAnnotation();
    this.visible = false;
    this.revealedBy = undefined;
    this.syncView();
    this.emit();
  }

  /**
   * Open a tab because the user asked for one (dock button, shortcut, or a link that asked for a
   * new window). Fire and forget: the renderer learns the result from the state event, not from a
   * reply.
   */
  private openFromUser(url?: string, background = false): void {
    // The button and the shortcut mean "bring the browser back": with pages asleep in the set
    // that is the set, not a home tab piled on top of what the user was keeping. An explicit
    // url still opens that page.
    if (!url?.trim() && this.showExisting()) return;
    let target: string;
    try {
      target = this.normalizeUrl(url?.trim() || this.opts.config().homeUrl);
    } catch (error) {
      this.opts.log?.('warn', `[browser] ${messageOf(error)}`);
      return;
    }
    const tab = this.createTab(target, this.opts.workspaceRoot?.());
    this.visible = true;
    this.revealedBy = 'user';
    // A ctrl-clicked link opens behind the tab the person is looking at; everything else takes
    // the focus, the way a browser's own strip behaves.
    if (!background) this.activate(tab.id);
    void this.load(tab, target)
      .catch((error) => this.opts.log?.('warn', `[browser] ${messageOf(error)}`))
      .finally(() => this.emit());
    this.emit();
  }

  /**
   * Bring the dock back to the set it already has, sleeping tabs included, waking the active
   * one. False when the set is empty, so the caller opens a home tab instead.
   */
  private showExisting(): boolean {
    const tabs = this.tabsOf(this.owner);
    if (tabs.length === 0) return false;
    const tab = this.activeTab(this.owner) ?? tabs[tabs.length - 1];
    this.visible = true;
    this.revealedBy = 'user';
    this.activeByOwner.set(this.owner, tab.id);
    tab.lastUsed = Date.now();
    // Waking has to happen before the sync: `syncView` attaches only the views it finds, and a
    // sleeper has none yet.
    this.page(tab);
    this.syncView();
    this.emit();
    return true;
  }

  /* -------------------------------------------------------------------- exec */

  async exec(params: BrowserExecParams): Promise<BrowserExecResult> {
    const action = params.action;
    // One tab set for the whole call: the workspace of the session that asked. Fixed here, once,
    // so no helper below can address the set the dock happens to be showing instead.
    this.target = workspaceKey(params.workspace ?? this.opts.workspaceRoot?.());
    this.execDepth += 1;
    try {
      if (this.disposed) return { ok: false, action, error: 'the internal browser is closed' };
      if (!this.opts.config().enabled) {
        return { ok: false, action, error: 'the internal browser is disabled (config.browser.enabled = false)' };
      }
      if (this.driverByOwner.get(this.target) === 'user' && isMutatingBrowserAction(action)) {
        // The user has the page. An agent click would land on whatever they are reading, or
        // worse on the field they are typing into, so the call is refused with a reason
        // instead. Reading the page still works: that is not a fight.
        return {
          ok: false,
          action,
          error: 'the user has taken this page over from the dock, so browser input is paused — read-only actions (snapshot, screenshot, tabs) still work',
        };
      }
      // A surface-bound action parks the tab on the offscreen holder first (see
      // `withSurface`); everything else runs against the page where it already is.
      const result = await this.onSurface(action, params, () => this.dispatch(params));
      this.emit();
      return result;
    } catch (error) {
      this.emit();
      return { ok: false, action, tabId: this.activeIdOf(this.target), error: messageOf(error) };
    } finally {
      this.execDepth -= 1;
    }
  }

  private async dispatch(params: BrowserExecParams): Promise<BrowserExecResult> {
    const action = params.action;
    // Driving a page is not the same as showing it. Only `open` — the agent explicitly asking
    // for a page someone should look at — brings the dock on screen; `navigate`, `click`,
    // `type` and the rest act on whatever surface the tab already has. A collapsed dock then
    // stays collapsed (the renderer follows `state.visible` and reports no bounds, so
    // `syncView` keeps the view detached) while the page keeps running — see the
    // `backgroundThrottling: false` in `createTab`. That is what lets the agent work while the
    // user is elsewhere in the app; `capture` is how it then sees the page. Actions that need
    // a painting surface still run: the tab is parked offscreen for the duration of the call.
    // Only the set on screen can be revealed: an agent working in another workspace opens its
    // tab behind the scenes and the dock keeps showing the workspace the user is looking at.
    if (action === 'open' && this.target === this.owner) {
      this.visible = true;
      this.revealedBy = 'agent';
    }

    switch (action) {
      case 'open': {
        const url = this.normalizeUrl(params.url);
        const tab = this.createTab(url, params.workspace ?? this.opts.workspaceRoot?.(), params.sessionId);
        this.activate(tab.id);
        await this.load(tab, url);
        return await this.result(params, tab, `opened ${tab.url || 'a new tab'}`);
      }
      case 'navigate': {
        const tab = this.requireActive(params.tabId);
        const url = this.normalizeUrl(params.url ?? this.opts.config().homeUrl);
        await this.load(tab, url);
        return await this.result(params, tab, `navigated to ${tab.url}`);
      }
      case 'snapshot': {
        const tab = this.requireActive(params.tabId);
        const snapshot = await this.snapshot(tab);
        return {
          ok: true,
          action,
          tabId: tab.id,
          state: this.scopedState(),
          snapshot,
          message: `${snapshot.elements.length} interactive element(s), ${snapshot.text.length} characters of text`,
        };
      }
      case 'click':
        return this.click(params);
      case 'type':
        return this.type(params);
      case 'key':
        return this.pressKey(params);
      case 'scroll':
        return this.scroll(params);
      case 'hover':
        return this.hover(params);
      case 'wait':
        return this.waitFor(params);
      case 'back':
      case 'forward': {
        const tab = this.requireActive(params.tabId);
        const history = this.page(tab).webContents.navigationHistory;
        const can = action === 'back' ? history.canGoBack() : history.canGoForward();
        if (!can) return { ok: false, action, tabId: tab.id, error: `cannot go ${action}: no history` };
        if (action === 'back') history.goBack();
        else history.goForward();
        await this.settle(tab);
        return await this.result(params, tab, `${action === 'back' ? 'went back' : 'went forward'} to ${tab.url}`);
      }
      case 'reload': {
        const tab = this.requireActive(params.tabId);
        this.page(tab).webContents.reload();
        await this.settle(tab);
        return await this.result(params, tab, `reloaded ${tab.url}`);
      }
      case 'user-agent': {
        const tab = this.requireActive(params.tabId);
        const preset = params.userAgent ?? this.opts.config().userAgent;
        // Presets only, and never raw UA text: reject anything else at this boundary so
        // the tab cannot record a preset that was not the one actually applied.
        if (!isBrowserUserAgentPreset(preset)) {
          return {
            ok: false,
            action,
            tabId: tab.id,
            error: `unknown user agent preset: ${String(preset)} (use chrome, chrome-mobile or native)`,
          };
        }
        tab.userAgentPreset = preset;
        this.page(tab).webContents.setUserAgent(browserUserAgent(preset, app.userAgentFallback));
        // navigator.userAgent is fixed per document, so the switch only takes effect on the
        // next load. A reload is not enough: it re-creates the document from the cached block
        // page and leaves it on screen (measured), so the tab is re-navigated instead.
        await this.page(tab).webContents.loadURL(tab.url);
        await this.settle(tab);
        return await this.result(params, tab, `user agent is now ${preset}`);
      }
      case 'screenshot': {
        const tab = this.requireActive(params.tabId);
        const image = await this.capturePage(this.page(tab).webContents);
        const dataBase64 = image.toPNG().toString('base64');
        return {
          ok: true,
          action,
          tabId: tab.id,
          state: this.scopedState(),
          screenshot: { mimeType: 'image/png', dataBase64 },
          message: `captured ${image.getSize().width}x${image.getSize().height} px`,
        };
      }
      case 'clear': {
        await this.clearData();
        return await this.result(
          params,
          undefined,
          'cleared the browser session: cookies, storage, cache, open connections and flushed tabs',
        );
      }
      case 'tabs':
        return {
          ok: true,
          action,
          tabId: this.activeIdOf(this.target),
          state: this.scopedState(),
          message: `${this.tabsOf(this.target).length} tab(s)`,
        };
      case 'close': {
        const tabId = params.tabId ?? this.activeIdOf(this.target);
        if (!tabId) return { ok: true, action, message: 'no tabs open' };
        this.closeTab(tabId);
        return {
          ok: true,
          action,
          tabId: this.activeIdOf(this.target),
          state: this.scopedState(),
          message: `closed ${tabId}`,
        };
      }
      default:
        return { ok: false, action, error: `unsupported browser action "${action}"` };
    }
  }

  /* ------------------------------------------------------------- interaction */

  private async click(params: BrowserExecParams): Promise<BrowserExecResult> {
    const tab = this.requireActive(params.tabId);
    const located = await this.locate(tab, params);
    await this.moveCursor(tab, located, params.label ?? `click ${located.name ?? located.role ?? 'element'}`, 'click');
    await delay(this.cursorOn() ? CURSOR_LEAD_MS : 0);

    const target = { ref: params.ref, selector: params.selector };
    // Armed before the input, not just after: the page runs its own click handler while
    // `dispatchClick` is still in flight, so a deadline set afterwards would deny the very
    // popup that click asked for. The re-arm below starts the window at the click the page saw.
    this.armGesture(tab);
    const trusted = await this.dispatchClick(tab, located.point);
    if (trusted) this.armGesture(tab);
    if (!trusted) {
      if (!params.ref && !params.selector) {
        return {
          ok: false,
          action: 'click',
          tabId: tab.id,
          error: 'coordinate clicks need the DevTools protocol, which is unavailable',
        };
      }
      const fallback = await this.run<{ ok: boolean; error?: string }>(
        tab,
        `return B.domClick(${JSON.stringify(target)});`,
        { gesture: true },
      );
      if (!fallback?.ok) {
        return { ok: false, action: 'click', tabId: tab.id, error: fallback?.error ?? 'click failed' };
      }
      this.armGesture(tab);
    }
    await delay(180);
    return await this.result(params, tab, `clicked ${located.name ?? located.role ?? 'element'}`);
  }

  private async type(params: BrowserExecParams): Promise<BrowserExecResult> {
    const tab = this.requireActive(params.tabId);
    const text = params.text ?? '';
    const located = await this.locate(tab, params);
    await this.moveCursor(tab, located, params.label ?? `type into ${located.name ?? 'field'}`, 'type');

    // Focus first: insertText only reaches the focused element, and a page may have its own
    // idea of what "focused" means until it sees a click.
    await this.dispatchClick(tab, located.point);
    await delay(this.cursorOn() ? CURSOR_LEAD_MS : 0);

    const client = await this.cdp(tab);
    if (client) {
      await client.sendCommand('Input.insertText', { text });
    } else {
      const fallback = await this.run<{ ok: boolean; error?: string }>(
        tab,
        `return B.domType(${JSON.stringify({ ref: params.ref, selector: params.selector })}, ${JSON.stringify(text)});`,
      );
      if (!fallback?.ok) {
        return { ok: false, action: 'type', tabId: tab.id, error: fallback?.error ?? 'typing failed' };
      }
    }
    await delay(120);
    return await this.result(params, tab, `typed ${text.length} character(s) into ${located.name ?? 'the focused field'}`);
  }

  private async pressKey(params: BrowserExecParams): Promise<BrowserExecResult> {
    const tab = this.requireActive(params.tabId);
    const key = params.key ?? 'Enter';
    // A keystroke lands on whatever holds focus, so the AI cursor is parked on it first: the
    // user has to see where the key is aimed before it fires, not only afterwards. Nothing
    // focused means the key acts on the page itself, and there is no element to point at.
    const focused = await this.run<Located & { ok: boolean }>(tab, 'return B.focusTarget();').catch(() => undefined);
    if (focused?.ok) {
      await this.moveCursor(tab, focused, params.label ?? `press ${key}`, 'key');
      await delay(this.cursorOn() ? CURSOR_LEAD_MS : 0);
    }
    const client = await this.cdp(tab);
    let ok = false;
    // `keyInfo` is alias- and case-tolerant: the model cannot see the table, and a silent
    // no-op reads like a broken page.
    const info = keyInfo(params.key);
    if (client && info) {
      await sendKey(client, info);
      ok = true;
      this.armGesture(tab);
    } else {
      const fallback = await this.run<{ ok: boolean; error?: string }>(
        tab,
        `return B.domKey(${JSON.stringify(key)});`,
        { gesture: true },
      );
      ok = fallback?.ok === true;
      if (!ok) return { ok: false, action: 'key', tabId: tab.id, error: fallback?.error ?? `key "${key}" is not supported` };
      this.armGesture(tab);
    }
    // A key can start a navigation, so wait for the page to go quiet — the event, not a flat
    // 200 ms that was wrong for every page at once.
    await this.settle(tab);
    return await this.result(params, tab, `pressed ${key}`);
  }

  private async scroll(params: BrowserExecParams): Promise<BrowserExecResult> {
    const tab = this.requireActive(params.tabId);
    const deltaY = Number.isFinite(params.deltaY) ? Number(params.deltaY) : 600;
    const client = await this.cdp(tab);
    if (client) {
      const viewport = this.bounds;
      // The wheel turns where the pointer stands, which for a scroll with no target is the
      // middle of the viewport: the AI cursor goes there first so the scroll has a visible
      // origin instead of the page moving on its own.
      const spot = {
        x: Math.max(1, Math.round(viewport.width / 2)),
        y: Math.max(1, Math.round(viewport.height / 2)),
      };
      await this.moveCursorTo(tab, spot, null, `scroll ${deltaY < 0 ? 'up' : 'down'}`, 'scroll');
      await delay(this.cursorOn() ? CURSOR_LEAD_MS : 0);
      await client.sendCommand('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: spot.x,
        y: spot.y,
        deltaX: 0,
        deltaY,
      });
    } else {
      await this.run(tab, `return B.domScroll(${JSON.stringify(deltaY)});`);
    }
    await delay(180);
    return await this.result(params, tab, `scrolled ${deltaY > 0 ? 'down' : 'up'} ${Math.abs(deltaY)} px`);
  }

  private async hover(params: BrowserExecParams): Promise<BrowserExecResult> {
    const tab = this.requireActive(params.tabId);
    const located = await this.locate(tab, params);
    await this.moveCursor(tab, located, params.label ?? `hover ${located.name ?? 'element'}`, 'move');
    await delay(this.cursorOn() ? CURSOR_LEAD_MS : 0);
    const client = await this.cdp(tab);
    if (client) {
      await client.sendCommand('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: located.point.x,
        y: located.point.y,
        button: 'none',
      });
    }
    return await this.result(params, tab, `moved to ${located.name ?? located.role ?? 'element'}`, false);
  }

  /**
   * Poll the page until a condition holds. Polling lives here rather than in the page so a
   * pending `wait` can never outlive the tool call or keep a document busy.
   */
  private async waitFor(params: BrowserExecParams): Promise<BrowserExecResult> {
    const tab = this.requireActive(params.tabId);
    const condition = params.condition ?? 'ready';
    const needle = (params.value ?? params.text ?? '').toLowerCase();
    const timeout = Math.min(Math.max(params.timeoutMs ?? 8000, 250), 60_000);
    const started = Date.now();

    while (Date.now() - started < timeout) {
      if (this.page(tab).webContents.isDestroyed()) break;
      if (condition === 'text') {
        const probe = await this.snapshot(tab).catch(() => undefined);
        if (probe && needle && probe.text.toLowerCase().includes(needle)) {
          return await this.result(params, tab, `text "${needle}" appeared after ${Date.now() - started}ms`, false);
        }
      } else {
        const ready = await this.run<{ ready: boolean }>(
          tab,
          `return { ready: document.readyState === 'complete' };`,
        ).catch(() => undefined);
        if (ready?.ready === true && !tab.loading) {
          return await this.result(params, tab, `page ready after ${Date.now() - started}ms`, false);
        }
      }
      await delay(250);
    }
    return {
      ok: false,
      action: 'wait',
      tabId: tab.id,
      error:
        condition === 'text'
          ? `text "${needle}" did not appear within ${timeout}ms`
          : `page was not ready within ${timeout}ms`,
    };
  }

  /* ------------------------------------------------------------------ helpers */

  private async result(
    params: BrowserExecParams,
    tab: Tab | undefined,
    message: string,
    withSnapshot = true,
  ): Promise<BrowserExecResult> {
    this.lastAction = { action: params.action, label: params.label, at: new Date().toISOString() };
    // A tab closed to stay under `maxTabs` is this call's doing, so this call says so; the
    // agent should never have to infer it from a later `unknown tab`.
    const evicted = this.evictedOnOpen;
    this.evictedOnOpen = [];
    const evictionNote =
      evicted.length > 0 ? ` (closed ${evicted.join(', ')} to stay within the tab cap)` : '';
    message += evictionNote;
    const result: BrowserExecResult = {
      ok: true,
      action: params.action,
      tabId: tab?.id ?? this.activeIdOf(this.target),
      state: this.scopedState(),
      message,
      ...(evicted.length > 0 ? { evicted } : {}),
    };
    // Reading the page back right after an action saves the agent a round trip and shows it
    // the effect of what it just did. Never fatal: a page mid-navigation has no DOM yet.
    if (withSnapshot && params.includeSnapshot !== false && tab && SNAPSHOT_ACTIONS.has(params.action)) {
      const snapshot = await this.snapshot(tab).catch(() => undefined);
      if (snapshot) result.snapshot = snapshot;
    }
    return result;
  }

  /** Remember that the page was just driven, so a popup it opens is treated as user intent. */
  private armGesture(tab: Tab): void {
    tab.gestureUntil = Date.now() + GESTURE_WINDOW_MS;
  }

  /** Same window, for input the person sent: a popup it causes opens a tab of ours. */
  private armUserGesture(tab: Tab): void {
    tab.userGestureUntil = Date.now() + GESTURE_WINDOW_MS;
  }

  /**
   * A download popup is a courier, not a window. It is hidden the moment it exists, its own
   * popups are refused, and it is destroyed once the download it started is finished with it.
   * The deadline follows the bytes rather than the clock: every chunk that arrives buys the
   * window another stall window, so a large slow file is never cut off mid-transfer, while a
   * transfer that stops moving does not keep a hidden window (and its session listener) alive.
   * A popup that never produced a download at all is reaped after the idle grace. That keeps
   * the one thing the dock wants from it (the request that becomes a file) and nothing else:
   * no stray window, no second place to browse, no silently reaped leak.
   */
  private reapPopup(win: BrowserWindow, url: string): void {
    const contents = win.webContents;
    const session = contents.session;
    win.hide();
    // Chromium may still ask the native window to show once it has a document.
    win.once('show', () => win.hide());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event, target) => {
      if (!isAllowedNavigation(target)) event.preventDefault();
    });

    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let item: DownloadItem | undefined;
    let moved = 0;

    const wait = (ms: number, why: string): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => close(why), ms);
    };
    const close = (why: string): void => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      session.removeListener('will-download', onDownload);
      item?.removeListener('updated', onProgress);
      if (!win.isDestroyed()) win.destroy();
      const level = why === 'download settled' ? 'info' : 'warn';
      this.opts.log?.(level, `[browser] download popup closed (${why}): ${url}`);
    };
    // Only bytes that actually arrive buy the window more time; a pause or a stall does not.
    const onProgress = (_event: ElectronEvent, state: string): void => {
      if (state === 'interrupted') {
        close('download interrupted');
        return;
      }
      const received = item?.getReceivedBytes() ?? 0;
      if (received <= moved) return;
      moved = received;
      wait(POPUP_STALL_MS, 'download stalled');
    };
    // The session hears about every download in the app; only the one this popup started counts.
    const onDownload = (_event: ElectronEvent, download: DownloadItem, initiator?: WebContents): void => {
      if (initiator && initiator.id !== contents.id) return;
      item = download;
      moved = download.getReceivedBytes();
      download.on('updated', onProgress);
      download.once('done', () => close('download settled'));
      wait(POPUP_STALL_MS, 'download stalled');
    };

    wait(POPUP_IDLE_MS, 'no download started');
    session.on('will-download', onDownload);
    contents.once('destroyed', () => {
      done = true;
      if (timer) clearTimeout(timer);
      session.removeListener('will-download', onDownload);
      item?.removeListener('updated', onProgress);
    });
  }

  private normalizeUrl(input: string | undefined): string {
    const raw = (input ?? '').trim();
    if (!raw) return this.opts.config().homeUrl;
    if (raw === 'about:blank') return raw;
    const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
    if (!isAllowedNavigation(withScheme)) {
      throw new Error(`"${raw}" is not an http(s) URL; the internal browser does not open other schemes`);
    }
    return withScheme;
  }

  private activeTab(owner = this.target): Tab | undefined {
    const id = this.activeByOwner.get(owner);
    return id ? this.tabs.get(id) : undefined;
  }

  private requireActive(tabId?: string): Tab {
    if (tabId) {
      const tab = this.tabs.get(tabId);
      // A tab id of another workspace is *unknown* here, not merely hidden: an agent must not be
      // able to drive a page — or read its snapshot — outside the workspace it works in.
      if (!tab || tab.owner !== this.target) {
        // Naming the cap matters here: a tab can vanish because `browser_open` closed it to
        // stay under `config.browser.maxTabs`, and "unknown tab" alone hides that.
        const cap = this.opts.config().maxTabs;
        throw new Error(
          `unknown tab "${tabId}" — call browser_open, or browser_tabs to list the ` +
            `open tabs (at most ${cap} are kept; the least recently used one is closed to make room)`,
        );
      }
      return tab;
    }
    const tab = this.activeTab();
    if (!tab) throw new Error('no browser tab is open — call browser_open first');
    tab.lastUsed = Date.now();
    return tab;
  }

  /**
   * The page behind a tab, rebuilt first if the tab was hibernated.
   *
   * Every path that needs `webContents` goes through here, which is what makes hibernation
   * invisible to the rest of the host: a flushed tab behaves like a live one, at the cost of
   * the reload that wakes it.
   */
  private page(tab: Tab): WebContentsView {
    const live = this.viewOf(tab);
    if (live && !tab.hibernated) return live;
    return this.hydrate(tab);
  }

  /**
   * The view a tab holds right now, if any — never wakes a hibernated tab.
   *
   * Anything that only *looks* at tabs (the state pushed to the dock, view syncing, the flush
   * itself) goes through here: `page()` would spend a renderer process to answer.
   */
  private viewOf(tab: Tab): WebContentsView | undefined {
    const view = tab.view;
    return view && !view.webContents.isDestroyed() ? view : undefined;
  }

  /** Wake a hibernated tab: new view, same sandbox, url reloaded, zoom and scroll reapplied. */
  private hydrate(tab: Tab): WebContentsView {
    const live = this.viewOf(tab);
    if (live && !tab.hibernated) return live;
    this.store.remove(tab.root, tab.id);
    const view = this.attachView(tab);
    tab.restored = true;
    view.webContents.setZoomFactor(tab.zoom);
    const scroll = tab.scroll;
    tab.scroll = undefined;
    if (scroll) {
      view.webContents.once('did-finish-load', () => {
        void view.webContents
          .executeJavaScript(`window.scrollTo(${scroll.x}, ${scroll.y})`, true)
          .catch(() => undefined);
      });
    }
    void view.webContents
      .loadURL(tab.url)
      .catch((error) => this.opts.log?.('warn', `[browser] ${messageOf(error)}`));
    this.emit();
    return view;
  }

  /**
   * Flush a tab to disk and let its renderer go.
   *
   * Only ever called for a set that just went out of sight: what is on screen is memory the
   * user is using. The record keeps what a tab can honestly restore — url, title, zoom,
   * scroll — and the rest is a fresh load, which `restored` says out loud.
   */
  private hibernate(tab: Tab): void {
    const view = this.viewOf(tab);
    if (tab.hibernated || !view) return;
    const contents = view.webContents;
    const finish = (scroll?: { x: number; y: number }): void => {
      // Switching back while the round trip was in flight makes this tab live again.
      if (this.tabs.get(tab.id) !== tab || tab.hibernated) return;
      this.store.save(tab.root, {
        id: tab.id,
        url: tab.url,
        title: tab.title,
        zoom: tab.zoom,
        ...(scroll ? { scroll } : {}),
        ...(tab.sessionId ? { sessionId: tab.sessionId } : {}),
        at: Date.now(),
      });
      if (this.attached.has(tab.id)) {
        const win = this.opts.getWindow();
        if (win && !win.isDestroyed()) {
          try {
            detachStage(win, view);
          } catch {
            /* never attached */
          }
        }
        this.attached.delete(tab.id);
      }
      this.loads.get(tab.id)?.dispose();
      this.loads.delete(tab.id);
      tab.hibernated = true;
      tab.loading = false;
      tab.view = undefined;
      try {
        if (!contents.isDestroyed()) contents.close();
      } catch {
        /* already gone */
      }
      this.emit();
    };
    // Scroll lives in the page, so reading it costs one round trip — and a page that will not
    // answer (mid-navigation, already gone) is not a reason to hold on to the memory.
    const probe = contents.isDestroyed()
      ? Promise.resolve(undefined)
      : contents
          .executeJavaScript('[window.scrollX, window.scrollY]', true)
          .then((value) => {
            const [x, y] = Array.isArray(value) ? value : [];
            return Number.isFinite(x) && Number.isFinite(y)
              ? { x: Math.max(0, Number(x)), y: Math.max(0, Number(y)) }
              : undefined;
          })
          .catch(() => undefined);
    void Promise.race([probe, delay(SCROLL_PROBE_MS).then(() => undefined)]).then(finish);
  }

  /**
   * Bring a workspace's flushed tabs back into its strip — hibernated, so returning to a
   * workspace costs a title and a url each and nothing else until a page is wanted.
   */
  /**
   * Read a workspace's flushed tabs back — once per run.
   *
   * `resetWorkspace` only runs when the workspace changes, and the constructor already counts
   * the starting one as current, so a set flushed by the previous run was never restored
   * until the user switched away and back. Every read of a tab set goes through here now.
   * `owner` comes from the workspace root: if the two disagree the switch is still in
   * progress, and the next read tries again.
   */
  private ensureAdopted(owner: string): void {
    if (this.disposed || this.adopted.has(owner)) return;
    if (workspaceKey(this.opts.workspaceRoot?.()) !== owner) return;
    this.adopted.add(owner);
    this.adoptFlushed(owner);
  }

  private adoptFlushed(owner: string): void {
    const root = this.opts.workspaceRoot?.();
    if (workspaceKey(root) !== owner) return;
    const records = this.store.list(root);
    // Take the id high-water mark from every record on disk, not only from the ones adopted
    // below: a tab opened after a restart must not reuse the number of a record it did not
    // adopt, or the live tab and the parked one share one strip entry and one file.
    this.sequence = Math.max(this.sequence, nextSequence(records.map((record) => record.id)));
    const live = this.tabsOf(owner);
    const config = this.opts.config();
    const adoptable = adoptableRecords(
      records,
      live.map((tab) => tab.id),
      live.length,
      config.maxTabs,
    );
    // The strip needs a page in front of it: the first adopted record is the newest one, so a
    // restored workspace opens on the tab the user was last looking at.
    if (adoptable.length > 0 && !this.activeByOwner.get(owner)) {
      this.activeByOwner.set(owner, adoptable[0].id);
    }
    // Say it out loud: a successful restore used to be invisible in the log while every
    // deferred flush was logged, so the only way to tell whether it had happened was the store.
    if (adoptable.length > 0) {
      this.opts.log?.(
        'info',
        `[browser] restored ${adoptable.length} tab(s) for this workspace (${records.length} parked, cap ${config.maxTabs})`,
      );
    }
    for (const record of adoptable) {
      this.tabs.set(record.id, {
        id: record.id,
        url: record.url,
        title: record.title || record.url,
        loading: false,
        lastUsed: Date.now(),
        userAgentPreset: config.userAgent,
        gestureUntil: 0,
        userGestureUntil: 0,
        owner,
        zoom: record.zoom,
        hibernated: true,
        restored: true,
        ...(record.scroll ? { scroll: record.scroll } : {}),
        ...(record.sessionId ? { sessionId: record.sessionId } : {}),
        ...(root ? { root } : {}),
      });
    }
  }

  /** Load state of one tab, created on first use. */
  private watch(tab: Tab): LoadWatch {
    let watch = this.loads.get(tab.id);
    if (!watch) {
      watch = new LoadWatch();
      this.loads.set(tab.id, watch);
    }
    return watch;
  }

  /**
   * Open a tab in one workspace's set.
   *
   * The workspace is fixed at birth because it decides the tab's cookie partition and its
   * download folder; `owner` records it and every other operation is scoped to it. That is what
   * keeps an agent from driving — or even seeing — the tabs of another workspace.
   */
  private createTab(url: string, root?: string, sessionId?: string): Tab {
    // The set *is* the workspace, so the folder that names the partition names the set too; one
    // value feeds both, which is what keeps `<workspace>/Downloads` and the cookie jar in step.
    const workspace = root ?? this.opts.workspaceRoot?.();
    const owner = workspaceKey(workspace);
    const config = this.opts.config();
    const tab: Tab = {
      id: `tab-${++this.sequence}`,
      url,
      title: '',
      loading: false,
      lastUsed: Date.now(),
      userAgentPreset: config.userAgent,
      gestureUntil: 0,
      userGestureUntil: 0,
      owner,
      zoom: 1,
      hibernated: false,
      ...(workspace ? { root: workspace } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
    this.tabs.set(tab.id, tab);
    this.attachView(tab);
    // The slot that was just taken is this tab's own: without saying so the cap arithmetic
    // counts the new tab as a sibling and an already-full set loses two tabs instead of one.
    this.evictedOnOpen = this.enforceTabCap(owner, tab.id);
    return tab;
  }

  /**
   * Build (or rebuild) the page behind a tab.
   *
   * Called once when the tab is created and again every time a hibernated tab is woken: the
   * sandbox settings, the session wiring and the listeners are the same either way, which is
   * the whole point of keeping them in one place.
   */
  private attachView(tab: Tab): WebContentsView {
    const workspace = tab.root ?? this.opts.workspaceRoot?.();
    const config = this.opts.config();
    const view = new WebContentsView({
      webPreferences: {
        session: browserSession({
            persistSession: config.persistSession,
            workspace,
            userAgent: config.userAgent,
            onDownload: (download) => {
              this.lastDownload = download;
              // A download is the only file a page can produce, so say where it landed (or
              // why it was refused) instead of leaving the user hunting for it.
              this.opts.log?.(
                download.state === 'completed' ? 'info' : 'warn',
                `browser download ${download.state}: ${download.path ?? download.filename}`,
              );
              this.emit();
            },
          }),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        devTools: false,
        spellcheck: false,
        backgroundThrottling: false,
        javascript: config.allowScripts,
      },
    });
    view.setBackgroundColor('#111318');
    tab.view = view;
    tab.hibernated = false;
    tab.restored = false;
    tab.loading = false;
    const contents = view.webContents;

    // A page never navigates itself to a non-web scheme and never replaces the tab the agent
    // is driving with a custom protocol handler. New windows are the exception, narrowly, and
    // who asked decides what happens — `decidePopup` in popups.ts owns that decision:
    //
    //   courier  the agent clicked. Job boards and document portals hand files out through
    //            `window.open`, and with the window denied outright the request dies before it
    //            can become a download, so the click reports success and nothing is saved. It
    //            gets a hidden carrier window, never shown — see `reapPopup`.
    //   tab      the person clicked. A `target="_blank"` link belongs in the dock strip, not
    //            in a throwaway Chromium window (and not in the bin: denying it is what made
    //            every search-result click do nothing at all).
    //   block    the page opened a window on its own from a timer. A page may not invent
    //            windows for the user.
    //
    // Both "somebody meant this" signals are deadlines the host arms, never claims the page
    // makes: `gestureUntil` from an action the host injected, `userGestureUntil` from the real
    // input seen below. Chromium *consumes* transient activation when a page opens a window,
    // so `navigator.userActivation.isActive` already reads false by the time the handler runs
    // (measured), and page script must not be able to assert a click it never had.
    //
    // Only a press arms the human window: `mouseMove` fires on every hover, and arming on it
    // would keep the window open whenever the pointer rests over the page — a page's timer
    // could then open tabs as if someone had clicked.
    contents.on('before-mouse-event', (_event, mouse) => {
      if (mouse.type === 'mouseDown' || mouse.type === 'mouseUp') this.armUserGesture(tab);
    });
    contents.on('before-input-event', () => {
      this.armUserGesture(tab);
    });
    contents.on('did-start-navigation', (_event, url, isInPlace, isMainFrame) => {
      if (!isMainFrame || isInPlace || !/^https?:/i.test(url)) return;
      if (isIdentityProviderStep(url)) return;
      tab.siteUrl = url;
      // Moving on dismisses a finished sign-in's message, but not the reload that follows it.
      if (this.signIn?.tabId === tab.id && this.signIn.view.phase === 'failed') this.signIn = undefined;
    });
    let committed: string | undefined;
    contents.on('did-navigate', (_event, url) => {
      committed = url;
    });
    // A site's own "Sign in with Google" link redirects straight to Google. Opening that link in
    // another browser would miss the state cookie set here, so open the page it was on instead.
    contents.on('did-redirect-navigation', (_event, url, _isInPlace, isMainFrame) => {
      if (!isMainFrame || !committed || !tab.siteUrl || !isIdentityProviderStep(url)) return;
      if (new URL(committed).hostname === new URL(tab.siteUrl).hostname) tab.siteUrl = committed;
    });
    contents.setWindowOpenHandler((details) => {
      // Three callers reach this and they must not be answered alike — see `decidePopup`. The
      // old single test (`allowed && agent gesture`) collapsed them into "deny", which is how a
      // person clicking a `target="_blank"` link ended up with nothing happening at all.
      const verdict = decidePopup({
        navigationAllowed: isAllowedNavigation(details.url),
        agentGestureUntil: tab.gestureUntil,
        userGestureUntil: tab.userGestureUntil,
        now: Date.now(),
      });
      if (verdict === 'tab') {
        // A link a person followed that asks for a new window belongs in the strip, not in a
        // throwaway Chromium window.
        if (tab.owner !== this.owner) {
          this.opts.log?.('info', `[browser] refused a ${details.disposition} popup to ${details.url}: its tab set is not on screen`);
          return { action: 'deny' };
        }
        this.opts.log?.('info', `[browser] opened a ${details.disposition} link as a tab: ${details.url}`);
        this.openFromUser(details.url, popupWantsBackground(details.disposition));
        return { action: 'deny' };
      }
      if (verdict !== 'courier') {
        this.opts.log?.('info', `[browser] blocked a ${details.disposition} popup to ${details.url}`);
        return { action: 'deny' };
      }
      this.opts.log?.('info', `[browser] let a ${details.disposition} popup through to ${details.url}`);
      return {
        action: 'allow',
        outlivesOpener: false,
        // Same session as the tab, or the popup would arrive without the tab's cookies and
        // would not reach the `will-download` handler that saves the file.
        overrideBrowserWindowOptions: {
          show: false,
          webPreferences: {
            session: this.page(tab).webContents.session,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            nodeIntegrationInSubFrames: false,
            webviewTag: false,
            devTools: false,
            spellcheck: false,
            backgroundThrottling: false,
            javascript: config.allowScripts,
          },
        },
      };
    });
    contents.on('did-create-window', (child, details) => this.reapPopup(child, details.url));
    // The page's own right-click menu. Electron raises this only for a page that left the
    // event alone, which is what keeps it from doubling up with a page that draws its own
    // (`probe-context-menu`); `showPageMenu` owns the rest of the gating.
    contents.on('context-menu', (_event, params) => this.showPageMenu(tab, params));
    contents.on('will-navigate', (event, target) => {
      if (!isAllowedNavigation(target)) {
        event.preventDefault();
        this.opts.log?.('warn', `[browser] blocked navigation to ${target}`);
      }
    });
    contents.on('will-redirect', (event, target) => {
      if (!isAllowedNavigation(target)) event.preventDefault();
    });

    contents.on('page-title-updated', (_event, title) => {
      tab.title = title;
      this.emit();
    });
    // The three load events are the whole of the "is it ready yet" story: `LoadWatch` turns
    // them into the thing `settle()` awaits, so nothing polls and nothing sleeps for luck.
    const watch = this.watch(tab);
    contents.on('did-start-loading', () => {
      watch.start();
      tab.loading = true;
      // A new load is a new attempt: the previous failure is no longer what this tab shows.
      tab.error = undefined;
      this.emit();
    });
    contents.on('did-stop-loading', () => {
      watch.stop();
      tab.loading = false;
      this.emit();
    });
    contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      // -3 is ERR_ABORTED: a navigation the page replaced itself (a redirect, a download, the
      // user pressing stop). Reporting it would train the agent to ignore real failures.
      if (!isMainFrame || errorCode === -3) return;
      const description = loadErrorText(errorCode, errorDescription);
      watch.fail(description);
      tab.error = description;
      tab.loading = false;
      this.opts.log?.('warn', `[browser] ${validatedURL} did not load: ${description}`);
      this.emit();
    });
    contents.on('did-navigate', (_event, target) => {
      tab.url = target;
      this.emit();
    });
    contents.on('did-navigate-in-page', (_event, target) => {
      tab.url = target;
      this.emit();
    });
    contents.on('render-process-gone', (_event, details) => {
      this.opts.log?.('warn', `[browser] renderer gone (${details.reason}) in ${tab.id}`);
    });
    // Re-install the cursor overlay after every navigation: the document it lived in is gone.
    contents.on('dom-ready', () => {
      void this.paintCursor(tab).catch(() => undefined);
    });

    return view;
  }

  /**
   * Close the least recently used inactive tabs when the cap is exceeded, and say which.
   *
   * The ids come back so the call that caused the eviction can report it: the agent used to
   * learn about it later, as `unknown tab "tab-2"` on some unrelated action, which reads like
   * a bug rather than the documented cap.
   */
  private enforceTabCap(owner = this.target, opening?: string): string[] {
    // The cap is per tab set: a busy workspace must not evict the tabs another one keeps open.
    const cap = Math.max(1, this.opts.config().maxTabs || 4);
    // `evictionVictims` reserves one slot for the tab being opened, so it has to be told which
    // tab that is. Falling back to the active tab alone was enough while every set had one —
    // a restored set has none until the first click, and then the arithmetic evicted two.
    const keep = opening ?? this.activeByOwner.get(owner);
    const victims = evictionVictims(this.tabsOf(owner), owner, cap, keep ? { keep } : {});
    for (const id of victims) this.closeTab(id);
    return victims;
  }

  private activate(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    // The overlay lives in the page that had the focus; switching tabs abandons the mark.
    if (this.activeIdOf(tab.owner) !== tabId) this.cancelAnnotation();
    // Activation is per tab set: bringing a tab forward in a background workspace must not move
    // the page the user is looking at.
    this.activeByOwner.set(tab.owner, tabId);
    tab.lastUsed = Date.now();
    // A hibernated tab has no view for `syncView` to attach, so wake it first: selecting a
    // sleeping tab would otherwise leave the pane empty until the next bounds report.
    const onScreen = this.visible && tab.owner === this.owner;
    if (onScreen) this.page(tab);
    this.syncView();
    // Only a page the user can actually see may take the keyboard: in a silent drive the view
    // is detached, and focusing it would pull every keystroke out of the composer.
    if (onScreen) this.page(tab).webContents.focus();
  }

  /**
   * Right-click menu for a dock tab.
   *
   * It has to be a *native* menu: the page is a `WebContentsView` painted on top of the
   * renderer, so a dropdown drawn in the DOM below the strip would sit behind the very page it
   * acts on. `Menu.popup` is its own OS window and always wins that fight.
   */
  private showTabMenu(tabId: string): void {
    const win = this.opts.getWindow();
    // The tab can be gone already: a right-click races the eviction of an inactive tab.
    if (!win || win.isDestroyed() || !this.tabs.has(tabId)) return;
    const template: MenuItemConstructorOptions[] = tabMenuItems(tabId, this.state().tabs).map((item) => {
      const command = item.command;
      if (!command) return { type: 'separator' };
      return { label: item.label, enabled: item.enabled, click: () => this.runTabMenuCommand(command, tabId) };
    });
    Menu.buildFromTemplate(template).popup({ window: win });
  }

  /**
   * Right-click menu for the page itself.
   *
   * Native for the same reason the strip's menu is: the page is a `WebContentsView` painted on
   * top of the renderer, so a DOM dropdown would sit behind the very page it acts on. Two gates
   * keep it a *user* menu — the tab has to be the view actually on screen (a tab the agent
   * drives offscreen must not pop a window in front of the user), and the press has to sit
   * inside the gesture window a real right-click opens. The page's own menu, where it has one,
   * means this event never arrives at all.
   */
  private showPageMenu(tab: Tab, params: ContextMenuParams): void {
    const win = this.opts.getWindow();
    const contents = tab.view?.webContents;
    if (!win || win.isDestroyed() || !contents || contents.isDestroyed()) return;
    if (!this.attached.has(tab.id) || this.parked.has(tab.id)) return;
    if (Date.now() >= tab.userGestureUntil) return;
    const history = contents.navigationHistory;
    const rows = pageMenuItems({
      linkURL: params.linkURL,
      mediaType: params.mediaType,
      hasSelection: params.selectionText.length > 0,
      isEditable: params.isEditable,
      canGoBack: history.canGoBack(),
      canGoForward: history.canGoForward(),
    });
    const template: MenuItemConstructorOptions[] = rows.map((row) => {
      if (row.kind === 'separator') return { type: 'separator' };
      return {
        label: row.label,
        enabled: row.enabled,
        click: () => this.runPageMenuCommand(tab, row.command, params),
      };
    });
    Menu.buildFromTemplate(template).popup({ window: win });
  }

  /**
   * Runs the row the user picked.
   *
   * Every row acts on the tab the menu was opened on rather than on the active one: a menu is
   * asynchronous, so the strip can have moved on by the time a row is clicked.
   */
  private runPageMenuCommand(tab: Tab, command: PageMenuCommand, params: ContextMenuParams): void {
    const contents = tab.view?.webContents;
    if (!contents || contents.isDestroyed()) return;
    switch (command) {
      case 'back':
        contents.navigationHistory.goBack();
        return;
      case 'forward':
        contents.navigationHistory.goForward();
        return;
      case 'reload':
        contents.reload();
        return;
      case 'cut':
        contents.cut();
        return;
      case 'copy':
        contents.copy();
        return;
      case 'paste':
        contents.paste();
        return;
      case 'select-all':
        contents.selectAll();
        return;
      case 'copy-link':
        // A Promise since Electron 44, and a refused clipboard write must not surface as an
        // unhandled rejection in the main process.
        void clipboard.writeText(params.linkURL).catch(() => undefined);
        return;
      case 'copy-image':
        contents.copyImageAt(params.x, params.y);
        return;
      case 'open-link-tab':
        this.openFromUser(params.linkURL);
        return;
    }
  }

  private runTabMenuCommand(command: TabMenuCommand, tabId: string): void {
    // The menu is asynchronous, so a tab it was opened on can be closed before a row is picked.
    if (command === 'close-all') {
      this.closeAll();
      return;
    }
    if (!this.tabs.has(tabId)) return;
    if (command === 'close') {
      this.closeTab(tabId);
      this.emit();
      return;
    }
    this.closeOthers(tabId);
  }

  /** Keep one tab and drop the rest — the tab menu's "Close other tabs". */
  private closeOthers(tabId: string): void {
    const keep = this.tabs.get(tabId);
    if (!keep) return;
    for (const tab of this.tabsOf(keep.owner)) if (tab.id !== tabId) this.closeTab(tab.id);
    // Closing the active tab hands over to an LRU survivor; the tab the user aimed at has to win.
    this.activate(tabId);
    this.emit();
  }

  /**
   * Close every tab of the set on screen — the renderer's window-control `✕`. Hiding alone would
   * leave the sandboxed views alive with nothing on screen to reach them. Other workspaces keep
   * theirs: the user closed a strip, not a workspace.
   */
  private closeAll(): void {
    for (const tab of this.tabsOf(this.owner)) this.closeTab(tab.id);
    this.hide();
    this.emit();
  }

  /**
   * The tab-strip `✕` on the browser tab.
   *
   * The dock goes away either way; what becomes of the pages that still hold a renderer is the
   * user's call. Hibernate writes each tab's record under `<userData>/browser-tabs/` and closes
   * its view — the tab stays in the strip, asleep, and comes back when the dock is opened
   * again. Close drops the tabs for good.
   *
   * A set that is already asleep has nothing to decide, so no question is asked; and a tab a
   * session is still working in is not flushed — the retry `flushOwner` arms finishes the job
   * once the run has let go of it, instead of reloading the page mid-run.
   */
  private async closeBrowser(): Promise<void> {
    const owner = this.owner;
    const tabs = this.tabsOf(owner);
    const live = tabs.filter((tab) => tab.view && !tab.hibernated);
    if (live.length === 0) {
      this.hide();
      return;
    }
    const choice = (await this.opts.askCloseBrowser?.(tabs.length)) ?? 'hibernate';
    if (this.disposed || choice === 'cancel') return;
    if (choice === 'close') {
      // The workspace can have changed while the dialog was up: close the set the ✕ was on.
      if (owner === this.owner) this.closeAll();
      else this.hide();
      return;
    }
    this.hide();
    this.flushOwner(owner, true);
  }

  /**
   * The workspace changed: bring its tab set forward and let go of the one that left.
   *
   * A tab keeps the partition it was born with — its cookies, page state and download folder
   * stay that workspace's own — but a set nobody is looking at is memory nobody is using, so
   * with `config.browser.hibernateInactiveWorkspaces` on its tabs are flushed to disk
   * (`hibernate.ts`) and their renderers closed. Coming back picks the flushed tabs up again,
   * still asleep: a workspace costs a title and a url until a page is actually wanted.
   */
  resetWorkspace(): void {
    const previous = this.lastOwner;
    const current = this.owner;
    this.lastOwner = current;
    if (previous && previous !== current) {
      if (this.opts.config().hibernateInactiveWorkspaces) this.flushOwner(previous);
      // The set is back on screen: a flush that was waiting for it is moot.
      const pending = this.deferredFlush.get(current);
      if (pending) {
        clearTimeout(pending);
        this.deferredFlush.delete(current);
      }
      this.ensureAdopted(current);
    }
    if (!this.activeTab(this.owner)) {
      this.visible = false;
      this.revealedBy = undefined;
    }
    // The set that just came on screen is where a click on a parked entry lands.
    this.settlePendingActivation();
    this.syncView();
    this.emit();
  }

  /**
   * Send a tab set to disk — unless a session is still working in it.
   *
   * Hibernation is only invisible while nobody is looking at the page: waking a tab reloads
   * its url, so a switch of workspace during a run would reset the page an agent is filling
   * in. The flush therefore waits for the set to go quiet — no agent action in flight, nothing
   * loading, the session that opened a tab no longer working, and the page untouched for
   * `HIBERNATE_QUIET_MS` — and tries again on a timer until it can go through.
   */
  private flushOwner(owner: string, explicit = false): void {
    if (this.deferredFlush.has(owner)) return;
    const tabs = this.tabsOf(owner);
    if (tabs.length === 0) return;
    // A tab that is already asleep has no renderer left to free and nothing a session can
    // still be holding: only the live ones are hibernateable, and only they can hold it back.
    const live = tabs.filter((tab) => tab.view && !tab.hibernated);
    const busy = live.filter((tab) => this.busyReason(tab, explicit));
    if (busy.length === 0) {
      this.deferLogged.delete(owner);
      this.deferLoggedAt.delete(owner);
      for (const tab of live) this.hibernate(tab);
      if (live.length > 0) {
        this.opts.log?.('info', `[browser] hibernated ${live.length} tab(s) to disk`);
      }
      return;
    }
    const timer = setTimeout(() => {
      this.deferredFlush.delete(owner);
      if (this.disposed) return;
      // On screen with the dock open: the flush was for a set nobody is looking at — or for a
      // ✕ the user has since undone by reopening — and that is over. With the dock *shut* it
      // is the ✕'s "hibernate pages" still waiting for the run in the tab to let go, so it
      // keeps trying.
      if (owner === this.owner && this.visible) return;
      if (owner !== this.owner && !this.opts.config().hibernateInactiveWorkspaces) return;
      this.flushOwner(owner, explicit);
    }, HIBERNATE_RETRY_MS);
    timer.unref?.();
    this.deferredFlush.set(owner, timer);
    // One line per distinct reason — and at most one a minute: the reason flips between an
    // action in flight and its session still working, and a retry every 5 s for an hour would
    // bury the log.
    const reason = this.busyReason(busy[0], explicit) ?? 'it is in use';
    const now = Date.now();
    if (
      this.deferLogged.get(owner) !== reason &&
      now - (this.deferLoggedAt.get(owner) ?? 0) >= DEFER_LOG_INTERVAL_MS
    ) {
      this.deferLogged.set(owner, reason);
      this.deferLoggedAt.set(owner, now);
      this.opts.log?.(
        'info',
        `[browser] hibernation of ${busy.length} tab(s) deferred: ${reason}`,
      );
    }
  }

  /**
   * Why a tab must stay in memory right now, or `undefined` when it is safe to flush.
   *
   * `explicit` is the user closing the browser from the strip's ✕: that is not the surprise the
   * last two guards exist for (a background workspace yanking a page out from under whoever is
   * using it), so a page they were looking at — or driving — a moment ago still gets flushed.
   * A load in flight and a session still working hold it back either way.
   */
  private busyReason(tab: Tab, explicit = false): string | undefined {
    if (this.execDepth > 0) return 'an agent action is in flight';
    if (tab.loading) return 'the page is still loading';
    if (tab.sessionId && this.opts.sessionBusy?.(tab.sessionId)) return 'its session is still working';
    if (explicit) return undefined;
    if ((this.driverByOwner.get(tab.owner) ?? 'agent') === 'user') return 'the user is driving it';
    if (Date.now() - tab.lastUsed < HIBERNATE_QUIET_MS) return 'it was used moments ago';
    return undefined;
  }

  /** Step (or reset) one tab's zoom. The value lives on the tab, so a switch keeps it. */
  private setZoom(tab: Tab, delta: number): void {
    const next = delta === 0 ? 1 : Math.min(Math.max(tab.zoom + delta, 0.25), 5);
    tab.zoom = Math.round(next * 100) / 100;
    // Only a live view is told: zooming a hibernated tab would have to wake it first.
    if (tab.view && !tab.hibernated) tab.view.webContents.setZoomFactor(tab.zoom);
    this.emit();
  }

  /** Hand the page to the user from the dock, or take it back for the agent. */
  private setDriver(owner: string, driver: BrowserDriver): void {
    if ((this.driverByOwner.get(owner) ?? 'agent') === driver) return;
    this.driverByOwner.set(owner, driver);
    this.opts.log?.(
      'info',
      `[browser] ${driver === 'user' ? 'the user took the page over' : 'the agent drives again'}`,
    );
    this.emit();
  }

  /**
   * Forget everything this browser session learned: cookies, storage, cache, open sockets.
   *
   * Tabs on screen are closed first — a live page would keep writing the storage being emptied
   * — and flushed records go with it, so a cleared browser does not repopulate its strip from
   * disk on the next workspace switch.
   */
  private async clearData(): Promise<void> {
    // A sign-in finishing afterwards would put cookies straight back.
    this.cancelExternalSignIn();
    const config = this.opts.config();
    for (const tab of this.tabsOf(this.owner)) this.closeTab(tab.id);
    this.store.clear(this.opts.workspaceRoot?.());
    try {
      await clearBrowserData({
        workspace: this.opts.workspaceRoot?.(),
        persistSession: config.persistSession,
        userAgent: config.userAgent,
        maxDownloadMb: config.maxDownloadMb,
      });
    } catch (error) {
      this.opts.log?.('warn', `[browser] clear failed: ${messageOf(error)}`);
    }
    this.emit();
  }

  /** Close every tab of one workspace — `workspace.forget`, where the workspace itself is gone. */
  forgetWorkspace(root?: string): void {
    const owner = workspaceKey(root);
    for (const tab of this.tabsOf(owner)) this.closeTab(tab.id);
    this.activeByOwner.delete(owner);
    if (this.pendingActivation?.owner === owner) this.pendingActivation = undefined;
    if (owner === this.owner) {
      this.visible = false;
      this.revealedBy = undefined;
      this.syncView();
    }
    this.emit();
  }


  private closeTab(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    if (this.annotation?.tabId === tabId) this.cancelAnnotation();
    this.tabs.delete(tabId);
    this.attached.delete(tabId);
    // A closed tab is gone for good: drop the record, or it would come back next workspace
    // switch as a tab nobody asked for any more.
    this.store.remove(tab.root, tabId);
    this.loads.get(tabId)?.dispose();
    this.loads.delete(tabId);
    const view = tab.view;
    if (view) {
      const win = this.opts.getWindow();
      if (win && !win.isDestroyed()) {
        try {
          detachStage(win, view);
        } catch {
          /* view was never attached */
        }
      }
      try {
        view.webContents.close();
      } catch {
        /* already gone */
      }
    }
    if (this.activeByOwner.get(tab.owner) === tabId) {
      // Hand the set over to its LRU survivor — inside that set, never across workspaces.
      const next = this.tabsOf(tab.owner).sort((a, b) => b.lastUsed - a.lastUsed)[0];
      if (next) this.activate(next.id);
      else this.activeByOwner.delete(tab.owner);
    }
    // A set that empties on screen leaves nothing to paint: fold the dock away.
    if (this.tabsOf(this.owner).length === 0) {
      this.visible = false;
      this.revealedBy = undefined;
      this.syncView();
    }
  }

  /** Attach exactly one view (the active, visible tab) to the window at the renderer's rect. */
  private syncView(): void {
    const win = this.opts.getWindow();
    if (!win || win.isDestroyed()) return;
    for (const tab of this.tabs.values()) {
      // A hibernated tab has no view to attach, and waking one just to hide it again would
      // undo the whole point of having flushed it.
      if (tab.hibernated || !tab.view) continue;
      // A parked tab is on loan to an agent action; re-attaching it here would pull the
      // surface out from under the click that is about to land.
      if (this.parked.has(tab.id)) continue;
      const isActive = tab.id === this.activeId;
      const show = this.visible && isActive && !stageCovered(this.bounds);
      const alreadyAttached = this.attached.has(tab.id);
      if (show && !alreadyAttached) {
        attachStage(win, this.page(tab));
        this.attached.add(tab.id);
      } else if (!show && alreadyAttached) {
        detachStage(win, this.page(tab));
        this.attached.delete(tab.id);
      }
      if (show) {
        this.page(tab).setBounds(stageRect(this.bounds));
      }
    }
  }

  private async load(tab: Tab, url: string): Promise<void> {
    tab.url = url;
    // A gesture does not survive a page load: whoever navigated the tab last cannot hand the
    // new document permission to open windows.
    tab.gestureUntil = 0;
    tab.userGestureUntil = 0;
    tab.loading = true;
    this.emit();
    try {
      await this.page(tab).webContents.loadURL(url);
    } catch (error) {
      const message = messageOf(error);
      // A redirect aborts the original load; that is navigation, not failure.
      if (!/ERR_ABORTED/i.test(message)) throw new Error(`${url}: ${message}`);
    } finally {
      tab.loading = false;
      this.emit();
    }
  }

  /**
   * Wait for the page to go quiet before reading the DOM back.
   *
   * This used to be a 100 ms poll with a flat 200 ms sleep bolted on after keys. Both were
   * guesses: the fast case paid the guess, the slow case lost the race. `did-stop-loading`
   * is the real answer, and `LoadWatch` is what turns it into something to await.
   */
  private async settle(tab: Tab, timeoutMs = LOAD_TIMEOUT_MS): Promise<void> {
    await this.watch(tab).settled({ timeoutMs });
  }


  /* ------------------------------------------------------------- annotations */

  /**
   * Marked-area feedback: the user drags a rectangle over the page and says what is wrong
   * with it, and the crop goes to the model beside the comment.
   *
   * This is the one page interaction that belongs to the user rather than the agent, so it
   * runs against the live view: parking the tab on the offscreen surface (as every driver
   * action does) would hide the very page being marked. Exactly one event is reported per
   * invocation, whether the mark was sent, cancelled, or lost to a navigation.
   */
  private setAnnotation(enabled: boolean): void {
    if (!enabled) {
      const running = this.annotation !== undefined;
      this.cancelAnnotation();
      if (running) return; // the pending run reports its own `ended`
      this.opts.onAnnotation?.({ kind: 'ended' });
      return;
    }
    this.cancelAnnotation();
    // A dock command is about the set on screen. `this.target` is the workspace of the agent
    // call being served, so outside a call it is stale or empty and the mark would be lost
    // with an immediate `ended` — the button flicking back with no overlay to be seen.
    const tab = this.activeTab(this.owner);
    if (!tab || this.page(tab).webContents.isDestroyed()) {
      this.opts.onAnnotation?.({ kind: 'ended' });
      return;
    }
    void this.runAnnotation(tab)
      .then((event) => this.opts.onAnnotation?.(event))
      .catch(() => this.opts.onAnnotation?.({ kind: 'ended' }));
  }

  private cancelAnnotation(): void {
    const running = this.annotation;
    this.annotation = undefined;
    running?.cancel();
  }

  /** Run one mark to its end. Never rejects: a lost overlay is an event, not an error. */
  private runAnnotation(tab: Tab): Promise<BrowserAnnotationEvent> {
    const contents = this.page(tab).webContents;
    return new Promise<BrowserAnnotationEvent>((resolve) => {
      let settled = false;
      const finish = (event: BrowserAnnotationEvent): void => {
        if (settled) return;
        settled = true;
        contents.off('did-start-navigation', onNavigate);
        if (this.annotation?.tabId === tab.id) this.annotation = undefined;
        resolve(event);
      };
      // A page that navigates out from under the drag destroys the overlay mid-await, and
      // the evaluate call never settles: treat that as an abandoned mark.
      const onNavigate = (): void => finish({ kind: 'ended' });
      contents.on('did-start-navigation', onNavigate);
      this.annotation = {
        tabId: tab.id,
        cancel: () => {
          void this.run(tab, cancelAnnotateSource()).catch(() => undefined);
          finish({ kind: 'ended' });
        },
      };
      void this.run<AnnotationDraft>(tab, annotateSource())
        .then((draft) => this.captureAnnotation(tab, draft))
        .then(finish)
        .catch((error) => {
          this.opts.log?.('warn', `[browser] annotation failed: ${messageOf(error)}`);
          finish({ kind: 'ended' });
        });
    });
  }

  /**
   * Crop every marked area and describe the set in one event.
   *
   * The overlay is still painted when this runs — without its dimming, so the crop is the page
   * itself, but with the number badges, which is what lets the model match picture 3 to "3." in
   * the prompt. A failed crop still sends the comment: words alone beat a lost mark.
   */
  private async captureAnnotation(
    tab: Tab,
    draft: AnnotationDraft,
  ): Promise<BrowserAnnotationEvent> {
    if (!draft.ok) return { kind: 'ended' };
    const contents = this.page(tab).webContents;
    const annotations = await cropMarks(contents, draft, {
      // The drag is in page CSS pixels; capturePage wants device-independent pixels of the
      // view, and those differ by the page zoom factor.
      zoom: contents.getZoomFactor() || 1,
      origin: 'browser',
      ...(this.opts.log ? { log: this.opts.log } : {}),
    });
    // The page kept the overlay up so the badges would be in the crops; take it down now.
    void this.run(tab, cancelAnnotateSource()).catch(() => undefined);
    return annotations.length ? { kind: 'ready', annotations } : { kind: 'ended' };
  }


  /* ------------------------------------------------------------------ the page */


  /**
   * Evaluate `body` inside the page's isolated world. The bridge install is prepended, so a
   * single round trip both guarantees the API exists and runs the action.
   */
  private async run<T>(tab: Tab, body: string, opts: { gesture?: boolean } = {}): Promise<T> {
    const contents = this.page(tab).webContents;
    if (contents.isDestroyed()) throw new Error('the tab was closed');
    const code = `${agentBootstrapSource()}\n;(function(){var B=globalThis.__beeCodeBrowser;${body}})();`;
    // `userGesture` gives the snippet transient activation. Without it a `window.open` the
    // page runs from a synthetic click is swallowed by Chromium's popup blocker, so the
    // window-open handler — and therefore `will-download` — is never consulted at all.
    return (await contents.executeJavaScriptInIsolatedWorld(AGENT_WORLD_ID, [{ code }], opts.gesture === true)) as T;
  }

  /** Run a surface-bound action with a real compositor surface under the page. */
  private async onSurface<T>(action: BrowserAction, params: BrowserExecParams, fn: () => Promise<T>): Promise<T> {
    if (!SURFACE_ACTIONS.has(action)) return await fn();
    // Resolve the tab here so the parking happens before the action touches the page.
    const tab = this.requireActive(params.tabId);
    return await this.withSurface(tab, fn);
  }

  /**
   * Park the tab's view on the invisible holder window for the duration of `fn`.
   *
   * A page only answers `Input.dispatchMouseEvent`, key events and `capturePage` while its
   * view is attached to a window that is actually painting. The app window is not always that
   * window: the dock can be collapsed or minimized, the whole app can be minimized, or the page
   * can simply not be the active tab — and the agent has to keep working in all three cases. So
   * the view moves to an invisible window that paints, which is all the debugger needs;
   * nothing is shown to the user and the tab comes back afterwards.
   */
  private async withSurface<T>(tab: Tab, fn: () => Promise<T>): Promise<T> {
    const win = this.opts.getWindow();
    const target = surfaceTarget({
      attachedToWindow: this.attached.has(tab.id),
      bounds: this.bounds,
      windowPainting: !!win && !win.isDestroyed() && !win.isMinimized() && win.isVisible(),
    });
    if (target === 'live') return await fn();
    const view = this.page(tab);
    this.parked.add(tab.id);
    try {
      if (this.attached.has(tab.id) && win) {
        detachStage(win, view);
        this.attached.delete(tab.id);
      }
      const holder = this.surfaceHolder();
      // The holder is a separate off-screen window, not the app window: nothing can be
      // painted over it, so the native-page stage rule does not apply here.
      holder.contentView.addChildView(view);
      view.setBounds(this.offscreenBounds());
      await this.waitForFrame(view.webContents);
      return await fn();
    } finally {
      const holder = this.holder;
      if (holder && !holder.isDestroyed()) {
        try {
          holder.contentView.removeChildView(view);
        } catch {
          /* the holder is gone */
        }
      }
      this.parked.delete(tab.id);
      this.syncView();
      this.emit();
    }
  }

  /**
   * Wait until the freshly parked view has actually produced a compositor frame.
   *
   * A fixed settle is a coin flip. Whenever the page was busy, the reparent itself forced a
   * resize, or the action followed straight on from another surface action, the copy request
   * reached a frame sink with nothing to hand over and Chromium answered `UnknownVizError`
   * (the same family as "Current display surface not available"). Two animation frames inside
   * the page are the real precondition: rAF only runs while viz is issuing BeginFrames to that
   * view, which is exactly what `capturePage` and the debugger's input need. `invalidate()`
   * schedules that frame instead of waiting for the next incidental paint, and tabs run with
   * `backgroundThrottling: false`, so the frame loop keeps going even off-screen.
   *
   * A page that cannot answer — still navigating, already destroyed, no frame loop at all —
   * falls through on the timeout instead of hanging the action.
   */
  private async waitForFrame(contents: WebContents): Promise<void> {
    if (contents.isDestroyed()) return;
    let timer: NodeJS.Timeout | undefined;
    const ceiling = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, OFFSCREEN_FRAME_TIMEOUT_MS);
    });
    const painted = contents
      .executeJavaScript(
        'new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(() => r(1))); })',
        false,
      )
      .catch(() => undefined);
    contents.invalidate();
    try {
      await Promise.race([painted, ceiling]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * `capturePage` repeated while viz answers "there is no frame to copy".
   *
   * `withSurface` waits for the parked view to paint, but the copy can still land in a gap the
   * page itself opened — a scroll in flight, a resize, a navigation that just started — and
   * Chromium then rejects with `UnknownVizError` (the sibling of "Current display surface not
   * available") instead of an image. Neither message says anything about the tab, so the request
   * is repeated after the next frame, which is the frame it was waiting for. The last failure is
   * re-thrown unchanged, so a capture that genuinely cannot work still reaches the agent.
   */
  private async capturePage(contents: WebContents): Promise<NativeImage> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await contents.capturePage();
      } catch (error) {
        if (attempt >= CAPTURE_RETRIES || !isFrameGapError(error)) throw error;
        this.opts.log?.(
          'info',
          `[browser] capture found no frame to copy (${messageOf(error)}), retrying`,
        );
        contents.invalidate();
        await this.waitForFrame(contents);
      }
    }
  }

  /**
   * Create the window that lends a surface to a parked page.
   *
   * It has to be *shown*: a hidden window has no display surface, so the debugger's mouse input
   * never answers and `capturePage` fails outright. Invisible then — transparent, frameless,
   * unfocusable, off the taskbar and parked thousands of pixels away from every desktop — so
   * the page paints and the agent can drive it while the user sees nothing and keeps their focus.
   */
  private surfaceHolder(): BrowserWindow {
    const existing = this.holder;
    if (existing && !existing.isDestroyed()) return existing;
    const holder = new BrowserWindow({
      x: OFFSCREEN_ORIGIN,
      y: OFFSCREEN_ORIGIN,
      width: OFFSCREEN_SIZE.width,
      height: OFFSCREEN_SIZE.height,
      show: false,
      frame: false,
      focusable: false,
      skipTaskbar: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      webPreferences: { backgroundThrottling: false },
    });
    holder.setSkipTaskbar(true);
    holder.setOpacity(0);
    holder.setPosition(OFFSCREEN_ORIGIN, OFFSCREEN_ORIGIN);
    // Shown without taking focus: not shown means no frames, shown-inactive does not steal it.
    holder.showInactive();
    holder.on('closed', () => {
      if (this.holder === holder) this.holder = undefined;
    });
    this.holder = holder;
    return holder;
  }

  /** The size a parked page gets: the dock rectangle if it had one, else a laptop viewport. */
  private offscreenBounds(): BrowserBounds {
    if (this.bounds.width > 1 && this.bounds.height > 1) return { ...this.bounds };
    return { x: 0, y: 0, width: OFFSCREEN_SIZE.width, height: OFFSCREEN_SIZE.height };
  }

  private async snapshot(tab: Tab): Promise<BrowserSnapshot> {
    const raw = await this.run<{
      url?: string;
      title?: string;
      text?: string;
      truncated?: boolean;
      viewport?: { width: number; height: number; scrollX: number; scrollY: number };
      elements?: BrowserSnapshot['elements'];
    }>(tab, 'return B.snapshot();');

    // The page is untrusted input: clamp what comes back instead of trusting its shape.
    if (raw?.url) tab.url = raw.url;
    if (raw?.title) tab.title = raw.title;

    return {
      tabId: tab.id,
      url: raw?.url ?? tab.url,
      title: raw?.title ?? tab.title,
      loading: tab.loading,
      text: typeof raw?.text === 'string' ? raw.text : '',
      elements: Array.isArray(raw?.elements) ? raw.elements : [],
      viewport: raw?.viewport ?? { width: 0, height: 0, scrollX: 0, scrollY: 0 },
      truncated: raw?.truncated === true,
    };
  }

  private async locate(tab: Tab, params: BrowserExecParams): Promise<Located> {
    const target = { ref: params.ref, selector: params.selector, x: params.x, y: params.y };
    const raw = await this.run<Located & { ok: boolean; error?: string }>(
      tab,
      `return B.resolve(${JSON.stringify(target)});`,
    );
    if (!raw?.ok) throw new Error(raw?.error ?? 'could not resolve the target element');
    return raw;
  }

  private async moveCursor(tab: Tab, located: Located, label: string, kind: CursorKind): Promise<void> {
    await this.moveCursorTo(tab, located.point, located.rect ?? null, label, kind);
  }

  /**
   * Park the AI cursor on a point of the page and ring the element it belongs to, if any.
   *
   * `moveCursor` covers the element case; this one also takes a bare point, because not every
   * action has an element to aim at — a wheel scroll lands where the pointer is, and that is
   * the middle of the viewport.
   */
  private async moveCursorTo(
    tab: Tab,
    point: Point,
    rect: Located['rect'] | null,
    label: string,
    kind: CursorKind,
  ): Promise<void> {
    if (!this.cursorOn()) return;
    const spot = { x: point.x, y: point.y, label, kind };
    // Cursor moves are cosmetic: a page that blocks the injection must not fail the action.
    await this.run(tab, `B.cursor.marker(${JSON.stringify(rect)});return B.cursor.move(${JSON.stringify(spot)});`).catch(
      () => undefined,
    );
  }

  private async paintCursor(tab: Tab): Promise<void> {
    if (!this.cursorOn()) {
      await this.run(tab, 'return B.cursor.hide();').catch(() => undefined);
      return;
    }
    await this.run(tab, 'return B.cursor.move({x:-200,y:-200,label:""});').catch(() => undefined);
  }

  /* --------------------------------------------------------------- trusted input */

  private async cdp(tab: Tab): Promise<CdpClient | undefined> {
    const contents = this.page(tab).webContents;
    if (contents.isDestroyed()) return undefined;
    try {
      const debuggerClient = contents.debugger;
      if (!debuggerClient.isAttached()) debuggerClient.attach('1.3');
      return debuggerClient as unknown as CdpClient;
    } catch (error) {
      this.opts.log?.('warn', `[browser] DevTools protocol unavailable, falling back to DOM: ${messageOf(error)}`);
      return undefined;
    }
  }

  private async dispatchClick(tab: Tab, point: Point): Promise<boolean> {
    const client = await this.cdp(tab);
    if (!client) return false;
    await sendClick(client, point);
    return true;
  }

  /* -------------------------------------------------------------------- lifecycle */

  dispose(): void {
    this.cancelExternalSignIn();
    this.disposed = true;
    for (const timer of this.deferredFlush.values()) clearTimeout(timer);
    this.deferredFlush.clear();
    this.holder?.destroy();
    // A quit parks the set, it does not close it: `closeTab` drops the tab's record, and those
    // records are exactly what the next run reads back at startup. Closing on the way out wiped
    // every parked set, so only a killed process — which never reaches here — left any behind.
    if (this.opts.config().hibernateInactiveWorkspaces) this.parkAll();
    else for (const id of [...this.tabs.keys()]) this.closeTab(id);
    this.emit();
  }

  /**
   * Write every tab's record and let its view go, synchronously.
   *
   * `hibernate` is the same idea, but it waits on a round trip into the page for the scroll
   * offset, which a shutting-down process does not get to finish — so the record is written from
   * what the tab already knows.
   */
  private parkAll(): void {
    for (const tab of [...this.tabs.values()]) {
      this.closeTab(tab.id);
      this.store.save(tab.root, {
        id: tab.id,
        url: tab.url,
        title: tab.title,
        zoom: tab.zoom,
        ...(tab.scroll ? { scroll: tab.scroll } : {}),
        ...(tab.sessionId ? { sessionId: tab.sessionId } : {}),
        at: Date.now(),
      });
    }
  }
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : JSON.stringify(error);
}

/**
 * Whether a capture failed only because viz had no frame to hand over at that instant.
 * `UnknownVizError` is Chromium's bare copy-output rejection; "Current display surface not
 * available" is the same gap seen by CDP. Neither is a property of the tab itself.
 */
function isFrameGapError(error: unknown): boolean {
  return /UnknownVizError|display surface not available/i.test(messageOf(error));
}

export { SNAPSHOT_ACTIONS };
