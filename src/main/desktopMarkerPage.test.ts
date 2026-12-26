import test from 'node:test';
import assert from 'node:assert/strict';
import { MARKER_ACCENTS, MARKER_KINDS, MARKER_PAGE } from './desktopMarkerPage';
import { agentBootstrapSource } from './browser/agentScript';

/**
 * The desktop marker used to change only its accent between kinds, so a click and a keystroke
 * were the same ring in two colours — nothing you could read at a glance. Each kind now has its
 * own glyph, shown by the root's `data-kind`, the same mechanism the browser cursor uses.
 */
test('the desktop marker carries a displayed glyph and an accent for every action kind', () => {
  for (const kind of MARKER_KINDS) {
    assert.ok(MARKER_PAGE.includes(`data-k="${kind}"`), `no glyph markup for "${kind}"`);
    assert.ok(
      MARKER_PAGE.includes(`#root[data-kind="${kind}"] .glyph[data-k="${kind}"]`),
      `the "${kind}" glyph is never shown`,
    );
    assert.match(MARKER_ACCENTS[kind] ?? '', /^#[0-9a-f]{6}$/, `no accent for "${kind}"`);
  }
});

/**
 * A shape has to mean one thing. If the browser cursor and the desktop marker drew different
 * glyphs for the same action, an I-beam on the desktop would teach the wrong lesson for the
 * browser.
 */
test('both overlays draw the same set of glyphs', () => {
  const kindsIn = (source: string): string[] =>
    [...new Set([...source.matchAll(/data-k="([a-z]+)"/g)].map((match) => match[1] ?? ''))].sort();

  assert.deepEqual(kindsIn(MARKER_PAGE), kindsIn(agentBootstrapSource()));
});

/**
 * The window opens with no kind set, and the service may send one this page has never heard of;
 * neither may leave the marker with no glyph at all.
 */
test('an unknown kind falls back to the click glyph', () => {
  assert.match(MARKER_PAGE, /<div id="root" data-kind="click">/, 'the page has no default glyph');
  assert.match(MARKER_PAGE, /var k = accents\[kind\] \? kind : 'click'/, 'no fallback for a new kind');
});
