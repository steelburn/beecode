import type { BrowserBounds, BrowserPanelApi, BrowserState } from '../shared/browser';
import {
  activeTabPosition,
  middleClickClosesTab,
  parkedChipTitle,
  tabCounterLabel,
  tabLabel,
  tabsSignature,
} from './browserTabs';
import { clear, h, svgIcon } from './dom';
import { GOOGLE_SIGNIN_REFUSED_NOTICE, isGoogleSignInRefused } from '../shared/browser';
import { floatingSheet, stageBoundsOf, stageCovered, stageFreeBox,
  chromeStrips,
  chromeFreeBox,
  popupStrips,
  popupFreeBox,
  registerStage,
  type StageBox,
} from './nativeStage';

/**
 * The renderer half of the internal browser.
 *
 * The page itself is *not* rendered here. It lives in a `WebContentsView` owned by the
 * main process and painted on top of this window, inside its own sandboxed session. So
 * this module only does a few things:
 *
 *   - reserve a rectangle for the page and report it on every layout change
 *     (`browser.setBounds`), so main can position the view on top of exactly that box;
 *   - draw the chrome *around* that rectangle — tab strip, address display, AI-cursor
 *     switch, close — with plain DOM in the renderer's own process;
 *   - forward what the user clicks as panel commands (`activate-tab`, `close-tab`,
 *     `toggle-cursor`, `focus`, `close-all`, `tab-menu`), which main applies to the host.
 *
 * Because the chrome is a sibling of the reserved rectangle and never inside it, no page
 * script can style, cover or measure the chat UI.
 */
export interface BrowserDock {
  /** Apply a host state push. Cheap and idempotent — main pushes on every tab or load change. */
  render(state: BrowserState): void;
  /**
   * Force a mode from outside the dock: the main-area browser tab fills the column with the
   * page. Nothing is locked — the user can still minimize or drag, and the following render
   * keeps whatever is current.
   */
  setMode(mode: DockMode): void;
  /** The mode the dock is in right now, so a caller can put it back. */
  currentMode(): DockMode;
  destroy(): void;
}

const MIN_HEIGHT = 180;
const CHROME_RESERVE = 220;
/** Backstop for a report the compositor never asked for (occluded or restoring window). */
const BOUNDS_BACKSTOP_MS = 120;

/**
 * The chrome buttons draw a glyph instead of a word: four words sat in the middle of the bar
 * and squeezed the address field. Whatever the icon cannot say moves into the button's
 * `title` and `aria-label`.
 */
const CHROME_GLYPHS = {
  /** A mouse in your hand: you drive the page and the agent waits. */
  takeOver: { paths: ['M8.6 4.4h6.8a3 3 0 0 1 3 3v6.4a6.4 6.4 0 0 1-12.8 0V7.4a3 3 0 0 1 3-3Z', 'M12 4.4v4.6'] },
  /** An arrow bent back: the page returns to the agent. */
  giveBack: { paths: ['M9.6 6.6 6 10.2l3.6 3.6', 'M6 10.2h8.4a4.2 4.2 0 0 1 0 8.4h-3.2'] },
  /** A marker: draw on the page and tell the agent what is wrong there. */
  mark: { paths: ['M4.9 19.1h4.3L19 9.3l-4.3-4.3L4.9 14.8Z', 'M13.2 6.5l4.3 4.3'] },
  /** The pointer the agent moves across the page. */
  cursor: { paths: ['M6 3.5 18.6 12l-5.9.9 2.8 5.9-2.6 1.3-2.8-5.9L6 17.8Z'] },
  /** A bin: cookies, storage and cache go away for good. */
  clear: {
    paths: [
      'M4.8 7.4h14.4',
      'M9.8 7.4V4.9h4.4v2.5',
      'M6.7 7.4 7.9 19.6h8.2l1.2-12.2',
      'M10.4 10.4v6',
      'M13.6 10.4v6',
    ],
  },
  /** The second, confirming click on Clear. */
  confirm: { paths: ['M6.8 12.4 10.2 15.8 17.2 8.2'] },
  /** A person: sign in through Chrome or Edge. */
  signIn: { paths: ['M12 11.6a3.6 3.6 0 1 0 0-7.2 3.6 3.6 0 0 0 0 7.2Z', 'M5.2 19.6c.8-3.4 3.5-5.2 6.8-5.2s6 1.8 6.8 5.2'] },
};

/** Put a glyph on a chrome button and name it: the icon is the only label left on screen, so
 *  the words move into `aria-label` while the caller's `title` hint stays as it is. */
function paintIcon(btn: HTMLButtonElement, glyph: { paths: readonly string[] }, label: string): void {
  btn.replaceChildren(svgIcon(glyph));
  btn.setAttribute('aria-label', label);
}

/** Collapsed to the title bar, filling the workspace column, or the size the user dragged. */
export type DockMode = 'normal' | 'minimized' | 'maximized';

