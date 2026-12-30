/**
 * Runtime language handling for local transcription (docs/asr-tiering.md).
 *
 * The rules live in `src/shared/asrTiering.ts` and are pure. This is the state they are applied
 * to while the app runs: a rolling buffer of the audio that was just transcribed, and the streak
 * of low-confidence transcripts that makes a cached language doubtful.
 *
 * Detection is only ever allowed on at least 15 seconds of concatenated audio, because on a 4
 * second clip whisper confuses Malay with Indonesian, Turkish with Azerbaijani and sometimes
 * labels Malay as Danish. A chunked transcription therefore keeps a rolling buffer instead of
 * detecting per chunk.
 */
import {
  LANGUAGE_DETECT_SECONDS,
  decoderLanguage,
  shouldRedetectLanguage,
  type LanguageState,
} from '../../shared/asrTiering';

/** Bytes of 16 kHz mono s16le PCM per second — the only format whisper is fed. */
const BYTES_PER_SECOND = 16000 * 2;

/** How much audio is kept for the next detection run. */
export const BUFFER_SECONDS = 30;

/**
 * Mean token probability under which a transcript is treated as low-confidence — the signal
 * that the language the decoder was given may be the wrong one. whisper gives no per-run
 * confidence number of its own, so this is computed from the token probabilities in the JSON
 * output (`-ojf`). When they are missing the transcript is taken at face value: guessing would
 * re-detect in a loop.
 */
export const LOW_CONFIDENCE_PROBABILITY = 0.55;

/** What whisper's JSON output says about the run: the language it used, and how sure it was. */
export interface TranscriptInfo {
  /** `result.language` — the language the decoder actually used, or detected under `auto`. */
  language?: string;
  /** Mean probability of the emitted tokens, when the build reports them. */
  confidence?: number;
}

/** The decision the tracker hands back to the provider. */
export type LanguageVerdict =
  | { action: 'keep'; language?: string }
  | { action: 'detect'; clipSeconds: number };

/**
 * Read whisper's JSON output (`-ojf`). Tolerates a missing file, a truncated file and a build
 * that writes a different shape: every field is optional and the answer is "nothing known".
 */
export function readTranscriptInfo(json: string | undefined): TranscriptInfo | undefined {
  if (!json) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const root = parsed as { result?: { language?: unknown }; transcription?: unknown };

  const language =
    typeof root.result?.language === 'string' && root.result.language.trim()
      ? root.result.language.trim().toLowerCase()
      : undefined;

  const probabilities: number[] = [];
  if (Array.isArray(root.transcription)) {
    for (const segment of root.transcription) {
      const tokens = (segment as { tokens?: unknown })?.tokens;
      if (!Array.isArray(tokens)) continue;
      for (const token of tokens) {
        const p = (token as { p?: unknown })?.p;
        if (typeof p === 'number' && Number.isFinite(p)) probabilities.push(p);
      }
    }
  }
  const confidence = probabilities.length
    ? probabilities.reduce((sum, p) => sum + p, 0) / probabilities.length
    : undefined;

  if (!language && confidence === undefined) return undefined;
  return { language, confidence };
}

/** True when the transcript came out badly enough that the language may be wrong. */
export function isLowConfidence(confidence: number | undefined): boolean {
  return confidence !== undefined && confidence < LOW_CONFIDENCE_PROBABILITY;
}

/** The PCM payload of a 16 kHz mono 16-bit wav, or undefined for anything else. */
export function pcmOfWav(wav: Buffer): Buffer | undefined {
  if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    return undefined;
  }
  let offset = 12;
  let formatOk = false;
  while (offset + 8 <= wav.length) {
    const id = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ' && body + 16 <= wav.length) {
      const channels = wav.readUInt16LE(body + 2);
      const sampleRate = wav.readUInt32LE(body + 4);
      const bits = wav.readUInt16LE(body + 14);
      formatOk = channels === 1 && sampleRate === 16000 && bits === 16;
    }
    if (id === 'data') {
      if (!formatOk) return undefined;
      return wav.subarray(body, Math.min(body + size, wav.length));
    }
    offset = body + size + (size % 2);
  }
  return undefined;
}

/** Wrap PCM back into the wav whisper is handed. */
export function wavOfPcm(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(BYTES_PER_SECOND, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Seconds of audio a wav holds, or 0 when it is not a wav this app can read. */
export function wavSeconds(wav: Buffer): number {
  const pcm = pcmOfWav(wav);
  return pcm ? pcm.length / BYTES_PER_SECOND : 0;
}

/**
 * The language state across transcriptions: a rolling buffer of the last 30 seconds of audio
 * that was transcribed, and how many low-confidence transcripts in a row it has produced.
 * One per provider instance — it is session state, not something to persist.
 */
export class LanguageTracker {
  private pcm: Buffer = Buffer.alloc(0);
  private lowConfidenceStreak = 0;

  /** Seconds of audio the detector could be fed right now. */
  get seconds(): number {
    return this.pcm.length / BYTES_PER_SECOND;
  }

  /** How many low-confidence transcripts in a row have been seen. */
  get streak(): number {
    return this.lowConfidenceStreak;
  }

  /** Remember the audio that was just transcribed, keeping at most 30 seconds of it. */
  remember(wav: Buffer): void {
    const pcm = pcmOfWav(wav);
    if (!pcm?.length) return;
    const joined = this.pcm.length ? Buffer.concat([this.pcm, pcm]) : pcm;
    const keep = BUFFER_SECONDS * BYTES_PER_SECOND;
    this.pcm = joined.length > keep ? joined.subarray(joined.length - keep) : joined;
  }

  /** The buffer as a wav, or undefined while there is not enough audio to trust a detection. */
  wav(): Buffer | undefined {
    return this.seconds >= LANGUAGE_DETECT_SECONDS ? wavOfPcm(this.pcm) : undefined;
  }

  /**
   * Record one transcription and say what to do about the language: keep the one the decoder
   * was given, or spend a detection run on the buffered audio first.
   */
  observe(
    confidence: number | undefined,
    settings: { language?: string; detectedLanguage?: string },
  ): LanguageVerdict {
    this.lowConfidenceStreak = isLowConfidence(confidence) ? this.lowConfidenceStreak + 1 : 0;
    const state: LanguageState = {
      pinned: settings.language,
      cached: settings.detectedLanguage,
      clipSeconds: this.seconds,
      lowConfidenceStreak: this.lowConfidenceStreak,
    };
    if (shouldRedetectLanguage(state)) return { action: 'detect', clipSeconds: this.seconds };
    return {
      action: 'keep',
      language: decoderLanguage({ pinned: state.pinned, cached: state.cached }),
    };
  }

  /** Detection just ran: the doubt is resolved and the audio it was run on is spent. */
  detected(): void {
    this.lowConfidenceStreak = 0;
    this.pcm = Buffer.alloc(0);
  }
}
