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
  Menu,
  WebContentsView,
  type DownloadItem,
  type Event as ElectronEvent,
  type MenuItemConstructorOptions,
  type WebContents,
} from 'electron';
import type {
  BrowserAction,
  BrowserAnnotationEvent,
  BrowserBounds,
  BrowserExecParams,
  BrowserExecResult,
  BrowserPanelCommand,
  BrowserParkedSet,
  BrowserSnapshot,
  BrowserState,
  BrowserReveal,
  BrowserTabInfo,
  BrowserUserAgentPreset,
} from '../../shared/browser';
import { browserUserAgent, isBrowserUserAgentPreset } from '../../shared/browser';
import { OFFSCREEN_ORIGIN, OFFSCREEN_SIZE, SURFACE_ACTIONS, surfaceTarget } from './surface';
import type { BrowserConfig } from '../../shared/protocol';
import { agentBootstrapSource, AGENT_WORLD_ID } from './agentScript';
import { annotateSource, cancelAnnotateSource } from './annotator';
import { ANNOTATION_MAX_MARKS } from '../../shared/browserAnnotation';
import type { AnnotationDraft, BrowserAnnotation } from '../../shared/browserAnnotation';
import type { PromptImage } from '../../shared/promptImages';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { browserSession, isAllowedNavigation } from './session';
import { workspaceKey, workspaceLabel } from './workspaceScope';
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
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

interface Tab {
  id: string;
  view: WebContentsView;
  url: string;
  title: string;
  loading: boolean;
  lastUsed: number;
  /** Tab set this tab belongs to — see `workspaceScope.ts`. Fixed at birth, never reassigned. */
  owner: string;
  /** The workspace root as the app spells it: display name and session-partition input. */
  root?: string;
  /** Session that opened the tab, so an abandoned tab can be traced to its run. */
  sessionId?: string;
  /** UA preset this tab presents; the agent can change it, closing the tab resets it. */
  userAgentPreset: BrowserUserAgentPreset;
  /**
   * Timestamp until which the page counts as "just driven": set by a click or key the host
   * injected itself, so the window-open policy can tell a real gesture from page spam.
   */
  gestureUntil: number;
}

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

/** How long the cursor rests on a target before the input fires, so the move is visible. */
const CURSOR_LEAD_MS = 260;
/** Resolves after `ms`; the browser is a UI, so a few waits are part of the contract. */
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Minimal structural type for `webContents.debugger`, which is only used for `sendCommand`. */
interface CdpClient {
  sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

const KEY_CODES: Record<string, { key: string; code: string; vk: number; text?: string }> = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
};

/** Actions whose result carries a fresh snapshot, so the agent sees the effect immediately. */
const SNAPSHOT_ACTIONS = new Set(['open', 'navigate', 'click', 'type', 'key', 'back', 'forward', 'reload', 'user-agent']);

/** How long after a gesture the popup it opens still counts as user-initiated. */
const GESTURE_WINDOW_MS = 2_000;

/** How long a download popup may live without producing a download before it is reaped. */
const POPUP_IDLE_MS = 15_000;

/** How long a started download may go without moving a byte before its popup is reaped. */
const POPUP_STALL_MS = 30_000;

