import test from 'node:test';
import assert from 'node:assert/strict';
import { agentBootstrapSource } from './agentScript';

/**
 * The overlay's shadow root is closed, and `element.shadowRoot` is null for a closed root even
 * for the script that attached it. Reading the root back off the host element made every
 * `move()` return early, so the browser's AI cursor never drew anything at all — the element was
 * created and left parked off-screen. The root has to stay in the script's own scope.
 *
 * The live side is covered by `scripts/probes/probe-ai-cursor.mjs`; this pins the shape of the
 * script, which is what regressed.
 */
test('the AI cursor keeps its closed shadow root in scope instead of reading it off the element', () => {
  const source = agentBootstrapSource();

  assert.doesNotMatch(
    source,
    /host\s*\.\s*shadowRoot/,
    'reading element.shadowRoot off a closed root returns null and breaks every cursor move',
  );
  assert.match(source, /cursorRoot/, 'the attached root must be held in the script scope');
});

test('the AI cursor declares a glyph and an accent for every action kind', () => {
  const source = agentBootstrapSource();

  for (const kind of ['move', 'click', 'drag', 'type', 'scroll', 'key']) {
    assert.ok(source.includes(`data-k="${kind}"`), `no glyph markup for "${kind}"`);
  }
  for (const accent of ['#4c8dff', '#ff4d6d', '#a3e635', '#22d3a6', '#ffb020', '#a78bfa']) {
    assert.ok(source.includes(accent), `no accent ${accent} in the cursor palette`);
  }
});

/**
 * The cursor is painted before the input fires and nothing ever took it back down, so the last
 * action of a turn left the pointer, its label and the ring around the element it hit sitting on
 * the page until the user closed the tab. Every paint has to re-arm the deadline, and the host's
 * hide() has to go through the same exit or it leaves a timer behind that kills the next paint.
 */
test('the AI cursor takes itself down after a linger instead of staying on the page', () => {
  const source = agentBootstrapSource();

  const linger = /CURSOR_LINGER_MS\s*=\s*(\d+)/.exec(source);
  assert.ok(linger, 'no linger constant: the overlay would outlive the turn');
  assert.ok(Number(linger[1]) >= 1000, 'a linger under a second is a flicker, not a cursor');

  assert.match(
    source,
    /cursorLinger\s*=\s*setTimeout\(\s*clearOverlay\s*,\s*CURSOR_LINGER_MS\s*\)/,
    'the linger must schedule the same clear the host calls',
  );
  assert.equal(
    source.match(/postponeClear\(\);/g)?.length,
    2,
    'both paint paths (move and marker) must push the deadline out, or the ring outlives the pointer',
  );
  assert.match(source, /hide\(\)\s*\{\s*return clearOverlay\(\);/, 'hide() must run the shared exit');
});
