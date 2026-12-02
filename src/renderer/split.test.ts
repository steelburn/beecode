import assert from 'node:assert/strict';
import test from 'node:test';
import { CHAT_FLOOR, STAGE_MIN, clampStageWidth, splitVisible } from './split';

test('clampStageWidth keeps the stage inside its own minimum and the chat floor', () => {
  // 1200px of room: the stage may take 1200 - 360 = 840 at most.
  assert.equal(clampStageWidth(520, 1200), 520);
  assert.equal(clampStageWidth(10, 1200), STAGE_MIN);
  assert.equal(clampStageWidth(2000, 1200), 1200 - CHAT_FLOOR);
});

test('clampStageWidth falls back to the stage minimum before the body is laid out', () => {
  // No width to measure yet: a min-width stage beats a negative maximum.
  assert.equal(clampStageWidth(520, 0), STAGE_MIN);
  assert.equal(clampStageWidth(STAGE_MIN + CHAT_FLOOR, 0), STAGE_MIN);
});

test('clampStageWidth never grows the stage past the room when the window is tiny', () => {
  // Narrower than stage + chat: the minimum wins, the chat gives way in CSS.
  assert.equal(clampStageWidth(520, STAGE_MIN), STAGE_MIN);
  assert.equal(clampStageWidth(520, CHAT_FLOOR), STAGE_MIN);
});

test('splitVisible only splits while a document or the browser is on screen', () => {
  assert.equal(splitVisible(true, 'doc'), true);
  assert.equal(splitVisible(true, 'browser'), true);
  // The chat alone has no second column to put beside it.
  assert.equal(splitVisible(true, 'chat'), false);
  assert.equal(splitVisible(false, 'doc'), false);
  assert.equal(splitVisible(false, 'chat'), false);
  // A docked browser is stage content, so the chat splits beside it.
  assert.equal(splitVisible(true, 'chat', true), true);
  assert.equal(splitVisible(false, 'chat', true), false);
});
