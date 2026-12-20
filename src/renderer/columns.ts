/**
 * Column sizing and hiding for the two side columns of the app shell.
 *
 * The shell is one CSS grid — `rail | workspace | panel` — and both side columns belong to
 * the user: each has a drag grip on its inner edge, a way to collapse it away — a
 * hamburger at the window's far-left edge for the rail, the panel's own tabs and pin for the panel — and a
 * width that outlives the window. A width is a display preference of this window, not a
 * service setting, so it lives in localStorage next to the plan panel's collapsed flag.
 *
 * The grid is driven by two custom properties (`--rail-w`, `--panel-w`), so a drag only
 * rewrites a variable instead of rebuilding the layout.
 *
 * Two things are decided by the *window* rather than by the user:
 *
 *   - a narrow window tucks a side column away by itself (`AUTO_TUCK`) and hands it back
 *     when there is room again — unless the user collapsed it, which is not undone;
 *   - the side panel may float over the workspace instead of owning a grid column. Unpinned
 *     it is a sheet on the right edge that slides away as soon as the user works elsewhere;
 *     pinned it is the column it has always been. Both are remembered per window.
 */

export interface ColumnLimits {
  min: number;
  max: number;
}

export const RAIL_LIMITS: ColumnLimits = { min: 168, max: 460 };
export const PANEL_LIMITS: ColumnLimits = { min: 240, max: 760 };
export const DEFAULT_RAIL_WIDTH = 240;
export const DEFAULT_PANEL_WIDTH = 360;

/** The conversation column keeps at least this much room, whatever the sides are asking for. */
const CENTER_FLOOR = 360;
/** Arrow-key step on a focused grip. */
const KEY_STEP = 16;

/**
 * Window widths at which a side column tucks itself away: below `rail` the navigation, below
 * `panel` the side panel. The conversation keeps its floor either way, so a column that would
 * be squeezed into unreadability is one click away instead — and comes back on its own when
 * the window grows again.
 */
export const AUTO_TUCK = { rail: 1000, panel: 1160 };

/** The double chevron a column toggle draws. innerHTML, not textContent, so both
 *  directions stay one string and the arrows carry the weight of the other topbar icons. */
const CHEVRONS = {
  left: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M11.4 6.6 5.9 12l5.5 5.4"/><path d="M18.4 6.6 12.9 12l5.5 5.4"/></svg>',
  right: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12.6 6.6 18.1 12l-5.5 5.4"/><path d="M5.6 6.6 11.1 12l-5.5 5.4"/></svg>',
};

/** The rail's own toggle, in the topbar's left-hand area: a hamburger while the column is
 *  away and an X while it is open, so the button always shows what the click will do. */
const RAIL_ICONS = {
  menu: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M5.5 8h13"/><path d="M5.5 12h13"/><path d="M5.5 16h13"/></svg>',
  close: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M7 7l10 10"/><path d="M17 7 7 17"/></svg>',
};

const KEY = {
  railWidth: 'beecode.rail.width',
  panelWidth: 'beecode.panel.width',
  railHidden: 'beecode.rail.hidden',
  panelHidden: 'beecode.panel.hidden',
  panelPinned: 'beecode.panel.pinned',
};

export interface ColumnState {
  rail: number;
  panel: number;
  railHidden: boolean;
  panelHidden: boolean;
  /** Pinned, the panel owns a grid column; unpinned it floats over the workspace. */
  panelPinned: boolean;
}

export interface ColumnElements {
  app: HTMLElement;
  railResizer: HTMLElement;
  panelResizer: HTMLElement;
  toggleRail: HTMLButtonElement;
  /** The two slots the rail toggle moves between: the rail's own head while the column is on
   *  screen, the topbar's leftmost slot while it is collapsed. Optional, so a host without
   *  them keeps the toggle where the markup put it. */
  railHead?: HTMLElement;
  topbarRail?: HTMLElement;
  /** The panel has no topbar toggle any more — wired only if a host still renders one. */
  togglePanel?: HTMLButtonElement;
  /** The panel column itself: a floating panel closes on a click anywhere outside it. */
  panel: HTMLElement;
  /** Pin toggle in the panel's tab strip; wired only if present. */
  panelPin?: HTMLButtonElement;
  /** The panel's edge handle, which brings a collapsed panel back; wired if present. */
  revealPanel?: HTMLButtonElement;
}

/**
 * Clamp a wanted width to the column's own limits *and* to the room the window can spare
 * once the opposite column and the conversation floor are subtracted.
 */
export function clampWidth(
  next: number,
  limits: ColumnLimits,
  otherWidth: number,
  viewport: number,
): number {
  const spare = viewport - otherWidth - CENTER_FLOOR;
  const upper = Math.max(limits.min, Math.min(limits.max, spare));
  const value = Number.isFinite(next) ? next : limits.min;
  return Math.round(Math.min(Math.max(value, limits.min), upper));
}

function readWidth(key: string, fallback: number): number {
  try {
    const stored = Number(localStorage.getItem(key));
    return Number.isFinite(stored) && stored > 0 ? stored : fallback;
  } catch {
    return fallback;
  }
}

