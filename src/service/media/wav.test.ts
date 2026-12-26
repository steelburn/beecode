import assert from 'node:assert/strict';
import test from 'node:test';
import { prependSilence } from './wav';

/** A real 16-bit PCM WAV: `frames` of a ramp, `channels` wide, at `rate`. */
function wavBytes(rate: number, frames: number, channels = 1, bits = 16): Uint8Array {
  const bytesPerFrame = (bits / 8) * channels;
  const data = Buffer.alloc(frames * bytesPerFrame);
  for (let i = 0; i < frames * channels; i++) data.writeInt16LE((i % 2000) + 1, i * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVE', 8, 'ascii');
  head.write('fmt ', 12, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(channels, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * bytesPerFrame, 28);
  head.writeUInt16LE(bytesPerFrame, 32);
  head.writeUInt16LE(bits, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(data.length, 40);
  return new Uint8Array(Buffer.concat([head, data]));
}

/** The `data` chunk's payload of a WAV `prependSilence` just rewrote. */
function payload(wav: Uint8Array): Buffer {
  const bytes = Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength);
  return bytes.subarray(44);
}

test('wav: a 250 ms lead is one silent frame per sample, and the clip survives it', () => {
  const clip = wavBytes(24000, 1000);
  const padded = prependSilence(clip, 250);

  const body = payload(padded);
  const lead = Math.round((24000 * 250) / 1000) * 2;
  assert.equal(padded.length, clip.length + lead, '250 ms at 24 kHz is 6000 frames of 16-bit mono');
  assert.equal(body.length, 2000 + lead);
  assert.ok(body.subarray(0, lead).every((b) => b === 0), 'the head is digital silence, not noise');
  assert.deepEqual(body.subarray(lead), payload(clip), 'not one sample of the clip moved');
  assert.equal(Buffer.from(padded).readUInt32LE(40), body.length, 'the data chunk says how much it holds');
  assert.equal(Buffer.from(padded).readUInt32LE(4), padded.length - 8, 'and the RIFF size agrees');
  assert.equal(body.readInt16LE(lead), 1, 'the clip still opens on its own first sample');
});

test('wav: the lead counts in frames, so a stereo clip cannot slide out of step', () => {
  const clip = wavBytes(22050, 500, 2);
  const padded = prependSilence(clip, 250);

  const body = payload(padded);
  // 22050 * 0.25 = 5512.5 frames, rounded — four bytes a frame, both channels silent.
  const lead = Math.round((22050 * 250) / 1000) * 4;
  assert.equal(padded.length, clip.length + lead);
  assert.deepEqual(body.subarray(lead), payload(clip));
});

test('wav: anything that is not 16-bit PCM comes back exactly as it went in', () => {
  const notWav = new Uint8Array(Buffer.from('RIFF....WAVE'));
  assert.equal(prependSilence(notWav, 250), notWav, 'no header, no pad');

  const wide = wavBytes(24000, 100, 1, 24);
  assert.deepEqual([...prependSilence(wide, 250)], [...wide], 'a 24-bit clip is left alone rather than spoiled');
});

test('wav: no lead asked for is no change at all', () => {
  const clip = wavBytes(24000, 100);
  assert.deepEqual([...prependSilence(clip, 0)], [...clip]);
  assert.deepEqual([...prependSilence(clip, -250)], [...clip]);
});
