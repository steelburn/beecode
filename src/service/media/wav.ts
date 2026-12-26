/**
 * WAV surgery for the local speech provider (docs/media-playback.md).
 *
 * Both local engines start speaking almost immediately: the first audible sample lands
 * 31-60 ms into a piper clip and 43-160 ms into a Kokoro one, so neither has headroom to
 * lose. An audio endpoint that was idle until the clip arrived costs 100-300 ms to open —
 * Windows powers a WASAPI sink down, Bluetooth re-acquires in about half a second — and
 * that cost is paid out of the first word. A lead of silence is what absorbs it.
 *
 * Only 16-bit PCM is handled, which is what both engines write; anything else is returned
 * untouched rather than spoiled.
 */

/**
 * The same clip with `ms` of silence written in front of its samples. The data chunk and
 * the RIFF size are corrected, so the result is still a valid WAV.
 */
export function prependSilence(wav: Uint8Array, ms: number): Uint8Array {
  if (!(ms > 0)) return wav;
  const bytes = Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength);
  if (bytes.length < 12 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
    return wav;
  }

  let format = 0;
  let channels = 0;
  let rate = 0;
  let bits = 0;
  let payloadAt = -1;
  let payloadSize = 0;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const id = bytes.toString('ascii', at, at + 4);
    const size = bytes.readUInt32LE(at + 4);
    if (id === 'fmt ' && at + 24 <= bytes.length) {
      format = bytes.readUInt16LE(at + 8);
      channels = bytes.readUInt16LE(at + 10);
      rate = bytes.readUInt32LE(at + 12);
      bits = bytes.readUInt16LE(at + 22);
    } else if (id === 'data') {
      payloadAt = at + 8;
      payloadSize = Math.min(size, bytes.length - payloadAt);
      break;
    }
    at += 8 + size + (size % 2);
  }
  if (format !== 1 || bits !== 16 || channels <= 0 || rate <= 0 || payloadAt < 0) return wav;

  const lead = Math.round((rate * ms) / 1000) * channels * 2;
  const out = Buffer.alloc(bytes.length + lead);
  bytes.copy(out, 0, 0, payloadAt);
  out.writeUInt32LE(payloadSize + lead, payloadAt - 4);
  // The silence is already zeros; the clip and anything after it move down by `lead`.
  bytes.copy(out, payloadAt + lead, payloadAt);
  out.writeUInt32LE(out.length - 8, 4);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}
