import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LOW_CONFIDENCE_PROBABILITY,
  LanguageTracker,
  isLowConfidence,
  pcmOfWav,
  readTranscriptInfo,
  wavOfPcm,
  wavSeconds,
} from './asrLanguage';

/** A 16 kHz mono s16le wav of `seconds` of silence, the only shape whisper is fed. */
function wav(seconds: number): Buffer {
  return wavOfPcm(Buffer.alloc(Math.round(seconds * 32000)));
}

const whisperJson = JSON.stringify({
  result: { language: 'ms' },
  transcription: [{ text: 'salam', tokens: [{ p: 0.9 }, { p: 0.8 }, { p: 0.7 }] }],
});

test('whisper JSON gives up the language it used and how sure it was', () => {
  const info = readTranscriptInfo(whisperJson);
  assert.equal(info?.language, 'ms');
  assert.ok(Math.abs((info?.confidence ?? 0) - 0.8) < 1e-9, String(info?.confidence));
});

test('whisper JSON that is missing, truncated or a different shape says nothing, it does not throw', () => {
  assert.equal(readTranscriptInfo(undefined), undefined);
  assert.equal(readTranscriptInfo(''), undefined);
  assert.equal(readTranscriptInfo('{"result":'), undefined);
  assert.equal(readTranscriptInfo('{}'), undefined);
  assert.equal(readTranscriptInfo('[]'), undefined);
  // A build that reports the language but no token probabilities still gives the language.
  const bare = readTranscriptInfo('{"result":{"language":"tr"},"transcription":[{"text":"merhaba"}]}');
  assert.equal(bare?.language, 'tr');
  assert.equal(bare?.confidence, undefined);
});

test('a transcript under the probability floor is low confidence, and a missing number is not', () => {
  assert.equal(isLowConfidence(0.2), true);
  assert.equal(isLowConfidence(LOW_CONFIDENCE_PROBABILITY - 0.01), true);
  assert.equal(isLowConfidence(0.95), false);
  assert.equal(isLowConfidence(undefined), false, 'no signal must not be read as a bad transcript');
});

test('a wav round-trips through the PCM helpers, and junk is refused', () => {
  const bytes = wav(4);
  assert.equal(Math.round(wavSeconds(bytes)), 4);
  assert.equal(pcmOfWav(bytes)?.length, 4 * 32000);
  assert.equal(pcmOfWav(Buffer.from('RIFF....WAVE')), undefined);
  assert.equal(wavSeconds(Buffer.alloc(0)), 0);
  // 44.1 kHz stereo is not something whisper is ever handed: it is not buffered.
  const stereo = Buffer.from(bytes);
  stereo.writeUInt16LE(2, 22);
  stereo.writeUInt32LE(44100, 24);
  assert.equal(pcmOfWav(stereo), undefined);
});

test('the buffer holds 30 seconds of audio and only offers a detection run at 15', () => {
  const tracker = new LanguageTracker();
  tracker.remember(wav(10));
  assert.equal(Math.round(tracker.seconds), 10);
  assert.equal(tracker.wav(), undefined, 'ten seconds is not enough to trust a detection');

  tracker.remember(wav(10));
  assert.equal(Math.round(tracker.seconds), 20);
  assert.ok(tracker.wav(), 'fifteen seconds or more is enough');

  tracker.remember(wav(30));
  assert.ok(tracker.seconds <= 30.01, `the buffer is capped, got ${tracker.seconds}`);
});

test('junk audio is not buffered', () => {
  const tracker = new LanguageTracker();
  tracker.remember(Buffer.from('RIFF....WAVE'));
  tracker.remember(Buffer.alloc(0));
  assert.equal(tracker.seconds, 0);
  assert.equal(tracker.wav(), undefined);
});

test('a 4 second clip never triggers re-detection while a language is cached', () => {
  const tracker = new LanguageTracker();
  tracker.remember(wav(4));
  const verdict = tracker.observe(0.1, { detectedLanguage: 'ms' });
  assert.equal(verdict.action, 'keep');
  assert.equal(verdict.action === 'keep' ? verdict.language : undefined, 'ms');
});

test('two low-confidence transcripts in a row over 15 seconds of audio trigger detection', () => {
  const tracker = new LanguageTracker();
  tracker.remember(wav(16));
  const first = tracker.observe(0.2, { detectedLanguage: 'ms' });
  assert.equal(first.action, 'keep', 'one bad transcript is not enough');
  const second = tracker.observe(0.2, { detectedLanguage: 'ms' });
  assert.equal(second.action, 'detect');
  assert.equal(tracker.streak, 2);
});

test('a good transcript resets the streak', () => {
  const tracker = new LanguageTracker();
  tracker.remember(wav(16));
  tracker.observe(0.2, { detectedLanguage: 'ms' });
  tracker.observe(0.95, { detectedLanguage: 'ms' });
  assert.equal(tracker.streak, 0);
  assert.equal(tracker.observe(0.2, { detectedLanguage: 'ms' }).action, 'keep');
});

test('pinning Malay prevents any auto-detection from overriding it, three transcriptions running', () => {
  const tracker = new LanguageTracker();
  const settings = { language: 'ms', detectedLanguage: 'id' };
  for (let run = 0; run < 3; run += 1) {
    tracker.remember(wav(20));
    const verdict = tracker.observe(0.1, settings);
    assert.equal(verdict.action, 'keep', `run ${run + 1} wanted a detection`);
    assert.equal(verdict.action === 'keep' ? verdict.language : undefined, 'ms');
  }
  assert.ok(tracker.seconds >= 15, 'even with a full buffer a pinned language is never re-detected');
});

test('after a detection the streak and the buffer start over', () => {
  const tracker = new LanguageTracker();
  tracker.remember(wav(20));
  tracker.observe(0.2, { detectedLanguage: 'ms' });
  assert.equal(tracker.observe(0.2, { detectedLanguage: 'ms' }).action, 'detect');
  tracker.detected();
  assert.equal(tracker.streak, 0);
  assert.equal(tracker.seconds, 0);
  assert.equal(tracker.observe(0.2, { detectedLanguage: 'tr' }).action, 'keep');
});
