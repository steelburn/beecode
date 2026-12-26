import { clear, h } from './dom';
import { canShowFile, mountFileView } from './fileView';
import {
  BROWSER_TAB,
  CHAT_TAB,
  GALLERY_TAB,
  HELP_TAB,
  SLATE_TAB,
  TERMINAL_TAB,
  VOICES_TAB,
  activeDoc,
  docId,
  middleClickCloses,
  type DocTab,
  type DocTabsState,
} from './docTabs';
import { stageOnScreen, watchStage, type StageWatcher } from './nativeStage';
import { canSwitchView, type FileView } from './preview';
import { slateDocFromPath, slateExportName, type SlateDocRef } from './slateDoc';
import type { MainAreaMode } from './split';
import {
  AutoLiveGate,
  docLiveFailed,
  docLiveHoldsLive,
  docLiveStripExternal,
  fileDocLiveTarget,
  parseSlateOrigins,
  slateDocLiveTarget,
  slateLiveBoundsOf,
  type DocLiveTarget,
} from './slateDocLive';
import { renderSlateGallery, type SlateGalleryView } from './slateGallery';
import type { SlateLiveBounds, SlateLiveState } from '../shared/slateSandbox';
import type { SlateDiff } from '../shared/slateDiff';

/**
 * The main-area tab strip and the document pane below it.
 *
 * The main column shows exactly one view: the chat transcript, one open document, or the
 * embedded browser. The strip is the only switch, and everything below the pane — approval
 * and goal slots, the composer — keeps its place, so the page view can only ever paint
 * inside the rectangle it reserves.
 *
 * A rendered HTML document is mounted in its own shadow root, exactly like the explorer
 * preview: the file's stylesheets stay inside the tab instead of restyling the whole app,
 * and `.explorer-rendered.html`'s containment keeps a `position: fixed` page off the app
 * chrome. The theme arrives as inherited custom properties, which do cross the shadow
 * boundary — that is why the preview CSS reads `var(--doc-*, fallback)` throughout.
 */

export interface MainAreaHandlers {
  activate(id: string): void;
  close(path: string): void;
  setView(path: string, view: FileView): void;
  /**
   * The `✕` on the Browser tab: closes the dock, asking what becomes of the pages when there
   * are any still in memory.
   */
  closeBrowser(): void;
  /** Take the gallery tab away again: the gallery is a toggle, not a tab you are stuck in. */
  closeGallery(): void;
  /** Take the Voice Gallery away again: it toggles the same way the gallery does. */
  closeVoices(): void;
  /** Take the help away again: Help is a toggle too, not a tab you are stuck in. */
  closeHelp(): void;
  /** Take the terminal away again: it toggles like the gallery and the help do. */
  closeTerminal(): void;
  /** Open one version of a slate as a document tab; without a version, the current one. */
  openSlate(id: string, version?: number): void;
  removeSlate(id: string): void;
  /** Compare two versions of a slate; the gallery renders the result. */
diffSlate(id: string, from: number, to: number): Promise<SlateDiff>;
  /**
   * Grant or withdraw execution for a slate, and set the origins it may call. A document tab
   * names the session it belongs to; the Slates tab means the session on screen.
   */
  setSlateLive(id: string, enabled: boolean, origins: string[], sessionId?: string): Promise<void>;
  /**
   * Run one version in the sandboxed view — over the gallery pane, or over a slate tab's
   * document body — and keep it on the rectangle handed back by `boundsSlateLive`.
   */
  runSlateLive(id: string, version: number, bounds: SlateLiveBounds, sessionId?: string): void;
  /**
   * Run the HTML file this tab shows. The text comes from the tab, so the page is served from
   * memory: it cannot read its own folder and only the origins typed in the bar are reachable.
   */
  runFileLive(path: string, text: string, origins: string[], bounds: SlateLiveBounds): void;
  boundsSlateLive(bounds: SlateLiveBounds): void;
  stopSlateLive(): void;
  /** Open the live page in the user's own browser, over the host's loopback address. */
  openSlateLiveExternal(): void;
  /**
   * Mark an area of the page running over this tab and comment on it. The crop lands in the
   * composer through the same path a browser mark takes.
   */
  annotateSlateLive(enabled: boolean): void;
  /** Promote a draft slate into an app of the workspace. */
  promoteSlate(id: string, version: number): void;
  /** Write one slate version into a deployable archive. */
  packageSlate(id: string, version: number): void;
  /** Put a document tab's text on the clipboard. */
  copyDoc(path: string): void;
  /** Save a document tab's text to a path the user picks. */
  downloadDoc(path: string): void;
  /** Paint the Skills & MCP gallery into the pane; the tab owns nothing else. */
  renderGallery?(host: HTMLElement): void;
  /** Paint the Voice Gallery into the pane; the tab owns nothing else. */
  renderVoices?(host: HTMLElement): void;
  /** Paint the help card into the pane; the tab owns nothing else. */
  renderHelp?(host: HTMLElement): void;
  /** Paint the workspace terminal into the pane; it patches itself from then on. */
  renderTerminal?(host: HTMLElement): void;
}

