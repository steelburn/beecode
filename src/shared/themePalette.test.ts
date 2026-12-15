import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { BUILTIN_PALETTES } from './themes';
import {
  THEME_TOKENS,
  isSafeThemeValue,
  isThemeId,
  isThemeToken,
  nextThemeChoice,
  paletteWindowBackground,
  parseThemeJson,
  parseThemePalette,
  resolveThemeChoice,
  themeChoices,
  type ThemePalette,
} from './themePalette';

const ocean = {
  id: 'ocean',
  label: 'Ocean',
  kind: 'dark' as const,
  tokens: { '--bg': '#001122', '--text': '#eef5ff' },
};

test('a well-formed theme parses and keeps its tokens', () => {
  const parsed = parseThemePalette(ocean, 'user');
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.palette?.id, 'ocean');
  assert.equal(parsed.palette?.source, 'user');
  assert.deepEqual(parsed.palette?.tokens, ocean.tokens);
});

test('the file name stands in when the theme does not name itself', () => {
  const parsed = parseThemeJson(JSON.stringify({ ...ocean, id: undefined }), 'user', 'ocean');
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.palette?.id, 'ocean');
});

test('an id may not shadow a mode, and must be kebab-case', () => {
  for (const id of ['system', 'light', 'dark', 'Ocean', 'ocean_blue', '', 42]) {
    assert.equal(isThemeId(id), false, String(id));
  }
  assert.equal(isThemeId('solarized-dark'), true);
});

test('unknown tokens and unsafe values are refused together', () => {
  const parsed = parseThemePalette(
    { ...ocean, tokens: { '--bg': '#000', '--z-modal': '999', '--text': 'red; } body { display: none' } },
    'user',
  );
  assert.deepEqual(parsed.errors, ['unknown token "--z-modal"', 'unsafe value for "--text"']);
  assert.equal(parsed.palette, undefined);
});

test('a palette has to say something, and say what it paints on', () => {
  assert.deepEqual(parseThemePalette({ ...ocean, tokens: {} }, 'user').errors, [
    'a palette must set at least one token',
  ]);
  const half = parseThemePalette({ ...ocean, kind: 'sepia', label: '  ' }, 'user');
  assert.equal(half.errors.length, 2);
  assert.equal(parseThemePalette('nope', 'user').errors.length, 1);
});

test('a value may not reach out of the stylesheet', () => {
  for (const value of [
    'red; background: blue',
    'url(https://example.com/x.png)',
    'expression(alert(1))',
    'a} b',
    'red !important',
    'x\n--bg: red',
    '',
    7,
  ]) {
    assert.equal(isSafeThemeValue(value), false, String(value));
  }
  for (const value of ['#0d1016', 'rgb(12, 16, 22)', 'var(--amber)', 'color-mix(in srgb, var(--accent) 20%, transparent)']) {
    assert.equal(isSafeThemeValue(value), true, value);
  }
});

test('the contract is exactly what the stylesheet defines', () => {
  const css = readFileSync('src/renderer/styles/01-tokens.css', 'utf8');
  for (const token of THEME_TOKENS) assert.ok(css.includes(`${token}:`), `${token} is not in 01-tokens.css`);
  assert.equal(isThemeToken('--z-modal'), false);
  assert.equal(isThemeToken('--radius'), false);
});

test('every shipped palette is valid, unique and inside the contract', () => {
  const ids = new Set<string>();
  for (const palette of BUILTIN_PALETTES) {
    assert.deepEqual(parseThemePalette(palette, 'builtin').errors, [], palette.id);
    assert.equal(ids.has(palette.id), false, `${palette.id} is listed twice`);
    ids.add(palette.id);
  }
});

