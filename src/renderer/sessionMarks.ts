import type { BrowserState, BrowserTabInfo } from '../shared/browser';

/**
 * How many browser tabs each chat session has open.
 *
 * A tab remembers the session whose run opened it, and that id is the only link between the
 * dock and the rail: the tabs live in the main process, so `session.list` cannot answer for
 * them the way it answers for slates. The state the dock publishes does carry it — both for
 * the set on screen and for the sets parked in other workspaces, because a tab belongs to its
 * session whether or not its workspace is the one in front of you.
 *
 * Tabs the user opened by hand carry no session and are counted for nobody: they belong to
 * the workspace, not to a conversation.
 */
export function sessionTabCounts(state: BrowserState): Map<string, number> {
  const counts = new Map<string, number>();
  const add = (tabs: BrowserTabInfo[]): void => {
    for (const tab of tabs) {
      if (!tab.sessionId) continue;
      counts.set(tab.sessionId, (counts.get(tab.sessionId) ?? 0) + 1);
    }
  };
  add(state.tabs);
  for (const set of state.parked ?? []) add(set.tabs);
  return counts;
}

/** True when both counts say the same thing, so a repaint that changes nothing is skipped. */
export function sameTabCounts(a: Map<string, number>, b: Map<string, number>): boolean {
  if (a.size !== b.size) return false;
  for (const [sessionId, count] of a) if (b.get(sessionId) !== count) return false;
  return true;
}
