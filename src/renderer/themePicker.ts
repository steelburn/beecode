/**
 * The top bar's appearance picker.
 *
 * The ◐ button used to cycle: every press moved the app to the next scheme in the catalogue,
 * so reaching the scheme you wanted meant pressing through the ones you did not, from memory,
 * with no idea what was still to come. It now opens a panel of sample cards — one per scheme
 * — and a press on a card applies it and leaves the panel open, so the schemes can be
 * compared on the app itself instead of being guessed at. Text size rides along in the same
 * panel: the two things a reader adjusts to make the app comfortable to look at belong
 * together, and the slider is one drag away from the button that is always in reach.
 *
 * A card is a miniature of the app painted in the scheme it offers: the palette's own tokens
 * are written onto the swatch element and the scheme's base kind is its `data-theme`, so the
 * miniature resolves through the very stylesheet the app uses. No colour is restated here,
 * and a user theme from the themes folder gets a card on the same terms as a built-in.
 */
import type { ResolvedTheme } from '../shared/theme';
import {
  THEME_TOKENS,
  isSafeThemeValue,
  resolveThemeChoice,
  type ThemePalette,
} from '../shared/themePalette';
import { h } from './dom';
import { fontScaleSlider, type FontScaleControl } from './fontScale';
import type { ThemeControl, ThemeOption } from './themeChoice';

/** The token names a swatch may set — the same list the host validates a palette against. */
const TOKEN_NAMES = new Set<string>(THEME_TOKENS);
const PANEL_GAP = 6;
const VIEWPORT_INSET = 8;
const CARD_COLUMNS = 3;

/** One scheme, as the panel paints it. */
export interface ThemeCard {
  choice: string;
  label: string;
  /** The base scheme the swatch paints over — `data-theme` on the swatch element. */
  kind: ResolvedTheme;
  /** The palette's overrides, ready to write onto the swatch. A bare mode carries none. */
  tokens: Record<string, string>;
}

/**
 * The cards the panel shows, in catalogue order.
 *
 * Kept free of the DOM so the resolve can be tested without one: the miniature is only as
 * honest as this — the right kind for a bare mode (which follows the desktop, not the theme
 * in force), and the palette's own tokens for a named theme.
 */
export function themeCards(
  options: readonly ThemeOption[],
  palettes: readonly ThemePalette[],
  prefersDark: boolean,
): ThemeCard[] {
  return options.map((option) => {
    const resolved = resolveThemeChoice(option.choice, palettes, prefersDark);
    const tokens: Record<string, string> = {};
    for (const [name, value] of Object.entries(resolved.palette?.tokens ?? {})) {
      if (TOKEN_NAMES.has(name) && isSafeThemeValue(value)) tokens[name] = value;
    }
    return { choice: option.choice, label: option.label, kind: resolved.kind, tokens };
  });
}

/** The panel open right now, if any — one picker at a time, the way the search selects work. */
let closeOpen: (() => void) | null = null;

