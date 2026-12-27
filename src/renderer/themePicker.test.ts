import assert from 'node:assert/strict';
import test from 'node:test';
import { BUILTIN_PALETTES } from '../shared/themes';
import { parseThemePalette, themeChoices, type ThemePalette } from '../shared/themePalette';
import { themeCards } from './themeCard';
import { panelPlacement } from './themePicker';

/**
 * The ◐ panel is two decisions and a lot of DOM: which cards it shows and where it hangs. The
 * decisions are tested here; the panel itself is covered by the smoke run, which opens it and
 * presses every card.
 */

const modes = ['system', 'light', 'dark'].map((choice) => ({
  choice,
  label: choice,
}));

const ocean: ThemePalette = parseThemePalette(
  { id: 'ocean', label: 'Ocean', kind: 'dark', tokens: { '--bg': '#001122', '--text': '#eef5ff' } },
  'user',
).palette as ThemePalette;

const options = [...modes, { choice: ocean.id, label: ocean.label }];

test('there is one card per scheme, in the order the panel lists them', () => {
  const cards = themeCards(options, [ocean], true);
  assert.deepEqual(
    cards.map((card) => card.choice),
    themeChoices([ocean]),
  );
  assert.deepEqual(
    cards.map((card) => card.label),
    ['system', 'light', 'dark', 'Ocean'],
  );
});

test('a palette card paints its own tokens over its own base', () => {
  const card = themeCards(options, [ocean], true).find((found) => found.choice === 'ocean');
  assert.equal(card?.kind, 'dark');
  assert.deepEqual(card?.tokens, { '--bg': '#001122', '--text': '#eef5ff' });
});

test('a bare mode carries no tokens — it is the base scheme itself', () => {
  const cards = themeCards(options, [ocean], true);
  const light = cards.find((card) => card.choice === 'light');
  const dark = cards.find((card) => card.choice === 'dark');
  assert.equal(light?.kind, 'light');
  assert.equal(dark?.kind, 'dark');
  assert.deepEqual(light?.tokens, {});
  assert.deepEqual(dark?.tokens, {});
});

test('"system" is the card the desktop would paint right now', () => {
  assert.equal(themeCards(options, [ocean], true)[0].kind, 'dark');
  assert.equal(themeCards(options, [ocean], false)[0].kind, 'light');
});

test('a value a palette may not write, or a name the app does not know, never reaches a card', () => {
  const hostile: ThemePalette = {
    ...ocean,
    tokens: {
      '--bg': 'url(https://example.test/x.png)',
      '--text': '#eef5ff',
      '--not-a-token': '#fff',
    } as ThemePalette['tokens'],
  };
  const card = themeCards(options, [hostile], true).find((found) => found.choice === 'ocean');
  assert.deepEqual(card?.tokens, { '--text': '#eef5ff' });
});

test('the built-in catalogue resolves a card for every shipped palette', () => {
  const all = themeCards(
    themeChoices(BUILTIN_PALETTES).map((choice) => ({ choice, label: choice, icon: '◐' })),
    BUILTIN_PALETTES,
    true,
  );
  assert.equal(all.length, 3 + BUILTIN_PALETTES.length);
  for (const card of all.slice(3)) assert.ok(Object.keys(card.tokens).length > 0, card.choice);
});

test('the panel hangs under the button, right-aligned with it', () => {
  const placed = panelPlacement(
    { left: 600, right: 632, top: 20, bottom: 52 },
    { width: 320, height: 400 },
    { width: 1200, height: 800 },
  );
  assert.deepEqual(placed, { left: 312, top: 58 });
});

test('a button at the right edge does not push the panel off screen', () => {
  const placed = panelPlacement(
    { left: 1180, right: 1196, top: 20, bottom: 52 },
    { width: 320, height: 400 },
    { width: 1200, height: 800 },
  );
  assert.equal(placed.left, 1200 - 320 - 8);
});

test('with no room below, the panel flips above the button', () => {
  const placed = panelPlacement(
    { left: 600, right: 632, top: 700, bottom: 732 },
    { width: 320, height: 400 },
    { width: 1200, height: 800 },
  );
  assert.equal(placed.top, 700 - 6 - 400);
});

test('a panel taller than the window still starts on screen', () => {
  const placed = panelPlacement(
    { left: 600, right: 632, top: 20, bottom: 52 },
    { width: 320, height: 2000 },
    { width: 1200, height: 800 },
  );
  assert.equal(placed.top, 8);
});
