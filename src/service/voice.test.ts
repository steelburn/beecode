import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, truncateSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { VOICE_MAX_AUDIO_BASE64, VOICE_MAX_SPEAK_CHARS } from '../shared/protocol';
import { LOCAL_MEDIA_PRESET, toolchainComponent } from '../shared/mediaToolchain';
import { PIPER_DEFAULT_VOICE, PIPER_VOICES } from '../shared/piperVoices';
import type { MediaVoiceGallery } from '../shared/protocol';
import { resetExecutableCache } from './executables';
import { distInfoName, pythonHome } from './media/toolchain';
import { pythonRuntime } from './python';
import type {
  BeeCodeConfig,
  MediaSpeakResult,
  MediaTranscribeResult,
  MediaVoiceState,
} from '../shared/protocol';

/**
 * The service half of voice mode (docs/voice-mode.md): `media.voice` reports what the
 * media pipeline may do and the two calls ride it. A stand-in provider on
 * loopback answers both halves, so the base64 round trip through the RPC is what is being
 * tested — not the provider.
 */
interface Provider {
  server: Server;
  baseUrl: string;
  seen: Array<{ path: string; auth: string; body: string }>;
}

async function startProvider(): Promise<Provider> {
  const seen: Provider['seen'] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const path = request.url ?? '';
      seen.push({ path, auth: String(request.headers.authorization ?? ''), body: body.toString('utf8') });
      if (path.endsWith('/audio/transcriptions')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ text: 'hello from the microphone' }));
        return;
      }
      if (path.endsWith('/audio/speech')) {
        response.writeHead(200, { 'content-type': 'audio/mpeg' });
        response.end(Buffer.from('ID3-spoken-reply'));
        return;
      }
      response.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${port}/v1`, seen };
}

/** A preset that points at the stand-in provider: loopback, so no key is required. */
function voicePreset(baseUrl: string): Record<string, unknown> {
  return {
    id: 'voice-local',
    label: 'Voice (local)',
    provider: 'openai-compatible',
    // A chat model is required: normalizeConfig drops a preset without one, and then the
    // media presetId no longer resolves (which is what an untended test would trip over).
    model: 'gpt-4o-mini',
    baseUrl,
    apiKeyEnv: 'BEECODE_TEST_UNUSED_KEY',
  };
}

function mediaConfig(preset: Record<string, unknown>, on: boolean): Record<string, unknown> {
  return {
    models: [preset],
    defaultModelId: 'voice-local',
    media: {
      asr: { enabled: on, presetId: 'voice-local', model: 'whisper-1' },
      tts: { enabled: on, presetId: 'voice-local', model: 'tts-1', voice: 'alloy' },
      image: { enabled: false },
      video: { enabled: false },
    },
  };
}

test('voice mode: media.voice reports the gates and the calls refuse while they are shut', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'beecode-voice-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  const provider = await startProvider();
  const previousHome = process.env.BEECODE_HOME;
  process.env.BEECODE_HOME = home;
  try {
    const { BeeCodeService } = await import('./service');
    const { startHttpTransport } = await import('./transports/http');
    const service = await BeeCodeService.create({ transport: 'http', version: 'test', workspace });
    const transport = await startHttpTransport(service, { port: 0, token: 'test-token' });
    t.after(async () => {
      await transport.close();
      await service.shutdown();
    });
    const rpc = async (method: string, params: unknown = {}) => {
      const res = await fetch(`http://127.0.0.1:${transport.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      return (await res.json()) as { result?: unknown; error?: { message: string } };
    };

    // Ships off: no capability is ticked, so the composer hides both buttons and neither
    // call reaches a provider.
    const shut = (await rpc('media.voice')).result as MediaVoiceState;
    assert.deepEqual({ asr: shut.asr, tts: shut.tts }, { asr: false, tts: false });
    assert.match(shut.reason ?? '', /Settings -> Media/);
    const refusedTranscribe = await rpc('media.transcribe', {
      dataBase64: Buffer.from('clip').toString('base64'),
      mime: 'audio/webm',
    });
    assert.match(refusedTranscribe.error?.message ?? '', /media/i);
    const refusedSpeak = await rpc('media.speak', { text: 'hello' });
    assert.match(refusedSpeak.error?.message ?? '', /media/i);
    assert.equal(provider.seen.length, 0, 'a shut gate never calls the provider');

    // Turn both capabilities on: the state follows, without a restart.
    const base = (await rpc('config.get')).result as BeeCodeConfig;
    await rpc('config.set', {
      config: { ...base, ...mediaConfig(voicePreset(provider.baseUrl), true) } as BeeCodeConfig,
    });
    const open = (await rpc('media.voice')).result as MediaVoiceState;
    assert.deepEqual({ asr: open.asr, tts: open.tts, voice: open.voice }, { asr: true, tts: true, voice: 'alloy' });
    // An endpoint picks voices by whatever name its own service defines, so beeCode has no
    // pack to list: the picker keeps the OpenAI-compatible names instead.
    assert.equal(open.pack, undefined, 'a hosted voice has no local pack to offer');

    // Speech to text: the clip arrives as a multipart upload, the transcript comes back.
    const transcript = (
      await rpc('media.transcribe', {
        dataBase64: Buffer.from('pretend-this-is-a-webm-clip').toString('base64'),
        mime: 'audio/webm',
        filename: 'speech.webm',
      })
    ).result as MediaTranscribeResult;
    assert.equal(transcript.text, 'hello from the microphone');
    assert.equal(transcript.model, 'whisper-1');
    const upload = provider.seen.find((entry) => entry.path.endsWith('/audio/transcriptions'));
    assert.ok(upload, 'the transcription reached the provider');
    assert.match(upload.body, /pretend-this-is-a-webm-clip/, 'the clip itself was uploaded');
    assert.match(upload.body, /speech\.webm/);

    // Text to speech: the audio comes back base64 and the voice is the preset's.
    const spoken = (await rpc('media.speak', { text: 'Two approvals are waiting.' })).result as MediaSpeakResult;
    assert.equal(Buffer.from(spoken.audioBase64, 'base64').toString('utf8'), 'ID3-spoken-reply');
    assert.equal(spoken.mime, 'audio/mpeg');
    assert.equal(spoken.voice, 'alloy');
    const synthesis = provider.seen.find((entry) => entry.path.endsWith('/audio/speech'));
    assert.ok(synthesis, 'the synthesis reached the provider');
    assert.match(synthesis.body, /Two approvals are waiting\./);

    // The composer's picker overrides the configured voice for one line, and a name that is
    // not one is refused before any provider call.
    const reVoiced = (await rpc('media.speak', { text: 'Chosen voice.', voice: 'nova' })).result as MediaSpeakResult;
    assert.equal(reVoiced.voice, 'nova', 'the picked voice is the one that spoke');
    const chosen = provider.seen.filter((entry) => entry.path.endsWith('/audio/speech')).at(-1);
    assert.match(chosen?.body ?? '', /"voice":"nova"/, 'the provider was asked for the picked voice');
    const beforeRefusal = provider.seen.length;
    const refusedVoice = await rpc('media.speak', { text: 'Any line.', voice: 'nova and now a sentence' });
    assert.match(refusedVoice.error?.message ?? '', /voice name/i);
    assert.equal(provider.seen.length, beforeRefusal, 'a refused voice never reaches the provider');

    // Only one capability on: the state says which half is missing instead of failing later.
    await rpc('config.set', {
      config: {
        ...base,
        ...mediaConfig(voicePreset(provider.baseUrl), true),
        media: {
          asr: { enabled: true, presetId: 'voice-local', model: 'whisper-1' },
          tts: { enabled: false },
          image: { enabled: false },
          video: { enabled: false },
        },
      } as BeeCodeConfig,
    });
    const half = (await rpc('media.voice')).result as MediaVoiceState;
    assert.deepEqual({ asr: half.asr, tts: half.tts }, { asr: true, tts: false });
    assert.match(half.reason ?? '', /text-to-speech/i);
    const silent = await rpc('media.speak', { text: 'hello' });
    assert.match(silent.error?.message ?? '', /text to speech/i, 'the refused half says which half it is');

    // An empty prompt is refused before any provider call.
    const blank = await rpc('media.speak', { text: '   ' });
    assert.match(blank.error?.message ?? '', /empty/i);

    // Both paid payloads have a ceiling, and a refusal costs nothing: the clip is refused on
    // its encoded length (so it is never buffered), the text on its character count, and
    // neither reaches the provider.
    const callsBefore = provider.seen.length;
    const refusedClip = await rpc('media.transcribe', {
      dataBase64: 'A'.repeat(VOICE_MAX_AUDIO_BASE64 + 4),
      mime: 'audio/webm',
    });
    assert.match(refusedClip.error?.message ?? '', /too big/i);
    const refusedText = await rpc('media.speak', { text: 'x'.repeat(VOICE_MAX_SPEAK_CHARS + 1) });
    assert.match(refusedText.error?.message ?? '', /too long/i);
    assert.equal(provider.seen.length, callsBefore, 'a refused payload never calls the provider');

  } finally {
    provider.server.close();
    if (previousHome === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previousHome;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('voice mode: a capability set to Local asks for the toolchain, not for a preset', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'beecode-voice-local-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  const provider = await startProvider();
  const previousHome = process.env.BEECODE_HOME;
  process.env.BEECODE_HOME = home;
  try {
    const { BeeCodeService } = await import('./service');
    const { startHttpTransport } = await import('./transports/http');
    const service = await BeeCodeService.create({ transport: 'http', version: 'test', workspace });
    const transport = await startHttpTransport(service, { port: 0, token: 'test-token' });
    t.after(async () => {
      await transport.close();
      await service.shutdown();
    });
    const rpc = async (method: string, params: unknown = {}) => {
      const res = await fetch(`http://127.0.0.1:${transport.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      return (await res.json()) as { result?: unknown; error?: { message: string } };
    };

    // Both halves on this machine — and this empty home has no toolchain, so neither works.
    const base = (await rpc('config.get')).result as BeeCodeConfig;
    const config = mediaConfig(voicePreset(provider.baseUrl), true);
    (config.media as Record<string, Record<string, unknown>>).asr.presetId = 'local';
    (config.media as Record<string, Record<string, unknown>>).tts.presetId = 'local';
    await rpc('config.set', { config: { ...base, ...config } as BeeCodeConfig });

    const state = (await rpc('media.voice')).result as MediaVoiceState;
    assert.deepEqual({ asr: state.asr, tts: state.tts }, { asr: false, tts: false });
    assert.match(
      state.reason ?? '',
      /whisper\.cpp is not installed yet/,
      'the state names the toolchain and the button, not a preset the user already picked',
    );
    assert.match(state.reason ?? '', /Media toolchain/);

    // A call that arrives anyway says the same thing rather than "pick a preset".
    const refused = await rpc('media.transcribe', {
      dataBase64: Buffer.from('clip').toString('base64'),
      mime: 'audio/webm',
    });
    assert.match(refused.error?.message ?? '', /whisper\.cpp is not installed yet/);
    assert.equal(provider.seen.length, 0, 'nothing local and nothing remote was reached');

    // Whisper is fine on the endpoint half: only the text-to-speech row names piper.
    const half = mediaConfig(voicePreset(provider.baseUrl), true);
    (half.media as Record<string, Record<string, unknown>>).tts.presetId = 'local';
    await rpc('config.set', { config: { ...base, ...half } as BeeCodeConfig });
    const ttsOnly = (await rpc('media.voice')).result as MediaVoiceState;
    assert.deepEqual({ asr: ttsOnly.asr, tts: ttsOnly.tts }, { asr: true, tts: false });
    assert.match(ttsOnly.reason ?? '', /piper is not installed yet/);

  } finally {
    provider.server.close();
    if (previousHome === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previousHome;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

/**
 * The local pack (docs/voice-mode.md): once Kokoro's files are installed, the voices it can
 * speak with come back with the state, so Settings and the composer can name them instead of
 * leaving the user to guess a name that would only fall back to the default in silence.
 */
test('voice mode: an installed voice pack reports the voices it can say', async (t) => {
  if (!pythonRuntime()) {
    t.skip('no vendored runtime in this checkout (npm run python:fetch)');
    return;
  }
  const home = await mkdtemp(join(tmpdir(), 'beecode-voice-pack-'));
  const media = await mkdtemp(join(tmpdir(), 'beecode-voice-pack-media-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  const previousHome = process.env.BEECODE_HOME;
  const previousMedia = process.env.BEECODE_MEDIA_HOME;
  process.env.BEECODE_HOME = home;
  process.env.BEECODE_MEDIA_HOME = media;

  const kokoro = toolchainComponent('kokoro');
  assert.ok(kokoro?.python, 'the manifest must declare the Kokoro python pack');
  // What the installer leaves behind: a dist-info folder per wheel, and the weight files.
  const site = pythonHome(kokoro);
  mkdirSync(site, { recursive: true });
  for (const requirement of kokoro.python.packages) {
    const distInfo = distInfoName(requirement);
    assert.ok(distInfo, `${requirement} is not pinned to an exact version`);
    mkdirSync(join(site, distInfo), { recursive: true });
    writeFileSync(join(site, distInfo, 'RECORD'), '');
  }
  const models = join(home, 'toolchain', 'models');
  mkdirSync(models, { recursive: true });
  for (const model of kokoro.models ?? []) {
    const file = join(models, model.file);
    writeFileSync(file, '');
    truncateSync(file, model.bytes);
  }
  resetExecutableCache();

  try {
    const { BeeCodeService } = await import('./service');
    const { startHttpTransport } = await import('./transports/http');
    const service = await BeeCodeService.create({ transport: 'http', version: 'test', workspace });
    const transport = await startHttpTransport(service, { port: 0, token: 'test-token' });
    t.after(async () => {
      await transport.close();
      await service.shutdown();
    });
    const rpc = async (method: string, params: unknown = {}) => {
      const res = await fetch(`http://127.0.0.1:${transport.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      return (await res.json()) as { result?: unknown; error?: { message: string } };
    };

    const base = (await rpc('config.get')).result as BeeCodeConfig;
    const config = mediaConfig(voicePreset('http://127.0.0.1:1/v1'), true);
    const sections = config.media as Record<string, Record<string, unknown>>;
    sections.asr = { enabled: false };
    sections.tts = {
      enabled: true,
      presetId: LOCAL_MEDIA_PRESET,
      localEngine: 'kokoro',
      model: 'kokoro',
    };
    await rpc('config.set', { config: { ...base, ...config } as BeeCodeConfig });

    const state = (await rpc('media.voice')).result as MediaVoiceState;
    assert.equal(state.tts, true, 'the local speaker is ready');
    assert.equal(state.pack?.engine, 'kokoro');
    assert.deepEqual(state.pack?.voices, kokoro.python.voices, 'every voice the pack declares');
    assert.equal(state.pack?.defaultVoice, kokoro.python.defaultVoice);
    assert.ok(
      state.pack?.voices.includes(state.pack?.defaultVoice ?? ''),
      'the default is one the pack can actually say',
    );

  } finally {
    if (previousHome === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previousHome;
    if (previousMedia === undefined) delete process.env.BEECODE_MEDIA_HOME;
    else process.env.BEECODE_MEDIA_HOME = previousMedia;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(media, { recursive: true, force: true });
  }
});


test('voice mode: the gallery lists every piper voice and marks the one on disk', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'beecode-voice-gallery-'));
  const media = await mkdtemp(join(tmpdir(), 'beecode-voice-gallery-media-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  const previousHome = process.env.BEECODE_HOME;
  const previousMedia = process.env.BEECODE_MEDIA_HOME;
  process.env.BEECODE_HOME = home;
  process.env.BEECODE_MEDIA_HOME = media;

  const piper = toolchainComponent('piper');
  assert.ok(piper, 'the manifest must declare the piper engine');
  // One voice downloaded: the gallery has to report it as there without pretending the
  // other seventy-six are, because Get would then have nothing left to do.
  const models = join(home, 'toolchain', 'models');
  mkdirSync(models, { recursive: true });
  const weights = (piper.models ?? []).find((model) => model.file === `${PIPER_DEFAULT_VOICE}.onnx`);
  assert.ok(weights, 'the default voice is a manifest model');
  writeFileSync(join(models, weights.file), '');
  truncateSync(join(models, weights.file), weights.bytes);
  resetExecutableCache();

  try {
    const { BeeCodeService } = await import('./service');
    const { startHttpTransport } = await import('./transports/http');
    const service = await BeeCodeService.create({ transport: 'http', version: 'test', workspace });
    const transport = await startHttpTransport(service, { port: 0, token: 'test-token' });
    t.after(async () => {
      await transport.close();
      await service.shutdown();
    });
    const rpc = async (method: string, params: unknown = {}) => {
      const res = await fetch(`http://127.0.0.1:${transport.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      return (await res.json()) as { result?: unknown; error?: { message: string } };
    };

    const base = (await rpc('config.get')).result as BeeCodeConfig;
    const config = mediaConfig(voicePreset('http://127.0.0.1:1/v1'), true);
    const sections = config.media as Record<string, Record<string, unknown>>;
    sections.asr = { enabled: false };
    sections.tts = {
      enabled: true,
      presetId: LOCAL_MEDIA_PRESET,
      localEngine: 'piper',
      model: 'piper',
    };
    await rpc('config.set', { config: { ...base, ...config } as BeeCodeConfig });

    const gallery = (await rpc('media.voiceGallery')).result as MediaVoiceGallery;
    assert.equal(gallery.engine, 'piper');
    assert.equal(gallery.voices.length, PIPER_VOICES.length, 'the whole catalogue, installed or not');
    const installed = gallery.voices.filter((offer) => offer.installed);
    assert.deepEqual(
      installed.map((offer) => offer.voice),
      [PIPER_DEFAULT_VOICE],
      'only the voice that is on disk is marked installed',
    );
    assert.equal(installed[0].isDefault, true);
    assert.equal(gallery.voices.filter((offer) => offer.isDefault).length, 1);
    for (const offer of gallery.voices) {
      assert.ok(offer.bytes > 0, 'every row says what Get would download');
      assert.ok(offer.sampleRate >= 16000, 'and the rate it speaks at travels with it');
      assert.ok(offer.language.length > 2, 'the gallery groups rows by language');
      assert.ok(offer.name.length > 0, 'and names each voice for a human to pick');
    }
    const languages = new Set(gallery.voices.map((offer) => offer.language));
    assert.ok(languages.size >= 20, `a multilingual catalogue, not English only (${languages.size})`);

    // A sample is fetched by id, and nothing off the catalogue is a sample.
    const refused = await rpc('media.voicePreview', { voice: 'en_US-nobody-medium' });
    assert.match(refused.error?.message ?? '', /is not a voice the gallery offers/);

  } finally {
    if (previousHome === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previousHome;
    if (previousMedia === undefined) delete process.env.BEECODE_MEDIA_HOME;
    else process.env.BEECODE_MEDIA_HOME = previousMedia;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(media, { recursive: true, force: true });
  }
});