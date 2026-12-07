/**
 * Prompt images: what the service is willing to hand a vision model.
 *
 * The contract matters because the payload comes straight off the wire — a bad mime or a
 * payload that is not base64 at all would fail deep inside the LLM client instead of here.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PROMPT_IMAGE_MAX_CHARS,
  PROMPT_IMAGE_MAX_COUNT,
  isPromptImage,
  normalizePromptImages,
} from './promptImages';

test('images: a png payslip passes', () => {
  assert.equal(isPromptImage({ mime: 'image/png', data: 'iVBORw0KGgo=' }), true);
});

test('images: an unknown mime or empty payload does not', () => {
  assert.equal(isPromptImage({ mime: 'image/svg+xml', data: 'AAAA' }), false);
  assert.equal(isPromptImage({ mime: 'text/plain', data: 'AAAA' }), false);
  assert.equal(isPromptImage({ mime: 'image/png', data: '' }), false);
});

test('images: a data: url or a non-base64 payload is refused', () => {
  assert.equal(isPromptImage({ mime: 'image/png', data: 'data:image/png;base64,AAAA' }), false);
  assert.equal(isPromptImage({ mime: 'image/png', data: 'not base64!' }), false);
});

test('images: oversized payloads are refused, junk in a list is dropped', () => {
  const huge = 'A'.repeat(PROMPT_IMAGE_MAX_CHARS + 4);
  assert.equal(isPromptImage({ mime: 'image/png', data: huge }), false);
  const kept = normalizePromptImages([
    { mime: 'image/png', data: 'AAAA' },
    { mime: 'image/tiff', data: 'AAAA' },
    null,
    'nope',
    { mime: 'image/jpeg', data: 'BBBB' },
  ]);
  assert.deepEqual(kept, [
    { mime: 'image/png', data: 'AAAA' },
    { mime: 'image/jpeg', data: 'BBBB' },
  ]);
});

test('images: a wrapped payload is joined back up, and the count is capped', () => {
  const wrapped = normalizePromptImages([{ mime: 'image/png', data: 'AA\r\nBB' }]);
  assert.deepEqual(wrapped, [{ mime: 'image/png', data: 'AABB' }]);
  const many = Array.from({ length: PROMPT_IMAGE_MAX_COUNT + 3 }, () => ({ mime: 'image/png', data: 'AAAA' }));
  assert.equal(normalizePromptImages(many).length, PROMPT_IMAGE_MAX_COUNT);
  assert.deepEqual(normalizePromptImages(undefined), []);
});