/** Everything below the strip needs besides the tab state itself. */
export interface MainAreaView extends SlateGalleryView {
  browserVisible: boolean;
  /** The Skills & MCP gallery is the open tab: a singleton page, not a document. */
  galleryVisible?: boolean;
  /** The Voice Gallery is the open tab: a singleton page, and only with a voice catalogue. */
  voicesVisible?: boolean;
  /** The Help tab is the open tab: the manual, a singleton page like the gallery. */
  helpVisible?: boolean;
  /** The Terminal tab exists: the workspace shell, a singleton page like the gallery. */
  terminalVisible?: boolean;
  /**
   * `config.browser.middleClickClosesTabs`: the middle mouse button closes a document tab,
   * exactly like a tab in the dock's strip. Off leaves the ✕ as the only way to close.
   */
  middleClickClosesTabs?: boolean;
  /** Origins granted the last time a plain file ran live, keyed by path, so a repaint keeps them. */
  liveOrigins?: Record<string, string[]>;
  /** The session on screen: a slate tab may only run a slate of the session it was opened in. */
  sessionId?: string;
  /**
   * `features.slateLiveByDefault`: start the page’s scripts as soon as the tab opens and
   * leave the live bar out of the layout, so the body keeps the whole pane. The switch then
   * lives in the tab strip.
   */
  autoLive?: boolean;
}

export interface MainAreaHost {
  /** Receives `view-chat` / `view-doc` / `view-browser`: CSS shows one of the three. */
  workspace: HTMLElement;
  strip: HTMLElement;
  pane: HTMLElement;
  /** Told which of the three is on screen, so a split main area can follow the strip. */
  onView?: (mode: MainAreaMode) => void;
}

export interface MainArea {
  /** Repaint the strip and the document pane. Cheap and idempotent. */
  render(state: DocTabsState, view: MainAreaView): void;
}

/**
 * The watcher that keeps the live page on the document body it covers, or nothing.
 *
 * A native page does not reflow with the DOM, so every relayout has to hand the host the
 * rectangle again — and while a dialog covers the body the page has to come off the window,
 * or it paints straight through the dialog. Module scope because the pane exists once: the
 * watcher is created by whichever tab is painted now, and `mountMainArea` only nudges it.
 */
let liveStage: StageWatcher | null = null;

/**
 * The Help card in the pane right now, if any. The card owns the reader's place (the open
 * topic, the list's scroll, the article's scroll), so a repaint reuses the mounted one
 * instead of rebuilding the manual under the pointer. It drops out with the pane when
 * another view takes over, which is what makes the next Help open build a fresh card.
 */
let mountedHelp: HTMLElement | null = null;
/**
 * The terminal panel in the pane right now, if any. Same rule as the help card: the panel
 * owns the half-typed command and the scroll position, so a repaint reuses it instead of
 * mounting a fresh one under the user's hands.
 */
