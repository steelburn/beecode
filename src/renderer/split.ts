/**
 * Splitting the main area: the chat on the left, the stage on the right.
 *
 * The workspace is one column, and while a document or the internal browser is on screen it
 * takes the whole of it — switch back to the chat and the stage is gone. The split keeps both
 * on screen at once, which is what makes the window usable with the side columns tucked away:
 * a page can be read while the conversation that produced it stays in view.
 *
 * The stage is the right-hand column of `.work-body` (strip + document pane + browser dock);
 * unsplit it is `display: contents`, so nothing about the single-column layout changes. Like
 * the side columns, on/off and the width are display preferences of this window, so they live
 * in localStorage rather than in the service settings.
 *
 * It is on until the user says otherwise. A page the agent opens arrives in the browser dock, and
 * with a single panel that page takes the chat's place — the wrong trade when the conversation is
 * what produced it. The split gives the page a column of its own instead. Switching the split off
 * is a real choice, and it is answered with the tabbed layout (`browserNeedsTab`): the page
 * becomes the Browser tab and the chat is one tab away — never a band stacked over the
 * conversation.
 */

import type { BrowserReveal } from '../shared/browser';

/** Which of the three main-area views is on screen. */
export type MainAreaMode = 'chat' | 'doc' | 'browser';

export interface SplitState {
  /** The user wants the chat beside the stage. */
  on: boolean;
  /** Stage width in pixels once the user has sized the split; null while it is even. */
  width: number | null;
}

/** The grip is a column of its own, so the stage takes half the body less exactly this. */
export const GRIP_W = 7;
/** Until the grip is dragged the split is even, and the columns follow the window width. */
export const EVEN_STAGE_W = 'calc(50% - 3.5px)';
/** Only sizes the very first drag: before layout there is no body to halve. */
export const DEFAULT_SPLIT_WIDTH = 520;
/** The stage never squeezes narrower than this. */
export const STAGE_MIN = 300;
/** And the chat keeps at least this much room, whatever the stage asks for. */
export const CHAT_FLOOR = 360;
/** Arrow-key step on a focused grip. */
const KEY_STEP = 16;

const KEY = {
  on: 'beecode.split.on',
  width: 'beecode.split.width',
};

/**
 * No remembered choice is a split, and only an explicit off counts as one: a page that appears
 * without the split takes the whole main area with it, chat included.
 */
export function parseSplitOn(remembered: string): boolean {
  return remembered !== '0';
}

export function readSplitState(): SplitState {
  const remembered = read(KEY.width, '');
  const width = Number(remembered);
  return {
    on: parseSplitOn(read(KEY.on, '')),
    // No remembered width is no error: it is the even split, which the CSS sizes from the body.
    width: remembered !== '' && Number.isFinite(width) && width > 0 ? Math.round(width) : null,
  };
}

/**
 * Clamp a wanted stage width to the width of the split body: the stage keeps its minimum and
 * the chat keeps its floor. `bodyWidth` is 0 while the column is not laid out yet, which must
 * still yield a usable width instead of the floor.
 */
export function clampStageWidth(width: number, bodyWidth: number): number {
  const room = bodyWidth > 0 ? bodyWidth : STAGE_MIN + CHAT_FLOOR;
  const most = Math.max(STAGE_MIN, room - CHAT_FLOOR);
  return Math.round(Math.min(Math.max(width, STAGE_MIN), most));
}

/** The `--stage-w` value: the width the user set, or half the body while the split is even. */
export function stageCssWidth(width: number | null): string {
  return width === null ? EVEN_STAGE_W : `${width}px`;
}

/**
 * The width on screen, which is what the grip adjusts: until the user has sized the split it is
 * half the body, so the first drag starts from where the divider already is instead of jumping.
 */
export function renderedStageWidth(width: number | null, bodyWidth: number): number {
  const even = bodyWidth > 0 ? (bodyWidth - GRIP_W) / 2 : DEFAULT_SPLIT_WIDTH;
  return clampStageWidth(width ?? even, bodyWidth);
}

/**
 * Chat alone has nothing to split: the split only shows while something is on the stage — a
 * document or browser view, or the dock, which stays up beside the chat it was opened from.
 */
export function splitVisible(on: boolean, mode: MainAreaMode, docked = false): boolean {
  return on && (mode !== 'chat' || docked);
}

/**
 * Whether a page that is on screen has to be *the* main area instead of a column of it.
 *
 * With the split off there is a single panel, so an open page can only be the Browser tab; while a
 * document owns the stage beside the chat the page cannot have that column either. On the chat
 * view with the split on it is the stage column, and needs no tab at all.
 */
export function browserNeedsTab(on: boolean, mode: MainAreaMode): boolean {
  return on ? mode === 'doc' : mode !== 'browser';
}

/**
 * Whether a page that just arrived has to bring the split with it.
 *
 * The agent *opening* the browser is the case the split exists for: it wants the page while the
 * conversation that asked for it is still going, so one window keeps the chat and gains the page
 * beside it. Only an arrival counts. Once the dock is up the user has a layout of their own — a
 * single panel they chose — and a new tab the agent opened on top of it is a change of page, not a
 * reason to re-arrange the window underneath them. A page the user asked for themselves never
 * splits either, and there is nothing to do when the split is already on.
 */
