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
 */

/** Which of the three main-area views is on screen. */
export type MainAreaMode = 'chat' | 'doc' | 'browser';

export interface SplitState {
  /** The user wants the chat beside the stage. */
  on: boolean;
  /** Stage column width in pixels. */
  width: number;
}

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

export function readSplitState(): SplitState {
  const width = Number(read(KEY.width, String(DEFAULT_SPLIT_WIDTH)));
  return {
    on: read(KEY.on, '0') === '1',
    width: Number.isFinite(width) && width > 0 ? Math.round(width) : DEFAULT_SPLIT_WIDTH,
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

/**
 * Chat alone has nothing to split: the split only shows while something is on the stage — a
 * document or browser view, or the dock, which stays up beside the chat it was opened from.
 */
export function splitVisible(on: boolean, mode: MainAreaMode, docked = false): boolean {
  return on && (mode !== 'chat' || docked);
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
}

export function initSplit(els: SplitElements): Split {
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
    els.workspace.style.setProperty(
      '--stage-w',
      `${clampStageWidth(state.width, els.body.clientWidth)}px`,
    );
    els.workspace.classList.toggle('split', visible);
    // The dock alone on the stage is still a split: the chat sits beside it, not above it.
    els.workspace.classList.toggle('split-dock', visible && mode === 'chat');
    els.grip.hidden = !visible;
    label();
  }

  function toggle(): void {
    state.on = !state.on;
    write(KEY.on, state.on ? '1' : '0');
    apply();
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
    const originWidth = state.width;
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
    state.width = clampStageWidth(state.width + step, els.body.clientWidth);
    apply();
    write(KEY.width, String(state.width));
  });

  // A window resize changes how much room the two columns can share.
  window.addEventListener('resize', () => apply());

  // Docking or closing the browser changes what the stage holds, so repaint with it.
  new MutationObserver(() => {
    if (state.on) apply();
  }).observe(els.dock, { attributes: true, attributeFilter: ['class'] });
  apply();
  return { state, apply, toggle };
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
