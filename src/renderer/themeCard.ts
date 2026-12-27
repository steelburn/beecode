/**
 * A colour scheme as a card: its name plus everything a miniature of the app needs to paint
 * itself in that scheme.
 *
 * Two surfaces offer a scheme — the top bar's ◐ panel and the Colour scheme grid in
 * Settings → Appearance (the setup wizard's appearance page paints the same grid) — so both
 * show the same card, built here once from the catalogue. No colour is restated: the
 * miniature is painted through the real stylesheet (`data-theme` on the swatch element plus
 * the palette's own tokens inline), which is what lets a user theme from themes/ get an
 * accurate card on the same terms as a shipped one.
 */
import type { ResolvedTheme } from '../shared/theme';
import {
  THEME_TOKENS,
  isSafeThemeValue,
  resolveThemeChoice,
  type ThemePalette,
} from '../shared/themePalette';
import { h } from './dom';

/** The token names a swatch may set — the same list the host validates a palette against. */
const TOKEN_NAMES = new Set<string>(THEME_TOKENS);

/** One scheme as a card: what it stores, what it is called, and how to paint its miniature. */
export interface ThemeCard {
  /** The value stored for the scheme — 'system', 'light', 'dark' or a theme's name. */
  choice: string;
  label: string;
  /** The mode the miniature is painted in: the `data-theme` on the swatch element. */
  kind: ResolvedTheme;
  /** The palette's overrides, ready to write onto the swatch. A bare mode carries none. */
  tokens: Record<string, string>;
}

/**
 * The cards to show, in catalogue order.
 *
 * Kept free of the DOM so the resolve can be tested without one: the miniature is only as
 * honest as this — the right kind for a bare mode (which follows the desktop, not the theme
 * in force), and the palette's own tokens for a named theme.
 */
export function themeCards(
  options: readonly { choice: string; label: string }[],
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

/** The miniature: the app's chrome, a bubble and two lines, in this card's own colours. */
export function themeCardSwatch(card: ThemeCard): HTMLElement {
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
