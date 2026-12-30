/**
 * A searchable select — the replacement for the native `<select>` where a provider can advertise
 * hundreds of models. A native popup of 400 rows can be neither filtered nor scanned, so the
 * trigger opens a panel with a filter box and a keyboard-driven list instead.
 *
 * One panel is open at a time. It lives on `document.body`, so a scrolling panel cannot clip it,
 * and it follows or closes on the things that would leave it floating: a press outside, Escape,
 * the window losing focus, or an ancestor scrolling.
 */
import { clear, h, releaseScroll } from './dom';
import { stageBand } from './nativeStage';
import { countOptions, filterOptionGroups, matchRanges, type SearchGroup, type SearchOption } from './optionSearch';

/** Rows painted at once. One more keystroke is cheaper than a five-thousand-row list. */
const ROW_LIMIT = 500;
const POPUP_MIN_WIDTH = 240;
const POPUP_MAX_WIDTH = 460;
const POPUP_GAP = 4;
const VIEWPORT_INSET = 8;
/** The shortest a clamped panel may get: the filter box and a row or two, never a sliver. */
const PANEL_MIN_HEIGHT = 96;
/** A centred palette is wider than a dropdown, and it grows to this before the list scrolls. */
const PALETTE_WIDTH = 520;
const PALETTE_MAX_HEIGHT = 520;

export interface SearchSelectConfig {
  /** The element the trigger is mounted into; its box is what the panel hangs from. */
  mount: HTMLElement;
  /** The options, read on every open — a provider probe can land after the picker is built. */
  list(): readonly SearchGroup[];
  /** The value the trigger shows and the list pre-selects. */
  value(): string | undefined;
  onPick(value: string): void;
  /**
   * How the panel opens. `dropdown` (the default) hangs it under the trigger. `palette` centres
   * it over a scrim instead: the scrim covers the middle of the stage, so a native
   * `WebContentsView` behind it detaches for as long as the palette is open — the only way a
   * long list stays readable over a browser page, since no z-index lifts DOM above that view.
   */
  variant?: 'dropdown' | 'palette';
  /** Trigger text when nothing is picked yet; a getter when the text depends on the list. */
  placeholder?: string | (() => string);
  /**
   * Text for a value the list does not hold. The model pickers keep a stale pick listed on
   * purpose, so this only covers the step before that — a preset the config has not read yet.
   */
  label?(value: string): string | undefined;
  /** Hover text on the trigger: fixed, or read fresh on every repaint. */
  title?: string | (() => string | undefined);
  /** Greyed out with nothing to pick — what a native select's `disabled` did. */
  disabled?: boolean | (() => boolean);
  /** Extra class on the trigger button, so it wears the box of the control it replaced. */
  triggerClass?: string;
  /** Screen-reader name of the filter box. */
  searchLabel?: string;
  searchPlaceholder?: string;
  /** Shown in place of the list when the filter matches nothing. */
  emptyText?: string;
  /** Called as the panel opens — where a caller refreshes a list it knows may be stale. */
  onOpen?(): void;
}

/** What a native select would have told a harness: its options, optgroups and value. */
export interface SearchSelectSnapshot {
  value: string;
  groups: number;
  labels: string[];
  options: number;
  /** Every option's text in list order — what `select.options` used to give a harness. */
  choices: string[];
}

export interface SearchSelectHandle {
  /** Repaint the trigger from `value()`. */
  refresh(): void;
  open(): void;
  close(): void;
  isOpen(): boolean;
  snapshot(): SearchSelectSnapshot;
}

/** The element a picker was mounted into, with the handle the smoke check reads back. */
export interface SearchSelectMount extends HTMLElement {
  searchSelect?: SearchSelectHandle;
}

/** The panel that is open, so opening one picker closes the other. */
let openPanel: (() => void) | undefined;
let instances = 0;