/** The panel's position for a press on `trigger`, clamped to stay on screen. */
export function panelPlacement(
  anchor: { left: number; right: number; top: number; bottom: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
): { left: number; top: number } {
  // Hung off the button, so it is right-aligned with it, and centred when the button sits
  // closer to the screen edge than the panel is wide.
  const left = Math.min(
    Math.max(VIEWPORT_INSET, anchor.right - size.width),
    Math.max(VIEWPORT_INSET, viewport.width - size.width - VIEWPORT_INSET),
  );
  const below = anchor.bottom + PANEL_GAP;
  const above = anchor.top - PANEL_GAP - size.height;
  const fits = below + size.height <= viewport.height - VIEWPORT_INSET;
  const top = fits || above < VIEWPORT_INSET ? below : above;
  return {
    left,
    top: Math.max(VIEWPORT_INSET, Math.min(top, viewport.height - size.height - VIEWPORT_INSET)),
  };
}

/** The miniature: the app's chrome, a bubble and two lines, in this card's own colours. */
function swatchFor(card: ThemeCard): HTMLElement {
  const swatch = h(
    'span',
    { class: 'theme-card-swatch' },
    h('span', { class: 'theme-card-bar' }),
    h('span', { class: 'theme-card-bubble' }),
    h('span', { class: 'theme-card-line' }),
    h('span', { class: 'theme-card-line short' }),
  );
  swatch.dataset.theme = card.kind;
  for (const [name, value] of Object.entries(card.tokens)) {
    swatch.style.setProperty(name, value);
  }
  return swatch;
}

/**
 * Make the ◐ button open the card panel instead of cycling.
 *
 * `palettes` is a getter: the catalogue is read once at boot, after the button is bound, and
 * the cards are built when the panel opens so a theme file added since then is on the list.
 */
export function attachThemePicker(
  trigger: HTMLButtonElement,
  control: ThemeControl,
  fontScale: FontScaleControl,
  palettes: () => readonly ThemePalette[],
): void {
  let panel: HTMLElement | null = null;
  let cards = new Map<string, HTMLButtonElement>();

  const markActive = (choice: string): void => {
    for (const [id, card] of cards) {
      const on = id === choice;
      card.classList.toggle('active', on);
      card.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  };

  const place = (): void => {
    if (!panel) return;
    const anchor = trigger.getBoundingClientRect();
    const { width, height } = panel.getBoundingClientRect();
    const { left, top } = panelPlacement(
      anchor,
      { width, height },
      { width: window.innerWidth, height: window.innerHeight },
    );
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
  };

  const onPointerDown = (event: Event): void => {
    const target = event.target as Node | null;
    if (target && (panel?.contains(target) || trigger.contains(target))) return;
    close(false);
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    close(true);
  };

  const onWindowBlur = (): void => close(false);

  /**
   * @param refocus put focus back on the ◐ button — for Escape, so the keyboard is not lost.
   */
  function close(refocus: boolean): void {
    if (!panel) return;
    panel.remove();
    panel = null;
    cards = new Map();
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('resize', place);
    window.removeEventListener('scroll', place, true);
    window.removeEventListener('blur', onWindowBlur);
    if (closeOpen === release) closeOpen = null;
    if (refocus) trigger.focus();
  }

  const release = (): void => close(false);

  const open = (): void => {
    if (panel) return;
    closeOpen?.();
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const grid = h('div', {
      class: 'theme-cards',
      role: 'group',
      'aria-label': 'Colour scheme',
      style: `--theme-card-columns: ${CARD_COLUMNS}`,
    });
    cards = new Map();
    for (const card of themeCards(control.options(), palettes(), prefersDark)) {
      const button = h(
        'button',
        {
          class: 'theme-card',
          type: 'button',
          'aria-pressed': 'false',
          title: card.label,
          dataset: { choice: card.choice },
          on: {
            click: () => {
              // Applied, not just chosen: the app behind the panel repaints at once, and the
              // panel stays open so the next card is one press away.
              control.apply(card.choice);
              markActive(card.choice);
            },
          },
        },
        swatchFor(card),
        h('span', { class: 'theme-card-label', text: card.label }),
      );
      cards.set(card.choice, button);
      grid.append(button);
    }
    markActive(control.current());
    // One panel at a time: a second one would be stranded on the page, unclosable.
    document.body.querySelectorAll('.theme-picker').forEach((stale) => stale.remove());
    panel = h(
      'div',
      { class: 'theme-picker', role: 'dialog', 'aria-label': 'Appearance' },
      h('p', { class: 'theme-picker-title', text: 'Colour scheme' }),
      grid,
      h('hr', { class: 'theme-picker-sep' }),
      fontScaleSlider(fontScale),
    );
    panel.style.left = '-9999px';
    document.body.append(panel);
    place();
    trigger.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    window.addEventListener('blur', onWindowBlur);
    closeOpen = release;
    cards.get(control.current())?.focus();
  };

  trigger.setAttribute('aria-haspopup', 'true');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.addEventListener('click', () => {
    if (panel) close(false);
    else open();
  });
}