let mountedTerminal: HTMLElement | null = null;

export function mountMainArea(host: MainAreaHost, handlers: MainAreaHandlers): MainArea {
  // Window resizes and dock drags both land here: the watcher follows a move by itself, this
  // only makes it report on the same frame as the relayout instead of the next one.
  const paneResize = new ResizeObserver(() => liveStage?.start());
  paneResize.observe(host.pane);
  window.addEventListener('resize', () => liveStage?.start());
  return {
    render(state, view) {
      const doc = activeDoc(state);
      const slateActive = state.active === SLATE_TAB;
      const galleryActive = state.active === GALLERY_TAB && view.galleryVisible === true;
      const voicesActive = state.active === VOICES_TAB && view.voicesVisible === true;
      const helpActive = state.active === HELP_TAB && view.helpVisible === true;
      const browserActive = state.active === BROWSER_TAB && view.browserVisible;
      const terminalActive = state.active === TERMINAL_TAB && view.terminalVisible === true;
      renderStrip(host.strip, state, view, handlers);
      host.workspace.classList.toggle(
        'view-doc',
        Boolean(doc) || slateActive || galleryActive || voicesActive || helpActive || terminalActive,
      );
      host.workspace.classList.toggle('view-browser', browserActive);
      host.workspace.classList.toggle(
        'view-chat',
        !doc && !slateActive && !browserActive && !galleryActive && !voicesActive && !helpActive && !terminalActive,
      );
      host.onView?.(
        browserActive
          ? 'browser'
          : doc || slateActive || galleryActive || voicesActive || helpActive || terminalActive
            ? 'doc'
            : 'chat',
      );
      host.pane.hidden =
        !doc && !slateActive && !galleryActive && !voicesActive && !helpActive && !terminalActive;
      if (doc) renderDoc(host.pane, doc, state, view, handlers);
      else if (galleryActive) {
        liveStage?.stop();
        liveStage = null;
        clear(host.pane);
        handlers.renderGallery?.(host.pane);
      } else if (voicesActive) {
        liveStage?.stop();
        liveStage = null;
        clear(host.pane);
        handlers.renderVoices?.(host.pane);
      } else if (helpActive) {
        liveStage?.stop();
        liveStage = null;
        if (mountedHelp === null || !host.pane.contains(mountedHelp)) {
          clear(host.pane);
          handlers.renderHelp?.(host.pane);
          mountedHelp = host.pane.firstElementChild as HTMLElement | null;
        }
      } else if (slateActive) {
        // The gallery keeps its own pane observer; nothing here owns a stage rectangle.
        liveStage?.stop();
        liveStage = null;
        renderSlateGallery(host.pane, view, handlers);
      } else if (terminalActive) {
        // The terminal owns the caret and the scrollback once mounted, so a repaint leaves a
        // live panel alone: main.ts patches it in place as the shell streams output.
        liveStage?.stop();
        liveStage = null;
        if (mountedTerminal === null || !host.pane.contains(mountedTerminal)) {
          clear(host.pane);
          handlers.renderTerminal?.(host.pane);
          mountedTerminal = host.pane.firstElementChild as HTMLElement | null;
        }
      } else {
        liveStage?.stop();
        liveStage = null;
        clear(host.pane);
      }
    },
  };
}

/**
 * The strip only exists once there is something to switch between: with chat alone the
 * column looks exactly as it did before tabs existed.
 */
