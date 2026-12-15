/**
 * Theme palettes — the extensible half of the colour scheme.
 *
 * `theme.ts` owns the two *base* schemes: `:root` in `styles/01-tokens.css` paints dark, and
 * `[data-theme='light']` re-points the same names for light. A palette is a named set of
 * *overrides* on top of one of those bases, so a new theme never restates forty tokens — it
 * states the few it changes and inherits the rest from its kind.
 *
 * Everything a palette may say is checked here, once, in code the host and the renderer both
 * import: the host refuses to paint a window from a value it cannot trust, and the renderer
 * refuses to write one into the document. Adding a theme is therefore a data change — an
 * entry in `themes.ts`, or a JSON file in the user's theme folder — and never a change to a
 * component stylesheet.
 */
import { THEME_MODES, isThemeMode, resolveThemeMode, type ResolvedTheme } from './theme';

/**
 * The colour tokens a palette may override: the contract `styles/01-tokens.css` offers, since
 * every name below is defined there for both schemes. The scales that are not colour (radius,
 * type, z-index) are deliberately absent — a theme able to move a z-index or a font stack
 * could break layout, not just repaint it.
 */
export const THEME_TOKENS = [
  '--bg',
  '--bg-raised',
  '--bg-inset',
  '--bg-sunken',
  '--bg-hover',
  '--bg-active',
  '--bg-stripe',
  '--bg-code',
  '--bg-code-deep',
  '--code-head',
  '--panel',
  '--bg-menu',
  '--border',
  '--text',
  '--text-dim',
  '--text-faint',
  '--text-code',
  '--accent',
  '--amber',
  '--amber-dim',
  '--focus-ring',
  '--on-amber',
  '--blue',
  '--green',
  '--red',
  '--danger',
  '--danger-text',
  '--bg-danger-soft',
  '--ok-text',
  '--link',
  '--bg-warn-soft',
  '--bg-approval',
  '--bg-approval-deep',
  '--bg-user',
  '--bg-system',
  '--text-system',
  '--scroll-thumb',
  '--scroll-thumb-hover',
  '--sheen',
  '--sheen-strong',
  '--sheen-soft',
  '--sheen-faint',
  '--sheen-ghost',
] as const;

export type ThemeToken = (typeof THEME_TOKENS)[number];

/** The tokens one palette sets. Partial: anything left out comes from the base scheme. */
export type ThemeTokens = Partial<Record<ThemeToken, string>>;

/** Where a palette came from — the app ships some, the user's own folder holds the rest. */
export type ThemeSource = 'builtin' | 'user';

/** Frost radius, in CSS px, that a blurred palette may ask for. */
const EFFECT_BLUR_RANGE = [0, 40] as const;
/** Backdrop saturation, in percent of normal. */
const EFFECT_SATURATE_RANGE = [100, 300] as const;

/**
 * The paint effects a palette may switch on. Numbers in fixed units and nothing else: a theme
 * file still contributes not one character of CSS. The renderer turns these into two custom
 * properties (`--glass-blur`, `--glass-saturate`) plus a `data-effects` flag on the root, and
 * `styles/36-glass.css` — the only file that knows what a frost is — keys off that flag.
 */
export interface ThemeEffects {
  /** Blur radius of the frost, in px. 0–40: 0 keeps the tint and drops the blur. */
  blur?: number;
  /** Backdrop saturation, in percent of normal. 100–300. */
  saturate?: number;
}

export interface ThemePalette {
  /** kebab-case and unique across both sources; this is the value stored as the user's choice. */
  id: string;
  label: string;
  /** The base scheme this palette paints over. */
  kind: ResolvedTheme;
  tokens: ThemeTokens;
  /** Painted behind the page before it renders. Defaults to `--bg`. */
  windowBackground?: string;
  /** Optional paint effect — today only the frost of `liquid-glass`. Absent means flat. */
  effects?: ThemeEffects;
  source: ThemeSource;
}

/** A palette id is never one of the built-in choices: those words already mean something. */
export const RESERVED_THEME_IDS: readonly string[] = THEME_MODES;

const TOKEN_SET: ReadonlySet<string> = new Set<string>(THEME_TOKENS);
const PALETTE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_ID_LENGTH = 48;
const MAX_LABEL_LENGTH = 60;
const MAX_VALUE_LENGTH = 160;
/** Anything that could end the declaration, open a block, or reach outside the stylesheet. */
const UNSAFE_VALUE = /[;{}<>\\\n\r]|\/\*|\*\/|url\s*\(|expression\s*\(|javascript:|!important/i;

export function isThemeToken(value: unknown): value is ThemeToken {
  return typeof value === 'string' && TOKEN_SET.has(value);
}

export function isThemeId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_ID_LENGTH &&
    PALETTE_ID.test(value) &&
    !RESERVED_THEME_IDS.includes(value)
  );
}

/** A colour-ish value that is safe to write into a custom property. */
export function isSafeThemeValue(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_VALUE_LENGTH && !UNSAFE_VALUE.test(trimmed);
}

export function isThemeKind(value: unknown): value is ResolvedTheme {
  return value === 'light' || value === 'dark';
}

export interface ParsedTheme {
  palette?: ThemePalette;
  errors: string[];
}

