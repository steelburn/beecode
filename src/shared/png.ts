/**
 * The little PNG support beeCode needs to *edit* a screenshot.
 *
 * A redaction has to happen on pixels, and the repo ships no image library: every capture
 * that exists here is a PNG (GDI+ for windows, `NativeImage.toPNG` for the dock), so the
 * cheapest honest thing is to decode that PNG, paint over it and encode it again. `node:zlib`
 * is the only dependency — no native module, no WASM, nothing to fetch.
 *
 * Scope is deliberately narrow: **8-bit, non-interlaced** PNGs, which is what both capture
 * paths produce and what nearly every screenshot tool writes. A 16-bit or interlaced file is
 * refused with a message naming the format, because silently mangling someone's evidence is
 * worse than declining it.
 */
import { deflateSync, inflateSync } from 'node:zlib';

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export class PngError extends Error {}

/** A decoded image: one byte per sample, `channels` per pixel, row-major, no padding. */
export interface PngImage {
  width: number;
  height: number;
  /** 1 = grey, 2 = grey+alpha, 3 = RGB, 4 = RGBA. */
  channels: 1 | 2 | 3 | 4;
  data: Buffer;
}

/** An axis-aligned box of pixels, already resolved against the image. */
export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

type Rgb = [number, number, number];

const COLOR_TYPES: Record<number, 1 | 2 | 3 | 4> = { 0: 1, 2: 3, 4: 2, 6: 4 };

let crcTable: Uint32Array | undefined;

function crc32(bytes: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

export function decodePng(bytes: Buffer): PngImage {
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(SIGNATURE)) {
    throw new PngError('not a PNG (bad signature)');
  }
  let at = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = -1;
  let interlace = 0;
  let palette: Buffer | undefined;
  const parts: Buffer[] = [];

  while (at + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString('latin1', at + 4, at + 8);
    const body = bytes.subarray(at + 8, at + 8 + length);
    at += 12 + length;
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      bitDepth = body[8] ?? 8;
      colorType = body[9] ?? -1;
      interlace = body[12] ?? 0;
    } else if (type === 'PLTE') {
      palette = body;
    } else if (type === 'IDAT') {
      parts.push(body);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (!width || !height) throw new PngError('the PNG has no usable header (IHDR missing or empty)');
  if (bitDepth !== 8) throw new PngError(`only 8-bit PNGs can be edited (this one is ${bitDepth}-bit)`);
  if (interlace !== 0) throw new PngError('interlaced PNGs cannot be edited');
  if (colorType === 3 && !palette) throw new PngError('the PNG is palette-based but carries no palette');
  const channels = COLOR_TYPES[colorType] ?? (colorType === 3 ? 3 : undefined);
  if (!channels) throw new PngError(`unsupported PNG colour type ${colorType}`);
  if (!parts.length) throw new PngError('the PNG carries no pixel data');

  const sourceChannels = colorType === 3 ? 1 : channels;
  const bpp = sourceChannels;
  const stride = width * sourceChannels;
  const raw = inflateSync(Buffer.concat(parts));
  if (raw.length < (stride + 1) * height) {
    throw new PngError('the PNG pixel data is shorter than its header claims');
  }

  // Undo the per-scanline filters (PNG spec §9). Each row depends on the one above it, so
  // this cannot be parallelised, but a screenshot is small enough that it does not matter.
  const plain = Buffer.alloc(stride * height);
  let prev = Buffer.alloc(stride);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos] ?? 0;
    pos += 1;
    const line = raw.subarray(pos, pos + stride);
    pos += stride;
    const row = plain.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i += 1) {
      const x = line[i] ?? 0;
      const a = i >= bpp ? (row[i - bpp] ?? 0) : 0;
      const b = prev[i] ?? 0;
      const c = i >= bpp ? (prev[i - bpp] ?? 0) : 0;
      const value =
        filter === 0
          ? x
          : filter === 1
            ? x + a
            : filter === 2
              ? x + b
              : filter === 3
                ? x + ((a + b) >> 1)
                : filter === 4
                  ? x + paeth(a, b, c)
                  : -1;
      if (value < 0) throw new PngError(`unknown scanline filter ${filter}`);
      row[i] = value & 0xff;
    }
    prev = row;
  }

  if (colorType !== 3) return { width, height, channels, data: plain };

  // Palette images are expanded to RGB: the palette lives outside the pixels, so editing a
  // palette index would repaint every pixel that shares it.
  const rgb = Buffer.alloc(width * height * 3);
  for (let p = 0; p < width * height; p += 1) {
    const entry = (plain[p] ?? 0) * 3;
    rgb[p * 3] = palette?.[entry] ?? 0;
    rgb[p * 3 + 1] = palette?.[entry + 1] ?? 0;
    rgb[p * 3 + 2] = palette?.[entry + 2] ?? 0;
  }
  return { width, height, channels: 3, data: rgb };
}