function renderStrip(
  strip: HTMLElement,
  state: DocTabsState,
  view: MainAreaView,
  handlers: MainAreaHandlers,
): void {
  // The strip is rebuilt whenever the tab set changes: keep where the user scrolled it, or
  // every tab open throws the view back to the first tab.
  const keptScroll = strip.querySelector('.view-tablist')?.scrollLeft ?? 0;
  clear(strip);
  strip.hidden =
    state.tabs.length === 0 &&
    !view.browserVisible &&
    !view.galleryVisible &&
    !view.voicesVisible &&
    !view.helpVisible &&
    view.slates.length === 0;
  if (strip.hidden) return;

  const tabs = [
    tabButton(CHAT_TAB, 'Chat', 'The chat transcript', state.active === CHAT_TAB, () =>
      handlers.activate(CHAT_TAB),
    ),
    ...(view.galleryVisible
      ? [
          tabButton(
            GALLERY_TAB,
            'Gallery',
            'Skills & MCP from the ai-skill-gallery snapshot — the ✕ hides the tab again',
            state.active === GALLERY_TAB,
            () => handlers.activate(GALLERY_TAB),
            () => handlers.closeGallery(),
          ),
        ]
      : []),
    ...(view.voicesVisible
      ? [
          tabButton(
            VOICES_TAB,
            'Voices',
            'The Voice Gallery: hear a piper voice, then install it — the ✕ hides the tab again',
            state.active === VOICES_TAB,
            () => handlers.activate(VOICES_TAB),
            () => handlers.closeVoices(),
          ),
        ]
      : []),
    ...(view.helpVisible
      ? [
          tabButton(
            HELP_TAB,
            'Help',
            'The beeCode manual — the ✕ hides the tab again',
            state.active === HELP_TAB,
            () => handlers.activate(HELP_TAB),
            () => handlers.closeHelp(),
          ),
        ]
      : []),
    ...(view.slates.length
      ? [
          tabButton(
            SLATE_TAB,
            'Slates',
            'The slates this session produced',
            state.active === SLATE_TAB,
            () => handlers.activate(SLATE_TAB),
          ),
        ]
      : []),
    ...state.tabs.map((tab) =>
      docTabButton(
        tab,
        state.active === docId(tab.path),
        handlers,
        view.middleClickClosesTabs === true,
      ),
    ),
  ];
  if (view.browserVisible) {
    tabs.push(
      tabButton(
        BROWSER_TAB,
        'Browser',
        'The embedded browser page',
        state.active === BROWSER_TAB,
        () => handlers.activate(BROWSER_TAB),
        () => handlers.closeBrowser(),
      ),
    );
  }
  if (view.terminalVisible) {
    tabs.push(
      tabButton(
        TERMINAL_TAB,
        'Terminal',
        'The workspace terminal — the shell runs in the workspace folder',
        state.active === TERMINAL_TAB,
        () => handlers.activate(TERMINAL_TAB),
        () => handlers.closeTerminal(),
      ),
    );
  }

  const list = h('div', { class: 'view-tablist', role: 'tablist' }, ...tabs);
  strip.append(list);
  // Only now that the strip is in the document: restore the scroll the user chose and make
  // sure the active tab is on screen — a tab opened past the right edge was simply invisible.
  list.scrollLeft = keptScroll;
  list.querySelector<HTMLElement>('.view-tab.active')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  list.addEventListener(
    'wheel',
    (event) => {
      if (!event.deltaY || list.scrollWidth <= list.clientWidth) return;
      list.scrollLeft += event.deltaY;
      event.preventDefault();
    },
    { passive: false },
  );
}

function tabButton(
  id: string,
  label: string,
  title: string,
  active: boolean,
  onClick: () => void,
  /** Given when the tab can be taken away again: the gallery toggles, documents are files. */
  onClose?: () => void,
): HTMLElement {
  return h(
    'div',
    { class: `view-tab${active ? ' active' : ''}`, role: 'tab', title, dataset: { tab: id } },
    h('button', { type: 'button', class: 'view-tab-label', text: label, on: { click: onClick } }),
    onClose
      ? h('button', {
          type: 'button',
          class: 'view-tab-close',
          title: `Close ${label}`,
          text: '✕',
          on: { click: onClose },
        })
      : null,
  );
}