export function agentRevealSplits(
  revealedBy: BrowserReveal | undefined,
  on: boolean,
  arriving: boolean,
): boolean {
  return revealedBy === 'agent' && !on && arriving;
}

export interface SplitElements {
  /** Gets `split` while the two columns are side by side, and carries `--stage-w`. */
  workspace: HTMLElement;
  /** The flex row that is split; its width bounds the stage. */
  body: HTMLElement;
  grip: HTMLElement;
  toggle: HTMLButtonElement;
  /** The internal browser dock; it counts as stage content while it is docked. */
  dock: HTMLElement;
}

export interface Split {
  state: SplitState;
  /** Repaint for the view now on screen; the main area calls it on every tab change. */
  apply(mode?: MainAreaMode): void;
  /** Flip the split and remember the choice. */
  toggle(): void;
  /** Set the split outright, remembering the choice; a no-op when it already matches. */
  set(on: boolean): void;
}

/**
 * `onChange` runs after the split is toggled: the layout changed shape under whatever was on
 * screen, and a page that can no longer be a column has to move into the Browser tab.
 */
export function initSplit(els: SplitElements, onChange?: (state: SplitState) => void): Split {
  const state = readSplitState();
  let mode: MainAreaMode = 'chat';

  function label(): void {
    els.toggle.title = state.on
      ? 'Stop splitting the main area (Ctrl+Shift+S)'
      : 'Split the main area: chat beside the document or browser (Ctrl+Shift+S)';
    els.toggle.setAttribute('aria-label', els.toggle.title);
    els.toggle.setAttribute('aria-pressed', state.on ? 'true' : 'false');
    els.toggle.classList.toggle('on', state.on);
  }

  /** A docked browser is stage content even while the chat is the view on screen. */
  function docked(): boolean {
    return !els.dock.classList.contains('hidden');
  }

  function apply(next: MainAreaMode = mode): void {
    mode = next;
    const visible = splitVisible(state.on, mode, docked());
    // An even split stays a percentage so it keeps following the window; a width the user
    // dragged is theirs to keep, but never at the cost of the chat's floor.
    els.workspace.style.setProperty(
      '--stage-w',
      stageCssWidth(
        state.width === null ? null : clampStageWidth(state.width, els.body.clientWidth),
      ),
    );
    els.workspace.classList.toggle('split', visible);
    // The dock alone on the stage is still a split: the chat sits beside it, not above it.
    els.workspace.classList.toggle('split-dock', visible && mode === 'chat');
    els.grip.hidden = !visible;
    label();
  }

  function set(on: boolean): void {
    if (state.on === on) return;
    state.on = on;
    write(KEY.on, state.on ? '1' : '0');
    apply();
    onChange?.(state);
  }

  function toggle(): void {
    set(!state.on);
  }

  els.toggle.addEventListener('click', toggle);

  els.grip.addEventListener('pointerdown', (event) => {
    if (!els.workspace.classList.contains('split')) return;
    event.preventDefault();
    try {
      els.grip.setPointerCapture(event.pointerId);
    } catch {
      /* a synthetic pointer (tests, smoke) has nothing to capture */
    }
    document.body.classList.add('dragging-split');
    const originX = event.clientX;
    const originWidth = renderedStageWidth(state.width, els.body.clientWidth);
    const move = (ev: PointerEvent): void => {
      // The grip is between the two columns, so dragging it left grows the stage.
      state.width = clampStageWidth(originWidth - (ev.clientX - originX), els.body.clientWidth);
      apply();
    };
    const end = (): void => {
      document.body.classList.remove('dragging-split');
      els.grip.removeEventListener('pointermove', move);
      els.grip.removeEventListener('pointerup', end);
      els.grip.removeEventListener('pointercancel', end);
      write(KEY.width, String(state.width));
    };
    els.grip.addEventListener('pointermove', move);
    els.grip.addEventListener('pointerup', end);
    els.grip.addEventListener('pointercancel', end);
  });

  // The grip is focusable, so the split can be sized from the keyboard as well.
  els.grip.addEventListener('keydown', (event) => {
    const step = event.key === 'ArrowLeft' ? KEY_STEP : event.key === 'ArrowRight' ? -KEY_STEP : 0;
    if (!step) return;
    event.preventDefault();
    state.width = clampStageWidth(
      renderedStageWidth(state.width, els.body.clientWidth) + step,
      els.body.clientWidth,
    );
    apply();
    write(KEY.width, String(state.width));
  });

  // A window resize changes how much room the two columns can share.
  window.addEventListener('resize', () => apply());

  // The side columns change the row the split lives in, and a CSS variable fires no resize
  // event: watching the body keeps a width the user dragged inside the chat's floor, and
  // restores it when the room comes back.
  new ResizeObserver(() => {
    if (state.width !== null) apply();
  }).observe(els.body);

  // Docking or closing the browser changes what the stage holds, so repaint with it.
  new MutationObserver(() => {
    if (state.on) apply();
  }).observe(els.dock, { attributes: true, attributeFilter: ['class'] });
  apply();
  return { state, apply, toggle, set };
}

function read(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    /* a window with storage disabled simply forgets its layout */
    return fallback;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* a window with storage disabled simply forgets its layout */
  }
}
