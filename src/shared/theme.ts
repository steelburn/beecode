/**
 * The colour-scheme vocabulary, shared by the renderer and the host.
 *
 * The renderer paints the page from tokens in `styles.css`; the host paints the *window*
 * behind it, before a single line of that has run. Both need the same three words for the
 * user's choice and the same two for what it resolves to, so the words live here instead of
 * being restated in the main process where they would quietly drift.
 */
export type ThemeMode = 'system' | 'light' | 'dark';

export type ResolvedTheme = 'light' | 'dark';

export const DEFAULT_THEME_MODE: ThemeMode = 'system';

/** Cycle order of the toggle button, and the order a validation error reads in. */
export const THEME_MODES: ThemeMode[] = ['system', 'light', 'dark'];

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'system' || value === 'light' || value === 'dark';
}

/** "System" follows the desktop; the other two are taken at their word. */
export function resolveThemeMode(mode: ThemeMode, systemPrefersDark: boolean): ResolvedTheme {
  if (mode === 'system') return systemPrefersDark ? 'dark' : 'light';
  return mode;
}

/**
 * The window surface, per scheme.
 *
 * A BrowserWindow paints this before its first frame, so it has to be the *resolved* theme
 * rather than a fixed default: a light desktop that opened a `#0d1016` window flashed dark
 * for the whole first paint. Keep in step with `--bg` in `styles.css` — dark `:root` is
 * `#0d1016`, the light palette is `#ffffff`.
 */
export const WINDOW_BACKGROUND: Record<ResolvedTheme, string> = {
  dark: '#0d1016',
  light: '#ffffff',
};

/** The colour the window should paint behind the page, for a mode and a desktop preference. */
export function windowBackground(mode: ThemeMode, systemPrefersDark: boolean): string {
  return WINDOW_BACKGROUND[resolveThemeMode(mode, systemPrefersDark)];
}
