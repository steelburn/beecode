import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { decodePng, encodePng, fillRects, parseColor, PngError } from './png';
import type { PngImage } from './png';

function image(width: number, height: number, channels: 1 | 2 | 3 | 4): PngImage {
  const data = Buffer.alloc(width * height * channels);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 7) % 256;
  return { width, height, channels, data };
}

/** Build a PNG chunk. CRCs are not verified by the decoder, so they stay zero. */
function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body, Buffer.alloc(4)]);
}

test('a decoded image survives the round trip, in every channel count', () => {
  for (const channels of [1, 2, 3, 4] as const) {
    const source = image(5, 4, channels);
    const decoded = decodePng(encodePng(source));
    assert.equal(decoded.width, 5);
    assert.equal(decoded.height, 4);
    assert.equal(decoded.channels, channels);
    assert.deepEqual(decoded.data, source.data);
  }
});

test('the scanline filters are undone, not just filter 0', () => {
  // 2x3 RGBA: the middle row is stored with Sub, the last with Up, as encoders normally do.
  const rows = [
    [10, 20, 30, 255, 40, 50, 60, 255],
    [5, 5, 5, 255, 15, 25, 35, 255],
    [1, 2, 3, 4, 5, 6, 7, 8],
  ];
  const raw = Buffer.alloc(3 * 9);
  raw[0] = 0;
  Buffer.from(rows[0]!).copy(raw, 1);
  raw[9] = 1; // Sub: each byte minus the one a pixel to the left
  for (let i = 0; i < 8; i += 1) raw[10 + i] = (rows[1]![i]! - (i >= 4 ? rows[1]![i - 4]! : 0) + 256) % 256;
  raw[18] = 2; // Up: each byte minus the one above
  for (let i = 0; i < 8; i += 1) raw[19 + i] = (rows[2]![i]! - rows[1]![i]! + 256) % 256;

  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(3, 4);
  header[8] = 8;
  header[9] = 6; // RGBA
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);

  const decoded = decodePng(png);
  assert.deepEqual(decoded.data, Buffer.from(rows.flat()));
});

test('a palette image is expanded to RGB', () => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 3; // palette
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('PLTE', Buffer.from([255, 0, 0, 0, 255, 0])),
    chunk('IDAT', deflateSync(Buffer.from([0, 1, 0]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  const decoded = decodePng(png);
  assert.equal(decoded.channels, 3);
  assert.deepEqual([...decoded.data], [0, 255, 0, 255, 0, 0]);
});

test('formats it cannot edit are refused by name, never mangled', () => {
  assert.throws(() => decodePng(Buffer.from('not a png at all')), PngError);

  const sixteen = Buffer.alloc(13);
  sixteen.writeUInt32BE(1, 0);
  sixteen.writeUInt32BE(1, 4);
  sixteen[8] = 16;
  sixteen[9] = 6;
  assert.throws(() => decodePng(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', sixteen)])), /16-bit/);

  const interlaced = Buffer.alloc(13);
  interlaced.writeUInt32BE(1, 0);
  interlaced.writeUInt32BE(1, 4);
  interlaced[8] = 8;
  interlaced[9] = 6;
  interlaced[12] = 1;
  assert.throws(
    () => decodePng(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', interlaced)])),
    /interlaced/,
  );
});

test('rectangles are painted, clipped to the image and counted', () => {
  const img: PngImage = { width: 4, height: 4, channels: 4, data: Buffer.alloc(4 * 4 * 4, 255) };
  const painted = fillRects(img, [{ x: 1, y: 1, width: 2, height: 2 }, { x: 3, y: 3, width: 5, height: 5 }], [0, 0, 0]);
  assert.equal(painted, 2);
  const at = (x: number, y: number) => [...img.data.subarray((y * 4 + x) * 4, (y * 4 + x) * 4 + 4)];
  assert.deepEqual(at(0, 0), [255, 255, 255, 255]);
  assert.deepEqual(at(1, 1), [0, 0, 0, 255]);
  assert.deepEqual(at(3, 3), [0, 0, 0, 255], 'the overflowing rectangle still masks what is visible');
});

test('a rectangle with no area paints nothing and is not counted', () => {
  const img: PngImage = { width: 2, height: 2, channels: 4, data: Buffer.alloc(16, 255) };
  assert.equal(fillRects(img, [{ x: 0, y: 0, width: 0, height: 2 }], [0, 0, 0]), 0);
  assert.deepEqual([...img.data], [...Buffer.alloc(16, 255)]);
});

test('colours are parsed from hex and names, and garbage is rejected', () => {
  assert.deepEqual(parseColor(undefined), [0, 0, 0]);
  assert.deepEqual(parseColor('#fff'), [255, 255, 255]);
  assert.deepEqual(parseColor('#1e293b'), [30, 41, 59]);
  assert.deepEqual(parseColor('red'), [220, 38, 38]);
  assert.throws(() => parseColor('chartreuse-ish'), /unknown colour/);
});