function docTabButton(
  tab: DocTab,
  active: boolean,
  handlers: MainAreaHandlers,
  middleClickClosesTab: boolean,
): HTMLElement {
  const close = (): void => handlers.close(tab.path);
  return h(
    'div',
    {
      class: `view-tab${active ? ' active' : ''}`,
      role: 'tab',
      title: tab.path,
      dataset: { tab: docId(tab.path) },
      // `auxclick`, not `mousedown`: a middle press that turns into a strip scroll must not
      // take the tab with it. preventDefault also stops Windows' middle-click autoscroll.
      on: {
        auxclick: (event) => {
          const click = event as MouseEvent;
          if (!middleClickCloses(middleClickClosesTab, click.button)) return;
          click.preventDefault();
          close();
        },
      },
    },
    h('button', {
      type: 'button',
      class: 'view-tab-label',
      text: tab.name,
      on: { click: () => handlers.activate(docId(tab.path)) },
    }),
    h('button', {
      type: 'button',
      class: 'view-tab-close',
      title: `Close ${tab.name}`,
      text: '✕',
      on: { click: close },
    }),
  );
}

function renderDoc(
  pane: HTMLElement,
  tab: DocTab,
  state: DocTabsState,
  view: MainAreaView,
  handlers: MainAreaHandlers,
): void {
  const slate = slateDocFromPath(tab.path);
  // A page its own script builds — a slate version, or a plain workspace .html file — is
  // stripped by the inert preview, so a Preview tab is the one surface that also gets the live
  // host, laid over the body it will cover. Every other tab stays exactly as inert as before.
  const target: DocLiveTarget | undefined =
    slateDocLiveTarget(tab.path, tab.view, {
      sessionId: view.sessionId,
      slates: view.slates,
    }) ??
    fileDocLiveTarget(tab.path, tab.view, tab.text, {
      binary: tab.binary,
      origins: view.liveOrigins?.[tab.path],
    });
  // With `features.slateLiveByDefault` the page is live from the first paint, so the bar
  // would spend height explaining a decision already made: the switch moves into the tab
  // strip and the body keeps the whole pane.
  const autoLive = Boolean(slate) && Boolean(target) && view.autoLive === true;
  clear(pane);
  const body = h('div', { class: 'doc-body' }, ...docPaneBody(tab));
  const head = h(
    'div',
    { class: 'doc-head' },
    h(
      'div',
      { class: 'doc-title' },
      h('span', { class: 'doc-name', text: tab.name }),
      h('span', { class: 'doc-path', text: tab.path, title: tab.path }),
    ),
    h('span', { class: 'doc-size', text: formatBytes(tab.size) }),
    autoLive && target ? liveSwitch(target, view.liveView, handlers, body) : null,
    // "open in browser" lives in the live bar, and the bar is exactly what the automatic mode
    // hides once the page is up. The strip is where the automatic mode keeps its controls, so
    // the button has to be here as well — otherwise the default setting has no way to it.
    docLiveStripExternal(view.liveView, target, autoLive) ? liveExternalButton(handlers) : null,
    slateDocActions(tab, slate, handlers),
    canSwitchView(tab.kind) && !tab.binary ? viewToggle(tab, handlers, slate) : null,
    h('button', {
      type: 'button',
      class: 'btn ghost small',
      title: 'Close this tab',
      text: '✕',
      on: { click: () => handlers.close(tab.path) },
    }),
  );
  pane.append(
    head,
    // A page that did not attach says why here, even when the setting was the grant: the
    // switch on the tab keeps the reason in a tooltip nobody hovers.
    ...(target && (!autoLive || docLiveFailed(view.liveView, target))
      ? [docLiveBar(target, view.liveView, handlers, body)]
      : []),
    body,
  );
  // Keep the native page on the body from now on: this render, and every relayout after it.
  liveStage?.stop();
  liveStage = target
    ? watchStage({
        rect: () => body.getBoundingClientRect(),
        own: () => body,
        // A body that left the document (another tab, another panel) has no rectangle to keep.
        hidden: () => !stageOnScreen(body),
        report: (bounds) => handlers.boundsSlateLive(bounds),
      })
    : null;
  // Report now when the page is already up: a fresh render has just moved the body under a
  // native view that does not reflow with the document by itself.
  liveStage?.start();
  // Measured after the append, so the body has a rectangle to publish as the page’s bounds.
  if (autoLive && target) autoRunLive(target, view, handlers, body);
}

