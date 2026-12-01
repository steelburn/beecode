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

export type ThemeMode = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_KEY = 'beecode.theme';

/** Cycle order of the toggle button. */
export const THEME_MODES: ThemeMode[] = ['system', 'light', 'dark'];

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'system' || value === 'light' || value === 'dark';
}

/** Stored mode, or "system" for a fresh install or an unreadable store. */
export function readThemeMode(): ThemeMode {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    return isThemeMode(stored) ? stored : 'system';
  } catch {
    return 'system';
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

export function resolveThemeMode(mode: ThemeMode, systemPrefersDark: boolean): ResolvedTheme {
  if (mode === 'light' || mode === 'dark') return mode;
  return systemPrefersDark ? 'dark' : 'light';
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
