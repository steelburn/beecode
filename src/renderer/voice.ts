import { VOICE_MAX_CLIP_SECONDS } from '../shared/protocol';
import type { MediaVoicePack, MediaVoiceState, RpcMethod, RpcRequests } from '../shared/protocol';

/**
 * Voice mode (docs/voice-mode.md): talk to the agent, and hear it answer.
 *
 * Two halves, both riding the media pipeline through the service:
 *
 *   listen — the microphone captures a clip, `media.transcribe` turns it into text
 *   speak  — `media.speak` turns an assistant reply into audio the renderer plays
 *
 * This module owns the microphone and the audio element, so main.ts only presses the
 * buttons and hands over the finished reply. What can be decided without a device — the
 * speakable text and the stored preference — is a plain exported function, which is what
 * voice.test.ts covers.
 */

/** Where the "speak replies" switch lives, next to the other display preferences. */
export const VOICE_SPEAK_KEY = 'beecode.voice.speak';

/** How loud a reply may get before it is cut, roughly half a minute of speech. */
export const SPEECH_MAX_CHARS = 1400;

/** Where the conversation-mode switch lives, next to the other voice preferences. */
export const VOICE_CONVERSE_KEY = 'beecode.voice.converse';

/**
 * Where the microphone's noise-cancellation switch lives. Absent means on, so a profile that
 * never touched it keeps the browser's voice processing; '0' is the user switching it off.
 */
export const VOICE_NOISE_KEY = 'beecode.voice.noise';

/** Where the microphone sensitivity lives: one of `MIC_SENSITIVITIES`. */
export const VOICE_SENSITIVITY_KEY = 'beecode.voice.sensitivity';

/**
 * How loud a frame has to be to count as speech in conversation mode, in three steps: an open
 * office wants `low`, a quiet room with a soft-spoken user wants `high`.
 */
export type MicSensitivity = 'low' | 'normal' | 'high';

/** The sensitivities in the order the picker offers them, hardest to trigger first. */
export const MIC_SENSITIVITIES: readonly MicSensitivity[] = ['low', 'normal', 'high'];

/**
 * What each sensitivity multiplies `VAD_SPEECH_RMS` by. `normal` is exactly 1, so a profile
 * that never touched the setting hears speech at the level it always did.
 */
export const MIC_SENSITIVITY_FACTOR: Readonly<Record<MicSensitivity, number>> = {
  low: 2,
  normal: 1,
  high: 0.5,
};

/**
 * Where the chosen reply voice lives. A listening preference of this window, kept beside the
 * other voice switches rather than in config.json: the choice rides along with each
 * media.speak call instead of rewriting the voice the media tools also speak with.
 */
export const VOICE_NAME_KEY = 'beecode.voice.name';

/**
 * The voices an OpenAI-compatible speech endpoint answers to, offered by the composer picker.
 * A provider with other names still works: a name configured in Settings is listed as well,
 * and the field there takes any name at all.
 */
export const VOICE_CHOICES: readonly string[] = [
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'fable',
  'nova',
  'onyx',
  'sage',
  'shimmer',
  'verse',
];

/**
 * What a "Hear" button says: one sentence, long enough to carry the timbre of a voice and
 * short enough that comparing two of them is not a wait.
 */
export const VOICE_SAMPLE = 'Hello — this is how I sound when beeCode reads a reply.';

/**
 * Conversation mode is listened to on the spot, not read: a spoken answer is cut after a
 * couple of sentences, and whatever the agent said past that stays on screen for whoever
 * wants the detail. Well under SPEECH_MAX_CHARS, so its own cut never reaches the ceiling.
 */
export const CONVERSE_SPEECH_MAX_CHARS = 260;

/**
 * What a spoken prompt carries along, so the answer suits being heard. Without it the agent
 * answers a spoken question the way it answers a typed one — five paragraphs nobody wants
 * read out loud.
 */
export const CONVERSE_PROMPT_SUFFIX =
  '\n\n(Conversation mode — I am speaking this, so answer in at most two short sentences. ' +
  'If the task will take more than a step or two, say one short sentence first so I know you ' +
  'are on it, then give the short answer once you are done.)';

/** How much quiet ends an utterance in conversation mode. */
export const VAD_SILENCE_MS = 1100;
/** The clip level (0–1 RMS) that counts as speech; the detector lifts it over room noise. */
export const VAD_SPEECH_RMS = 0.02;
/** A blip shorter than this is a chair creaking, not a sentence. */
export const VAD_MIN_SPEECH_MS = 250;
/** How often the microphone is sampled while conversation mode listens. */
export const VAD_FRAME_MS = 60;

/** What the microphone and the speaker are doing right now. */
export type VoicePhase = 'idle' | 'listening' | 'transcribing' | 'speaking';

