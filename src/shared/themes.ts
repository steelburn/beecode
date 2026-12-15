/**
 * The palettes beeCode ships.
 *
 * These are the demonstration of the extension point, not a special case of it: each is a
 * plain `ThemePalette` in the same shape a JSON file in the user's theme folder is parsed
 * into, so anything a built-in does here a user theme can do too. Only the delta from the
 * base scheme is listed — the forty tokens left out keep the values `:root` and
 * `[data-theme='light']` already give them.
 */
import type { ThemePalette } from './themePalette';

/** Cool blue dark scheme: the same light-on-dark layout, with every surface shifted navy. */
const midnight: ThemePalette = {
  id: 'midnight',
  label: 'Midnight',
  kind: 'dark',
  source: 'builtin',
  tokens: {
    '--bg': '#0a1020',
    '--bg-raised': '#101a2e',
    '--bg-inset': '#070c18',
    '--bg-sunken': '#0c1322',
    '--bg-hover': '#15203a',
    '--bg-active': '#1b2a48',
    '--bg-stripe': '#0d1526',
    '--bg-code': '#0b1220',
    '--bg-code-deep': '#070d16',
    '--code-head': '#101a2e',
    '--panel': '#0d1526',
    '--bg-menu': '#101a2e',
    '--border': '#1e2c47',
    '--text': '#dbe6fb',
    '--text-dim': '#9fb0cc',
    '--text-faint': '#6f819c',
    '--text-code': '#c8d8f5',
    '--accent': '#6da8ff',
    '--amber': '#8ab4ff',
    '--amber-dim': '#4d7ec4',
    '--focus-ring': 'var(--amber)',
    '--on-amber': '#06101f',
    '--link': '#7cb0ff',
    '--bg-user': '#12203a',
    '--bg-system': '#101a2e',
    '--text-system': '#9fb0cc',
    '--scroll-thumb': '#22304a',
    '--scroll-thumb-hover': '#33456b',
    '--sheen': 'rgba(120, 170, 255, 0.06)',
    '--sheen-strong': 'rgba(120, 170, 255, 0.1)',
    '--sheen-soft': 'rgba(120, 170, 255, 0.04)',
    '--sheen-faint': 'rgba(120, 170, 255, 0.03)',
    '--sheen-ghost': 'rgba(120, 170, 255, 0.02)',
  },
};

/** Warm dark scheme: brown-grey surfaces with an orange accent. */
const ember: ThemePalette = {
  id: 'ember',
  label: 'Ember',
  kind: 'dark',
  source: 'builtin',
  tokens: {
    '--bg': '#14100d',
    '--bg-raised': '#1c1712',
    '--bg-inset': '#0f0c0a',
    '--bg-sunken': '#120f0c',
    '--bg-hover': '#231c15',
    '--bg-active': '#2c2219',
    '--bg-stripe': '#17120e',
    '--bg-code': '#130f0c',
    '--bg-code-deep': '#0d0a08',
    '--panel': '#181310',
    '--bg-menu': '#1c1712',
    '--border': '#33281f',
    '--text': '#f0e4d6',
    '--text-dim': '#bda893',
    '--text-faint': '#8a7660',
    '--accent': '#ff9d4d',
    '--amber': '#ff9d4d',
    '--amber-dim': '#b96f33',
    '--focus-ring': 'var(--amber)',
    '--on-amber': '#1a0f06',
    '--link': '#ffb877',
    '--scroll-thumb': '#3a2d22',
    '--scroll-thumb-hover': '#55402f',
  },
};

/** Warm light scheme: paper instead of white, ink instead of black. */
const sepia: ThemePalette = {
  id: 'sepia',
  label: 'Sepia',
  kind: 'light',
  source: 'builtin',
  tokens: {
    '--bg': '#f6efe1',
    '--bg-raised': '#fdf8ee',
    '--bg-inset': '#efe6d4',
    '--bg-sunken': '#f1e9da',
    '--bg-hover': '#ece1cc',
    '--bg-active': '#e5d8bf',
    '--bg-stripe': '#f2ebdc',
    '--bg-code': '#f3ead9',
    '--bg-code-deep': '#e9dfcb',
    '--code-head': '#eadfc9',
    '--panel': '#faf4e8',
    '--bg-menu': '#fdf8ee',
    '--border': '#ddd0b6',
    '--text': '#2f2718',
    '--text-dim': '#6b5d45',
    '--text-faint': '#93856c',
    '--text-code': '#3b3120',
    '--accent': '#a86a12',
    '--amber': '#a86a12',
    '--amber-dim': '#c99a55',
    '--focus-ring': 'var(--amber)',
    '--on-amber': '#fff8ea',
    '--link': '#8a5a0c',
    '--scroll-thumb': '#d6c8ad',
    '--scroll-thumb-hover': '#c3b391',
    '--sheen': 'rgba(255, 255, 255, 0.55)',
    '--sheen-strong': 'rgba(255, 255, 255, 0.7)',
    '--sheen-soft': 'rgba(255, 255, 255, 0.4)',
    '--sheen-faint': 'rgba(255, 255, 255, 0.25)',
    '--sheen-ghost': 'rgba(60, 40, 10, 0.02)',
  },
};

/**
 * Liquid Glass: Apple's frosted material, as far as a token palette can carry it. The tinted
 * surfaces are only half of it — `effects` is the other half, and it is what makes this glass
 * rather than merely navy. The body keeps a solid `--bg`; the colour the frost blurs comes
 * from the aurora `36-glass.css` paints over it, so a palette that drops `effects` loses the
 * frosted look without losing its contrast.
 */
const liquidGlass: ThemePalette = {
  id: 'liquid-glass',
  label: 'Liquid Glass',
  kind: 'dark',
  source: 'builtin',
  windowBackground: '#0b1220',
  effects: { blur: 22, saturate: 180 },
  tokens: {
    '--bg': '#0b1220',
    '--bg-raised': 'rgba(30, 46, 78, 0.55)',
    '--bg-inset': 'rgba(6, 12, 24, 0.42)',
    '--bg-sunken': 'rgba(9, 16, 30, 0.32)',
    '--bg-hover': 'rgba(40, 60, 100, 0.48)',
    '--bg-active': 'rgba(48, 74, 122, 0.58)',
    '--bg-code': 'rgba(6, 12, 24, 0.55)',
    '--bg-code-deep': 'rgba(4, 9, 20, 0.68)',
    '--panel': 'rgba(26, 40, 68, 0.58)',
    '--bg-menu': 'rgba(16, 26, 44, 0.72)',
    '--border': 'rgba(158, 196, 255, 0.22)',
    '--text': '#eef4ff',
    '--text-dim': '#a8bcda',
    '--text-faint': '#7f93b4',
    '--accent': '#5ac8fa',
    '--focus-ring': 'rgba(90, 200, 250, 0.65)',
    '--sheen': 'rgba(190, 220, 255, 0.10)',
    '--sheen-strong': 'rgba(190, 220, 255, 0.18)',
    '--sheen-soft': 'rgba(190, 220, 255, 0.07)',
    '--sheen-faint': 'rgba(190, 220, 255, 0.04)',
    '--sheen-ghost': 'rgba(190, 220, 255, 0.02)',
    '--scroll-thumb': 'rgba(158, 196, 255, 0.24)',
  },
};

export const BUILTIN_PALETTES: readonly ThemePalette[] = [midnight, ember, sepia, liquidGlass];

/** The folder under the beeCode home that user themes are read from. */
export const USER_THEME_DIR = 'themes';