/**
 * Turn untrusted JSON into a palette, or say why not.
 *
 * Every problem is collected rather than thrown on: a theme author editing their file wants
 * the whole list, and the host wants to skip one bad file without losing the others.
 */
export function parseThemePalette(input: unknown, source: ThemeSource, fallbackId?: string): ParsedTheme {
  const errors: string[] = [];
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { errors: ['a theme must be a JSON object'] };
  }
  const raw = input as Record<string, unknown>;

  const id = raw.id === undefined ? fallbackId : raw.id;
  if (!isThemeId(id)) {
    errors.push(`id must be kebab-case and not one of ${RESERVED_THEME_IDS.join(', ')}`);
  }

  const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, MAX_LABEL_LENGTH) : '';
  if (!label) errors.push('label is required');

  if (!isThemeKind(raw.kind)) errors.push('kind must be "light" or "dark"');

  const tokens: ThemeTokens = {};
  if (typeof raw.tokens !== 'object' || raw.tokens === null || Array.isArray(raw.tokens)) {
    errors.push('tokens must be an object of "--token": "value" pairs');
  } else {
    for (const [name, value] of Object.entries(raw.tokens as Record<string, unknown>)) {
      if (!isThemeToken(name)) {
        errors.push(`unknown token "${name}"`);
        continue;
      }
      if (!isSafeThemeValue(value)) {
        errors.push(`unsafe value for "${name}"`);
        continue;
      }
      tokens[name] = value.trim();
    }
    if (Object.keys(tokens).length === 0) errors.push('a palette must set at least one token');
  }

  let windowBackground: string | undefined;
  if (raw.windowBackground !== undefined) {
    if (isSafeThemeValue(raw.windowBackground)) windowBackground = raw.windowBackground.trim();
    else errors.push('windowBackground is not a safe colour value');
  }

  const effects = parseThemeEffects(raw.effects, errors);

  if (errors.length > 0) return { errors };
  return {
    palette: {
      id: id as string,
      label,
      kind: raw.kind as ResolvedTheme,
      tokens,
      windowBackground,
      effects,
      source,
    },
    errors,
  };
}

/** The same, from the text of a theme file. */
export function parseThemeJson(text: string, source: ThemeSource, fallbackId?: string): ParsedTheme {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { errors: [`not valid JSON (${(error as Error).message})`] };
  }
  return parseThemePalette(raw, source, fallbackId);
}

/** The colour the window paints before the page renders. */
export function paletteWindowBackground(palette: ThemePalette, fallback: string): string {
  return palette.windowBackground ?? palette.tokens['--bg'] ?? fallback;
}

export interface ResolvedChoice {
  /** Which base scheme is in force — `data-theme` on the document, and `color-scheme`. */
  kind: ResolvedTheme;
  /** The palette layered on that base, when the choice named one. */
  palette: ThemePalette | null;
}

/**
 * Resolve a stored choice against the catalogue in force.
 *
 * An id that matches nothing — a deleted theme file, a theme folder that failed to load —
 * falls back to the system rather than to a fixed scheme, so losing a theme degrades to the
 * behaviour of a first run instead of to a wrong-coloured window.
 */
export function resolveThemeChoice(
  choice: string,
  palettes: readonly ThemePalette[],
  systemPrefersDark: boolean,
): ResolvedChoice {
  const palette = palettes.find((candidate) => candidate.id === choice) ?? null;
  if (palette) return { kind: palette.kind, palette };
  return { kind: resolveThemeMode(isThemeMode(choice) ? choice : 'system', systemPrefersDark), palette: null };
}

/** Every choice the theme toggle walks, in order: the three modes, then the palettes. */
export function themeChoices(palettes: readonly ThemePalette[]): string[] {
  return [...THEME_MODES, ...palettes.map((palette) => palette.id)];
}

/** The next choice the toggle would pick, wrapping at the end. */
export function nextThemeChoice(choice: string, palettes: readonly ThemePalette[]): string {
  const all = themeChoices(palettes);
  const index = all.indexOf(choice);
  return all[(index + 1) % all.length] as string;
}

/**
 * Validate a palette's `effects` block. Two numbers, each range-checked. An unknown key is an
 * error rather than a shrug: a typo ("blurr") would otherwise mean "no effects", and its
 * author would be left staring at a theme that silently did nothing.
 */
export function parseThemeEffects(input: unknown, errors: string[]): ThemeEffects | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) {
    errors.push('effects must be an object');
    return undefined;
  }
  const raw = input as Record<string, unknown>;
  const ranges = { blur: EFFECT_BLUR_RANGE, saturate: EFFECT_SATURATE_RANGE };
  for (const key of Object.keys(raw)) {
    if (key !== 'blur' && key !== 'saturate') {
      errors.push(`unknown effect "${key}" (only blur and saturate are supported)`);
    }
  }
  const effects: ThemeEffects = {};
  for (const key of Object.keys(ranges) as (keyof typeof ranges)[]) {
    const value = raw[key];
    if (value === undefined) continue;
    const [min, max] = ranges[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      errors.push(`effects.${key} must be a number`);
    } else if (value < min || value > max) {
      errors.push(`effects.${key} must be between ${min} and ${max}`);
    } else {
      effects[key] = value;
    }
  }
  return Object.keys(effects).length > 0 ? effects : undefined;
}
