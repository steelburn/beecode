/**
 * What a tab is, and the arithmetic of the tab cap.
 *
 * Split out of `host.ts` so the parts that are *decisions* rather than Electron calls — who
 * gets evicted, what the dock is told about a tab, how ids are numbered — can be tested without
 * a window. The host keeps the `WebContentsView` side of the same objects.
 *
 * A tab outlives its page here. `hibernated` means the renderer was flushed to disk
 * (`hibernate.ts`) and the `WebContentsView` is gone; the record still lists, sorts and shows
 * in the strip, and the host rebuilds the view when something finally needs the page.
 */
import type { WebContentsView } from 'electron';
import type { BrowserTabInfo, BrowserUserAgentPreset } from '../../shared/browser';

export interface Tab {
  /** Last address the tab headed to outside Google's sign-in pages: what an external sign-in opens. */
  siteUrl?: string;
  id: string;
  /**
   * The page itself — absent while hibernated. Everything that touches it goes through
   * `BrowserHost.view()`, which rebuilds it first.
   */
  view?: WebContentsView;
  url: string;
  title: string;
  loading: boolean;
  /** Last time this tab was the active one, for the LRU eviction order. */
  lastUsed: number;
  /** Workspace key whose set this tab belongs to; it never moves. */
  owner: string;
  /** Workspace root, kept so a rebuilt view lands in the same partition and folder. */
  root?: string;
  /** Chat session that opened it, so the rail can still trace it to a run. */
  sessionId?: string;
  userAgentPreset: BrowserUserAgentPreset;
  /**
   * Deadline until which input the *host* injected (an agent click or key) still counts as
   * user intent, so a `window.open` it causes can become a download.
   */
  gestureUntil: number;
  /**
   * Deadline until which *real* input — a mouse or key event the person sent, seen by the
   * main process in `before-mouse-event` / `before-input-event` — counts as a click. Set
   * from the input pipeline because Chromium consumes transient activation when a page opens
   * a window, so `navigator.userActivation` is already false by the time the window-open
   * handler runs.
   */
  userGestureUntil: number;
  /** Zoom factor, 1 = 100%. Per tab, so switching tabs does not reset what the user set. */
  zoom: number;
  /** Last main-frame load failure; cleared when a load starts again. */
  error?: string;
  /** True while the page lives only in the hibernate store. */
  hibernated: boolean;
  /** Scroll offset captured at the flush, applied once the restored page has loaded. */
  scroll?: { x: number; y: number };
  /** True once rebuilt from disk: the page is a fresh load, not the one that was flushed. */
  restored?: boolean;
}

/** How the dock and the agent see one tab. */
export function tabInfo(tab: Tab, activeId: string | undefined): BrowserTabInfo {
  return {
    id: tab.id,
    url: tab.url,
    title: tab.title,
    loading: tab.loading,
    active: tab.id === activeId,
    ...(tab.sessionId ? { sessionId: tab.sessionId } : {}),
    ...(tab.hibernated ? { hibernated: true } : {}),
    ...(tab.error ? { error: tab.error } : {}),
  };
}

/**
 * Which tabs have to go so that opening one more stays under `maxTabs`.
 *
 * Least recently used first, and the active tab is never a victim: closing the page the agent
 * is looking at to make room for the one it just asked for would be a worse outcome than
 * refusing the new tab, and the caller has the active tab in hand anyway. Returns oldest-first
 * ids, so the caller can close them in order and name them in the result.
 */
export function evictionVictims(
  tabs: readonly Tab[],
  owner: string,
  maxTabs: number,
  options: { keep?: string } = {},
): string[] {
  const cap = Math.max(1, Math.round(maxTabs));
  const siblings = tabs.filter((tab) => tab.owner === owner && tab.id !== options.keep);
  const overflow = siblings.length + 1 - cap;
  if (overflow <= 0) return [];
  return [...siblings]
    .sort((a, b) => a.lastUsed - b.lastUsed || a.id.localeCompare(b.id))
    .slice(0, overflow)
    .map((tab) => tab.id);
}

/**
 * Which flushed records a workspace with `liveCount` tabs still has room for.
 *
 * `records` is newest-first (what `HibernateStore.list` returns) and the budget is the tab
 * set's as a whole: an adopted record counts against the same `maxTabs` as a newly opened
 * tab. Slicing the records by the cap on its own let a set come back over its limit — four
 * live tabs plus four records on disk restored all four, eight in a strip meant to hold four.
 */
export function adoptableRecords<T extends { id: string }>(
  records: readonly T[],
  liveIds: Iterable<string>,
  liveCount: number,
  maxTabs: number,
): T[] {
  const cap = Math.max(1, Math.round(maxTabs) || 1);
  const room = cap - Math.max(0, Math.round(liveCount) || 0);
  if (room <= 0) return [];
  const live = new Set(liveIds);
  return records.filter((record) => !live.has(record.id)).slice(0, room);
}

/**
 * The next free tab id, so a tab restored from disk cannot collide with a fresh one.
 *
 * Ids are `tab-<n>` and `n` came from a counter that restarted at 0 with the process; adopting
 * records written by an earlier run means starting above whatever they used.
 */
export function nextSequence(ids: readonly string[]): number {
  let max = 0;
  for (const id of ids) {
    const match = /^tab-(\d+)$/.exec(id);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max;
}