test('a stored id no longer in the catalogue reads as the system', () => {
  const palettes: ThemePalette[] = [{ ...ocean, source: 'user' }];
  const named = resolveThemeChoice('ocean', palettes, false);
  assert.equal(named.kind, 'dark');
  assert.equal(named.palette?.id, 'ocean');

  const gone = resolveThemeChoice('deleted-theme', palettes, false);
  assert.equal(gone.palette, null);
  assert.equal(gone.kind, 'light');

  assert.equal(resolveThemeChoice('dark', palettes, false).kind, 'dark');
  assert.equal(resolveThemeChoice('system', palettes, true).kind, 'dark');
});

test('the toggle walks the modes, then the palettes, and wraps', () => {
  const palettes: ThemePalette[] = [{ ...ocean, source: 'user' }];
  assert.deepEqual(themeChoices(palettes), ['system', 'light', 'dark', 'ocean']);
  assert.equal(nextThemeChoice('system', palettes), 'light');
  assert.equal(nextThemeChoice('dark', palettes), 'ocean');
  assert.equal(nextThemeChoice('ocean', palettes), 'system');
});

test('the window background prefers the palette over the scheme under it', () => {
  const palette: ThemePalette = { ...ocean, source: 'user' };
  assert.equal(paletteWindowBackground(palette, '#ffffff'), '#001122');
  assert.equal(paletteWindowBackground({ ...palette, windowBackground: '#0a0a0a' }, '#ffffff'), '#0a0a0a');
  assert.equal(paletteWindowBackground({ ...palette, tokens: {} }, '#ffffff'), '#ffffff');
});

// --- the effects block ------------------------------------------------------------------

test('a palette may declare numeric effects, and they survive parsing', () => {
  const parsed = parseThemePalette(
    {
      label: 'Glass',
      kind: 'dark',
      tokens: { '--bg': '#0b1220' },
      effects: { blur: 22, saturate: 180 },
    },
    'user',
    'glass',
  );
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.palette?.effects, { blur: 22, saturate: 180 });
});

test('a palette without effects has none, not an empty block', () => {
  const parsed = parseThemePalette(
    { label: 'Plain', kind: 'dark', tokens: { '--bg': '#0b1220' } },
    'user',
    'plain',
  );
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.palette?.effects, undefined);
});

test('an effect that is not a number, or out of range, is refused', () => {
  for (const effects of [{ blur: '22px' }, { blur: 400 }, { saturate: 12 }, { saturate: -1 }, { blurr: 4 }, 'frozen']) {
    const parsed = parseThemePalette(
      { label: 'Glass', kind: 'dark', tokens: { '--bg': '#0b1220' }, effects },
      'user',
      'glass',
    );
    assert.equal(parsed.palette, undefined, JSON.stringify(effects));
    assert.ok(parsed.errors.length > 0, JSON.stringify(effects));
  }
});

test('every shipped palette passes the same validator a user file goes through', () => {
  for (const palette of BUILTIN_PALETTES) {
    const parsed = parseThemePalette(palette, 'builtin');
    assert.deepEqual(parsed.errors, [], palette.id);
    assert.deepEqual(parsed.palette?.tokens, palette.tokens, palette.id);
    assert.deepEqual(parsed.palette?.effects, palette.effects, palette.id);
  }
});

test('the glass palettes are the ones that ask for the frost', () => {
  const glassy = BUILTIN_PALETTES.filter((palette) => (palette.effects?.blur ?? 0) > 0).map((palette) => palette.id);
  assert.deepEqual(glassy, ['liquid-glass', 'frost'], 'only the two glass palettes blur');
  const glass = BUILTIN_PALETTES.find((palette) => palette.id === 'liquid-glass');
  assert.ok(glass, 'liquid-glass is shipped');
  assert.equal(glass.kind, 'dark');
  assert.ok((glass.effects?.blur ?? 0) > 0, 'it declares a blur');
  assert.ok(glass.windowBackground, 'an opaque window background, so the first frame is not a flash');
  const frost = BUILTIN_PALETTES.find((palette) => palette.id === 'frost');
  assert.equal(frost?.kind, 'light', 'frost is the light half of the pair');
});