function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}

export function encodePng(image: PngImage): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(image.width, 0);
  header.writeUInt32BE(image.height, 4);
  header[8] = 8; // bit depth
  header[9] = image.channels === 1 ? 0 : image.channels === 2 ? 4 : image.channels === 3 ? 2 : 6;
  const stride = image.width * image.channels;
  // Filter type 0 (None): the redacted image is mostly flat, so deflate already does well and
  // a predictor would only add code that can be wrong.
  const raw = Buffer.alloc((stride + 1) * image.height);
  for (let y = 0; y < image.height; y += 1) {
    raw[y * (stride + 1)] = 0;
    image.data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const NAMED: Record<string, Rgb> = {
  black: [0, 0, 0],
  white: [255, 255, 255],
  grey: [128, 128, 128],
  gray: [128, 128, 128],
  red: [220, 38, 38],
};

/** `#000`, `#1e293b`, `black`, `grey` — anything else throws so the caller can report it. */
export function parseColor(text: string | undefined): Rgb {
  const value = (text ?? '').trim().toLowerCase();
  if (!value) return NAMED.black!;
  if (NAMED[value]) return NAMED[value]!;
  const hex = value.startsWith('#') ? value.slice(1) : value;
  if (/^[0-9a-f]{3}$/.test(hex)) {
    return [parseInt(hex[0]! + hex[0]!, 16), parseInt(hex[1]! + hex[1]!, 16), parseInt(hex[2]! + hex[2]!, 16)];
  }
  if (/^[0-9a-f]{6}$/.test(hex)) {
    return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
  }
  throw new PngError(`unknown colour "${text}" — use #rgb, #rrggbb or black/white/grey/red`);
}

/**
 * Paint the boxes solid, in place. Boxes are clipped to the image, so a rectangle that is
 * partly outside it still masks the part that is visible — a mask is never silently dropped.
 * Alpha, when the image has it, is forced opaque: a translucent mask would leak what is under it.
 */
export function fillRects(image: PngImage, rects: PixelRect[], color: Rgb): number {
  let painted = 0;
  for (const rect of rects) {
    const left = Math.max(0, Math.min(image.width, Math.round(rect.x)));
    const top = Math.max(0, Math.min(image.height, Math.round(rect.y)));
    const right = Math.max(left, Math.min(image.width, Math.round(rect.x + rect.width)));
    const bottom = Math.max(top, Math.min(image.height, Math.round(rect.y + rect.height)));
    if (right === left || bottom === top) continue;
    painted += 1;
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        const at = (y * image.width + x) * image.channels;
        if (image.channels <= 2) {
          image.data[at] = Math.round((color[0] * 299 + color[1] * 587 + color[2] * 114) / 1000);
          if (image.channels === 2) image.data[at + 1] = 255;
        } else {
          image.data[at] = color[0];
          image.data[at + 1] = color[1];
          image.data[at + 2] = color[2];
          if (image.channels === 4) image.data[at + 3] = 255;
        }
      }
    }
  }
  return painted;
}
