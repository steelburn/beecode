import type { BrowserParkedSet, BrowserState, BrowserTabInfo } from '../shared/browser';

/**
 * Middle-click closes a tab, like a desktop browser — but only where the user kept that on
 * (`config.browser.middleClickClosesTabs`). The strip asks this instead of hard-coding the
 * mouse button, so the setting and the DOM listener cannot disagree.
 */
export function middleClickClosesTab(state: BrowserState, button: number): boolean {
  return button === 1 && state.middleClickClosesTabs === true && state.tabs.length > 0;
}

/**
 * Pure helpers for the internal browser's tab strip.
 *
 * The strip is re-rendered from `BrowserState`, which the host emits on every navigation,
 * title change, loading toggle and cursor toggle. Deciding here — away from the DOM — what a
 * tab says, whether anything the strip draws actually changed, and where the active tab sits
 * keeps that logic testable: the renderer tests run without a DOM.
 */

/**
 * Marker a hibernated tab wears in the strip. Its page was flushed to disk and its renderer
 * closed, so the title is the one captured at flush time until selecting the tab wakes it.
 */
export const HIBERNATED_MARK = '\u263d';

/** Label shown inside a tab: the page title, falling back to the URL, marked while loading. */
export function tabLabel(tab: BrowserTabInfo): string {
  if (tab.hibernated) {
    const asleep = tab.title || tab.url || 'untitled';
    return `${HIBERNATED_MARK} ${asleep}`;
  }
  if (tab.loading) return `${tab.title || tab.url || 'loading\u2026'}\u2026`;
  return tab.title || tab.url || 'untitled';
}

/**
 * Identity of everything the strip draws. While it stays the same the strip is left alone, so
 * a cursor toggle cannot throw away the scroll position the user scrolled to.
 */
export function tabsSignature(state: BrowserState): string {
  const tabs = state.tabs.map((tab) =>
    // `hibernated` belongs in the signature: a tab that falls asleep (or wakes) changes what
    // the strip draws without its title, url or loading state moving.
    [tab.id, tab.title, tab.url, tab.loading ? 1 : 0, tab.active ? 1 : 0, tab.hibernated ? 1 : 0].join(
      '\u0001',
    ),
  );
  // `otherTabs` is part of the signature: a tab opening in another workspace changes the label
  // without changing this strip, and the strip has to repaint for it.
  // Parked sets are part of it too: an entry appears, disappears or gains a tab without the
  // visible strip changing at all.
  const parked = (state.parked ?? []).flatMap((set) =>
    [set.workspace, set.label, set.activeTabId ?? '', set.tabs.map((t) => t.id).join(',')].join(
      '\u0003',
    ),
  );
  return [state.activeTabId ?? '', String(state.otherTabs ?? 0), ...tabs, ...parked].join('\u0002');
}

/** 1-based position of the active tab, or 0 when there is none — the `2` in `2/5`. */
export function activeTabPosition(state: BrowserState): number {
  const index = state.tabs.findIndex((tab) => tab.active || tab.id === state.activeTabId);
  return index < 0 ? 0 : index + 1;
}

/** What a parked entry promises: the workspace it switches to and the tabs waiting there. */
export function parkedChipTitle(set: BrowserParkedSet): string {
  const titles = set.tabs.map((tab) => tab.title || tab.url || 'untitled');
  return ['Switch to ' + set.label, titles.join(', ')].filter(Boolean).join(' — ');
}

/**
 * The label next to the strip: where the user is in *this* workspace's tabs, and how many tabs are
 * being kept elsewhere. Empty means nothing worth saying — one tab here and none anywhere else.
 *
 * The parked count exists so a hidden tab set is never a silent one: work an agent left running in
 * another workspace stays visible as a number, without one workspace's pages ever appearing in
 * another's strip.
 */
export function tabCounterLabel(state: BrowserState): string {
  const parked = state.otherTabs ?? 0;
  const position = activeTabPosition(state);
  const here = state.tabs.length < 2 || position < 1 ? '' : `${position}/${state.tabs.length}`;
  const elsewhere = parked ? `${parked} parked` : '';
  return [here, elsewhere].filter(Boolean).join(' · ');
}