/** `window.beeCode.invoke`, injected so a test can stub the service. */
export type VoiceInvoke = <M extends RpcMethod>(
  method: M,
  params: RpcRequests[M]['params'],
) => Promise<RpcRequests[M]['result']>;

/* ------------------------------------------------------------------ preference */

function storage(): Storage | undefined {
  return (globalThis as { localStorage?: Storage }).localStorage;
}

/** Whether a finished reply should be spoken. Off unless the user turned it on. */
export function readSpeakReplies(): boolean {
  return storage()?.getItem(VOICE_SPEAK_KEY) === '1';
}

/** Is conversation mode on? It only ever runs on top of speak-replies. */
export function readConverseMode(): boolean {
  return storage()?.getItem(VOICE_CONVERSE_KEY) === '1';
}

/** Remember the conversation-mode switch across restarts. */
export function writeConverseMode(on: boolean): void {
  if (on) storage()?.setItem(VOICE_CONVERSE_KEY, '1');
  else storage()?.removeItem(VOICE_CONVERSE_KEY);
}

/**
 * Whether the microphone runs through the browser's voice processing: noise suppression, echo
 * cancellation — the reply is played while the microphone is open — and automatic gain. On
 * unless it was switched off, which is what a headset with its own filtering asks for.
 */
export function readNoiseCancellation(): boolean {
  return storage()?.getItem(VOICE_NOISE_KEY) !== '0';
}

/** Remember the noise-cancellation switch across restarts. */
export function writeNoiseCancellation(on: boolean): void {
  if (on) storage()?.removeItem(VOICE_NOISE_KEY);
  else storage()?.setItem(VOICE_NOISE_KEY, '0');
}

/** How sensitive conversation mode is to a quiet voice: `normal` unless another is stored. */
export function readMicSensitivity(): MicSensitivity {
  const stored = storage()?.getItem(VOICE_SENSITIVITY_KEY)?.trim();
  return MIC_SENSITIVITIES.includes(stored as MicSensitivity)
    ? (stored as MicSensitivity)
    : 'normal';
}

/** Remember the microphone sensitivity across restarts; the default is simply forgotten. */
export function writeMicSensitivity(level: MicSensitivity): void {
  if (level === 'normal') storage()?.removeItem(VOICE_SENSITIVITY_KEY);
  else storage()?.setItem(VOICE_SENSITIVITY_KEY, level);
}

/**
 * The microphone constraints for one recording: the browser's voice processing on, or all of
 * it off for a microphone the user would rather hear raw.
 */
export function audioConstraints(noiseCancellation: boolean): MediaTrackConstraints {
  return {
    noiseSuppression: noiseCancellation,
    echoCancellation: noiseCancellation,
    autoGainControl: noiseCancellation,
  };
}

/** How long Settings → Voice records before it plays the clip back. */
export const MIC_TEST_SECONDS = 4;

/**
 * How long a capture runs: `seconds`, or less when `signal` aborts — the Stop button ends a test
 * early and the audio picked up so far is still the thing the user wants to hear.
 */
function captureWindow(seconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, seconds * 1000);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

/**
 * Record a short clip with exactly the settings a real recording would use — the same
 * `audioConstraints` off the noise-cancellation switch as it stands right now — and hand the clip
 * back, so Settings → Voice can play the user what the app actually hears. The stream is stopped
 * whatever happens: a microphone test must never leave the capture open behind it.
 */
export async function recordMicTest(
  seconds: number = MIC_TEST_SECONDS,
  signal?: AbortSignal,
): Promise<Blob> {
  const devices = (navigator as Navigator).mediaDevices;
  if (!devices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    throw new Error('This window cannot reach a microphone.');
  }
  const stream = await devices.getUserMedia({ audio: audioConstraints(readNoiseCancellation()) });
  try {
    const mime = RECORDING_MIMES.find((type) => MediaRecorder.isTypeSupported(type));
    const recorder = mime
      ? new MediaRecorder(stream, { mimeType: mime })
      : new MediaRecorder(stream);
    const chunks: Blob[] = [];
    recorder.addEventListener('dataavailable', (event) => {
      if (event.data.size) chunks.push(event.data);
    });
    const stopped = new Promise<void>((resolve) => {
      recorder.addEventListener('stop', () => resolve(), { once: true });
    });
    recorder.start();
    await captureWindow(seconds, signal);
    if (recorder.state !== 'inactive') recorder.stop();
    await stopped;
    if (!chunks.length) throw new Error('Nothing was recorded — is the microphone muted?');
    return new Blob(chunks, { type: recorder.mimeType || mime || 'audio/webm' });
  } finally {
    for (const track of stream.getTracks()) track.stop();
  }
}

/** The level a microphone frame has to reach to count as speech, for the chosen sensitivity. */
export function speechRmsFor(sensitivity: MicSensitivity): number {
  return VAD_SPEECH_RMS * MIC_SENSITIVITY_FACTOR[sensitivity];
}