/**
 * One gate for the app: a tab's decision belongs to the app run, not to the pane that built
 * it, so a repaint or a second pane sees the same answer.
 */
const autoLive = new AutoLiveGate();

/**
 * Forget the live page a closing tab started: the same page in a new tab runs as before.
 */
export function releaseAutoLive(path: string): void {
  autoLive.release(path);
}

/**
 * Put the tab’s page live without asking: the setting *is* the grant, so a slate gets the
 * origins it declares and a plain file reaches nothing.
 */
async function runLive(
  target: DocLiveTarget,
  handlers: MainAreaHandlers,
  stage: HTMLElement,
): Promise<void> {
  const bounds = slateLiveBoundsOf(stage.getBoundingClientRect());
  if (target.kind === 'file') {
    handlers.runFileLive(target.path, target.text, [...target.origins], bounds);
    return;
  }
  // The store refuses a run it holds no consent for, so record the grant the setting stands for.
  await handlers.setSlateLive(target.id, true, [...target.origins], target.sessionId);
  handlers.runSlateLive(target.id, target.version, bounds, target.sessionId);
}

/**
 * Start the live page once per tab and version. A failed run is not retried by itself: it
 * publishes its error, and the tab-strip switch is there for a deliberate second try.
 */
function autoRunLive(
  target: DocLiveTarget,
  view: MainAreaView,
  handlers: MainAreaHandlers,
  stage: HTMLElement,
): void {
  // A page that is up, one the user closed and one already on its way are all a no.
  if (!autoLive.claim(target, docLiveHoldsLive(view.liveView, target))) return;
  // A tab that was just built has no layout yet, so measure on the next frame — and the tab
  // may be gone by then (another one opened, the pane repainted), in which case nothing runs.
  requestAnimationFrame(() => {
    if (!stage.isConnected) return;
    void runLive(target, handlers, stage);
  });
}

/**
 * Close this tab's live page because the user asked for it.
 *
 * Every hand-stop goes through here, so the tab learns that the page is off by decision and a
 * repaint cannot put it back.
 */
function stopLive(target: DocLiveTarget, handlers: MainAreaHandlers): void {
  autoLive.stop(target);
  handlers.stopSlateLive();
}

/**
 * The same page in the browser the user already has. Only a page that is up has anything to
 * send there, and only the host knows the loopback address it can be reached at — so the bar
 * and the tab strip both ask this for it rather than each drawing their own.
 */
function liveExternalButton(handlers: MainAreaHandlers): HTMLElement {
  return h('button', {
    type: 'button',
    class: 'btn ghost small doc-live-external',
    text: 'open in browser',
    title: 'Open this live page in your own browser — it keeps running here as well',
    on: { click: () => handlers.openSlateLiveExternal() },
  });
}

/**
 * The one control the automatic mode keeps: a switch in the tab strip, where it costs the page
 * no height. Running it stops; otherwise it runs the page (again) by hand.
 */
function liveSwitch(
  target: DocLiveTarget,
  liveView: SlateLiveState | undefined,
  handlers: MainAreaHandlers,
  stage: HTMLElement,
): HTMLElement {
  const running = docLiveHoldsLive(liveView, target);
  const failed = !running && !liveView?.visible && Boolean(liveView?.error);
  const label = running ? '■ Live' : failed ? '↻ Live' : '▶ Live';
  const title = running
    ? 'Stop the live page'
    : failed
      ? `Run the page again — the last run failed: ${liveView?.error ?? ''}`
      : 'Run this page live in its sandbox';
  return h('button', {
    type: 'button',
    class: `btn ghost small doc-live-switch${running ? ' running' : ''}`,
    text: label,
    title,
    on: {
      click: () => {
        if (running) {
          stopLive(target, handlers);
          return;
        }
        autoLive.resume(target);
        void runLive(target, handlers, stage);
      },
    },
  });
}

