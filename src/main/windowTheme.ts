import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  DEFAULT_THEME_MODE,
  isThemeMode,
  resolveThemeMode,
  windowBackground,
  type ResolvedTheme,
  type ThemeMode,
} from '../shared/theme';

export interface WindowThemeOptions {
  /** Where the last choice is remembered — one small JSON file under the beeCode home. */
  statePath: string;
  /** Whether the desktop asks for dark. Injected so a test needs no real desktop. */
  systemPrefersDark: () => boolean;
}

/**
 * The host's copy of the colour-scheme choice.
 *
 * The renderer owns the choice, because it is the one that paints the page. But it cannot
 * help the window that exists *before* the page does: by the time the renderer knows the
 * mode, the BrowserWindow has already painted its `backgroundColor`. So the renderer mirrors
 * every choice here, and the next launch reads it back at `app.whenReady()` and opens a light
 * window on a light desktop instead of flashing the dark default surface.
 *
 * The mode is a preference, not state that must be intact: a missing file, a truncated file
 * or a value someone typed by hand all fall back to the system, and a failed write costs at
 * most one wrong-coloured frame on the next launch.
 */
export class WindowTheme {
  readonly #statePath: string;
  readonly #systemPrefersDark: () => boolean;
  #mode: ThemeMode = DEFAULT_THEME_MODE;

  constructor(options: WindowThemeOptions) {
    this.#statePath = options.statePath;
    this.#systemPrefersDark = options.systemPrefersDark;
  }

  /** The mode the user chose — `system` until told otherwise. */
  get mode(): ThemeMode {
    return this.#mode;
  }

  /** What that mode resolves to right now. */
  get resolved(): ResolvedTheme {
    return resolveThemeMode(this.#mode, this.#systemPrefersDark());
  }

  /** The colour the window should paint behind the page. */
  get background(): string {
    return windowBackground(this.#mode, this.#systemPrefersDark());
  }

  /** Read the last choice. Never throws: the default is a valid answer. */
  async load(): Promise<ThemeMode> {
    try {
      const raw: unknown = JSON.parse(await readFile(this.#statePath, 'utf8'));
      const mode = (raw as { mode?: unknown } | null)?.mode;
      if (isThemeMode(mode)) this.#mode = mode;
    } catch {
      /* first launch, or a file that was edited by hand — the system preference stands in */
    }
    return this.#mode;
  }

  /** Record a choice the renderer made and answer the background it implies. */
  async set(value: unknown): Promise<string> {
    if (isThemeMode(value)) this.#mode = value;
    await this.#save();
    return this.background;
  }

  async #save(): Promise<void> {
    try {
      await mkdir(dirname(this.#statePath), { recursive: true });
      await writeFile(this.#statePath, `${JSON.stringify({ mode: this.#mode }, null, 2)}\n`, 'utf8');
    } catch {
      /* the window is already painted with the right colour; only the next launch suffers */
    }
  }
}
