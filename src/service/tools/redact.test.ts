import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodePng, encodePng } from '../../shared/png';
import type { PngImage } from '../../shared/png';
import { parseRedaction, redactPng, stripDataUrl } from './redact';

/** A solid white RGBA image, base64 — the shape both capture paths hand over. */
function white(width: number, height: number): string {
  const data = Buffer.alloc(width * height * 4, 255);
  return encodePng({ width, height, channels: 4, data }).toString('base64');
}

function pixels(base64: string): { image: PngImage; at: (x: number, y: number) => number[] } {
  const image = decodePng(Buffer.from(stripDataUrl(base64), 'base64'));
  return {
    image,
    at: (x, y) => [...image.data.subarray((y * image.width + x) * image.channels, (y * image.width + x) * image.channels + image.channels)],
  };
}

test('no redact argument means no masking at all', () => {
  assert.deepEqual(parseRedaction({}), { ok: true });
  assert.deepEqual(parseRedaction({ redact: [] }), { ok: true });
});

test('rectangles are accepted as objects or as four-number shorthands', () => {
  const parsed = parseRedaction({
    redact: [{ x: 1, y: 2, width: 3, height: 4 }, [5, 6, 7, 8], { left: 9, top: 10, w: 11, h: 12 }],
  });
  assert.equal(parsed.ok, true);
  if (!parsed.ok || !parsed.spec) return;
  assert.deepEqual(parsed.spec.rects, [
    { x: 1, y: 2, width: 3, height: 4 },
    { x: 5, y: 6, width: 7, height: 8 },
    { x: 9, y: 10, width: 11, height: 12 },
  ]);
  assert.equal(parsed.spec.relative, false);
});

test('a malformed rectangle explains itself instead of failing later', () => {
  for (const redact of [
    'whole page',
    [{ x: 1, y: 2 }],
    [{ x: 1, y: 2, width: 0, height: 4 }],
    [{ x: 'left', y: 2, width: 3, height: 4 }],
  ]) {
    const parsed = parseRedaction({ redact });
    assert.equal(parsed.ok, false);
    if (!parsed.ok) assert.match(parsed.error, /redact\[0\]|must be a list/);
  }
});

test('relative rectangles outside 0..1 and unknown colours are refused', () => {
  const outside = parseRedaction({ redact: [{ x: 0.5, y: 0, width: 0.9, height: 1 }], redactRelative: true });
  assert.equal(outside.ok, false);
  if (!outside.ok) assert.match(outside.error, /fractions/);

  const colour = parseRedaction({ redact: [{ x: 0, y: 0, width: 1, height: 1 }], redactColor: 'chartreuse' });
  assert.equal(colour.ok, false);
  if (!colour.ok) assert.match(colour.error, /unknown colour/);
});

test('masking paints the rectangle and leaves the rest untouched', () => {
  const parsed = parseRedaction({ redact: [{ x: 2, y: 2, width: 3, height: 3 }] });
  assert.equal(parsed.ok, true);
  if (!parsed.ok || !parsed.spec) return;

  const redacted = redactPng(white(10, 10), parsed.spec);
  assert.equal(redacted.width, 10);
  assert.equal(redacted.height, 10);
  assert.equal(redacted.painted, 1);
  assert.equal(redacted.missed, 0);

  const { at } = pixels(redacted.base64);
  assert.deepEqual(at(2, 2), [0, 0, 0, 255], 'the masked pixel is opaque black');
  assert.deepEqual(at(4, 4), [0, 0, 0, 255]);
  assert.deepEqual(at(1, 1), [255, 255, 255, 255]);
  assert.deepEqual(at(5, 5), [255, 255, 255, 255]);
});

test('relative rectangles are resolved against the real image size', () => {
  const parsed = parseRedaction({ redact: [{ x: 0, y: 0, width: 0.5, height: 0.5 }], redactRelative: true });
  assert.equal(parsed.ok, true);
  if (!parsed.ok || !parsed.spec) return;
  const { at } = pixels(redactPng(white(10, 10), parsed.spec).base64);
  assert.deepEqual(at(4, 4), [0, 0, 0, 255]);
  assert.deepEqual(at(5, 5), [255, 255, 255, 255], 'the mask stops at half the image');
});

test('a rectangle that misses the image is reported, not silently ignored', () => {
  const parsed = parseRedaction({ redact: [{ x: 50, y: 50, width: 5, height: 5 }] });
  assert.equal(parsed.ok, true);
  if (!parsed.ok || !parsed.spec) return;
  const redacted = redactPng(white(10, 10), parsed.spec);
  assert.equal(redacted.painted, 0);
  assert.equal(redacted.missed, 1);
});

test('the mask colour is applied, and a data URL is accepted as input', () => {
  const parsed = parseRedaction({ redact: [{ x: 0, y: 0, width: 2, height: 2 }], redactColor: '#1e293b' });
  assert.equal(parsed.ok, true);
  if (!parsed.ok || !parsed.spec) return;
  const { at } = pixels(redactPng(`data:image/png;base64,${white(4, 4)}`, parsed.spec).base64);
  assert.deepEqual(at(0, 0), [30, 41, 59, 255]);
});

test('stripDataUrl leaves raw base64 alone', () => {
  assert.equal(stripDataUrl('AAAA'), 'AAAA');
  assert.equal(stripDataUrl('data:image/png;base64,AAAA'), 'AAAA');
});