export function mountBrowserDock(
  host: HTMLElement,
  api: BrowserPanelApi,
  /**
   * How a parked entry switches workspace — the renderer owns that switch, not the dock.
   * Required rather than optional: a dock mounted without it draws chips that do nothing.
   */
  options: { openWorkspace: (path: string) => void },
): BrowserDock {
  const openWorkspace = options.openWorkspace;
  const tabsEl = h('div', { class: 'browser-tabs', role: 'tablist' });
  tabsEl.setAttribute('aria-label', 'Browser tabs');
  const urlEl = h('input', {
    class: 'browser-url',
    type: 'text',
    readOnly: true,
    spellcheck: false,
    placeholder: 'about:blank',
    title: 'The page the agent has open — it navigates with its browser tools',
  });
  const markBtn = h('button', {
    type: 'button',
    class: 'btn ghost small',
    title: 'Mark areas of the page and tell the agent what is wrong with them — click again to stop',
  });
  paintIcon(markBtn, CHROME_GLYPHS.mark, 'Mark areas of the page');
  markBtn.setAttribute('aria-pressed', 'false');
  const cursorBtn = h('button', {
    type: 'button',
    class: 'btn ghost small',
    title: 'Show or hide the AI cursor over the page',
  });
  paintIcon(cursorBtn, CHROME_GLYPHS.cursor, 'Show or hide the AI cursor');
  // Stop and reload share one slot: a page is either coming or it is there, and the dock has
  // no room for two buttons that are never both useful.
  const reloadBtn = h('button', {
    type: 'button',
    class: 'btn ghost small browser-chrome-btn',
    text: '\u27f3',
    title: 'Reload the page',
  });
  reloadBtn.setAttribute('aria-label', 'Reload the page');
  const stopBtn = h('button', {
    type: 'button',
    class: 'btn ghost small browser-chrome-btn',
    text: '\u2715',
    title: 'Stop loading',
  });
  stopBtn.setAttribute('aria-label', 'Stop loading');
  stopBtn.hidden = true;
  const zoomOutBtn = h('button', {
    type: 'button',
    class: 'btn ghost small browser-chrome-btn',
    text: '\u2212',
    title: 'Zoom out',
  });
  zoomOutBtn.setAttribute('aria-label', 'Zoom out');
  const zoomBtn = h('button', {
    type: 'button',
    class: 'btn ghost small browser-chrome-btn',
    text: '100%',
    title: 'Reset the page zoom to 100%',
  });
  zoomBtn.setAttribute('aria-label', 'Reset page zoom');
  const zoomInBtn = h('button', {
    type: 'button',
    class: 'btn ghost small browser-chrome-btn',
    text: '+',
    title: 'Zoom in',
  });
  zoomInBtn.setAttribute('aria-label', 'Zoom in');
  // Take-over hands the page to the user: the address bar becomes editable and the agent's
  // mutating actions are refused until it is handed back.
  const takeOverBtn = h('button', {
    type: 'button',
    class: 'btn ghost small',
    title: 'Drive the page yourself — the agent stops clicking until you give it back',
  });
  paintIcon(takeOverBtn, CHROME_GLYPHS.takeOver, 'Take over the page yourself');
  takeOverBtn.setAttribute('aria-pressed', 'false');
  const clearBtn = h('button', {
    type: 'button',
    class: 'btn ghost small',
    title: 'Clear the internal browser\u2019s cookies, storage and cache',
  });
  paintIcon(clearBtn, CHROME_GLYPHS.clear, 'Clear the internal browser\u2019s cookies, storage and cache');
  const closeBtn = h('button', {
    type: 'button',
    class: 'btn ghost small browser-window-btn',
    text: '\u2715',
    title: 'Close the internal browser',
  });
  closeBtn.setAttribute('aria-label', 'Close the internal browser');
  const minBtn = h('button', {
    type: 'button',
    class: 'btn ghost small browser-window-btn',
    text: '\u2212',
    title: 'Minimize the internal browser',
  });
  minBtn.setAttribute('aria-label', 'Minimize the internal browser');
  const maxBtn = h('button', {
    type: 'button',
    class: 'btn ghost small browser-window-btn',
    text: '\u2922',
    title: 'Maximize the internal browser',
  });
  maxBtn.setAttribute('aria-label', 'Maximize the internal browser');
  const splitter = h('div', { class: 'browser-splitter', title: 'Drag to resize the internal browser' });
  const surface = h('div', { class: 'browser-surface' });
  const tabCounter = h('span', {
    class: 'browser-tab-counter',
    title: 'Which of this workspace\'s tabs is on screen, and how many are parked elsewhere',
  });
  tabCounter.hidden = true;
  // Downloads land in `<workspace>/Downloads`; this chip is how the user learns that, and where.
  const downloadNote = h('span', { class: 'browser-download-note' });
  downloadNote.hidden = true;
  const signInText = h('span', {});
  const signInBtn = h('button', { type: 'button', class: 'btn ghost small' });
  let signInCommand: 'external-signin' | 'cancel-external-signin' = 'external-signin';
  signInBtn.addEventListener('click', () => api.command({ kind: signInCommand }));
  const signInNote = h('div', { class: 'browser-signin-note', role: 'status' }, signInText, signInBtn);
  signInNote.hidden = true;
  // The offer is there on any site, but its notice only opens on request or after a refusal.
  const signInToggle = h('button', { type: 'button', class: 'btn ghost small browser-window-btn' });
  signInToggle.hidden = true;
  let signInOpenFor: string | undefined;
  signInToggle.addEventListener('click', () => {
    const site = current?.externalSignIn?.site;
    signInOpenFor = signInOpenFor === site ? undefined : site;
    if (current) renderSignIn(current);
  });
  const bar = h(
    'div',
    { class: 'browser-bar' },
    h('div', { class: 'browser-tab-row' }, tabsEl, tabCounter),
    h(
      'div',
      { class: 'browser-actions' },
      downloadNote,
      urlEl,
      stopBtn,
      reloadBtn,
      zoomOutBtn,
      zoomBtn,
      zoomInBtn,
      takeOverBtn,
      markBtn,
      cursorBtn,
      signInToggle,
      clearBtn,
      minBtn,
      maxBtn,
      closeBtn,
    ),
    signInNote,
  );

  clear(host);
  host.append(splitter, bar, surface);

  let current: BrowserState | null = null;
  /** `at` of the last download already announced, so one download shows the chip once. */
  let lastDownloadAt: string | undefined;
  let downloadTimer: number | undefined;
  let shown = false;
  let pending = false;
  let mode: DockMode = 'normal';
  /** Height to restore when leaving minimize/maximize (0 = whatever the CSS says). */
  let normalHeight = 0;
  let lastActionAt: string | undefined;
  /**
   * What main is painting right now: the reserved rectangle, or a zero rect while the page
   * is detached. Kept so the watcher below can tell a *move* from a no-op.
   */
  let reported: BrowserBounds = { x: 0, y: 0, width: 0, height: 0 };

  /**
   * Is something painted over the reserved rectangle? A `WebContentsView` always sits above
   * the renderer, so a dialog — the settings page, an approval, any other overlay — would
   * have the live page punched straight through it. The middle of the surface is the test
   * that matters: an overlay that covers the dock covers its centre, while a corner chip
   * (the download note, a toast) does not and must not blank the page.
   */
  const isOccluded = (rect: { left: number; top: number; width: number; height: number }): boolean =>
    stageCovered(rect, host);

  /**
   * The rectangle the page may actually keep: the surface, less every chrome handle that
   * sits in it, less the strip an unpinned side sheet slides over and less the band an open
   * popup covers. Both callers below read the dock through this, so what is *reported* and what
   * is *compared* cannot drift.
   *
   * The sheet is permanent while it is out and a popup is transient, so the sheet takes its
   * strip first: an open menu then picks whichever side of what is left it can have.
   */
  const freeBox = (surfaceRect: DOMRect): StageBox | null =>
    popupFreeBox(
      stageFreeBox(chromeFreeBox(surfaceRect, chromeStrips()), floatingSheet()),
      popupStrips(),
    );

  /**
   * Lend the page's own rectangle to the popups that must stay clear of it. This page is a
   * `WebContentsView` sampled by the loop below rather than a `watchStage` watcher, so it has to
   * register itself: without it a menu opening in the top bar would be painted under the page.
   */
  const unregisterStage = registerStage(() =>
    // A hidden dock keeps its last rectangle, and a page that is not on screen covers nothing.
    !shown || reported.width < 1 || reported.height < 1
      ? null
      : { left: reported.x, top: reported.y, width: reported.width, height: reported.height },
  );

  /** Report the reserved rectangle to main; only meaningful while the dock is on screen. */
  const sendBounds = (): void => {
    if (!shown) return;
    const frame = surface.getBoundingClientRect();
    // The unpinned side sheet slides over the workspace and this view is painted above the
    // renderer, so the page keeps only the strip the sheet leaves free.
    const rect = freeBox(frame);
    // Minimized, or covered by an overlay: a zero rect detaches the view. Returning without
    // reporting would leave the page painted on top of the chat — or of the dialog.
    const detached = !rect || frame.width < 1 || frame.height < 1 || isOccluded(rect);
    reported = stageBoundsOf(rect, detached);
    api.setBounds(reported);
  };

  /**
   * Report the rectangle once per frame, with a timer as backstop. Chromium does not always
   * deliver the animation frame — while the window is occluded, or right after it comes back
   * from minimized — and a dropped report leaves the page view at its previous rectangle,
   * painted straight over the dock's own minimize/maximize/close buttons. The timer is not
   * starved the same way, so the rectangle always lands.
   */
  const scheduleBounds = (): void => {
    if (pending) return;
    pending = true;
    const flush = (): void => {
      if (!pending) return;
      pending = false;
      sendBounds();
    };
    requestAnimationFrame(flush);
    setTimeout(flush, BOUNDS_BACKSTOP_MS);
  };

  /**
   * Watch the reserved rectangle frame to frame and re-report it when it *moves*.
   *
   * A `ResizeObserver` only fires on a size change, yet the dock slides up whenever the
   * column grows a panel below it: the plan (goal and to-do list), the approval and question
   * slots. Unreported, main keeps painting the page at the old
   * rectangle, straight over the panel that just appeared. The same tick keeps the page off
   * an overlay covering the dock, and brings it back once that overlay closes.
   */
  let frame = 0;
  const watchGeometry = (): void => {
    frame = 0;
    if (!shown || mode === 'minimized') return;
    frame = requestAnimationFrame(watchGeometry);
    const surfaceRect = surface.getBoundingClientRect();
    if (surfaceRect.width < 1 || surfaceRect.height < 1) return;
    // Compare the rectangle the page may *keep*, not the surface it would like to fill. The
    // side sheet slides over the surface without moving or resizing it, so a comparison
    // against the surface saw no change and the page stayed at the width it was reported in
    // the frame before the sheet arrived — painted straight over the panel that just came
    // out. Reading the free box makes the sheet itself the change that is followed.
    const rect = freeBox(surfaceRect);
    if (!rect) {
      // No strip of the dock is left free: take the page off the window until one is.
      if (reported.width > 0 || reported.height > 0) scheduleBounds();
      return;
    }
    if (isOccluded(rect)) {
      // Detach once; the first frame after the overlay closes brings the page back.
      if (reported.width > 0 || reported.height > 0) scheduleBounds();
      return;
    }
    if (
      reported.width < 1 ||
      reported.height < 1 ||
      Math.round(rect.left) !== reported.x ||
      Math.round(rect.top) !== reported.y ||
      Math.round(rect.width) !== reported.width ||
      Math.round(rect.height) !== reported.height
    ) {
      scheduleBounds();
    }
  };
  const stopWatching = (): void => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
  };
  const startWatching = (): void => {
    if (!frame) frame = requestAnimationFrame(watchGeometry);
  };

  // The strip is rebuilt from `BrowserState`, which is emitted on every navigation, title
  // change and cursor toggle — so rebuild only when what it draws actually changed, and keep
  // the scroll position the user chose instead of yanking the strip back to the first tab.
  let lastSignature = '';
  let lastPosition = 0;
  let stripScroll = 0;

  /** Bring the active tab into the strip; `nearest` leaves an already visible tab alone. */
  const revealActive = (): void => {
    tabsEl.querySelector<HTMLElement>('.browser-tab.active')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  };

  const renderTabs = (next: BrowserState): void => {
    const signature = tabsSignature(next);
    const position = activeTabPosition(next);
    // One label for both facts: where the user is in this strip, and how many tabs are alive in
    // other workspaces — those are never painted here, so the count is the only trace of them.
    const counter = tabCounterLabel(next);
    tabCounter.hidden = counter === '';
    tabCounter.textContent = counter;
    if (signature === lastSignature) return;
    lastSignature = signature;
    stripScroll = tabsEl.scrollLeft;
    const moved = position !== lastPosition;
    lastPosition = position;
    clear(tabsEl);
    for (const tab of next.tabs) {
      const active = tab.active || tab.id === next.activeTabId;
      const name = tabLabel(tab);
      const closeTab = h('button', { type: 'button', class: 'browser-tab-close', text: '\u2715', title: 'Close tab' });
      // Named for a screen reader and never a tab stop of its own: it is reached with Delete
      // from the tab it belongs to, so the strip reads as N tabs, not 2N stops.
      closeTab.setAttribute('aria-label', `Close tab: ${name}`);
      closeTab.tabIndex = -1;
      closeTab.addEventListener('click', (event) => {
        event.stopPropagation();
        api.command({ kind: 'close-tab', tabId: tab.id });
      });
      // A real button with `role="tab"`, a *sibling* of its close button rather than its
      // parent: a control nested inside a tab is not reachable ARIA, and a div would need a
      // hand-rolled keyboard story. Roving tabindex — 0 on the selected tab, -1 on the rest —
      // keeps the strip to one stop; the arrow keys move inside it (see the keydown below).
      const select = h(
        'button',
        {
          type: 'button',
          class: 'browser-tab-select',
          role: 'tab',
          'aria-selected': active ? 'true' : 'false',
          tabindex: active ? '0' : '-1',
          'data-tab-id': tab.id,
        },
        h('span', { class: 'browser-tab-name', text: name }),
      );
      select.addEventListener('click', () => {
        if (!active) api.command({ kind: 'activate-tab', tabId: tab.id });
        else api.command({ kind: 'focus' });
      });
      const el = h(
        'div',
        {
          class: `browser-tab${active ? ' active' : ''}${tab.hibernated ? ' hibernated' : ''}`,
          title: tab.hibernated
            ? `${name} — hibernated, select to wake`
            : tab.url ? `${name} — ${tab.url}` : name,
        },
        select,
        closeTab,
      );
      // Middle-click closes the tab, like a desktop browser. `auxclick` rather than `click`:
      // the close is decided on release, and the press itself is swallowed so Windows does not
      // start autoscrolling the strip under the pointer.
      el.addEventListener('mousedown', (event) => {
        if (event.button === 1) event.preventDefault();
      });
      el.addEventListener('auxclick', (event) => {
        if (!middleClickClosesTab(next, event.button)) return;
        event.preventDefault();
        api.command({ kind: 'close-tab', tabId: tab.id });
      });
      // Right-click opens the tab menu (Close tab / Close other tabs / Close all tabs). It is
      // built in main as a native menu: the page is a WebContentsView painted on top of this
      // window, so a DOM dropdown here would be hidden behind the page it acts on.
      el.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        api.command({ kind: 'tab-menu', tabId: tab.id });
      });
      tabsEl.append(el);
    }
    // Parked sets: one entry per workspace that is not on screen. A tab cannot be re-parented,
    // so the entry leads to its workspace instead — and that set comes back with it.
    for (const set of next.parked ?? []) {
      const open = set.activeTabId ?? set.tabs[0]?.id;
      if (!open) continue;
      const chip = h('button', {
        type: 'button',
        class: 'browser-workspace',
        title: parkedChipTitle(set),
      });
      chip.append(h('span', { class: 'browser-workspace-name', text: set.label }));
      chip.append(h('span', { class: 'browser-workspace-count', text: String(set.tabs.length) }));
      chip.addEventListener('click', () => {
        // Switch first, aim second: the host holds the aim until the workspace is on screen.
        openWorkspace(set.workspace);
        api.command({ kind: 'activate-tab', workspace: set.workspace, tabId: open });
      });
      tabsEl.append(chip);
    }
    // Restore the scroll the user chose, then make sure a newly activated tab is on screen.
    tabsEl.scrollLeft = stripScroll;
    if (moved) revealActive();
  };

  // A plain mouse wheel cannot scroll a horizontal strip, and the strip is the only part of
  // the bar that scrolls: map the wheel onto it so tabs past the right edge stay reachable.
  tabsEl.addEventListener(
    'wheel',
    (event) => {
      if (!event.deltaY || tabsEl.scrollWidth <= tabsEl.clientWidth) return;
      tabsEl.scrollLeft += event.deltaY;
      event.preventDefault();
    },
    { passive: false },
  );

  // Arrow keys move along the strip from wherever focus is, Home/End jump to the ends, and
  // Delete closes the tab the focused tab names — the keyboard story a tablist owes. Delegated
  // from the strip because the tabs are rebuilt whenever the state changes.
  tabsEl.addEventListener('keydown', (event) => {
    const target = event.target as HTMLElement | null;
    const from = target?.closest<HTMLElement>('.browser-tab-select, .browser-workspace');
    if (!from) return;
    const items = [...tabsEl.querySelectorAll<HTMLElement>('.browser-tab-select, .browser-workspace')];
    const index = items.indexOf(from);
    if (index < 0) return;
    const focusAt = (next: number): void => {
      const el = items[next];
      el?.focus();
      el?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    };
    if (event.key === 'ArrowRight') focusAt(Math.min(index + 1, items.length - 1));
    else if (event.key === 'ArrowLeft') focusAt(Math.max(index - 1, 0));
    else if (event.key === 'Home') focusAt(0);
    else if (event.key === 'End') focusAt(items.length - 1);
    else if (event.key === 'Delete' || event.key === 'Backspace') {
      const id = from.dataset.tabId;
      if (!id) return;
      api.command({ kind: 'close-tab', tabId: id });
      // Focus moves to the tab that takes over: the next one along, else the previous one.
      const survivor = items[Math.min(index + 1, items.length - 1)] ?? items[index - 1];
      survivor?.focus();
    } else return;
    event.preventDefault();
  });

  /** The toolbar button and the notice under the toolbar. */
  function renderSignIn(next: BrowserState): void {
    const signIn = next.externalSignIn;
    const active = next.tabs.find((tab) => tab.active);
    const refused = isGoogleSignInRefused(active?.url);
    const offer = signIn?.phase === 'offer' ? signIn : undefined;
    signInToggle.hidden = !offer;
    if (offer) paintIcon(signInToggle, CHROME_GLYPHS.signIn, `Sign in to ${offer.site} using ${offer.browser}`);
    if (signInOpenFor !== offer?.site) signInOpenFor = undefined;
    signInNote.hidden = !refused && (!signIn || (Boolean(offer) && !signInOpenFor));
    signInBtn.hidden = !signIn;
    if (!signIn) {
      signInText.textContent = GOOGLE_SIGNIN_REFUSED_NOTICE;
    } else if (signIn.phase === 'offer') {
      signInCommand = 'external-signin';
      signInBtn.textContent = `Sign in using ${signIn.browser}`;
      const offered = `sign in using ${signIn.browser}: the ${signIn.site} login is copied back here, and the agent can then act as your account.`;
      signInText.textContent = refused
        ? `${GOOGLE_SIGNIN_REFUSED_NOTICE} Or ${offered}`
        : `If signing in does not work here, ${offered}`;
    } else if (signIn.phase === 'waiting') {
      signInCommand = 'cancel-external-signin';
      signInBtn.textContent = 'Cancel';
      signInText.textContent = `Sign in to ${signIn.site} in the ${signIn.browser} window, then close all of that window.`;
    } else {
      signInCommand = signIn.phase === 'failed' ? 'external-signin' : 'cancel-external-signin';
      signInBtn.textContent = signIn.phase === 'failed' ? 'Try again' : 'Dismiss';
      signInText.textContent = signIn.message ?? '';
    }
  }

  /** Announce a page download (it always lands in `<workspace>/Downloads`) for a few seconds. */
  const showDownload = (download: BrowserState['lastDownload']): void => {
    if (!download || download.at === lastDownloadAt) return;
    lastDownloadAt = download.at;
    const saved = download.state === 'completed' && download.path;
    downloadNote.textContent =
      download.state === 'refused'
        ? `↓ blocked — ${download.reason ?? 'no workspace'}`
        : `↓ ${download.filename}${download.state === 'completed' ? '' : ` (${download.state})`}`;
    downloadNote.title = saved
      ? `Saved to ${download.path}`
      : 'beeCode writes page downloads into <workspace>/Downloads only';
    downloadNote.classList.toggle('bad', !saved);
    downloadNote.hidden = false;
    if (downloadTimer) window.clearTimeout(downloadTimer);
    downloadTimer = window.setTimeout(() => {
      downloadNote.hidden = true;
    }, 8000);
  };

  const render = (next: BrowserState): void => {
    current = next;
    showDownload(next.lastDownload);
    const visible = next.visible && next.tabs.length > 0;
    if (visible !== shown) {
      shown = visible;
      host.classList.toggle('hidden', !visible);
      // A panel that comes back starts at its normal size — and it must not stay collapsed
      // while hidden, or the surface would have no box to measure when it returns.
      if (mode !== 'normal') applyMode('normal');
      // The view can only be positioned once the dock has a layout box, hence the frame.
      if (visible) {
        startWatching();
        scheduleBounds();
      } else {
        stopWatching();
      }
    }
    // Only an explicit `open` is worth surfacing — that is the agent asking for a page to be
    // looked at. Every other action drives the page silently, so a minimized dock stays exactly
    // as the user left it (and a collapsed one stays collapsed: the host flips `visible` for
    // nothing but `open`).
    const actionAt = next.lastAction?.at;
    if (mode === 'minimized' && actionAt && actionAt !== lastActionAt && next.lastAction?.action === 'open') {
      applyMode('normal');
    }
    lastActionAt = actionAt;

    if (!visible) {
      // The panel is gone: drop the stale tab strip, so a re-opened dock cannot show tabs
      // the host no longer has.
      clear(tabsEl);
      lastSignature = '';
      // A restored dock has to rebuild and re-reveal, or the active tab can come back off-screen.
      lastPosition = 0;
      tabCounter.hidden = true;
      urlEl.value = '';
      return;
    }
    renderTabs(next);
    const active = next.tabs.find((tab) => tab.id === next.activeTabId && tab.active) ?? next.tabs.find((tab) => tab.active);
    renderSignIn(next);
    const userDriving = next.driver === 'user';
    // Never rewrite the field while it has focus — the user may be typing a url into it and a
    // state push (a title change, the agent's own navigation) must not eat what they wrote.
    if (document.activeElement !== urlEl) urlEl.value = active?.url ?? '';
    urlEl.readOnly = !userDriving;
    urlEl.title = userDriving
      ? 'You have the page — type a url and press Enter'
      : 'The page the agent has open — take over to drive it yourself';
    urlEl.classList.toggle('readonly', !userDriving);
    const loading = Boolean(active?.loading);
    stopBtn.hidden = !loading;
    reloadBtn.hidden = loading;
    const zoom = next.zoom && next.zoom > 0 ? next.zoom : 1;
    zoomBtn.textContent = `${Math.round(zoom * 100)}%`;
    zoomBtn.classList.toggle('active', Math.abs(zoom - 1) > 0.001);
    stopBtn.title = active?.url ? `Stop loading ${active.url}` : 'Stop loading';
    reloadBtn.title = active?.url ? `Reload ${active.url}` : 'Reload the page';
    // The glyph is the whole label on this button, so the tooltip has to follow the state too.
    paintIcon(
      takeOverBtn,
      userDriving ? CHROME_GLYPHS.giveBack : CHROME_GLYPHS.takeOver,
      userDriving ? 'Give the page back to the agent' : 'Take over the page yourself',
    );
    takeOverBtn.title = userDriving
      ? 'Hand the page back to the agent — it starts clicking again'
      : 'Drive the page yourself — the agent stops clicking until you give it back';
    takeOverBtn.classList.toggle('active', userDriving);
    takeOverBtn.setAttribute('aria-pressed', String(userDriving));
    const cursorOn = Boolean(next.cursor?.enabled);
    cursorBtn.classList.toggle('active', cursorOn);
    cursorBtn.setAttribute('aria-pressed', String(cursorOn));
  };

  /**
   * How tall "maximized" is: the workspace minus what the dock must not cover. The composer
   * is no longer a sibling of the dock — it sits at the foot of the chat column — so the
   * reserve is taken from the workspace instead of from the dock's own parent. The number
   * is only valid for the view it was measured in, hence the class observer below.
   */
  const maximizedHeight = (): number => {
    const workspace = host.closest('.workspace');
    if (!workspace) return window.innerHeight - CHROME_RESERVE;
    const body = workspace.querySelector<HTMLElement>('.work-body');
    const composer = workspace.querySelector<HTMLElement>('.composer');
    // Whatever the chat column keeps for itself — at least the input — stays uncovered. The
    // body, not the workspace: the header above it is never part of the dock's room.
    const reserve = Math.round(composer?.getBoundingClientRect().height ?? CHROME_RESERVE) + 12;
    const height = body?.clientHeight ?? workspace.clientHeight;
    // Split: the stage has a column of its own, so it fills that and touches nothing else.
    const room = workspace.classList.contains('split')
      ? host.parentElement?.clientHeight ?? height
      : height;
    return Math.max(0, room - reserve);
  };

  /**
   * A maximized height has to leave the input its place, and only layout knows how much the
   * column needs (the transcript keeps a minimum of its own). So set the height, measure how
   * far the composer spills out of the body, and give the dock back exactly that much. A
   * stale or optimistic number used to push the composer past the window edge, where it
   * cannot be reached.
   */
  const fitMaximized = (): void => {
    host.style.height = `${maximizedHeight()}px`;
    const workspace = host.closest('.workspace');
    if (!workspace || workspace.classList.contains('split')) return;
    const composer = workspace.querySelector<HTMLElement>('.composer');
    const body = workspace.querySelector<HTMLElement>('.work-body');
    if (!composer || !body) return;
    // The composer is the anchor, not the column: the column may fit while the transcript's
    // own floor still pushes the input past its bottom edge.
    const spill = composer.getBoundingClientRect().bottom - body.getBoundingClientRect().bottom;
    if (spill > 0) {
      const height = Math.max(0, (Number.parseFloat(host.style.height) || 0) - Math.ceil(spill));
      host.style.height = `${height}px`;
    }
  };

  /**
   * Minimized = the title bar only (the surface collapses, so main detaches the page view);
   * maximized = fill the column; normal = whatever the splitter last left behind.
   */
  const applyMode = (next: DockMode): void => {
    if (mode === 'normal' && next !== 'normal') {
      const height = Math.round(host.getBoundingClientRect().height);
      if (height > 0) normalHeight = height;
    }
    mode = next;
    if (mode === 'minimized') stopWatching();
    else startWatching();
    host.classList.toggle('minimized', mode === 'minimized');
    host.classList.toggle('maximized', mode === 'maximized');
    if (mode === 'minimized') host.style.height = '';
    // Never claim more than the column can spare: a floor of MIN_HEIGHT pushed the
    // composer out of view on a short window instead of shrinking the dock.
    else if (mode === 'maximized') fitMaximized();
    else host.style.height = normalHeight > 0 ? `${normalHeight}px` : '';

    const minimized = mode === 'minimized';
    minBtn.classList.toggle('active', minimized);
    minBtn.title = minimized ? 'Restore the internal browser' : 'Minimize the internal browser';
    minBtn.setAttribute('aria-label', minBtn.title);

    const maximized = mode === 'maximized';
    maxBtn.textContent = maximized ? '\u2921' : '\u2922';
    maxBtn.classList.toggle('active', maximized);
    maxBtn.title = maximized ? 'Restore the internal browser' : 'Maximize the internal browser';
    maxBtn.setAttribute('aria-label', maxBtn.title);

    scheduleBounds();
  };

  cursorBtn.addEventListener('click', () => {
    api.command({ kind: 'toggle-cursor', enabled: !current?.cursor?.enabled });
  });
  reloadBtn.addEventListener('click', () => api.command({ kind: 'reload' }));
  stopBtn.addEventListener('click', () => api.command({ kind: 'stop' }));
  zoomOutBtn.addEventListener('click', () => api.command({ kind: 'zoom', delta: -0.1 }));
  zoomInBtn.addEventListener('click', () => api.command({ kind: 'zoom', delta: 0.1 }));
  zoomBtn.addEventListener('click', () => api.command({ kind: 'zoom', delta: 0 }));
  // Clearing wipes the internal browser's cookies, storage and cache and there is no undo — a
  // signed-in page stays signed out — so it takes two clicks: the first arms the button (it
  // turns red and swaps to a tick), the second clears. Escape, focus loss or four idle seconds
  // disarm it again, so a stray click cannot be finished off by accident much later.
  const CLEAR_ARM_MS = 4000;
  let clearArmed = false;
  let clearArmTimer: number | undefined;
  const disarmClear = (): void => {
    if (clearArmTimer !== undefined) window.clearTimeout(clearArmTimer);
    clearArmTimer = undefined;
    if (!clearArmed) return;
    clearArmed = false;
    clearBtn.classList.remove('is-armed');
    paintIcon(clearBtn, CHROME_GLYPHS.clear, 'Clear the internal browser\u2019s cookies, storage and cache');
    clearBtn.title = 'Clear the internal browser\u2019s cookies, storage and cache';
  };
  const armClear = (): void => {
    clearArmed = true;
    clearBtn.classList.add('is-armed');
    paintIcon(clearBtn, CHROME_GLYPHS.confirm, 'Click again to clear the browser data');
    clearBtn.title = 'Click again to clear the internal browser\u2019s cookies, storage and cache';
    clearArmTimer = window.setTimeout(disarmClear, CLEAR_ARM_MS);
  };
  clearBtn.addEventListener('click', () => {
    if (!clearArmed) {
      armClear();
      return;
    }
    disarmClear();
    api.command({ kind: 'clear-data' });
  });
  clearBtn.addEventListener('blur', disarmClear);
  clearBtn.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') disarmClear();
  });
  // Take-over is a toggle the host owns: the click only asks, and the state that comes back
  // decides what the button shows — the agent can give the page back from its own side too.
  takeOverBtn.addEventListener('click', () => {
    api.command({ kind: 'take-over', enabled: current?.driver !== 'user' });
  });
  // The address bar is read-only while the agent drives (typing there would look like a
  // navigation the user made but silently drop the agent's page). With the page handed over it
  // becomes a real address bar: a submitted url loads in the tab that is on screen.
  urlEl.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      urlEl.value = current?.tabs.find((tab) => tab.active)?.url ?? '';
      urlEl.blur();
      return;
    }
    if (event.key !== 'Enter' || urlEl.readOnly) return;
    const url = urlEl.value.trim();
    if (!url) return;
    api.command({ kind: 'navigate', url });
    urlEl.blur();
  });
  urlEl.addEventListener('focus', () => {
    if (!urlEl.readOnly) urlEl.select();
  });

  // Marked-area feedback. The dock only arms the mode: the page draws the overlay and
  // main reports what came of it, so the button follows the events instead of its click —
  // Esc inside the page has to switch it back off too.
  let marking = false;
  const paintMark = (): void => {
    markBtn.classList.toggle('active', marking);
    markBtn.setAttribute('aria-pressed', String(marking));
    markBtn.textContent = marking ? 'marking' : 'mark';
  };
  markBtn.addEventListener('click', () => {
    marking = !marking;
    paintMark();
    api.command({ kind: 'annotate', enabled: marking });
  });
  api.onAnnotation(() => {
    // Sent or abandoned: either way the mode is over and the button has to say so.
    marking = false;
    paintMark();
  });
  paintMark();
  minBtn.addEventListener('click', () => applyMode(mode === 'minimized' ? 'normal' : 'minimized'));
  maxBtn.addEventListener('click', () => applyMode(mode === 'maximized' ? 'normal' : 'maximized'));
  closeBtn.addEventListener('click', () => {
    applyMode('normal');
    api.command({ kind: 'close-all' });
  });

  // A view switch (chat / slates / browser) hands the dock a different share of the column.
  // A maximized height measured in the old view is stale by then, and one that is too tall
  // squeezes the chat column past the window edge — the composer leaves the window with it.
  const workspaceEl = host.closest('.workspace');
  const viewObserver = new MutationObserver(() => {
    if (mode !== 'maximized') return;
    fitMaximized();
    scheduleBounds();
  });
  if (workspaceEl) viewObserver.observe(workspaceEl, { attributes: true, attributeFilter: ['class'] });

  const observer = new ResizeObserver(() => scheduleBounds());
  observer.observe(surface);
  const onWindowResize = (): void => {
    // A maximized dock has to grow with the column it fills.
    if (mode === 'maximized') fitMaximized();
    scheduleBounds();
  };
  window.addEventListener('resize', onWindowResize);
  const onWindowFocus = (): void => scheduleBounds();
  const onVisibilityChange = (): void => {
    if (!document.hidden) scheduleBounds();
  };
  window.addEventListener('focus', onWindowFocus);
  document.addEventListener('visibilitychange', onVisibilityChange);

  // Dragging the splitter changes the dock's own height; the ResizeObserver above then
  // reports the new rectangle, so the page view follows the drag without extra plumbing.
  let dragFrom = 0;
  let dragHeight = 0;
  const onPointerMove = (event: PointerEvent): void => {
    if (!dragHeight) return;
    const available = host.parentElement?.getBoundingClientRect().height ?? 0;
    const next = dragHeight + (dragFrom - event.clientY);
    const max = available > 0 ? Math.max(MIN_HEIGHT, available - CHROME_RESERVE) : next;
    const height = Math.round(Math.min(Math.max(next, MIN_HEIGHT), max));
    host.style.height = `${height}px`;
    // Remember it, so minimize/restore comes back to the size the user chose.
    normalHeight = height;
  };
  const onPointerUp = (): void => {
    dragHeight = 0;
    document.body.classList.remove('dragging-browser-dock');
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
  };
  splitter.addEventListener('pointerdown', (event) => {
    // Dragging the splitter is a resize, so it leaves maximize first.
    if (mode === 'maximized') applyMode('normal');
    dragFrom = event.clientY;
    dragHeight = host.getBoundingClientRect().height;
    document.body.classList.add('dragging-browser-dock');
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
  });

  return {
    render,
    setMode: applyMode,
    currentMode: () => mode,
    destroy(): void {
      unregisterStage();
      stopWatching();
      observer.disconnect();
      window.removeEventListener('resize', onWindowResize);
      window.removeEventListener('focus', onWindowFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      viewObserver.disconnect();
      onPointerUp();
    },
  };
}
