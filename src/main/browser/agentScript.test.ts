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