export function searchSelect(config: SearchSelectConfig): SearchSelectHandle {
  const root = config.mount as SearchSelectMount;
  root.classList.add('search-select');
  const idPrefix = `search-select-${(instances += 1)}`;

  const label = h('span', { class: 'search-select-label' });
  const trigger = h('button', {
    type: 'button',
    class: `search-select-trigger${config.triggerClass ? ` ${config.triggerClass}` : ''}`,
    'aria-haspopup': 'listbox',
    'aria-expanded': 'false',
  });
  trigger.append(label, h('span', { class: 'search-select-caret', 'aria-hidden': 'true', text: '▾' }));
  root.append(trigger);

  let popup: HTMLElement | undefined;
  let box: HTMLInputElement | undefined;
  let list: HTMLElement | undefined;
  let note: HTMLElement | undefined;
  /** The dimmed backdrop of a centred palette; removed with the panel. */
  let scrim: HTMLElement | undefined;
  /** The rows on screen, and the options they stand for — parallel arrays. */
  let rows: HTMLButtonElement[] = [];
  let painted: SearchOption[] = [];
  /** Every option the filter left, painted or not; the footer counts these. */
  let matched = 0;
  let active = -1;
  let query = '';

  /** The option a value stands for, wherever the list currently holds it. */
  const findOption = (value: string): SearchOption | undefined => {
    for (const group of config.list()) {
      const found = group.options.find((option) => option.value === value);
      if (found) return found;
    }
    return undefined;
  };

  const refresh = (): void => {
    const value = config.value() ?? '';
    const option = findOption(value);
    const named = option?.label ?? (value ? config.label?.(value) : undefined);
    const placeholder = typeof config.placeholder === 'function' ? config.placeholder() : config.placeholder;
    label.textContent = named ?? (value || placeholder || '');
    label.classList.toggle('search-select-placeholder', !named);
    root.dataset.value = value;
    const title = typeof config.title === 'function' ? config.title() : config.title;
    // The tooltip belongs on the button the pointer lands on, not the wrapper around it.
    if (title) trigger.title = title;
    else trigger.removeAttribute('title');
    // A picker with nothing to offer is disabled rather than opened onto an empty panel.
    const off = typeof config.disabled === 'function' ? config.disabled() : config.disabled === true;
    trigger.disabled = off;
    if (off && popup) close();
  };

  const setActive = (index: number, scroll: boolean): void => {
    if (active >= 0) rows[active]?.classList.remove('search-select-active');
    active = rows.length ? Math.min(rows.length - 1, Math.max(0, index)) : -1;
    if (active < 0) {
      box?.removeAttribute('aria-activedescendant');
      return;
    }
    const row = rows[active];
    row.classList.add('search-select-active');
    box?.setAttribute('aria-activedescendant', row.id);
    // Scrolled by hand rather than by scrollIntoView: that one also scrolls the page behind.
    if (scroll && list) {
      const top = row.offsetTop;
      const bottom = top + row.offsetHeight;
      if (top < list.scrollTop) list.scrollTop = top;
      else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
    }
  };

  /**
   * Repaint the list for the current query. `reset` puts the highlight on the top match — what a
   * keystroke should do — instead of keeping it on the value that is on, which is where the
   * first paint of an unfiltered list belongs.
   */
  const paint = (reset: boolean): void => {
    if (!list || !note) return;
    const groups = filterOptionGroups(config.list(), query);
    const current = config.value() ?? '';
    matched = countOptions(groups);
    rows = [];
    painted = [];
    const fragment = document.createDocumentFragment();
    for (const group of groups) {
      if (rows.length >= ROW_LIMIT) break;
      if (group.label) fragment.append(h('div', { class: 'search-select-group', text: group.label }));
      for (const option of group.options) {
        if (rows.length >= ROW_LIMIT) break;
        const row = h('button', {
          type: 'button',
          class: `search-select-option${option.value === current ? ' search-select-current' : ''}`,
          role: 'option',
          id: `${idPrefix}-${rows.length}`,
          'aria-selected': option.value === current ? 'true' : 'false',
          title: option.label,
        });
        row.append(...paintLabel(option.label, query));
        row.addEventListener('click', () => commit(option));
        fragment.append(row);
        rows.push(row);
        painted.push(option);
      }
    }
    clear(list);
    if (reset) {
      // clear() puts the old scroll back on the next frame; a new filter starts at the top.
      releaseScroll(list);
      list.scrollTop = 0;
    }
    list.append(fragment);

    if (!matched) {
      note.classList.add('search-select-empty');
      note.textContent = config.emptyText ?? 'Nothing matches that filter';
    } else {
      note.classList.remove('search-select-empty');
      const total = countOptions(config.list());
      note.textContent =
        painted.length < matched
          ? `${painted.length} of ${matched} shown — keep typing to narrow the list`
          : query.trim()
            ? `${matched} of ${total}`
            : '';
    }

    active = -1;
    if (!rows.length) {
      box?.removeAttribute('aria-activedescendant');
      return;
    }
    setActive(reset ? 0 : rows.findIndex((row) => row.classList.contains('search-select-current')), true);
  };

  const commit = (option: SearchOption): void => {
    // A repaint of the panel can replace the row this picker was mounted in: the pick then
    // belongs to a control that is no longer on screen.
    const gone = !root.isConnected;
    close();
    if (!gone) config.onPick(option.value);
  };

  const move = (delta: number): void => {
    if (!rows.length) return;
    setActive((active < 0 ? 0 : active) + delta, true);
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        move(1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        move(-1);
        break;
      case 'PageDown':
        event.preventDefault();
        move(10);
        break;
      case 'PageUp':
        event.preventDefault();
        move(-10);
        break;
      case 'Enter': {
        event.preventDefault();
        const option = painted[active] ?? painted[0];
        if (option) commit(option);
        break;
      }
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        close(true);
        break;
      case 'Tab':
        close();
        break;
    }
  };

  const onPointerDown = (event: Event): void => {
    const target = event.target as Node | null;
    if (target && (popup?.contains(target) || trigger.contains(target))) return;
    close();
  };

  const onScroll = (event: Event): void => {
    const target = event.target as Node | null;
    if (target && list?.contains(target)) return;
    place();
  };

  const onBlur = (): void => close();

  /** A palette ignores the trigger: it is centred in the window, sized to what the viewport allows. */
  const placePalette = (): void => {
    if (!popup) return;
    const width = Math.min(PALETTE_WIDTH, Math.max(POPUP_MIN_WIDTH, window.innerWidth - 2 * VIEWPORT_INSET));
    const room = Math.max(PANEL_MIN_HEIGHT, Math.min(PALETTE_MAX_HEIGHT, window.innerHeight - 2 * VIEWPORT_INSET));
    popup.style.width = `${width}px`;
    popup.style.maxHeight = `${room}px`;
    // Measured after the clamp, so a long list fits the room it was given and scrolls inside it.
    const height = popup.offsetHeight;
    popup.style.left = `${Math.max(VIEWPORT_INSET, Math.round((window.innerWidth - width) / 2))}px`;
    popup.style.top = `${Math.max(VIEWPORT_INSET, Math.round((window.innerHeight - height) / 2))}px`;
  };

  /** Hang the panel under the trigger, flipping above it when there is no room below. */
  const place = (): void => {
    if (!popup) return;
    if (config.variant === 'palette') {
      placePalette();
      return;
    }
    const anchor = trigger.getBoundingClientRect();
    const width = Math.min(POPUP_MAX_WIDTH, Math.max(POPUP_MIN_WIDTH, anchor.width));
    popup.style.width = `${width}px`;
    const room = Math.max(VIEWPORT_INSET, window.innerWidth - width - VIEWPORT_INSET);
    // The panel hangs from the trigger it belongs to: right-aligned to it when it would
    // otherwise run past the window edge, then clamped so it never leaves the viewport. A
    // fixed panel with no `left` sits at its static position — the far side of the window.
    const left = anchor.left + width > window.innerWidth - VIEWPORT_INSET ? anchor.right - width : anchor.left;
    popup.style.left = `${Math.min(Math.max(VIEWPORT_INSET, left), room)}px`;
    // A native page paints above this document, so a panel that reaches into one is covered
    // rather than clipped. The band the panel may use stops at the first page in the way, so the
    // panel is clamped into what is left and the list scrolls inside the room it was given.
    popup.style.maxHeight = '';
    const height = popup.offsetHeight;
    const band = stageBand(anchor, window.innerHeight, POPUP_GAP, VIEWPORT_INSET);
    const down = height <= band.down || band.down >= band.up;
    const fittedRoom = Math.max(PANEL_MIN_HEIGHT, down ? band.down : band.up);
    popup.style.maxHeight = fittedRoom < height ? `${fittedRoom}px` : '';
    const fitted = popup.offsetHeight;
    popup.style.top = `${Math.max(VIEWPORT_INSET, down ? anchor.bottom + POPUP_GAP : anchor.top - fitted - POPUP_GAP)}px`;
  };

  const close = (restoreFocus = false): void => {
    if (!popup) return;
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', place);
    window.removeEventListener('blur', onBlur);
    popup.remove();
    scrim?.remove();
    scrim = undefined;
    popup = undefined;
    box = undefined;
    list = undefined;
    note = undefined;
    rows = [];
    painted = [];
    matched = 0;
    active = -1;
    trigger.setAttribute('aria-expanded', 'false');
    root.classList.remove('search-select-open');
    if (openPanel === closeHandle) openPanel = undefined;
    if (restoreFocus) trigger.focus();
  };
  const closeHandle = (): void => close();

  const open = (): void => {
    if (popup) return;
    openPanel?.();
    openPanel = closeHandle;
    config.onOpen?.();
    query = '';

    const boxEl = h('input', {
      class: 'search-select-input',
      type: 'text',
      autocomplete: 'off',
      placeholder: config.searchPlaceholder ?? 'Filter…',
      'aria-label': config.searchLabel ?? 'Filter',
      role: 'combobox',
      'aria-expanded': 'true',
    }) as HTMLInputElement;
    const listEl = h('div', { class: 'search-select-list', role: 'listbox' }) as HTMLElement;
    const noteEl = h('div', { class: 'search-select-note' });
    const palette = config.variant === 'palette';
    const el = h('div', {
      class: palette ? 'search-select-popup search-select-palette' : 'search-select-popup',
      ...(palette ? { role: 'dialog', 'aria-modal': 'true' } : {}),
    }) as HTMLElement;
    el.append(boxEl, listEl, noteEl);
    if (palette) {
      scrim = h('div', { class: 'search-select-scrim' }) as HTMLElement;
      document.body.append(scrim);
    }
    document.body.append(el);
    popup = el;
    box = boxEl;
    list = listEl;
    note = noteEl;
    trigger.setAttribute('aria-expanded', 'true');
    root.classList.add('search-select-open');

    boxEl.addEventListener('input', () => {
      query = boxEl.value;
      paint(true);
    });
    boxEl.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', place);
    window.addEventListener('blur', onBlur);

    paint(false);
    place();
    boxEl.focus();
    boxEl.select();
  };

  trigger.addEventListener('click', () => (popup ? close(true) : open()));
  trigger.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' && !popup) {
      event.preventDefault();
      open();
    }
  });

  const snapshot = (): SearchSelectSnapshot => {
    const groups = config.list();
    return {
      value: config.value() ?? '',
      groups: groups.length,
      labels: groups.map((group) => group.label),
      options: countOptions(groups),
      choices: groups.flatMap((group) => group.options.map((option) => option.label)),
    };
  };

  const handle: SearchSelectHandle = {
    refresh,
    open,
    close: () => close(),
    isOpen: () => Boolean(popup),
    snapshot,
  };
  root.searchSelect = handle;
  refresh();
  return handle;
}

/** The label with the matched run in a `<mark>`, so a hit in a long id is visible at a glance. */
function paintLabel(text: string, query: string): Node[] {
  const ranges = matchRanges(text, query);
  if (!ranges.length) return [document.createTextNode(text)];
  const out: Node[] = [];
  let at = 0;
  for (const [from, to] of ranges) {
    if (from > at) out.push(document.createTextNode(text.slice(at, from)));
    out.push(h('mark', { class: 'search-select-hit', text: text.slice(from, to) }));
    at = to;
  }
  if (at < text.length) out.push(document.createTextNode(text.slice(at)));
  return out;
}
