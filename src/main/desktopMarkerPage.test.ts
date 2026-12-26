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

/**
 * A click used to be drawn as a crosshair — a shape neither Windows nor a web page ever shows
 * you, so it read as "something is being aimed at" rather than "something is being clicked".
 * Every glyph is now a cursor you already recognise, carrying the accent of the action it
 * announces: the two arrows are the same pointer shape in two colours, and a click is one of
 * them.
 */
test('every glyph is a known cursor in its own accent, and a click is the arrow', () => {
  const ARROW = 'M2 1.5 L2 20 L6.6 15.6 L9.6 23.4 L12.6 22.2 L9.7 14.7 L16 14.2 Z';

  // The browser builds its markup from concatenated literals; joining them makes the two
  // sources comparable as the pages they end up as.
  const glyphsIn = (source: string): Map<string, string> => {
    const glyphs = new Map<string, string>();
    const flat = source.replace(/'\s*\+\s*'/g, '');
    for (const m of flat.matchAll(/<svg class="glyph" data-k="([a-z]+)"[^>]*>([\s\S]*?)<\/svg>/g)) {
      glyphs.set(m[1] ?? '', m[2] ?? '');
    }
    return glyphs;
  };
  const fillOf = (markup: string): string => /fill="(#[0-9a-f]{6})"/.exec(markup)?.[1] ?? '';

  for (const [name, source] of [
    ['desktop marker', MARKER_PAGE],
    ['browser cursor', agentBootstrapSource()],
  ] as const) {
    const glyphs = glyphsIn(source);
    assert.ok(!source.includes('M14 1v5M14 22v5'), `${name}: the crosshair is still drawn`);
    for (const kind of MARKER_KINDS) {
      const markup = glyphs.get(kind) ?? '';
      assert.ok(markup, `${name}: no markup for "${kind}"`);
      assert.ok(
        markup.includes(MARKER_ACCENTS[kind] ?? ''),
        `${name}: the "${kind}" glyph is not drawn in its own accent`,
      );
    }
    assert.ok(glyphs.get('move')?.includes(ARROW), `${name}: move is not the arrow pointer`);
    assert.ok(glyphs.get('click')?.includes(ARROW), `${name}: a click is not the arrow pointer`);
    // the same shape twice, so the colour has to be what tells the two arrows apart
    assert.equal(fillOf(glyphs.get('click') ?? ''), MARKER_ACCENTS.click);
    assert.notEqual(fillOf(glyphs.get('move') ?? ''), fillOf(glyphs.get('click') ?? ''));
  }
});

/**
 * A drag is the one gesture a cursor shape alone cannot say: press, travel, release. It draws the
 * default pointer again — with a dotted trail behind it — so it reads as "this pointer is being
 * moved while the button is held" rather than as another click in another colour.
 */
test('the drag glyph is the arrow pointer with a dotted trail behind it', () => {
  const ARROW = 'M2 1.5 L2 20 L6.6 15.6 L9.6 23.4 L12.6 22.2 L9.7 14.7 L16 14.2 Z';
  const flat = (source: string): string => source.replace(/'\s*\+\s*'/g, '');
  const accents = Object.values(MARKER_ACCENTS);
  assert.equal(new Set(accents).size, accents.length, 'two kinds share an accent');

  for (const [name, source] of [
    ['desktop marker', MARKER_PAGE],
    ['browser cursor', agentBootstrapSource()],
  ] as const) {
    const markup =
      /<svg class="glyph" data-k="drag"[^>]*>([\s\S]*?)<\/svg>/.exec(flat(source))?.[1] ?? '';
    assert.ok(markup.includes(ARROW), `${name}: a drag is not the arrow pointer`);
    assert.equal(/fill="(#[0-9a-f]{6})"/.exec(markup)?.[1], MARKER_ACCENTS.drag);
    assert.ok((markup.match(/<circle /g) ?? []).length >= 2, `${name}: no trail behind the arrow`);
  }

  // The trail is the only thing telling a drag from a click — the arrows are the same shape — so
  // the two accents must not meet.
  assert.notEqual(MARKER_ACCENTS.drag, MARKER_ACCENTS.click);
  assert.notEqual(MARKER_ACCENTS.drag, MARKER_ACCENTS.move);
});
