import assert from 'node:assert/strict';
import test from 'node:test';
import { entryNeedsBody } from './transcriptEntry';

test('an entry with nothing to say gets no body, so no empty row is painted', () => {
  assert.equal(entryNeedsBody({ text: '' }), false, 'a step that only called tools');
  assert.equal(entryNeedsBody({ text: '   \n\t ' }), false, 'whitespace is not a message');
  assert.equal(entryNeedsBody({ text: undefined as unknown as string }), false, 'a missing text');
});

test('an entry with text gets its body', () => {
  assert.equal(entryNeedsBody({ text: 'done' }), true);
  assert.equal(entryNeedsBody({ text: '  indented but real  ' }), true);
});