/**
 * The Run switch above a slate's body.
 *
 * The same grant the tile in the Slates tab asks for, asked where the page will appear. Both
 * halves belong together — "may this document run" and "what may it reach" — and the user's
 * answer decides both. The inert preview stays underneath while it runs, so a host that
 * refuses (the reason lands in `liveView.error`) cannot leave the tab blank again, which is
 * the failure this bar exists to fix.
 */
function docLiveBar(
  target: DocLiveTarget,
  liveView: SlateLiveState | undefined,
  handlers: MainAreaHandlers,
  stage: HTMLElement,
): HTMLElement {
  const running = docLiveHoldsLive(liveView, target);
  // A slate's grant is remembered by the store: ticked once, kept, and re-checked on every run.
  // A file has nothing to remember — its page lives only as long as the run — so the Run button
  // is the grant. A consent box there would be a box to re-tick after every repaint, and a
  // running page would have to be stopped before it could be ticked again.
  const file = target.kind === 'file';

  const consent = document.createElement('input');
  consent.type = 'checkbox';
  consent.className = 'doc-live-consent';
  consent.checked = file ? running : target.allowed;

  const origins = document.createElement('textarea');
  origins.className = 'slate-live-origins doc-live-origins';
  origins.rows = 2;
  origins.spellcheck = false;
  origins.placeholder = 'origins it may fetch from, one per line — empty for a page that talks to itself';
  origins.value = target.origins.join('\n');
  origins.disabled = !file && !consent.checked;

  const run = document.createElement('button');
  run.type = 'button';
  run.className = 'doc-live-run';
  run.textContent = running ? 'Stop live' : 'Run live';
  run.disabled = !file && !consent.checked;
  run.addEventListener('click', () => {
    if (running) {
      stopLive(target, handlers);
      return;
    }
    // Asked for by hand, so a repaint keeps it running again after the page leaves the screen.
    autoLive.resume(target);
    if (target.kind === 'file') {
      handlers.runFileLive(
        target.path,
        target.text,
        parseSlateOrigins(origins.value),
        slateLiveBoundsOf(stage.getBoundingClientRect()),
      );
      return;
    }
    handlers.runSlateLive(
      target.id,
      target.version,
      slateLiveBoundsOf(stage.getBoundingClientRect()),
      target.sessionId,
    );
  });

  consent.addEventListener('change', () => {
    if (target.kind !== 'slate') return;
    origins.disabled = !consent.checked;
    run.disabled = !consent.checked;
    // Withdrawing consent while the page is up has to take the page down with it.
    if (!consent.checked && running) stopLive(target, handlers);
    void handlers
      .setSlateLive(target.id, consent.checked, parseSlateOrigins(origins.value), target.sessionId)
      .catch(() => undefined);
  });
  origins.addEventListener('change', () => {
    if (target.kind !== 'slate' || !consent.checked) return;
    void handlers
      .setSlateLive(target.id, true, parseSlateOrigins(origins.value), target.sessionId)
      .catch(() => undefined);
  });

  // Marking the page: the same gesture as the browser dock, landing in the composer the same
  // way. Only a page that is actually running has something worth marking.
  const annotating = running && liveView?.annotating === true;
  const mark = running
    ? h('button', {
        type: 'button',
        class: `btn ghost small doc-live-mark${annotating ? ' active' : ''}`,
        text: annotating ? 'marking' : 'mark',
        title: annotating
          ? 'Stop marking — Esc inside the page does the same'
          : 'Mark an area of this page and tell the agent what is wrong with it',
        on: { click: () => handlers.annotateSlateLive(!annotating) },
      })
    : undefined;

  const external = running ? liveExternalButton(handlers) : undefined;

  return h(
    'div',
    { class: `doc-live-bar${running ? ' running' : ''}` },
    ...(file
      ? []
      : [
          h(
            'label',
            { class: 'doc-live-consent-label' },
            consent,
            h('span', { text: 'Allow scripts (live)' }),
          ),
        ]),
    h('p', {
      class: 'doc-live-note',
      text: running
        ? file
          ? 'Live: this page runs its own scripts in a sandbox served from memory — it cannot read its folder, load sibling files or reach any origin but the ones above.'
          : "Live: this page runs the slate's own scripts inside a sandbox — it reaches only the origins above."
        : liveView?.error && !running
          ? `The live page did not attach: ${liveView.error}. The inert preview below is what it can show without scripts.`
          : file
            ? 'This page builds its content with JavaScript, which the inert preview strips. Run it live to see it — the page runs from memory, so its own files and fonts will not load.'
            : "This page builds its content with JavaScript, which the inert preview strips. Run it live to see it.",
    }),
    origins,
    h('div', { class: 'doc-live-actions' }, run, ...(mark ? [mark] : []), ...(external ? [external] : [])),
  );
}