export function writeSpeakReplies(on: boolean): void {
  if (on) storage()?.setItem(VOICE_SPEAK_KEY, '1');
  else storage()?.removeItem(VOICE_SPEAK_KEY);
}

/** The voice picked for spoken replies, or undefined for whatever the provider defaults to. */
export function readVoiceName(): string | undefined {
  const stored = storage()?.getItem(VOICE_NAME_KEY)?.trim();
  return stored ? stored : undefined;
}

/** Remember the picked voice; picking the default forgets it instead of storing an empty one. */
export function writeVoiceName(name: string | undefined): void {
  const chosen = name?.trim();
  if (chosen) storage()?.setItem(VOICE_NAME_KEY, chosen);
  else storage()?.removeItem(VOICE_NAME_KEY);
}

/**
 * The picker's options: the provider default first, then every name on offer plus whatever
 * Settings configured and whatever the user had picked — each exactly once, so a preset that
 * already names a voice shows it in the default label instead of hiding it.
 */
export function voiceChoices(
  configured?: string,
  chosen?: string,
  pack?: MediaVoicePack,
): { value: string; label: string }[] {
  const names: string[] = [];
  const add = (name?: string): void => {
    const trimmed = name?.trim();
    if (trimmed && !names.includes(trimmed)) names.push(trimmed);
  };
  // A local voice pack is a closed list — the weights that were installed — so its voices are
  // the choices, and the OpenAI-compatible names would offer what the engine cannot say.
  // An endpoint has no pack and keeps the list VOICE_CHOICES describes.
  const packed = pack?.voices?.filter((voice) => voice.trim()) ?? [];
  for (const name of packed.length ? packed : VOICE_CHOICES) add(name);
  add(configured);
  add(chosen);
  const fallback = configured?.trim() || pack?.defaultVoice?.trim();
  return [
    { value: '', label: fallback ? `Default (${fallback})` : 'Default voice' },
    ...names.map((name) => ({ value: name, label: name })),
  ];
}

/* ------------------------------------------------------------------ speech text */

