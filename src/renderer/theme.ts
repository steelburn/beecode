/**
 * The app's colour scheme.
 *
 * Two values are in play and they are not the same thing: the *mode* the user chose
 * (system, light, dark) and the *theme* that resolves to right now. The stylesheet is written
 * against tokens in `:root`, and `[data-theme='light']` re-points them, so switching is one
 * attribute write — no component knows which scheme is on, which is why the same rule covers
 * the rail, the transcript, the panels and the modals.
 *
 * "System" is resolved through `prefers-color-scheme`, which Electron maps to the OS setting,
 * and it is re-resolved when the OS flips while the window is open.
 */

import { THEME_MODES, isThemeMode, resolveThemeMode } from '../shared/theme';
import {
  THEME_FONT_TOKENS,
  isThemeId,
  nextThemeChoice,
  resolveThemeChoice,
  themeChoices,
  type ThemeFontSlot,
  type ThemePalette,
} from '../shared/themePalette';
import type { ResolvedTheme, ThemeMode } from '../shared/theme';

export { THEME_MODES, isThemeMode, resolveThemeMode };
export { nextThemeChoice, themeChoices };
export type { ResolvedTheme, ThemeMode };

export const THEME_KEY = 'beecode.theme';

/** Stored mode, or "system" for a fresh install or an unreadable store. */
export function readThemeMode(): ThemeMode {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    return isThemeMode(stored) ? stored : 'system';
  } catch {
    return 'system';
  }
}

/**
 * The stored choice: one of the three modes, or the id of a palette. A value the app cannot
 * make sense of reads as `system` — the same answer a fresh install gives.
 */
export function readThemeChoice(): string {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    return isThemeMode(stored) || isThemeId(stored) ? stored : 'system';
  } catch {
    return 'system';
  }
}

export function writeThemeChoice(choice: string): void {
  try {
    localStorage.setItem(THEME_KEY, choice);
  } catch {
    /* storage can be unavailable; the choice still holds for this run */
  }
}

export function writeThemeMode(mode: ThemeMode): void {
  try {
    localStorage.setItem(THEME_KEY, mode);
  } catch {
    /* storage can be unavailable; the choice still holds for this run */
  }
}

/** The mode the toggle button moves to. */
export function nextThemeMode(mode: ThemeMode): ThemeMode {
  const index = THEME_MODES.indexOf(mode);
  return THEME_MODES[(index + 1) % THEME_MODES.length];
}

export function themeLabel(mode: ThemeMode): string {
  if (mode === 'light') return 'Light';
  if (mode === 'dark') return 'Dark';
  return 'System';
}

export function themeIcon(mode: ThemeMode): string {
  if (mode === 'light') return '☀';
  if (mode === 'dark') return '☾';
  return '◐';
}

/** True when the OS is currently on a dark scheme. */
export function systemPrefersDark(): boolean {
  try {
    return window.matchMedia('(prefers-color-scheme: light)').matches === false;
  } catch {
    return true;
  }
}

/**
 * Write the resolved theme onto the document element. The mode is kept beside it so the
 * toggle can show what was chosen while the colours show what it resolved to.
 */
export function applyThemeMode(mode: ThemeMode, prefersDark = systemPrefersDark()): ResolvedTheme {
  const theme = resolveThemeMode(mode, prefersDark);
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.dataset.themeMode = mode;
  // Native widgets — selects, scrollbars, focus rings — follow this rather than the tokens.
  root.style.colorScheme = theme;
  return theme;
}

/** The tokens the last palette wrote, so the next choice can take them back off again. */
const appliedTokens = new Set<string>();
/** The font properties the last palette wrote, for the same reason. */
const appliedFonts = new Set<string>();

export interface AppliedTheme {
  /** The base scheme in force — `data-theme` on the document. */
  kind: ResolvedTheme;
  /** The palette layered on that base, when the choice named one. */
  palette: ThemePalette | null;
  /** The choice as it was understood: an id no longer in the catalogue reads as `system`. */
  choice: string;
}

