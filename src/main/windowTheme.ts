import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { BUILTIN_PALETTES } from '../shared/themes';
import {
  DEFAULT_THEME_MODE,
  isThemeMode,
  windowBackground,
  type ResolvedTheme,
  type ThemeMode,
} from '../shared/theme';
import {
  isThemeId,
  paletteWindowBackground,
  resolveThemeChoice,
  type ResolvedChoice,
  type ThemePalette,
} from '../shared/themePalette';

export interface WindowThemeOptions {
  /** Where the last choice is remembered — one small JSON file under the beeCode home. */
  statePath: string;
  /** Whether the desktop asks for dark. Injected so a test needs no real desktop. */
  systemPrefersDark: () => boolean;
  /**
   * The palette catalogue in force, read lazily so the window can be painted before the
   * user's theme folder has been scanned. Absent means the shipped palettes.
   */
  palettes?: () => readonly ThemePalette[];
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
 * The choice is a mode (`system`, `light`, `dark`) or the id of a palette. Only the mode half
 * is understood without a catalogue: a palette id nobody can resolve reads as `system`, so a
 * theme file deleted while it was selected degrades to the first-run behaviour.
 *
 * The choice is a preference, not state that must be intact: a missing file, a truncated file
 * or a value someone typed by hand all fall back to the system, and a failed write costs at
 * most one wrong-coloured frame on the next launch.
 */
export class WindowTheme {
  readonly #statePath: string;
  readonly #systemPrefersDark: () => boolean;
  readonly #palettes: () => readonly ThemePalette[];
  #choice: string = DEFAULT_THEME_MODE;

  constructor(options: WindowThemeOptions) {
    this.#statePath = options.statePath;
    this.#systemPrefersDark = options.systemPrefersDark;
    this.#palettes = options.palettes ?? (() => BUILTIN_PALETTES);
  }

  /** The choice the user made — `system` until told otherwise. A mode or a palette id. */
  get choice(): string {
    return this.#choice;
  }

  /**
   * The mode the window chrome and native widgets follow. A palette stands for the base
   * scheme it paints over, which is what `nativeTheme.themeSource` needs to hear.
   */
  get mode(): ThemeMode {
    const resolved = this.#resolve();
    if (resolved.palette) return resolved.palette.kind;
    return isThemeMode(this.#choice) ? this.#choice : DEFAULT_THEME_MODE;
  }

  /** What that choice resolves to right now. */
  get resolved(): ResolvedTheme {
    return this.#resolve().kind;
  }

  /** The colour the window should paint behind the page. */
  get background(): string {
    const resolved = this.#resolve();
    const base = windowBackground(this.mode, this.#systemPrefersDark());
    return resolved.palette ? paletteWindowBackground(resolved.palette, base) : base;
  }

  #resolve(): ResolvedChoice {
    return resolveThemeChoice(this.#choice, this.#palettes(), this.#systemPrefersDark());
  }

  /** Read the last choice. Never throws: the default is a valid answer. */
  async load(): Promise<string> {
    try {
      const raw: unknown = JSON.parse(await readFile(this.#statePath, 'utf8'));
      const stored = (raw as { mode?: unknown } | null)?.mode;
      if (this.#accepts(stored)) this.#choice = stored;
    } catch {
      /* first launch, or a file that was edited by hand — the system preference stands in */
    }
    return this.#choice;
  }

  /** Record a choice the renderer made and answer the background it implies. */
  async set(value: unknown): Promise<string> {
    if (this.#accepts(value)) this.#choice = value;
    await this.#save();
    return this.background;
  }

  /**
   * A mode, or the id of a palette the catalogue actually holds. An id nothing answers to is
   * ignored rather than stored: the choice would read as `system` anyway, and quietly saving
   * a theme that does not exist is worse than refusing it.
   */
  #accepts(value: unknown): value is string {
    if (isThemeMode(value)) return true;
    return isThemeId(value) && this.#palettes().some((palette) => palette.id === value);
  }

  async #save(): Promise<void> {
    try {
      await mkdir(dirname(this.#statePath), { recursive: true });
      /* `mode` is the key older builds wrote; the value is now a mode *or* a palette id. */
      await writeFile(this.#statePath, `${JSON.stringify({ mode: this.#choice }, null, 2)}\n`, 'utf8');
    } catch {
      /* the window is already painted with the right colour; only the next launch suffers */
    }
  }
}