/** A fenced code block, or an opener whose block never closed. */
const FENCE = /```[^\n]*\n[\s\S]*?```/g;
const OPEN_FENCE = /```[^\n]*/g;
/** A table's separator row: | --- | :---: |. */
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;

/**
 * The reply as it should be read out: the words, not the markup. Code blocks are dropped
 * (reading punctuation aloud helps nobody), a link is heard as its label, emphasis and
 * heading hashes vanish, and the result is cut at a sentence end so a long answer does not
 * turn into a monologue.
 */
export function speechText(markdown: string, maxLength = SPEECH_MAX_CHARS): string {
  let text = (markdown ?? '').replace(FENCE, ' ').replace(OPEN_FENCE, ' ');

  // An image is a URL nobody can hear; a link is its label.
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  text = text.replace(/<[^>]+>/g, ' ').replace(/\\([\\`*_{}[\]()#+\-.!])/g, '$1');

  text = text
    .split('\n')
    .map((line) => {
      if (TABLE_RULE.test(line)) return '';
      if (line.trim().startsWith('|')) {
        // A table row reads as its cells, not as a fence of pipes.
        return line
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((cell) => cell.trim())
          .filter(Boolean)
          .join(', ');
      }
      if (RULE.test(line)) return '';
      return line
        .replace(/^\s{0,3}#{1,6}\s+/, '')
        .replace(/^\s*>+\s?/, '')
        .replace(/^\s*([-*+]|\d{1,2}[.)])\s+/, '');
    })
    .join('\n');

  text = text
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__|~~)(.*?)\1/g, '$2')
    .replace(/(^|[\s(])_([^_]+)_(?=[\s).,!?:;]|$)/g, '$1$2')
    .replace(/(^|[\s(])\*([^*]+)\*(?=[\s).,!?:;]|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();

  if (text.length <= maxLength) return text;
  const cut = text.slice(0, maxLength);
  const sentence = cut.lastIndexOf('. ');
  if (sentence > maxLength * 0.5) return cut.slice(0, sentence + 1);
  return `${cut.replace(/\s+\S*$/, '')}…`;
}

/* ------------------------------------------------------------------ streaming speech */

/** Shortest run of prose worth a request of its own while an answer is still streaming. */
export const SPEECH_STREAM_MIN_CHARS = 40;
/** A run that goes this long without a sentence end is cut at its last space. */
export const SPEECH_STREAM_MAX_CHARS = 240;

/** A sentence end: . ! ? … (with any closing marks) then whitespace, or a line break. */
const SENTENCE_END = /[.!?…][)"'\]*_`]*\s|\n/;

/**
 * Pull the sentences a streaming answer has finished out of `buffer`.
 *
 * Assistant text arrives a token at a time and the message it belongs to is announced only
 * once its stream has ended — nothing to a listener waiting through a minute of writing. So
 * every delta is fed through here and what comes back is spoken at once: complete sentences,
 * never half of one, and never the inside of a code fence (a fence that has not closed yet is
 * held back as pending, so code is neither read out nor cut in two).
 *
 * Sentences shorter than `SPEECH_STREAM_MIN_CHARS` are grouped until they are worth a
 * request; a run with no sentence end at all is cut at a word boundary near
 * `SPEECH_STREAM_MAX_CHARS`. Returns the chunks to speak now, in order, and the tail still
 * being written — the caller keeps the tail and hands it back with the next delta.
 */
export function takeSpeakableSentences(buffer: string): { ready: string[]; rest: string } {
  const ready: string[] = [];
  // A closed fence is markup and code; an open one is code whose end is not written yet.
  // Neither may be read out, and neither may be cut in half by a sentence boundary.
  const prose = buffer.replace(FENCE, '\n');
  const open = prose.indexOf('```');
  const fence = open === -1 ? '' : prose.slice(open);
  const rest = cutSentences(open === -1 ? prose : prose.slice(0, open), ready);
  return { ready, rest: rest + fence };
}

/** Cut finished sentences off `text`, grouping the short ones, and return what is left. */
function cutSentences(text: string, ready: string[]): string {
  let pending = text.replace(/^\s+/, '');
  let group = '';
  for (;;) {
    const end = SENTENCE_END.exec(pending);
    if (!end) break;
    const stop = end.index + end[0].length;
    const sentence = pending.slice(0, stop).trim();
    pending = pending.slice(stop).replace(/^\s+/, '');
    if (!speechText(sentence)) continue; // markup only — there is nothing to say
    group = group ? `${group} ${sentence}` : sentence;
    if (speechText(group).length >= SPEECH_STREAM_MIN_CHARS) {
      ready.push(group);
      group = '';
    }
  }
  const rest = (group ? `${group} ` : '') + pending;
  if (speechText(rest).length <= SPEECH_STREAM_MAX_CHARS) return rest;
  // No sentence end in all that text, so the listener is waiting on a paragraph: cut at a
  // word boundary rather than wait for a full stop that may be a code fence away.
  const at = rest.lastIndexOf(' ', SPEECH_STREAM_MAX_CHARS);
  const cut = at > SPEECH_STREAM_MIN_CHARS ? at : SPEECH_STREAM_MAX_CHARS;
  ready.push(rest.slice(0, cut));
  return rest.slice(cut);
}

/* ------------------------------------------------------------------ silence detector */

export interface SilenceDetector {
  /**
   * Feed one frame of microphone level. `'speech'` when the user started talking, `'end'`
   * when the utterance is over — they stopped, and stayed quiet long enough to mean it.
   */
  push(rms: number, nowMs: number): 'speech' | 'end' | undefined;
  /** Forget the utterance in progress, for a microphone that is being re-armed. */
  reset(): void;
}

export interface SilenceDetectorOptions {
  speechRms?: number;
  silenceMs?: number;
  minSpeechMs?: number;
}

/**
 * The pure half of conversation mode: given how loud each microphone frame was, decide when
 * an utterance starts and when it has ended. No device, no timers — voice.test.ts feeds it
 * frame by frame.
 *
 * Room noise is followed with a slow moving average, updated only while nobody is talking,
 * so a fan or an air conditioner lifts the bar instead of being taken for a voice, while a
 * quiet room falls back to the fixed floor.
 */
export function createSilenceDetector(options: SilenceDetectorOptions = {}): SilenceDetector {
  const speechRms = options.speechRms ?? VAD_SPEECH_RMS;
  const silenceMs = options.silenceMs ?? VAD_SILENCE_MS;
  const minSpeechMs = options.minSpeechMs ?? VAD_MIN_SPEECH_MS;
  let floor = 0.004;
  let heard = false;
  let loudMs = 0;
  let lastLoudAt = 0;
  let previousAt: number | undefined;

  function push(rms: number, nowMs: number): 'speech' | 'end' | undefined {
    // Frames this far apart only happen when the loop was starved; call that one frame.
    const gap = previousAt === undefined ? VAD_FRAME_MS : Math.min(nowMs - previousAt, 1000);
    previousAt = nowMs;
    if (rms >= Math.max(speechRms, floor * 3)) {
      loudMs += gap;
      lastLoudAt = nowMs;
      if (heard) return undefined;
      heard = true;
      return 'speech';
    }
    if (!heard) {
      floor = floor * 0.95 + rms * 0.05;
      return undefined;
    }
    if (nowMs - lastLoudAt < silenceMs) return undefined;
    heard = false;
    const spoke = loudMs >= minSpeechMs;
    loudMs = 0;
    return spoke ? 'end' : undefined;
  }

  function reset(): void {
    heard = false;
    loudMs = 0;
    lastLoudAt = 0;
    previousAt = undefined;
  }

  return { push, reset };
}

/* ------------------------------------------------------------------ controller */

/** The container Chrome records a spoken clip into; the first the browser supports wins. */
const RECORDING_MIMES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];

