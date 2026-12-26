import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { pinTailWanted, tailPillState } from './tailPill';

/** Both elements are looked up by id at boot, so the markup and the renderer have to agree. */
const HTML = readFileSync('src/renderer/index.html', 'utf8');
const MAIN = readFileSync('src/renderer/main.ts', 'utf8');

test('a column locked to the latest entry shows no pill, seen or unseen', () => {
  assert.equal(tailPillState({ following: true, unseen: false }), null);
  // Unseen output while the lock is on is scrolled into view, so the pill would be a lie.
  assert.equal(tailPillState({ following: true, unseen: true }), null);
});

test('scrolling up offers the jump even when nothing has arrived', () => {
  assert.deepEqual(tailPillState({ following: false, unseen: false }), { label: 'jump' });
});

test('output that arrives while the reader is up in the history turns the pill into the announcement', () => {
  assert.deepEqual(tailPillState({ following: false, unseen: true }), { label: 'new' });
});

test('content that grows under a locked column pulls the view down to it', () => {
  // The case the lock is for: an answer streaming into a bubble, the reader's own message, a
  // picture decoding late — the transcript grew below a view that was still at its old tail.
  assert.equal(pinTailWanted({ following: true, atTail: false, movedUp: false }), true);
});

test('a column already at the tail, or no longer following, is left alone', () => {
  assert.equal(pinTailWanted({ following: true, atTail: true, movedUp: false }), false);
  assert.equal(pinTailWanted({ following: false, atTail: false, movedUp: false }), false);
});

test('the reader scrolling up wins over content that lands in the same frame', () => {
  // The scroll event that turns the lock off is dispatched after the growth is observed, so
  // the position itself has to be read as the reader's answer, not as stale state.
  assert.equal(pinTailWanted({ following: true, atTail: false, movedUp: true }), false);
});

test('the pill caption the renderer paints sits inside the pill in the markup', () => {
  assert.ok(MAIN.includes("getElementById('tail-pill')"), 'main.ts looks up #tail-pill');
  assert.ok(MAIN.includes("getElementById('tail-pill-label')"), 'main.ts looks up #tail-pill-label');

  const at = HTML.indexOf('id="tail-pill"');
  assert.notEqual(at, -1, 'index.html carries #tail-pill');
  const button = HTML.slice(at, HTML.indexOf('</button>', at));
  assert.ok(button.includes('id="tail-pill-label"'), '#tail-pill-label sits inside #tail-pill');
  // The caption is the button's only span, which is what the lookup falls back to when the id
  // is missing — a second span would make that fallback paint the wrong element.
  assert.equal(button.match(/<span/g)?.length, 1, 'the pill carries exactly one caption span');
});
