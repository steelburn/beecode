import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * The Media tab's rows are built by `mediaLibrary.ts` and laid out by `styles/38-media.css`.
 * The module is DOM-bound (nothing to unit test without a renderer), so what is pinned here
 * is the stylesheet contract that keeps the tab readable in a narrow panel: the list is a
 * query container and the row stacks below the breakpoint instead of squeezing its info
 * column — the player is a fixed 240px and the actions ~130px, so a three-column row cannot
 * survive the width a dragged-narrow media panel gives it.
 */
const CSS = readFileSync('src/renderer/styles/38-media.css', 'utf8').replace(/\r\n/g, '\n');

test('the media list is its own query container', () => {
  assert.match(CSS, /\.media-lib-list\s*\{[^}]*container:\s*media-lib\s*\/\s*inline-size/);
});

test('the player can never be wider than its row', () => {
  assert.match(CSS, /\.media-lib-player\s*\{\s*width:\s*240px;\s*max-width:\s*100%;\s*\}/);
});

test('media rows stack below the narrow-panel breakpoint', () => {
  const block = /@container\s+media-lib\s*\(max-width:\s*(\d+)px\)\s*\{([\s\S]*?)\n\}/.exec(CSS);
  assert.ok(block, 'no @container media-lib (max-width) block in 38-media.css');
  const px = Number(block[1]);
  // Player (240px) + one-line meta (~190px) + the two buttons (~130px) + gaps and padding.
  assert.ok(px >= 520 && px <= 680, `breakpoint ${px}px is outside the range the row needs`);
  const body = block[2];
  assert.match(body, /\.media-lib-row\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(body, /\.media-lib-player\s*\{[^}]*width:\s*100%/);
});
