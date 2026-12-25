import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canEditImage,
  canImageToVideo,
  canVideoToVideo,
  readModelModalities,
} from './capabilities';

test('readModelModalities reads OpenRouter architecture modalities', () => {
  const m = readModelModalities({
    id: 'google/gemini-omni-1.2-flash',
    architecture: {
      input_modalities: ['text', 'image', 'video'],
      output_modalities: ['text', 'video'],
    },
  });
  assert.deepEqual(m, { input: ['text', 'image', 'video'], output: ['text', 'video'] });
  assert.equal(canVideoToVideo(m), true);
  assert.equal(canImageToVideo(m), true);
  assert.equal(canEditImage(m), false);
});

test('readModelModalities reads flat LiteLLM-style keys', () => {
  const m = readModelModalities({
    model_name: 'gpt-image',
    input_modalities: ['text', 'image'],
    output_modalities: ['image'],
  });
  assert.equal(canEditImage(m), true);
  assert.equal(canVideoToVideo(m), false);
});

test('readModelModalities prefers architecture and drops unknown names', () => {
  const m = readModelModalities({
    architecture: { input_modalities: ['Image', 'hologram'], output_modalities: ['image'] },
    input_modalities: ['text'],
  });
  assert.deepEqual(m, { input: ['image'], output: ['image'] });
});

test('readModelModalities reports an unlisted model as unknown, not text-only', () => {
  assert.equal(readModelModalities({ id: 'plain' }), undefined);
  assert.equal(readModelModalities(null), undefined);
  assert.equal(canEditImage(undefined), false);
});
