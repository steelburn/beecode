/**
 * What the window says while the app is still coming up.
 *
 * The window paints before the agent service answers, so the first thing on screen is a boot
 * card and a disabled composer. Both read the same phase, and the phase depends on one verdict
 * the poll carries: it gave up waiting. That verdict belongs to the watch that ended — a retry
 * or a supervisor that is moving again makes it stale, and a stale verdict left the card
 * reporting a failure the user was already retrying past.
 *
 * Kept pure so the transitions are testable without a DOM.
 */

import type { ServiceStatusPayload } from '../shared/bridge';

export type SupervisorState = ServiceStatusPayload['supervisor'];

/** The four states the card and the composer placeholder can be in. */
export type BootPhase = 'starting' | 'opening' | 'restarting' | 'failed';

/**
 * Which phase to paint, or `undefined` when the app is usable and the real screen owns the
 * transcript. `opening` is the second half of the same wait: the service answered and the
 * workspace is still being read.
 */
export function bootPhase(input: {
  supervisor: SupervisorState;
  timedOut: boolean;
  ready: boolean;
}): BootPhase | undefined {
  if (input.ready) return undefined;
  // A service that answered outranks a verdict from the watch that gave up on it.
  if (input.supervisor === 'ready') return 'opening';
  if (input.timedOut || input.supervisor === 'failed' || input.supervisor === 'stopped') return 'failed';
  if (input.supervisor === 'restarting') return 'restarting';
  return 'starting';
}

/**
 * Whether the "it never came up" verdict still describes reality. Only a service that is
 * itself down keeps it; anything else (`starting`, `restarting`, `ready`) is the service
 * moving again, and the card has to say so instead of repeating the failure.
 */
export function timeoutSurvives(timedOut: boolean, supervisor: SupervisorState): boolean {
  if (!timedOut) return false;
  return supervisor === 'failed' || supervisor === 'stopped';
}

/** The composer is disabled until the app is usable, and a disabled field still shows its
 *  placeholder: this is the sentence that explains the wait. */
export function bootPlaceholder(phase: BootPhase): string {
  switch (phase) {
    case 'failed':
      return 'The agent service is not running — press ⟳ at the bottom of the sidebar to try again';
    case 'opening':
      return 'Loading your sessions…';
    case 'restarting':
      return 'Restarting the agent service…';
    default:
      return 'Starting the agent service…';
  }
}
