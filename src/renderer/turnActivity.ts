/**
 * The one-line "what is the turn doing right now" strip above the composer.
 *
 * Normally the tool cards carry this: a card's head names the tool and says whether it is still
 * running, so a long call is visibly alive. `quiet` verbosity hides exactly those cards, which
 * left a long tool call — or a long think between two of them — looking like a dead chat: no
 * card, no line, nothing until the answer landed. This module owns the words the strip shows,
 * independent of how much of the turn the transcript paints.
 *
 * The label and the clock are deliberately two separate pieces of text: the label is the live
 * region a screen reader announces, and the clock changes every second. Announcing "12s", "13s",
 * "14s" would be worse than saying nothing.
 */

import type { SessionStatus } from '../shared/protocol';

/**
 * What the strip says. `toolName` is the call the turn is inside right now; without one the
 * agent is between steps, which is still worth saying — the wait before the next card can be
 * a long one.
 */
export function turnActivityLabel(status: SessionStatus | undefined, toolName?: string): string {
  switch (status) {
    case 'thinking':
      return 'Thinking…';
    case 'running-tool':
      return toolName ? `Running ${toolName}…` : 'Running a tool…';
    case 'awaiting-approval':
      return 'Waiting for your approval…';
    // idle, aborted and error are not a turn in flight: whatever went wrong is already on
    // screen as a failed card or a hint, and the strip has nothing of its own to add.
    default:
      return '';
  }
}

/** Elapsed time for the strip: `7s`, `1m 05s`, `2h 04m` — enough to prove the turn is alive. */
export function formatTurnElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${pad(seconds % 60)}s`;
  return `${Math.floor(minutes / 60)}h ${pad(minutes % 60)}m`;
}

/**
 * The clock beside the label: nothing at first, then `· 12s`. A counter inside the first few
 * seconds is flicker, not news.
 */
export function turnActivityClock(elapsedMs: number): string {
  return elapsedMs >= 5000 ? `· ${formatTurnElapsed(elapsedMs)}` : '';
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}