function readFlag(key: string, fallback = false): boolean {
  try {
    const stored = localStorage.getItem(key);
    return stored === null ? fallback : stored === '1';
  } catch {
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

export function initColumns(els: ColumnElements): ColumnState {
  const state: ColumnState = {
    rail: readWidth(KEY.railWidth, DEFAULT_RAIL_WIDTH),
    panel: readWidth(KEY.panelWidth, DEFAULT_PANEL_WIDTH),
    railHidden: readFlag(KEY.railHidden),
    panelHidden: readFlag(KEY.panelHidden),
    // Pinned by default: the panel has always been a column, floating is the new option.
    panelPinned: readFlag(KEY.panelPinned, true),
  };

  /** A collapsed column takes no room, so the other side may use the whole window. */
  const railRoom = (): number => (state.railHidden ? 0 : state.rail);
  const panelRoom = (): number => (state.panelHidden ? 0 : state.panel);

  /** A column hidden by the window, not by the user: only such a column comes back by itself. */
  const auto = { rail: false, panel: false };

  /**
   * Hide a column because the window is narrow, and hand it back when the window is not. A
   * column the user collapsed is left alone in both directions; revealing an auto-tucked
   * column with its edge handle is an explicit choice as well, so it clears the flag.
   */
  function tuck(side: 'rail' | 'panel', narrow: boolean): boolean {
    const hidden = side === 'rail' ? state.railHidden : state.panelHidden;
    if (narrow && !hidden) {
      auto[side] = true;
      if (side === 'rail') state.railHidden = true;
      else state.panelHidden = true;
      return true;
    }
    if (!narrow && auto[side]) {
      auto[side] = false;
      if (side === 'rail') state.railHidden = false;
      else state.panelHidden = false;
      return true;
    }
    return false;
  }

  function autoTuck(): void {
    const width = window.innerWidth;
    tuck('rail', width < AUTO_TUCK.rail);
    tuck('panel', width < AUTO_TUCK.panel);
  }

  function clampAll(): void {
    state.rail = clampWidth(state.rail, RAIL_LIMITS, panelRoom(), window.innerWidth);
    state.panel = clampWidth(state.panel, PANEL_LIMITS, railRoom(), window.innerWidth);
  }

  function apply(): void {
    els.app.style.setProperty('--rail-w', `${state.rail}px`);
    els.app.style.setProperty('--panel-w', `${state.panel}px`);
    els.app.classList.toggle('rail-hidden', state.railHidden);
    els.app.classList.toggle('panel-hidden', state.panelHidden);
    // Unpinned, the panel takes no grid column: it floats over the workspace instead.
    els.app.classList.toggle('panel-float', !state.panelPinned);
    // A grip on a collapsed column would sit on the window edge and drag nothing, and a
    // floating panel has no column edge to drag at all.
    els.railResizer.hidden = state.railHidden;
    els.panelResizer.hidden = state.panelHidden || !state.panelPinned;
    setRailToggle();

    // The panel opens from its own tabs and floats when unpinned, so the chevron is a
    // leftover: it only paints if the markup still carries the button.
    setToggle(els.togglePanel, state.panelHidden, false, 'side panel');
    // A collapsed panel leaves a handle on the edge it left from, where the user still is:
    // its toggle left the topbar, so the edge is the way back.
    reveal(els.revealPanel, state.panelHidden, 'Show the side panel');
    pinLabel();
  }

  /** The pin shows which state the panel is in and what the click switches it to. */
  function pinLabel(): void {
    const pin = els.panelPin;
    if (!pin) return;
    pin.classList.toggle('unpinned', !state.panelPinned);
    pin.setAttribute('aria-pressed', state.panelPinned ? 'true' : 'false');
    pin.title = state.panelPinned
      ? 'Unpin the side panel: it slides over the chat and hides on a click outside'
      : 'Pin the side panel open';
    pin.setAttribute('aria-label', pin.title);
  }

  /** The toggle hides the column to its left, so it belongs on that column's own head, at the
   *  window's far-left edge. Collapsed, the head is gone with the column and the topbar's
   *  leftmost slot takes the button back. One element either way — moved, not cloned, so its
   *  listeners, its id and its focus survive the trip. */
  function homeRailToggle(): void {
    const button = els.toggleRail;
    const home = state.railHidden ? els.topbarRail : els.railHead;
    if (!home || button.parentElement === home) return;
    const focused = document.activeElement === button;
    home.insertBefore(button, home.firstChild);
    if (focused) button.focus();
  }

  /** Hamburger to open the rail, X to close it; the label names the same next state. */
  function setRailToggle(): void {
    const button = els.toggleRail;
    homeRailToggle();
    button.innerHTML = state.railHidden ? RAIL_ICONS.menu : RAIL_ICONS.close;
    button.title = state.railHidden ? 'Show the navigation column' : 'Hide the navigation column';
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-expanded', String(!state.railHidden));
  }

  /** Chevron plus title for a column toggle, in the direction the click moves it. */
  function setToggle(
    button: HTMLButtonElement | undefined,
    hidden: boolean,
    left: boolean,
    name: string,
  ): void {
    if (!button) return;
    const outward = left ? CHEVRONS.left : CHEVRONS.right;
    const inward = left ? CHEVRONS.right : CHEVRONS.left;
    button.innerHTML = hidden ? inward : outward;
    button.title = hidden ? `Show the ${name}` : `Hide the ${name}`;
    button.setAttribute('aria-label', button.title);
  }

  function reveal(button: HTMLButtonElement | undefined, hidden: boolean, label: string): void {
    if (!button) return;
    button.hidden = !hidden;
    button.title = label;
    button.setAttribute('aria-label', label);
  }

  function setHidden(side: 'rail' | 'panel', hidden: boolean): void {
    // An explicit choice outlives the window: the next resize must not undo it.
    auto[side] = false;
    if (side === 'rail') state.railHidden = hidden;
    else state.panelHidden = hidden;
    apply();
    remember();
  }

  /** Pin the panel into the grid again, or let it float over the workspace. */
  function setPinned(pinned: boolean): void {
    if (state.panelPinned === pinned) return;
    state.panelPinned = pinned;
    // Unpinning is how the panel is asked to slide out in the first place.
    if (!pinned) state.panelHidden = false;
    apply();
    remember();
  }

  function remember(): void {
    write(KEY.railWidth, String(state.rail));
    write(KEY.panelWidth, String(state.panel));
    write(KEY.railHidden, state.railHidden ? '1' : '0');
    write(KEY.panelHidden, state.panelHidden ? '1' : '0');
    write(KEY.panelPinned, state.panelPinned ? '1' : '0');
  }

  function setWidth(side: 'rail' | 'panel', next: number): void {
    const limits = side === 'rail' ? RAIL_LIMITS : PANEL_LIMITS;
    const other = side === 'rail' ? panelRoom() : railRoom();
    const width = clampWidth(next, limits, other, window.innerWidth);
    if (side === 'rail') state.rail = width;
    else state.panel = width;
    apply();
  }

  function width(side: 'rail' | 'panel'): number {
    return side === 'rail' ? state.rail : state.panel;
  }

  function grip(side: 'rail' | 'panel'): void {
    const handle = side === 'rail' ? els.railResizer : els.panelResizer;

    handle.addEventListener('pointerdown', (event: PointerEvent) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = width(side);
      try {
        handle.setPointerCapture(event.pointerId);
      } catch {
        /* a synthetic pointer (tests, smoke) has nothing to capture */
      }
      handle.classList.add('dragging');
      els.app.classList.add('resizing');
      document.body.classList.add('col-resizing');

      // The panel grows to the left of its grip, the rail to the right of its own, so the
      // drag delta is inverted for the panel.
      const onMove = (move: PointerEvent): void => {
        const delta = side === 'rail' ? move.clientX - startX : startX - move.clientX;
        setWidth(side, startWidth + delta);
      };
      const onUp = (): void => {
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
        handle.classList.remove('dragging');
        els.app.classList.remove('resizing');
        document.body.classList.remove('col-resizing');
        try {
          handle.releasePointerCapture(event.pointerId);
        } catch {
          /* capture already gone with the pointer */
        }
        remember();
      };

      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    });

    // Double-click restores the shipped width — the usual way out of a bad drag.
    handle.addEventListener('dblclick', () => {
      setWidth(side, side === 'rail' ? DEFAULT_RAIL_WIDTH : DEFAULT_PANEL_WIDTH);
      remember();
    });

    handle.addEventListener('keydown', (event: KeyboardEvent) => {
      const grow = side === 'rail' ? 'ArrowRight' : 'ArrowLeft';
      const shrink = side === 'rail' ? 'ArrowLeft' : 'ArrowRight';
      if (event.key !== grow && event.key !== shrink) return;
      event.preventDefault();
      setWidth(side, width(side) + (event.key === grow ? KEY_STEP : -KEY_STEP));
      remember();
    });
  }

  els.toggleRail.addEventListener('click', () => setHidden('rail', !state.railHidden));
  els.togglePanel?.addEventListener('click', () => setHidden('panel', !state.panelHidden));
  els.revealPanel?.addEventListener('click', () => setHidden('panel', false));

  // A narrower window must not squeeze the conversation out of existence; the stored width
  // is kept, so growing the window again gives the column its room back.
  window.addEventListener('resize', () => {
    autoTuck();
    clampAll();
    apply();
  });

  // Working anywhere else is what closes a floating panel: it is a temporary surface, not a
  // column the user has to close by hand. The toggle and the edge handle are exempt, since
  // they are the two ways of asking for it in the first place.
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (state.panelPinned || state.panelHidden) return;
      const target = event.target as Node | null;
      if (!target) return;
      if (els.panel.contains(target)) return;
      if (els.togglePanel?.contains(target) || els.revealPanel?.contains(target)) return;
      setHidden('panel', true);
    },
    true,
  );

  els.panelPin?.addEventListener('click', () => setPinned(!state.panelPinned));

  autoTuck();
  clampAll();
  apply();
  grip('rail');
  grip('panel');

  return state;
}