const EXTENSIONS: Record<string, string> = {
  wav: 'wav',
  webm: 'webm',
  ogg: 'ogg',
  mp4: 'm4a',
};

function extensionFor(mime: string): string {
  const base = mime.split(';')[0].split('/')[1] ?? '';
  return EXTENSIONS[base] ?? 'webm';
}

/** Base64 for a recording. Chunked: a long clip would overflow the argument list. */
function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/* ------------------------------------------------------------------ clip -> wav */

/**
 * MediaRecorder only ever produces WebM/Opus — Chrome cannot record WAV. Speech endpoints
 * that do not read that container (Gemini through LiteLLM says "expected 16-bit PCM WAV or
 * Ogg Opus") reject the clip with a 400, so it is re-encoded here: decoded by WebAudio,
 * mixed to mono, resampled to 16 kHz and written as 16-bit PCM WAV, which all of them take.
 */
export const WAV_SAMPLE_RATE = 16000;

/** Average every channel into one track: speech models expect mono, and it halves the payload. */
export function downmixToMono(channels: Float32Array[]): Float32Array {
  const first = channels[0];
  if (!first || channels.length === 1) return first ?? new Float32Array(0);
  const mono = new Float32Array(first.length);
  for (const channel of channels) {
    const length = Math.min(mono.length, channel.length);
    for (let i = 0; i < length; i += 1) mono[i] += channel[i] / channels.length;
  }
  return mono;
}

/** Linear interpolation: plenty for speech, and the sample count stays predictable. */
export function resampleLinear(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || samples.length === 0) return samples;
  const step = fromRate / toRate;
  const length = Math.max(1, Math.round(samples.length / step));
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const at = i * step;
    const lo = Math.min(samples.length - 1, Math.floor(at));
    const hi = Math.min(samples.length - 1, lo + 1);
    const t = at - lo;
    out[i] = samples[lo] * (1 - t) + samples[hi] * t;
  }
  return out;
}

/** Mono 16-bit PCM WAV: a 44-byte RIFF header, then the samples, little endian. */
export function encodeWav(samples: Float32Array, sampleRate: number): Uint8Array {
  const dataLength = samples.length * 2;
  const bytes = new Uint8Array(44 + dataLength);
  const view = new DataView(bytes.buffer);
  const ascii = (at: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) bytes[at + i] = text.charCodeAt(i);
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // format: PCM
  view.setUint16(22, 1, true); // channels: mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  ascii(36, 'data');
  view.setUint32(40, dataLength, true);
  for (let i = 0; i < samples.length; i += 1) {
    const value = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, Math.round(value * 32767), true);
  }
  return bytes;
}

/** Decode whatever the recorder produced, and re-encode it as 16 kHz mono WAV. */
async function toWav(blob: Blob): Promise<Uint8Array | undefined> {
  if (typeof AudioContext === 'undefined') return undefined;
  const context = new AudioContext();
  try {
    const decoded = await context.decodeAudioData(await blob.arrayBuffer());
    const channels: Float32Array[] = [];
    for (let c = 0; c < decoded.numberOfChannels; c += 1) channels.push(decoded.getChannelData(c));
    const mono = downmixToMono(channels);
    return encodeWav(resampleLinear(mono, decoded.sampleRate, WAV_SAMPLE_RATE), WAV_SAMPLE_RATE);
  } catch {
    // A container WebAudio cannot read: the raw clip is sent as it was recorded.
    return undefined;
  } finally {
    void context.close();
  }
}

export interface VoiceOptions {
  invoke: VoiceInvoke;
  /** Paints the microphone: called on every phase change, with the last note said out loud. */
  onPhase?: (phase: VoicePhase, note?: string) => void;
  /**
   * A transcript the microphone produced on its own: a clip that reached the length ceiling
   * and stopped itself. Without this the words would be lost, so the composer receives them
   * exactly as it does one a manual stop produced.
   */
  onTranscript?: (text: string) => void;
  /**
   * Whether a turn is running. Conversation mode stays quiet while the agent works and while
   * its own reply is playing, so the microphone never hears what the speaker just said.
   */
  busy?: () => boolean;
}