/**
 * Write a choice onto the document: the base scheme for its kind, then the palette's tokens as
 * inline custom properties.
 *
 * Inline beats the `[data-theme='light']` block underneath, which is what makes a palette an
 * *override* list rather than a whole scheme — the tokens it leaves out keep the value the
 * shipped scheme gives them. Whatever the previous palette set is removed first, so a theme
 * that only darkens the background does not leave the last theme's accent behind.
 */
export function applyThemeChoice(
  choice: string,
  palettes: readonly ThemePalette[],
  prefersDark: boolean = systemPrefersDark(),
): AppliedTheme {
  const root = document.documentElement;
  const resolved = resolveThemeChoice(choice, palettes, prefersDark);
  const named = resolved.palette?.id ?? (isThemeMode(choice) ? choice : 'system');
  const kind = applyThemeMode(resolved.palette ? resolved.palette.kind : (isThemeMode(choice) ? choice : 'system'));

  const tokens = resolved.palette?.tokens ?? {};
  for (const name of appliedTokens) {
    if (!(name in tokens)) root.style.removeProperty(name);
  }
  appliedTokens.clear();

  // A palette may switch on a paint effect. Its numbers travel as custom properties and a
  // `data-effects` flag; the frost rules live in 36-glass.css, so a theme file — built in or
  // dropped into the user's folder — still contributes no CSS text of its own.
  const effects = resolved.palette?.effects;
  if (effects) {
    if (effects.blur !== undefined) root.style.setProperty('--glass-blur', `${effects.blur}px`);
    if (effects.saturate !== undefined) root.style.setProperty('--glass-saturate', `${effects.saturate}%`);
    root.dataset.effects = 'glass';
  } else {
    root.style.removeProperty('--glass-blur');
    root.style.removeProperty('--glass-saturate');
    delete root.dataset.effects;
  }
  // Typography. A palette names stacks, never CSS: each slot writes the custom property the
  // stylesheet already reads (--display, --sans, --mono) and a data-fonts flag for diagnostics.
  // Nothing is written for a palette that says nothing, so the base scheme's type stands —
  // and the previous palette's stacks come off first, exactly as its tokens do.
  const fonts = resolved.palette?.fonts;
  for (const name of appliedFonts) root.style.removeProperty(name);
  appliedFonts.clear();
  if (fonts) {
    for (const [slot, stack] of Object.entries(fonts)) {
      const name = THEME_FONT_TOKENS[slot as ThemeFontSlot];
      if (!name) continue;
      root.style.setProperty(name, stack);
      appliedFonts.add(name);
    }
    root.dataset.fonts = Object.keys(fonts).join(' ');
  } else {
    delete root.dataset.fonts;
  }

  for (const [name, value] of Object.entries(tokens)) {
    root.style.setProperty(name, value);
    appliedTokens.add(name);
  }

  // Which palette is on, for a stylesheet or a diagnostic that wants to know.
  root.dataset.palette = resolved.palette?.id ?? 'base';
  // The *choice*, which is no longer only one of the three modes.
  root.dataset.themeMode = named;
  return { kind, palette: resolved.palette, choice: named };
}

/** The label a choice shows: a palette's own, or the mode's. */
export function themeChoiceLabel(choice: string, palettes: readonly ThemePalette[]): string {
  const palette = palettes.find((candidate) => candidate.id === choice);
  if (palette) return palette.label;
  return themeLabel(isThemeMode(choice) ? choice : 'system');
}

/** The toggle's glyph: a palette borrows the sun or moon of the scheme it paints over. */
export function themeChoiceIcon(choice: string, palettes: readonly ThemePalette[]): string {
  const palette = palettes.find((candidate) => candidate.id === choice);
  if (palette) return themeIcon(palette.kind);
  return themeIcon(isThemeMode(choice) ? choice : 'system');
}
