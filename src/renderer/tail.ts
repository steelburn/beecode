// The tail of the transcript: following new output, and the pill that offers the way back.
//
// Its state is private — who is following, whether a glide is under way, whether a rebuild is
// in progress — so the answer to "why did the transcript stop following" lives in one place
// instead of in four booleans shared by the whole renderer. The pieces that are worth testing
// on their own (which wording, whether the pill is due at all) are in `tailPill.ts`.

import { followTailAfterScroll } from './dom';
import { pinTailWanted, tailPillState } from './tailPill';

/** The elements this module reads and writes. */
export interface TailSurface {
  /** The scrolling transcript list. */
  transcript: HTMLElement;
  /** The pill itself — its `is-hidden` class is what shows and hides it. */
  pill: HTMLElement;
  /** The pill's caption span, when the markup has one. */
  pillLabel: HTMLElement | null;
}

/** What `main.ts` and the transcript renderer call. */
export interface Tail {
  /** Is the view close enough to the bottom that the reader counts as reading the latest? */
  atTail(): boolean;
  /** Re-arm the follow lock (a prompt was sent, the pill was clicked). */
  armTailLock(): void;
  /** New output arrived: follow it, or announce it through the pill. */
  noteNewOutput(): void;
  /** Content grew under a locked view: put the tail back in view. */
  pinTailToContent(): void;
  /** Jump to the bottom without an animation. */
  scrollToBottom(): void;
  /** Pill click: glide to the tail and follow again from there. */
  jumpToLatest(): void;
  /** The transcript scrolled — the reader's position decides whether the follow stays on. */
  watchTranscriptScroll(): void;
  /** Paint the pill's wording and visibility from the current state. */
  renderTailPill(): void;
  /** Is the view following new output? */
  following(): boolean;
  /** Is a pill click still gliding? */
  gliding(): boolean;
  /** Is the transcript being rebuilt right now? */
  rebuilding(): boolean;
  /** `renderTranscript` is rebuilding the list: its appends are not new output. */
  setRebuilding(on: boolean): void;
}

/**
 * Build the tail for one transcript. Called once: the state it keeps is per window, and the
 * surface is the same every time.
 */
export function createTail(surface: TailSurface): Tail {
  const els = { transcript: surface.transcript, tailPill: surface.pill, tailPillLabel: surface.pillLabel };
  /** How close to the tail (px) the view still counts as "reading the latest output". */
  const TAIL_SLACK_PX = 24;
  /**
   * Whether the transcript follows new output. The reader's position wins: scrolling up into the
   * history stops the follow, new output is then announced by the tail pill, and clicking that
   * pill (or sending a prompt) re-arms it.
   */
  let followingTail = true;
  /** The offset the app last set or observed: a scroll event that leaves it unchanged is a resize. */
  let lastTailScrollTop = 0;
  /** Output arrived while the lock was off: the pill announces it rather than only offering the jump. */
  let tailUnseen = false;
  /** A pill click is gliding to the bottom; the scroll events it produces are not the reader's. */
  let tailGliding = false;
  /** renderTranscript is rebuilding the list; the appends it makes are not new output. */
  let rebuildingTranscript = false;

  function atTail(): boolean {
    const el = els.transcript;
    return el.scrollHeight - el.scrollTop - el.clientHeight <= TAIL_SLACK_PX;
  }

  /** The pill's wording; which one is due is tailPillState's call (renderer/tailPill.ts). */
  const TAIL_PILL_JUMP = 'Jump to the latest message';
  const TAIL_PILL_UNSEEN = 'New messages';

  /**
   * Arms the follow lock again without scrolling: what the reader is about to see holds the
   * latest entry, so the next paint lands there and the pill goes away.
   */
  function armTailLock(): void {
    followingTail = true;
    tailUnseen = false;
    renderTailPill();
  }

  function renderTailPill(): void {
    const pill = tailPillState({ following: followingTail, unseen: tailUnseen });
    els.tailPill.classList.toggle('is-hidden', pill === null);
    const label = pill?.label === 'new' ? TAIL_PILL_UNSEEN : TAIL_PILL_JUMP;
    const caption = tailPillCaption();
    if (caption && caption.textContent !== label) caption.textContent = label;
  }

  /**
   * The pill's caption. The id is in the markup (index.html) and a test holds the two together,
   * but the button carries exactly one span — that caption — so a page built from an older copy
   * still gets the wording instead of a null dereference on the paint that follows every scroll.
   */
  function tailPillCaption(): HTMLElement | null {
    return els.tailPillLabel ?? els.tailPill.querySelector('span');
  }

  /**
   * New output arrived: follow it while the reader is at the tail, otherwise leave the view where
   * it is and let the pill offer the jump.
   */
  function noteNewOutput(): void {
    if (rebuildingTranscript) return;
    if (followingTail) {
      scrollToBottom();
      return;
    }
    tailUnseen = true;
    renderTailPill();
  }

  /**
   * Content grew while the lock is on: put the tail back in view. Where the growth came from does
   * not matter to the reader — only that the newest entry is still the one they see.
   */
  function pinTailToContent(): void {
    const el = els.transcript;
    const wanted = pinTailWanted({
      // A glide to the bottom is already on its way and a rebuild puts the view where it belongs
      // itself, so neither of those counts as following here.
      following: followingTail && !tailGliding && !rebuildingTranscript,
      atTail: atTail(),
      movedUp: el.scrollTop < lastTailScrollTop,
    });
    if (!wanted) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'instant' });
    lastTailScrollTop = el.scrollTop;
  }

  /** Scrolls to the tail and re-arms following. Instant even under scroll-behavior: smooth, so
   *  the scroll events it fires land on the tail and are not mistaken for the reader leaving. */
  function scrollToBottom(): void {
    armTailLock();
    els.transcript.scrollTo({ top: els.transcript.scrollHeight, behavior: 'instant' });
    lastTailScrollTop = els.transcript.scrollTop;
  }

  /** Pill click: glide to the tail and follow new output again from there. */
  function jumpToLatest(): void {
    armTailLock();
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      scrollToBottom();
      return;
    }
    tailGliding = true;
    els.transcript.scrollTo({ top: els.transcript.scrollHeight, behavior: 'smooth' });
    window.setTimeout(() => {
      tailGliding = false;
      lastTailScrollTop = els.transcript.scrollTop;
      // Content that arrived mid-glide sits below the fold: the glide aimed at the tail as it was
      // when the pill was clicked, not the one that is there now.
      pinTailToContent();
    }, 700);
  }

  /** The transcript scrolled: scrolling away from the tail stops following, back to it resumes. */
  function watchTranscriptScroll(): void {
    if (tailGliding) return;
    const top = els.transcript.scrollTop;
    const tail = atTail();
    const next = followTailAfterScroll({
      following: followingTail,
      scrollTop: top,
      lastScrollTop: lastTailScrollTop,
      atTail: tail,
    });
    lastTailScrollTop = top;
    if (next === followingTail) {
      // Still following with the tail out of reach: the viewport shrank under us rather than the
      // reader scrolling up (the composer grew a line). Follow it back down.
      if (next && !tail) scrollToBottom();
      return;
    }
    followingTail = next;
    if (next) tailUnseen = false;
    renderTailPill();
  }

  return {
    atTail,
    armTailLock,
    noteNewOutput,
    pinTailToContent,
    scrollToBottom,
    jumpToLatest,
    watchTranscriptScroll,
    renderTailPill,
    following: () => followingTail,
    gliding: () => tailGliding,
    rebuilding: () => rebuildingTranscript,
    setRebuilding: (on: boolean) => {
      rebuildingTranscript = on;
    },
  };
}