/** Time a parked page gets to lay out and produce a frame before input is dispatched at it. */
const OFFSCREEN_SETTLE_MS = 90;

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

  constructor(private readonly opts: BrowserHostOptions) {
    this.target = this.owner;
  }

  /* ------------------------------------------------------------------- state */

  /** State of the tab set the dock is showing. */
  state(): BrowserState {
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
    const tabs = this.tabsOf(owner).map((tab) => this.tabInfo(tab, active));
    const root = this.tabs.get(active ?? '')?.root;
    const parked = this.parkedSets(owner);
    return {
      visible: this.visible,
      revealedBy: this.revealedBy,
      middleClickClosesTabs: this.opts.config().middleClickClosesTabs,
      tabs,
      activeTabId: active,
      ...(root ? { workspace: root } : {}),
      otherTabs: this.tabs.size - tabs.length,
      ...(parked.length ? { parked } : {}),
      userAgent: this.tabs.get(active ?? '')?.userAgentPreset ?? this.opts.config().userAgent,
      cursor: { enabled: this.cursorOn(), label: this.lastAction?.label },
      lastAction: this.lastAction,
      lastDownload: this.lastDownload,
    };
  }

  /** Tabs of one set, oldest use first — the order the strip paints. */
  /** One `BrowserTabInfo` — the shape both the strip and `browser_state` read a tab as. */
  private tabInfo(tab: Tab, activeId: string | undefined): BrowserTabInfo {
    return {
      id: tab.id,
      url: tab.url,
      title: tab.title,
      loading: tab.loading,
      active: tab.id === activeId,
    };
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
        tabs: tabs.map((tab) => this.tabInfo(tab, activeId)),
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

  private tabsOf(owner: string): Tab[] {
    return [...this.tabs.values()].filter((tab) => tab.owner === owner);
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
      case 'set-bounds':
        this.setBounds(command.bounds);
        return;
      case 'focus': {
        const tab = this.activeTab(this.owner);
        tab?.view.webContents.focus();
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
   * Open a tab because the user asked for one (dock button, shortcut). Fire and forget: the
   * renderer learns the result from the state event, not from a reply.
   */
  private openFromUser(url?: string): void {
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
    this.activate(tab.id);
    void this.load(tab, target)
      .catch((error) => this.opts.log?.('warn', `[browser] ${messageOf(error)}`))
      .finally(() => this.emit());
    this.emit();
  }

  /* -------------------------------------------------------------------- exec */

  async exec(params: BrowserExecParams): Promise<BrowserExecResult> {
    const action = params.action;
    // One tab set for the whole call: the workspace of the session that asked. Fixed here, once,
    // so no helper below can address the set the dock happens to be showing instead.
    this.target = workspaceKey(params.workspace ?? this.opts.workspaceRoot?.());
    try {
      if (this.disposed) return { ok: false, action, error: 'the internal browser is closed' };
      if (!this.opts.config().enabled) {
        return { ok: false, action, error: 'the internal browser is disabled (config.browser.enabled = false)' };
      }
      // A surface-bound action parks the tab on the offscreen holder first (see
      // `withSurface`); everything else runs against the page where it already is.
      const result = await this.onSurface(action, params, () => this.dispatch(params));
      this.emit();
      return result;
    } catch (error) {
      this.emit();
      return { ok: false, action, tabId: this.activeIdOf(this.target), error: messageOf(error) };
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
        const history = tab.view.webContents.navigationHistory;
        const can = action === 'back' ? history.canGoBack() : history.canGoForward();
        if (!can) return { ok: false, action, tabId: tab.id, error: `cannot go ${action}: no history` };
        if (action === 'back') history.goBack();
        else history.goForward();
        await this.settle(tab);
        return await this.result(params, tab, `${action === 'back' ? 'went back' : 'went forward'} to ${tab.url}`);
      }
      case 'reload': {
        const tab = this.requireActive(params.tabId);
        tab.view.webContents.reload();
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
        tab.view.webContents.setUserAgent(browserUserAgent(preset, app.userAgentFallback));
        // navigator.userAgent is fixed per document, so the switch only takes effect on the
        // next load. A reload is not enough: it re-creates the document from the cached block
        // page and leaves it on screen (measured), so the tab is re-navigated instead.
        await tab.view.webContents.loadURL(tab.url);
        await this.settle(tab);
        return await this.result(params, tab, `user agent is now ${preset}`);
      }
      case 'screenshot': {
        const tab = this.requireActive(params.tabId);
        const image = await tab.view.webContents.capturePage();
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
    const client = await this.cdp(tab);
    let ok = false;
    if (client && KEY_CODES[key]) {
      const info = KEY_CODES[key];
      await client.sendCommand('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: info.key,
        code: info.code,
        windowsVirtualKeyCode: info.vk,
        nativeVirtualKeyCode: info.vk,
        ...(info.text ? { text: info.text, unmodifiedText: info.text } : {}),
      });
      await client.sendCommand('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: info.key,
        code: info.code,
        windowsVirtualKeyCode: info.vk,
        nativeVirtualKeyCode: info.vk,
      });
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
    await delay(200);
    return await this.result(params, tab, `pressed ${key}`);
  }

  private async scroll(params: BrowserExecParams): Promise<BrowserExecResult> {
    const tab = this.requireActive(params.tabId);
    const deltaY = Number.isFinite(params.deltaY) ? Number(params.deltaY) : 600;
    const client = await this.cdp(tab);
    if (client) {
      const viewport = this.bounds;
      await client.sendCommand('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: Math.max(1, Math.round(viewport.width / 2)),
        y: Math.max(1, Math.round(viewport.height / 2)),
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
      if (tab.view.webContents.isDestroyed()) break;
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
    const result: BrowserExecResult = {
      ok: true,
      action: params.action,
      tabId: tab?.id ?? this.activeIdOf(this.target),
      state: this.scopedState(),
      message,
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
      if (!tab || tab.owner !== this.target) throw new Error(`unknown tab "${tabId}"`);
      return tab;
    }
    const tab = this.activeTab();
    if (!tab) throw new Error('no browser tab is open — call browser_open first');
    tab.lastUsed = Date.now();
    return tab;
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

    const tab: Tab = {
      id: `tab-${++this.sequence}`,
      view,
      url,
      title: '',
      loading: false,
      lastUsed: Date.now(),
      userAgentPreset: config.userAgent,
      gestureUntil: 0,
      owner,
      ...(workspace ? { root: workspace } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
    const contents = view.webContents;

    // A page never navigates itself to a non-web scheme and never replaces the tab the agent
    // is driving with a custom protocol handler. Windows are the exception, narrowly: job
    // boards and document portals hand files out through `window.open`, and with the popup
    // denied outright the request dies before it can become a download, so the click reports
    // success and nothing is saved. A popup is therefore allowed only inside the window opened
    // by a click or key the host injected itself — page script running on its own never gets
    // one. It is never shown; see `reapPopup` for how quickly it is taken away again.
    contents.setWindowOpenHandler((details) => {
      if (!isAllowedNavigation(details.url) || Date.now() >= tab.gestureUntil) {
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
            session: tab.view.webContents.session,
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
    contents.on('did-start-loading', () => {
      tab.loading = true;
      this.emit();
    });
    contents.on('did-stop-loading', () => {
      tab.loading = false;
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

    this.tabs.set(tab.id, tab);
    this.enforceTabCap(owner);
    return tab;
  }

  /** Close the least recently used inactive tab when the cap is exceeded. */
  private enforceTabCap(owner = this.target): void {
    // The cap is per tab set: a busy workspace must not evict the tabs another one keeps open.
    const cap = Math.max(1, this.opts.config().maxTabs || 4);
    let owned = this.tabsOf(owner);
    while (owned.length > cap) {
      const victim = owned
        .filter((tab) => tab.id !== this.activeByOwner.get(owner))
        .sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (!victim) break;
      this.closeTab(victim.id);
      owned = this.tabsOf(owner);
    }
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
    this.syncView();
    // Only a page the user can actually see may take the keyboard: in a silent drive the view
    // is detached, and focusing it would pull every keystroke out of the composer.
    if (this.visible && tab.owner === this.owner) tab.view.webContents.focus();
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
   * The workspace changed: bring its tab set forward and park the previous one.
   *
   * Nothing is destroyed. A tab keeps the partition it was born with, so the old set simply stays
   * attached to nothing — its cookies, page state and download folder remain that workspace's own
   * — and comes back exactly as it was left when the user returns to it.
   */
  resetWorkspace(): void {
    // The set on screen follows the workspace root, so a switch is only a re-render: the previous
    // set is left detached with its cookies, page state and download folder untouched.
    if (!this.activeTab(this.owner)) {
      this.visible = false;
      this.revealedBy = undefined;
    }
    // The set that just came on screen is where a click on a parked entry lands.
    this.settlePendingActivation();
    this.syncView();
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
    const win = this.opts.getWindow();
    if (win && !win.isDestroyed()) {
      try {
        detachStage(win, tab.view);
      } catch {
        /* view was never attached */
      }
    }
    try {
      tab.view.webContents.close();
    } catch {
      /* already gone */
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
      // A parked tab is on loan to an agent action; re-attaching it here would pull the
      // surface out from under the click that is about to land.
      if (this.parked.has(tab.id)) continue;
      const isActive = tab.id === this.activeId;
      const show = this.visible && isActive && !stageCovered(this.bounds);
      const alreadyAttached = this.attached.has(tab.id);
      if (show && !alreadyAttached) {
        attachStage(win, tab.view);
        this.attached.add(tab.id);
      } else if (!show && alreadyAttached) {
        detachStage(win, tab.view);
        this.attached.delete(tab.id);
      }
      if (show) {
        tab.view.setBounds(stageRect(this.bounds));
      }
    }
  }

  private async load(tab: Tab, url: string): Promise<void> {
    tab.url = url;
    // A gesture does not survive a page load: whoever navigated the tab last cannot hand the
    // new document permission to open windows.
    tab.gestureUntil = 0;
    tab.loading = true;
    this.emit();
    try {
      await tab.view.webContents.loadURL(url);
    } catch (error) {
      const message = messageOf(error);
      // A redirect aborts the original load; that is navigation, not failure.
      if (!/ERR_ABORTED/i.test(message)) throw new Error(`${url}: ${message}`);
    } finally {
      tab.loading = false;
      this.emit();
    }
  }

  /** Give a navigation started by a click/reload a moment to commit before reading the DOM. */
  private async settle(tab: Tab, timeoutMs = 3000): Promise<void> {
    const started = Date.now();
    while (tab.loading && Date.now() - started < timeoutMs) await delay(100);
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
    if (!tab || tab.view.webContents.isDestroyed()) {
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
    const contents = tab.view.webContents;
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
    const contents = tab.view.webContents;
    // The drag is in page CSS pixels; capturePage wants device-independent pixels of the
    // view, and those differ by the page zoom factor.
    const zoom = contents.getZoomFactor() || 1;
    const at = new Date().toISOString();
    const annotations: BrowserAnnotation[] = [];
    for (const mark of draft.marks.slice(0, ANNOTATION_MAX_MARKS)) {
      let image: PromptImage | undefined;
      let stored: string | undefined;
      try {
        const shot = await contents.capturePage({
          x: Math.round(mark.rect.x * zoom),
          y: Math.round(mark.rect.y * zoom),
          width: Math.max(1, Math.round(mark.rect.width * zoom)),
          height: Math.max(1, Math.round(mark.rect.height * zoom)),
        });
        const png = shot.toPNG();
        if (!png.length) throw new Error('the page produced an empty crop');
        image = { mime: 'image/png', data: png.toString('base64') };
        stored = this.storeAnnotationShot(png);
      } catch (error) {
        // The words still carry the point; a text-only mark beats a lost one.
        this.opts.log?.('warn', `[browser] annotation crop failed: ${messageOf(error)}`);
      }
      annotations.push({
        image,
        path: stored,
        comment: mark.comment,
        url: draft.url,
        title: draft.title,
        rect: mark.rect,
        at,
      });
      this.opts.log?.(
        'info',
        `[browser] marked ${mark.rect.width}x${mark.rect.height} on ${draft.url}`,
      );
    }
    // The page kept the overlay up so the badges would be in the crops; take it down now.
    void this.run(tab, cancelAnnotateSource()).catch(() => undefined);
    return annotations.length ? { kind: 'ready', annotations } : { kind: 'ended' };
  }

  /** Keep the crop on disk so the chip row and the file tools can point at one real file. */
  private storeAnnotationShot(png: Buffer): string | undefined {
    try {
      const dir = join(app.getPath('temp'), 'beecode-annotations');
      mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const file = join(dir, `annotation-${stamp}.png`);
      writeFileSync(file, png);
      return file;
    } catch (error) {
      this.opts.log?.('warn', `[browser] could not store the annotation crop: ${messageOf(error)}`);
      return undefined;
    }
  }


  /* ------------------------------------------------------------------ the page */


  /**
   * Evaluate `body` inside the page's isolated world. The bridge install is prepended, so a
   * single round trip both guarantees the API exists and runs the action.
   */
  private async run<T>(tab: Tab, body: string, opts: { gesture?: boolean } = {}): Promise<T> {
    const contents = tab.view.webContents;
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
    this.parked.add(tab.id);
    try {
      if (this.attached.has(tab.id) && win) {
        detachStage(win, tab.view);
        this.attached.delete(tab.id);
      }
      const holder = this.surfaceHolder();
      // The holder is a separate off-screen window, not the app window: nothing can be
      // painted over it, so the native-page stage rule does not apply here.
      holder.contentView.addChildView(tab.view);
      tab.view.setBounds(this.offscreenBounds());
      await delay(OFFSCREEN_SETTLE_MS);
      return await fn();
    } finally {
      const holder = this.holder;
      if (holder && !holder.isDestroyed()) {
        try {
          holder.contentView.removeChildView(tab.view);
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

  private async moveCursor(tab: Tab, located: Located, label: string, kind: 'click' | 'type' | 'move'): Promise<void> {
    if (!this.cursorOn()) return;
    const spot = { x: located.point.x, y: located.point.y, label, kind };
    const mark = located.rect ?? null;
    // Cursor moves are cosmetic: a page that blocks the injection must not fail the action.
    await this.run(tab, `B.cursor.marker(${JSON.stringify(mark)});return B.cursor.move(${JSON.stringify(spot)});`).catch(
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
    const contents = tab.view.webContents;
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
    const base = { x: Math.round(point.x), y: Math.round(point.y), button: 'left', clickCount: 1 };
    await client.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: base.x, y: base.y, button: 'none' });
    await client.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
    await client.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
    return true;
  }

  /* -------------------------------------------------------------------- lifecycle */

  dispose(): void {
    this.disposed = true;
    this.holder?.destroy();
    for (const id of [...this.tabs.keys()]) this.closeTab(id);
    this.emit();
  }
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : JSON.stringify(error);
}

export { SNAPSHOT_ACTIONS };