/**
 * Copy, Download and Package, for a slate version: the three ways to get the document out
 * of the app. Copy and Download hand over the file the tab already holds; Package asks the
 * service for a deployable archive, which is the form you hand to someone else.
 * Shown on slate tabs only — the store's own version number is what makes a download name
 * meaningful, and a plain document already has the file it came from.
 */
function slateDocActions(
  tab: DocTab,
  slate: SlateDocRef | undefined,
  handlers: MainAreaHandlers,
): HTMLElement | null {
  if (!slate || tab.binary || tab.text == null) return null;
  const action = (label: string, title: string, onClick: () => void): HTMLElement =>
    h('button', { type: 'button', class: 'doc-action', title, text: label, on: { click: onClick } });
  return h(
    'div',
    { class: 'doc-actions' },
    action('Copy', `Copy ${tab.name} to the clipboard`, () => handlers.copyDoc(tab.path)),
    action('Download…', `Save ${slateExportName(slate)} to a folder you pick`, () =>
      handlers.downloadDoc(tab.path),
    ),
    action('Package .zip', `Write v${slate.version} into a deployable archive`, () =>
      handlers.packageSlate(slate.id, slate.version),
    ),
  );
}


/** Rendered / source, for the kinds where both answers exist. */
function viewToggle(tab: DocTab, handlers: MainAreaHandlers, slate?: SlateDocRef): HTMLElement {
  // A slate is a document the agent wrote, so its two views are the code and the page.
  const labels = slate
    ? { rendered: 'Preview', source: 'Code' }
    : { rendered: 'Rendered', source: 'Source' };
  const button = (view: FileView, label: string): HTMLElement =>
    h('button', {
      type: 'button',
      class: `doc-view${tab.view === view ? ' active' : ''}`,
      text: label,
      on: { click: () => handlers.setView(tab.path, view) },
    });
  return h(
    'div',
    { class: 'doc-viewtoggle', role: 'group', title: 'View mode' },
    button('rendered', labels.rendered),
    button('source', labels.source),
  );
}

function docPaneBody(tab: DocTab): Node[] {
  const body: Node[] = [];
  // One entry point for every kind of file, shared with the explorer's peek panel.
  if (canShowFile(tab)) {
    body.push(mountFileView(tab, { view: tab.view }));
  } else {
    body.push(
      h('p', { class: 'doc-empty', text: 'This file is not text, so there is nothing to render.' }),
    );
  }
  if (tab.truncated) {
    body.push(
      h('p', {
        class: 'doc-truncated',
        text: 'Preview clipped: this file is longer than the preview budget.',
      }),
    );
  }
  return body;
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
