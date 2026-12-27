/**
 * The "Search settings" box in the dialog's nav column.
 *
 * One input, one result list: while nothing is typed the nav lists its sections as usual; the
 * moment there is a query the nav steps aside (`nav.searching`) and the hits take its place.
 * Picking a hit hands the entry to the dialog, which opens its section — the box then clears
 * itself, so what is left on screen is the plain nav on the section that just opened.
 *
 * The catalogue and the ranking live in `settingsSearch.ts`; this file only turns hits into
 * rows and the row that was picked into "scroll there and flash it".
 */

import { clear, h } from './dom';
import {
  searchSettings,
  type SettingsEntry,
  type SettingsHit,
  type SettingsSectionId,
} from './settingsSearch';

export interface SettingsSearchBoxOptions {
  input: HTMLInputElement;
  /** Where the hits are painted; hidden while no query is typed. */
  results: HTMLElement;
  /** The nav whose items step aside while searching — flagged with `searching`. */
  nav: HTMLElement;
  onPick: (entry: SettingsEntry) => void;
  /** The sections on offer right now: Safe Wallet is developer-mode only. */
  available: () => readonly SettingsSectionId[];
}

export interface SettingsSearchBox {
  /** Forget the query and go back to the plain nav; the dialog calls this when it closes. */
  clear(): void;
  /** Repaint the hits — after a config change that may have taken a section away. */
  paint(): void;
}

const HIT_CLASS = 'settings-search-hit';

/** How long the picked card stays lit. Matches the animation in `26-modals.css`. */
const FLASH_MS = 1600;

export function settingsSearchBox(options: SettingsSearchBoxOptions): SettingsSearchBox {
  const { input, results, nav } = options;
  let hits: SettingsHit[] = [];
  let active = -1;

  const rows = (): HTMLButtonElement[] =>
    Array.from(results.querySelectorAll<HTMLButtonElement>(`.${HIT_CLASS}`));

  /** Keep the active row inside the results pane without scrolling the dialog behind it. */
  const showActive = (): void => {
    const row = rows()[active];
    if (!row) return;
    const top = row.offsetTop;
    const bottom = top + row.offsetHeight;
    if (top < results.scrollTop) results.scrollTop = top;
    else if (bottom > results.scrollTop + results.clientHeight) {
      results.scrollTop = bottom - results.clientHeight;
    }
  };

  const setActive = (index: number): void => {
    const list = rows();
    if (list.length === 0) {
      active = -1;
      return;
    }
    active = ((index % list.length) + list.length) % list.length;
    list.forEach((row, i) => row.classList.toggle('active', i === active));
    showActive();
  };

  const clearQuery = (): void => {
    input.value = '';
    paint();
  };

  const pick = (index: number): void => {
    const hit = hits[index];
    if (!hit) return;
    options.onPick(hit.entry);
    clearQuery();
  };

  const paint = (): void => {
    const query = input.value.trim();
    const searching = query.length > 0;
    nav.classList.toggle('searching', searching);
    results.hidden = !searching;
    clear(results);
    active = -1;
    if (!searching) {
      hits = [];
      return;
    }
    const allowed = new Set(options.available());
    hits = searchSettings(query).filter((hit) => allowed.has(hit.entry.section));
    if (hits.length === 0) {
      results.append(
        h('p', { class: 'settings-search-empty', text: `No setting matches “${query}”.` }),
      );
      return;
    }
    hits.forEach((hit, index) => {
      results.append(
        h(
          'button',
          {
            type: 'button',
            class: HIT_CLASS,
            on: { click: () => pick(index), pointerenter: () => setActive(index) },
          },
          h('span', { class: 'settings-search-hit-title', text: hit.entry.title }),
          h('span', { class: 'settings-search-hit-where', text: hit.sectionLabel }),
          h('span', { class: 'settings-search-hit-hint', text: hit.entry.hint }),
        ),
      );
    });
    setActive(0);
  };

  input.addEventListener('input', paint);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      // One Escape clears the search; the dialog's own Escape closes it only once there is
      // nothing left to clear.
      if (!input.value) return;
      event.preventDefault();
      event.stopPropagation();
      clearQuery();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (hits.length === 0) return;
      event.preventDefault();
      setActive(active + (event.key === 'ArrowDown' ? 1 : -1));
      return;
    }
    if (event.key === 'Enter') {
      if (hits.length === 0) return;
      event.preventDefault();
      pick(active >= 0 ? active : 0);
    }
  });

  return { clear: clearQuery, paint };
}

/** Case- and space-insensitive form of a heading, label or title. */
function flattened(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * The live row an entry names: the card heading, the field label or the switch name drawn
 * with that text. Null when this profile's section has no such row.
 */
export function findSettingsTarget(host: HTMLElement, title: string): HTMLElement | null {
  const wanted = flattened(title);
  const candidates = Array.from(
    host.querySelectorAll<HTMLElement>('h4, .settings-field > span:first-child, .tool-switch-name'),
  );
  const exact = candidates.find((el) => flattened(el.textContent ?? '') === wanted);
  if (exact) return exact;
  // A heading may carry a parenthesis the catalogue leaves out ("… (local speech and sound)").
  return candidates.find((el) => flattened(el.textContent ?? '').startsWith(wanted)) ?? null;
}

/**
 * Scroll the settings body to the row an entry names and flash its card.
 *
 * False when the body has no such row yet: the tools, memory and agent lists paint a second
 * time when their data lands, so the caller retries once rather than giving up on the first
 * miss. Scrolled by hand instead of `scrollIntoView`, which would also move what is behind
 * the dialog.
 */
export function revealSetting(host: HTMLElement, title: string): boolean {
  const target = findSettingsTarget(host, title);
  if (!target) return false;
  const offset = target.getBoundingClientRect().top - host.getBoundingClientRect().top + host.scrollTop;
  host.scrollTop = Math.max(0, offset - host.clientHeight / 2 + target.offsetHeight / 2);
  const card = target.closest<HTMLElement>('.card') ?? target;
  card.classList.remove('settings-search-target');
  void card.offsetWidth; // restart the animation when the same card is picked twice
  card.classList.add('settings-search-target');
  window.setTimeout(() => card.classList.remove('settings-search-target'), FLASH_MS);
  return true;
}
