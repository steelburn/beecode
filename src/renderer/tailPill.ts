/**
 * The tail pill — the chip floating over the bottom of the transcript — and what it shows.
 *
 * The chat column is locked to its newest entry while following: new output scrolls into view
 * on its own. The reader scrolling up into the history turns the lock off, and the lock being
 * off is exactly what puts the pill on screen, because the pill is the way back to the tail.
 * Output that lands while the lock is off changes its wording from the offer into the
 * announcement. Clicking it re-arms the lock (renderer/main.ts).
 */
export type TailPillLabel = 'jump' | 'new';

export interface TailPillState {
  /** `jump` — the reader is in the history; `new` — output has arrived since. */
  label: TailPillLabel;
}

/**
 * What the pill should be, or `null` when it stays hidden: a column that is following new
 * output already shows the latest entry, so there is nothing to jump to and nothing unseen.
 */
export function tailPillState(input: { following: boolean; unseen: boolean }): TailPillState | null {
  if (input.following) return null;
  return { label: input.unseen ? 'new' : 'jump' };
}

/**
 * Whether content that has just landed should drag the view back to the tail. The lock being on
 * is not enough on its own: the transcript also grows under a view that already sits at its
 * old tail — an answer streaming into a bubble that is already there, the reader's own message,
 * a picture that decodes after it arrived — and it is that growth the lock has to follow.
 *
 * `movedUp` is the exception. A reader who has already scrolled up in this frame wins over the
 * growth; the scroll event that follows turns the lock off and raises the pill anyway.
 */
export function pinTailWanted(input: {
  following: boolean;
  atTail: boolean;
  movedUp: boolean;
}): boolean {
  return input.following && !input.atTail && !input.movedUp;
}
