/**
 * Where a renderer status message belongs, and for how long it stays.
 *
 * Every message in the renderer used to land in one place: the faint hint line under the
 * composer, written by `setHint`. Around thirty of its call sites are actions taken in the
 * right panel — slates, the explorer, knowledge folders, doc tabs — so a click inside the
 * panel answered in the far corner of the window, in the same grey as the idle hint, and
 * with the panel unpinned, underneath the very panel that raised it.
 *
 * A message is now routed by the place that raised it (`source`) and styled by `level`.
 * Kept pure so the rule is testable without a DOM.
 */

export type StatusLevel = 'info' | 'warn' | 'error';

/** Who raised the message. The composer speaks for the prompt, the session and the model;
 *  the panel speaks for everything the user does inside it. */
export type StatusSource = 'composer' | 'panel';

/** Where the text is painted: the composer hint, the panel's own notice row, or the corner
 *  stack — a panel message with no panel on screen has nowhere else to go. */
export type StatusChannel = 'composer' | 'panel' | 'corner';

export interface StatusRoute {
  channel: StatusChannel;
  /** Milliseconds before the message clears itself; 0 means it stays until dismissed. */
  ttl: number;
  /** Severity class for the painted element, '' for the neutral hint. */
  className: string;
}

const CLASS: Record<StatusLevel, string> = { info: '', warn: 'warn', error: 'error' };

/** An error is worth a click to get rid of; a warning is worth a second look and no more. */
const TTL: Record<StatusLevel, number> = { info: 6000, warn: 10000, error: 0 };

export function statusTtl(level: StatusLevel): number {
  return TTL[level];
}

/**
 * @param panelShown whether the right panel is on screen. A notice row inside a collapsed
 *        panel would be invisible, so its messages fall back to the corner stack.
 */
export function statusRoute(
  source: StatusSource,
  level: StatusLevel = 'info',
  panelShown = true,
): StatusRoute {
  const channel: StatusChannel = source === 'panel' && !panelShown ? 'corner' : source;
  return { channel, ttl: TTL[level], className: CLASS[level] };
}
