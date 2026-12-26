import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PIPER_DEFAULT_VOICE,
  PIPER_STARTER_VOICES,
  PIPER_VOICE_BASE,
  PIPER_VOICES,
  findPiperVoice,
  piperVoiceUrl,
} from './piperVoices';

const HEX = /^[0-9a-f]{64}$/;

test('every voice pins its weights, its config and its sample to the byte', () => {
  assert.ok(PIPER_VOICES.length >= 18, 'the gallery offers a real choice, not two rows');
  const ids = new Set<string>();
  const files = new Set<string>();
  for (const voice of PIPER_VOICES) {
    assert.ok(!ids.has(voice.voice), `${voice.voice} is listed twice`);
    ids.add(voice.voice);
    // The engine resolves the weight file by the name given, so the id cannot be a label.
    assert.match(
      voice.voice,
      /^[a-z]{2}_[A-Z]{2}-[a-z0-9_]+-(low|medium|high)$/,
      `${voice.voice} is not a piper voice name`,
    );
    assert.ok(voice.folder.startsWith(`${voice.voice.slice(0, 5)}/`), `${voice.voice} sits in the wrong folder`);
    assert.ok(voice.name.trim().length > 0);
    // The gallery groups and sorts by this string, so it is spelled once, for everybody.
    assert.match(voice.language, /^English \((US|GB)\)$/);
    for (const pin of [voice.weights, voice.config, voice.sample]) {
      assert.ok(pin.bytes > 0, `${voice.voice} declares a file of no size`);
      assert.match(pin.sha256, HEX, `${voice.voice} has no digest`);
    }
    // A sample is the short clip the gallery plays, not a second copy of the weights.
    assert.ok(voice.sample.bytes < 5 * 1024 * 1024 && voice.sample.sha256 !== voice.weights.sha256);
    assert.ok(voice.weights.bytes > voice.sample.bytes);
    for (const file of ['weights', 'config', 'sample'] as const) {
      const url = piperVoiceUrl(voice, file);
      assert.ok(!files.has(url), `${url} is pinned twice`);
      files.add(url);
      assert.ok(url.startsWith(`${PIPER_VOICE_BASE}/`));
    }
  }
});

test('the same voice id never names two different weight files', () => {
  const byVoice = new Map<string, string>();
  for (const voice of PIPER_VOICES) {
    const name = voice.voice;
    assert.equal(byVoice.get(name), undefined);
    byVoice.set(name, voice.weights.sha256);
  }
  // Two catalogue rows with the same digest would be one voice offered twice.
  const digests = new Set(PIPER_VOICES.map((voice) => voice.weights.sha256));
  assert.equal(digests.size, PIPER_VOICES.length);
});

test('the default voice is in the catalogue and ships with the starter set', () => {
  assert.ok(findPiperVoice(PIPER_DEFAULT_VOICE));
  assert.ok(PIPER_STARTER_VOICES.includes(PIPER_DEFAULT_VOICE));
  for (const starter of PIPER_STARTER_VOICES) {
    assert.ok(findPiperVoice(starter), `${starter} is a starter but not in the catalogue`);
  }
  // One Install fetches the starter voices; the rest stay a choice in the gallery.
  assert.ok(PIPER_STARTER_VOICES.length >= 3);
  assert.ok(PIPER_STARTER_VOICES.length < PIPER_VOICES.length);
});

test('a voice is found by the name the engine takes, and nothing else is', () => {
  assert.equal(findPiperVoice(PIPER_DEFAULT_VOICE)?.voice, PIPER_DEFAULT_VOICE);
  assert.equal(findPiperVoice(` ${PIPER_DEFAULT_VOICE} `)?.voice, PIPER_DEFAULT_VOICE);
  assert.equal(findPiperVoice('en_US-nobody-medium'), undefined);
  assert.equal(findPiperVoice(''), undefined);
});

test('a voice URL names the file the engine loads', () => {
  const voice = PIPER_VOICES[0];
  assert.ok(piperVoiceUrl(voice, 'weights').endsWith(`${voice.folder}/${voice.voice}.onnx`));
  assert.ok(piperVoiceUrl(voice, 'config').endsWith(`${voice.folder}/${voice.voice}.onnx.json`));
  assert.ok(piperVoiceUrl(voice, 'sample').endsWith(`${voice.folder}/samples/speaker_0.mp3`));
});

test('a voice URL sits under its language group, which is what the repository files it by', () => {
  // `en_US/lessac/medium` alone 404s: rhasspy groups every locale of a language under `en/`.
  for (const voice of PIPER_VOICES) {
    const locale = voice.folder.split('/')[0];
    assert.ok(
      piperVoiceUrl(voice, 'weights').includes(`/${locale.split('_')[0]}/${voice.folder}/`),
      `${voice.voice} is filed under its language group`,
    );
  }
  assert.ok(piperVoiceUrl(PIPER_VOICES[0], 'weights').startsWith(`${PIPER_VOICE_BASE}/en/en_`));
});
