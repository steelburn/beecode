import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BUILTIN_PALETTES } from '../shared/themes';
import { parseThemeJson, type ThemePalette } from '../shared/themePalette';

export interface ThemeRegistryOptions {
  /** The user's theme folder — `<beeCode home>/themes`, normally. */
  dir: string;
}

/**
 * The catalogue of palettes: the ones the app ships, then whatever the user dropped into
 * their theme folder.
 *
 * A theme file is read, validated and either kept or skipped with a reason — one malformed
 * file costs its own theme and nothing else. A file may not take an id the app already uses,
 * because silently replacing a shipped palette is far harder to explain than a line in
 * `errors`. The folder is optional: a fresh install has none.
 */
export class ThemeRegistry {
  readonly #dir: string;
  #palettes: Promise<ThemePalette[]> | undefined;
  #snapshot: ThemePalette[] = [...BUILTIN_PALETTES];
  #errors: string[] = [];

  constructor(options: ThemeRegistryOptions) {
    this.#dir = options.dir;
  }

  /** What was wrong with the user's files, one line per problem. Empty when all loaded. */
  get errors(): readonly string[] {
    return this.#errors;
  }

  /**
   * The catalogue as it stands right now, without awaiting. Built-ins until the first `list()`
   * resolves — which is what lets the host paint its first window before the theme folder has
   * been scanned.
   */
  get snapshot(): readonly ThemePalette[] {
    return this.#snapshot;
  }

  /** The catalogue, built-ins first. Loaded once and cached until `reload()`. */
  list(): Promise<ThemePalette[]> {
    this.#palettes ??= this.#load();
    return this.#palettes;
  }

  async reload(): Promise<ThemePalette[]> {
    this.#palettes = this.#load();
    return this.#palettes;
  }

  async get(id: string): Promise<ThemePalette | undefined> {
    return (await this.list()).find((palette) => palette.id === id);
  }

  #load(): Promise<ThemePalette[]> {
    const builtin = BUILTIN_PALETTES.map((palette) => ({ ...palette }));
    return this.#loadUser(builtin).then((user) => {
      this.#snapshot = [...builtin, ...user];
      return this.#snapshot;
    });
  }

  async #loadUser(builtin: readonly ThemePalette[]): Promise<ThemePalette[]> {
    const errors: string[] = [];
    const taken = new Set(builtin.map((palette) => palette.id));
    let files: string[];
    try {
      files = await readdir(this.#dir);
    } catch {
      /* no folder yet — the shipped palettes are the whole catalogue */
      this.#errors = errors;
      return [];
    }

    const user: ThemePalette[] = [];
    for (const file of files.filter((name) => name.toLowerCase().endsWith('.json')).sort()) {
      let text: string;
      try {
        text = await readFile(join(this.#dir, file), 'utf8');
      } catch {
        errors.push(`${file}: could not be read`);
        continue;
      }
      const parsed = parseThemeJson(text, 'user', file.slice(0, -'.json'.length).toLowerCase());
      if (!parsed.palette) {
        errors.push(`${file}: ${parsed.errors.join('; ')}`);
        continue;
      }
      if (taken.has(parsed.palette.id)) {
        errors.push(`${file}: "${parsed.palette.id}" is already in use`);
        continue;
      }
      taken.add(parsed.palette.id);
      user.push(parsed.palette);
    }

    this.#errors = errors;
    return user;
  }
}