export interface VoiceController {
  /** Start or stop the microphone; resolves with what was said, when something was. */
  toggleListening(): Promise<string | undefined>;
  /** Say one reply out loud, silencing whatever was still speaking. */
  speak(text: string): Promise<void>;
  /**
   * Say the sample sentence in one voice so two of them can be compared, leaving the voice
   * replies use alone. Cuts off what was speaking: an audition is a deliberate "let me hear
   * this one now", so it must not queue behind a reply being read out.
   */
  audition(voice?: string): Promise<void>;
  /** Cut off the current reply (and any audio still downloading). */
  hush(): void;
  /** The voice to speak the next line in; undefined keeps what Settings configures. */
  setVoice(name: string | undefined): void;
  /** What the service allows right now, so the composer only offers what can work. */
  /**
   * Turn conversation mode on or off (docs/voice-mode.md#conversation-mode): the microphone
   * stays open, a pause in the speaking sends what was said, and the answer is read aloud
   * before it listens again.
   */
  setConversation(on: boolean): void;
  /** Is conversation mode on? The composer paints the switch and the reply cut from this. */
  conversing(): boolean;
  availability(): Promise<MediaVoiceState>;
  phase(): VoicePhase;
  dispose(): void;
}

export function createVoice(options: VoiceOptions): VoiceController {
  const { invoke, onPhase, onTranscript, busy } = options;

  let current: VoicePhase = 'idle';
  let recorder: MediaRecorder | undefined;
  let stream: MediaStream | undefined;
  let chunks: Blob[] = [];
  let audio: HTMLAudioElement | undefined;
  let audioUrl: string | undefined;
  /** Bumped on every hush, so a reply that arrives afterwards is dropped rather than played. */
  let generation = 0;
  /** Ends a clip that reached the ceiling, so a forgotten microphone stops by itself. */
  let clipTimer: ReturnType<typeof setTimeout> | undefined;
  /** Conversation mode is on: listen, send on a pause, speak the answer, listen again. */
  let conversation = false;
  /** The voice the composer picked; undefined keeps whatever media.tts configures. */
  let voiceName: string | undefined;
  /** The pending "can I listen yet?" tick; one at a time, so the loop cannot fork. */
  let armTimer: ReturnType<typeof setTimeout> | undefined;
  /** The frame timer that measures how loud the microphone is while conversation mode runs. */
  let vadTimer: ReturnType<typeof setInterval> | undefined;
  let audioContext: AudioContext | undefined;
  let vadSource: MediaStreamAudioSourceNode | undefined;
  let vadAnalyser: AnalyserNode | undefined;
  let vadBuffer: Float32Array<ArrayBuffer> | undefined;

  function setPhase(phase: VoicePhase, message?: string): void {
    current = phase;
    onPhase?.(phase, message);
  }

  /** A timer that outlived its recording would stop the next clip early. */
  function clearClipTimer(): void {
    if (clipTimer) clearTimeout(clipTimer);
    clipTimer = undefined;
  }

  function releaseStream(): void {
    clearClipTimer();
    stream?.getTracks().forEach((track) => track.stop());
    stream = undefined;
    recorder = undefined;
    chunks = [];
  }

  function stopAudio(): void {
    if (audio) {
      audio.pause();
      audio.src = '';
      audio = undefined;
    }
    if (audioUrl) {
      URL.revokeObjectURL(audioUrl);
      audioUrl = undefined;
    }
  }

  /* ---------------------------------------------------------- conversation mode */

  /** How loud the microphone is right now, 0–1 RMS, straight off the analyser. */
  function readLevel(analyser: AnalyserNode, buffer: Float32Array<ArrayBuffer>): number {
    analyser.getFloatTimeDomainData(buffer);
    let sum = 0;
    for (let i = 0; i < buffer.length; i += 1) sum += buffer[i] * buffer[i];
    return Math.sqrt(sum / buffer.length);
  }

  function stopVad(): void {
    if (vadTimer !== undefined) clearInterval(vadTimer);
    vadTimer = undefined;
    vadAnalyser = undefined;
    vadBuffer = undefined;
    if (vadSource) {
      try {
        vadSource.disconnect();
      } catch {
        // Already torn down with its context.
      }
      vadSource = undefined;
    }
  }

  /**
   * Measure the clip the recorder is already capturing and end it when the speaker stops.
   * The recorder and the analyser read the same stream: one writes the clip, the other only
   * says how loud it is, so nothing is captured twice.
   */
  function startVad(): void {
    const live = stream;
    if (!live || vadAnalyser) return;
    const Context =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Context) return;
    if (!audioContext || audioContext.state === 'closed') audioContext = new Context();
    void audioContext.resume();
    const source = audioContext.createMediaStreamSource(live);
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    vadSource = source;
    vadAnalyser = analyser;
    vadBuffer = new Float32Array(analyser.fftSize);
    const detector = createSilenceDetector({ speechRms: speechRmsFor(readMicSensitivity()) });
    const buffer = vadBuffer;
    vadTimer = setInterval(() => {
      if (!vadAnalyser) return;
      if (busy?.()) {
        // A turn started while the microphone was open — the user typed over it, or the
        // previous answer is still coming. Yield the clip rather than talk over the agent.
        abandonCapture();
        scheduleArm(300);
        return;
      }
      const verdict = detector.push(readLevel(vadAnalyser, buffer), Date.now());
      if (verdict === 'end') void endUtterance();
    }, VAD_FRAME_MS);
  }

  /** The utterance is over: send the words, then come back to listening once it is answered. */
  async function endUtterance(): Promise<void> {
    stopVad();
    const text = await finishListening();
    if (!text) {
      // Whatever that was, it was not words: listen again instead of falling mute.
      scheduleArm(400);
      return;
    }
    onTranscript?.(text);
    // main.ts sends the prompt through the ordinary path; the tick waits out the turn and
    // the reply that is read back before the microphone opens again.
    scheduleArm(1200);
  }

  /**
   * Listen again as soon as nothing is in the way. A turn in flight or a reply still being
   * spoken both hold the microphone shut, so conversation mode never hears itself.
   */
  function scheduleArm(delayMs: number): void {
    if (!conversation || armTimer !== undefined) return;
    armTimer = setTimeout(() => {
      armTimer = undefined;
      if (!conversation || current !== 'idle' || busy?.()) {
        scheduleArm(300);
        return;
      }
      void armConversation();
    }, delayMs);
  }

  /**
   * The phase as a value read now. startListening() changes it from a callback, which the
   * compiler cannot see through an await — hence a call instead of the variable.
   */
  function phaseNow(): VoicePhase {
    return current;
  }

  async function armConversation(): Promise<void> {
    if (!conversation || current !== 'idle') return;
    await startListening();
    if (phaseNow() !== 'listening') {
      // No microphone, or the window refused it: the mode cannot run, so switch it off
      // rather than silently listening to nothing.
      conversation = false;
      // Not remembered either: a mode that cannot run should not come back on by itself.
      writeConverseMode(false);
      setPhase('idle', 'Conversation mode stopped: the microphone is unavailable.');
      return;
    }
    startVad();
  }

  /** Drop a clip that is being recorded without sending it, for the switch being turned off. */
  function abandonCapture(): void {
    clearClipTimer();
    stopVad();
    const active = recorder;
    if (active && active.state !== 'inactive') active.stop();
    recorder = undefined;
    releaseStream();
  }

  async function startListening(): Promise<void> {
    const devices = (navigator as Navigator).mediaDevices;
    if (!devices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setPhase('idle', 'This window cannot reach a microphone.');
      return;
    }
    stopAudio();
    try {
      // Read per recording, so a change in Settings applies to the next utterance.
      stream = await devices.getUserMedia({
        audio: audioConstraints(readNoiseCancellation()),
      });
    } catch (error) {
      setPhase('idle', `Microphone unavailable: ${(error as Error).message}`);
      return;
    }
    const mime = RECORDING_MIMES.find((type) => MediaRecorder.isTypeSupported(type));
    recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    chunks = [];
    recorder.addEventListener('dataavailable', (event) => {
      if (event.data.size) chunks.push(event.data);
    });
    recorder.start();
    // A microphone nobody stops is a bill nobody chose: the clip ends itself at the ceiling
    // the service enforces anyway, so the upload is never refused for being too long.
    clipTimer = setTimeout(() => {
      clipTimer = undefined;
      // finishListening() is the same path a manual stop takes: same upload, same phase.
      void finishListening().then((text) => {
        if (!text) return;
        onTranscript?.(text);
        setPhase(
          'idle',
          `The clip reached ${VOICE_MAX_CLIP_SECONDS} seconds and was sent.`,
        );
      });
    }, VOICE_MAX_CLIP_SECONDS * 1000);
    setPhase('listening');
  }

  function stopCapture(): Promise<Blob | undefined> {
    const active = recorder;
    if (!active || active.state === 'inactive') {
      releaseStream();
      return Promise.resolve(undefined);
    }
    return new Promise((resolve) => {
      active.addEventListener(
        'stop',
        () => {
          const blob = new Blob(chunks, { type: active.mimeType || 'audio/webm' });
          releaseStream();
          resolve(blob);
        },
        { once: true },
      );
      active.stop();
    });
  }

  async function finishListening(): Promise<string | undefined> {
    clearClipTimer();
    setPhase('transcribing');
    const blob = await stopCapture();
    if (!blob?.size) {
      setPhase('idle', 'Nothing was recorded.');
      return undefined;
    }
    try {
      // The recorder only produces WebM/Opus, which some endpoints refuse: send 16-bit PCM
      // WAV instead, and fall back to the clip as recorded if it cannot be decoded.
      const wav = await toWav(blob);
      const data = wav ?? new Uint8Array(await blob.arrayBuffer());
      const mime = wav ? 'audio/wav' : blob.type || 'audio/webm';
      const result = await invoke('media.transcribe', {
        dataBase64: toBase64(data),
        mime,
        filename: `speech.${extensionFor(mime)}`,
      });
      const text = result.text.trim();
      setPhase('idle', text ? undefined : 'No speech was recognised.');
      return text || undefined;
    } catch (error) {
      setPhase('idle', `Could not transcribe: ${(error as Error).message}`);
      return undefined;
    }
  }

  /** Lines waiting to be read out, in the order the agent produced them. */
  let speechQueue: string[] = [];
  let draining = false;
  /** Resolves the line being played, so a hush unblocks the queue instead of stranding it. */
  let endPlayback: (() => void) | undefined;

  function finishPlayback(): void {
    const done = endPlayback;
    endPlayback = undefined;
    done?.();
  }

  /**
   * Read one line through to its end. A line that arrives while another is playing waits its
   * turn (drainSpeech) rather than cutting it off: a mid-turn update and the final answer are
   * both worth hearing, in the order the agent said them.
   */
  async function playLine(said: string, override?: string): Promise<void> {
    stopAudio();
    const mine = ++generation;
    setPhase('speaking');
    try {
      const voice = override?.trim() || voiceName;
      const result = await invoke('media.speak', voice ? { text: said, voice } : { text: said });
      if (mine !== generation) return;
      audioUrl = URL.createObjectURL(new Blob([fromBase64(result.audioBase64)], { type: result.mime }));
      const player = new Audio(audioUrl);
      audio = player;
      // stopAudio() clears the element's src on the way out, which makes Chromium report
      // an `error` event (MEDIA_ELEMENT_ERROR: Empty src attribute). Checking that this
      // element is still the current one — not just the generation — keeps that teardown
      // from being shown as a reply that failed to play.
      await new Promise<void>((resolve) => {
        endPlayback = resolve;
        player.addEventListener('ended', () => {
          if (mine !== generation || audio !== player) return;
          stopAudio();
          setPhase('idle');
          finishPlayback();
        });
        player.addEventListener('error', () => {
          if (mine !== generation || audio !== player) return;
          stopAudio();
          setPhase('idle', 'The spoken reply could not be played.');
          finishPlayback();
        });
        player.play().catch((error: unknown) => {
          if (mine !== generation || audio !== player) return;
          stopAudio();
          setPhase('idle', `Could not speak: ${(error as Error).message}`);
          finishPlayback();
        });
      });
    } catch (error) {
      if (mine !== generation) return;
      stopAudio();
      setPhase('idle', `Could not speak: ${(error as Error).message}`);
    }
  }

  /** One line at a time, in order — a queue nobody reorders and only a hush empties. */
  async function drainSpeech(): Promise<void> {
    if (draining) return;
    draining = true;
    try {
      while (speechQueue.length) await playLine(speechQueue.shift() as string);
    } finally {
      draining = false;
    }
  }

  return {
    async toggleListening(): Promise<string | undefined> {
      if (current === 'listening') return finishListening();
      if (current !== 'idle') return undefined;
      await startListening();
      return undefined;
    },

    async speak(text: string): Promise<void> {
      const said = speechText(text, conversation ? CONVERSE_SPEECH_MAX_CHARS : SPEECH_MAX_CHARS);
      if (!said) return;
      speechQueue.push(said);
      await drainSpeech();
    },

    async audition(voice?: string): Promise<void> {
      // Clear the deck first: a reply still downloading would otherwise play over the sample,
      // and a second Hear (the usual way of comparing) must cut the first one off.
      generation += 1;
      speechQueue = [];
      finishPlayback();
      stopAudio();
      await playLine(VOICE_SAMPLE, voice);
    },

    hush(): void {
      generation += 1;
      speechQueue = [];
      finishPlayback();
      stopAudio();
      if (current === 'speaking') setPhase('idle');
    },

    setConversation(on: boolean): void {
      if (on === conversation) return;
      conversation = on;
      if (on) {
        scheduleArm(0);
        return;
      }
      if (armTimer !== undefined) clearTimeout(armTimer);
      armTimer = undefined;
      // A clip already being recorded is dropped, not sent: off means stop listening.
      if (current === 'listening') abandonCapture();
      stopVad();
      setPhase('idle');
    },

    conversing: () => conversation,

    setVoice(name: string | undefined): void {
      voiceName = name?.trim() || undefined;
    },

    availability(): Promise<MediaVoiceState> {
      return invoke('media.voice', {});
    },

    phase: () => current,

    dispose(): void {
      conversation = false;
      if (armTimer !== undefined) clearTimeout(armTimer);
      armTimer = undefined;
      generation += 1;
      speechQueue = [];
      finishPlayback();
      stopVad();
      stopAudio();
      releaseStream();
      void audioContext?.close();
      audioContext = undefined;
    },
  };
}
