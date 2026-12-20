import assert from 'node:assert/strict';
import test from 'node:test';
import { MEDIA_TYPES, contentRange, parseRange } from './mediaRange';

test('MEDIA_TYPES covers the audio and video containers a player asks for', () => {
  assert.equal(MEDIA_TYPES['.mp3'], 'audio/mpeg');
  assert.equal(MEDIA_TYPES['.wav'], 'audio/wav');
  assert.equal(MEDIA_TYPES['.ogg'], 'audio/ogg');
  assert.equal(MEDIA_TYPES['.mp4'], 'video/mp4');
  assert.equal(MEDIA_TYPES['.webm'], 'video/webm');
  assert.equal(MEDIA_TYPES['.txt'], undefined);
});

test('no Range header means the whole file', () => {
  assert.equal(parseRange(null, 1000), undefined);
  assert.equal(parseRange('', 1000), undefined);
  // Another unit is not a byte range: the client gets the whole file, not a 416.
  assert.equal(parseRange('items=0-5', 1000), undefined);
});

test('an open-ended range runs to the last byte', () => {
  assert.deepEqual(parseRange('bytes=0-', 1000), { start: 0, end: 999 });
  assert.deepEqual(parseRange('bytes=990-', 1000), { start: 990, end: 999 });
});

test('a closed range is served as asked', () => {
  assert.deepEqual(parseRange('bytes=10-19', 1000), { start: 10, end: 19 });
  assert.deepEqual(parseRange('bytes=0-0', 1000), { start: 0, end: 0 });
});

test('a suffix range counts back from the end', () => {
  assert.deepEqual(parseRange('bytes=-10', 1000), { start: 990, end: 999 });
  // More bytes asked for than the file has: the whole file, not an error.
  assert.deepEqual(parseRange('bytes=-5000', 1000), { start: 0, end: 999 });
});

test('an end past the file is clamped to the last byte', () => {
  assert.deepEqual(parseRange('bytes=900-2000', 1000), { start: 900, end: 999 });
});

test('a range that starts at or past the end is invalid', () => {
  assert.equal(parseRange('bytes=1000-', 1000), 'invalid');
  assert.equal(parseRange('bytes=1000-1100', 1000), 'invalid');
  assert.equal(parseRange('bytes=2000-1000', 1000), 'invalid');
});

test('a spec with no bytes in it is invalid, an unusable header is ignored', () => {
  assert.equal(parseRange('bytes=abc', 1000), 'invalid');
  assert.equal(parseRange('bytes=-', 1000), 'invalid');
  // Nothing after the `=`: there is no range to honour, so the whole file is sent (200).
  assert.equal(parseRange('bytes=', 1000), undefined);
  // A multi-range request is not sliced here either; the player falls back to one request.
  assert.equal(parseRange('bytes=0-10,20-30', 1000), undefined);
});

test('contentRange names the slice and the full length', () => {
  assert.equal(contentRange({ start: 10, end: 19 }, 1000), 'bytes 10-19/1000');
});
