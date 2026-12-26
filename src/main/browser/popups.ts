/**
 * What to do about a page asking for a window (`setWindowOpenHandler`). Kept out of `host.ts`
 * and free of Electron so the decision can be tested on its own.
 *
 * Three different callers arrive at that handler and they must not be treated alike:
 *
 *   - the *agent*, clicking through the host: job boards and document portals hand files out
 *     through `window.open`, so the request has to be allowed for the download to happen at
 *     all. Its window is a hidden courier that is never shown — see `reapPopup`.
 *   - a *person*, clicking a `target="_blank"` link in the dock. This used to land in the block
 *     branch, so the click did nothing whatsoever: the log filled with
 *     `blocked a foreground-tab popup to <url>` while the dock stayed exactly as it was. A link
 *     a person clicked belongs in the tab strip.
 *   - a page's own script, calling `window.open` from a timer. Refused: a page may not invent
 *     windows for the user.
 *
 * Both "somebody meant this" signals are deadlines the host arms from the input it saw, never
 * something the page can claim: `navigator.userActivation` is useless here because Chromium
 * consumes transient activation when the page opens the window, so it already reads false by
 * the time this decision is made.
 */

export type PopupVerdict =
  /** Refuse: no window, no tab. */
  | 'block'
  /** Allow a hidden carrier window so `window.open` can become a download. */
  | 'courier'
  /** Open the url as a tab in our own strip — a person clicked a link. */
  | 'tab';

export interface PopupInput {
  /** `isAllowedNavigation(url)` — the scheme policy, applied by the caller. */
  navigationAllowed: boolean;
  /** `tab.gestureUntil`: until when host-injected input (an agent click or key) counts. */
  agentGestureUntil: number;
  /** `tab.userGestureUntil`: until when real input seen on the view counts as a click. */
  userGestureUntil: number;
  now: number;
}

export function decidePopup(input: PopupInput): PopupVerdict {
  if (!input.navigationAllowed) return 'block';
  // The agent's own click: keep the courier, the download path depends on it. Checked first so
  // an agent click that lands inside a human gesture window still downloads rather than opening
  // a tab.
  if (input.now < input.agentGestureUntil) return 'courier';
  if (input.now < input.userGestureUntil) return 'tab';
  return 'block';
}

/**
 * A `background-tab` request (ctrl-click, middle-click) opens the tab behind the current one
 * instead of switching to it; every other disposition takes the focus.
 */
export function popupWantsBackground(disposition: string): boolean {
  return disposition === 'background-tab';
}
