import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultConfig } from '../../shared/defaults';
import type { MediaCapabilityConfig, MediaConfig, ModelPreset } from '../../shared/protocol';
import { LOCAL_KOKORO_MEDIA_PRESET, LOCAL_MEDIA_PRESET } from '../../shared/mediaToolchain';
import { MediaClient, MediaError, nextSpeechFormat } from './client';
import type { LocalMedia } from './local';

const KEY_ENV = 'BEECODE_MEDIA_TEST_KEY';

function preset(overrides: Partial<ModelPreset> = {}): ModelPreset {
  return {
    id: 'media',
    label: 'Media preset',
    provider: 'openai',
    model: 'gpt-4o',
    baseUrl: 'https://api.example.com/v1',
    apiKeyEnv: KEY_ENV,
    ...overrides,
  };
}

/** A capability that is on and points at the given preset id. */
function capability(overrides: Partial<MediaCapabilityConfig> = {}): MediaCapabilityConfig {
  return { enabled: true, presetId: 'media', model: 'whisper-1', ...overrides };
}

function mediaConfig(overrides: Partial<MediaConfig> = {}): MediaConfig {
  return {
    ...defaultConfig().media,
    asr: capability(),
    tts: capability({ model: 'tts-1', voice: 'nova' }),
    image: capability({ model: 'gpt-image-1' }),
    video: capability({ model: 'sora-2' }),
    videoPollSeconds: 1,
    ...overrides,
  };
}

/** Records every request and answers from a queue of responses. */
function recorder(responses: Array<() => Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected request ${String(input)}`);
    return next();
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function json(body: unknown, status = 200): () => Response {
  return () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function binary(bytes: Uint8Array, mime: string): () => Response {
  // ArrayBuffer rather than the view: `Response` takes a body, not a typed array view.
  return () => new Response(new Uint8Array(bytes).buffer as ArrayBuffer, { status: 200, headers: { 'content-type': mime } });
}

function withKey(): () => void {
  const previous = process.env[KEY_ENV];
  process.env[KEY_ENV] = 'sk-test-key';
  return () => {
    if (previous === undefined) delete process.env[KEY_ENV];
    else process.env[KEY_ENV] = previous;
  };
}

test('media client: a capability needs its switch, a preset id and a live preset', () => {
  const restore = withKey();
  try {
    const client = new MediaClient({
      config: mediaConfig({
        asr: { enabled: true, presetId: 'media' },
        tts: { enabled: false, presetId: 'media' },
        image: { enabled: true, presetId: 'gone' },
        video: { enabled: true },
      }),
      presets: [preset()],
    });
    assert.deepEqual(client.enabledCapabilities(), ['asr'], 'only the usable capability is offered');
    assert.equal(client.enabled('asr'), true);
    assert.equal(client.enabled('tts'), false);
    assert.equal(client.enabled('image'), false, 'a preset that no longer exists registers nothing');
    assert.equal(client.enabled('video'), false, 'a capability without a preset registers nothing');

    // The resolved model falls back to the preset's chat model when the capability names none.
    assert.equal(client.resolve('asr').model, 'gpt-4o');
    assert.equal(client.resolve('asr').baseUrl, 'https://api.example.com/v1');
  } finally {
    restore();
  }
});

test('media client: every refusal names what to set', () => {
  const restore = withKey();
  try {
    const off = new MediaClient({ config: mediaConfig({ asr: { enabled: false } }), presets: [preset()] });
    assert.throws(() => off.resolve('asr'), /switched off/);
    const noPreset = new MediaClient({ config: mediaConfig({ asr: { enabled: true } }), presets: [preset()] });
    assert.throws(() => noPreset.resolve('asr'), /no preset/);
    const stale = new MediaClient({
      config: mediaConfig({ asr: { enabled: true, presetId: 'other' } }),
      presets: [preset()],
    });
    assert.throws(() => stale.resolve('asr'), /no longer exists/);
    const keyless = new MediaClient({
      config: mediaConfig({ asr: capability({ presetId: 'media' }) }),
      presets: [preset({ apiKeyEnv: 'BEECODE_MEDIA_ABSENT_KEY' })],
    });
    assert.throws(() => keyless.resolve('asr'), /no usable key/);
  } finally {
    restore();
  }
});

test('media client: speech to text posts multipart audio to /audio/transcriptions', async () => {
  const restore = withKey();
  try {
    const { calls, fetchImpl } = recorder([json({ text: 'hello there' })]);
    const client = new MediaClient({ config: mediaConfig(), presets: [preset()], fetch: fetchImpl });
    const result = await client.transcribe({
      data: new Uint8Array([1, 2, 3]),
      filename: 'note.mp3',
      mime: 'audio/mpeg',
      language: 'en',
    });
    assert.deepEqual(result, { text: 'hello there', model: 'whisper-1' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.example.com/v1/audio/transcriptions');
    const headers = calls[0].init.headers as Headers;
    assert.equal(headers.get('Authorization'), 'Bearer sk-test-key');
    const form = calls[0].init.body as FormData;
    assert.equal(form.get('model'), 'whisper-1');
    assert.equal(form.get('language'), 'en');
    assert.equal(form.get('response_format'), 'json');
    assert.ok(form.get('file'), 'the audio is uploaded as a file part');
  } finally {
    restore();
  }
});

test('media client: a plain-text transcription answer is still a transcript', async () => {
  const restore = withKey();
  try {
    const { fetchImpl } = recorder([() => new Response('just words', { status: 200 })]);
    const client = new MediaClient({ config: mediaConfig(), presets: [preset()], fetch: fetchImpl });
    const result = await client.transcribe({
      data: new Uint8Array([1]),
      filename: 'a.wav',
      mime: 'audio/wav',
    });
    assert.equal(result.text, 'just words');
  } finally {
    restore();
  }
});

test('media client: text to speech returns the bytes and the container they are in', async () => {
  const restore = withKey();
  try {
    const audio = new Uint8Array([9, 9, 9]);
    const { calls, fetchImpl } = recorder([binary(audio, 'audio/mpeg')]);
    const client = new MediaClient({ config: mediaConfig(), presets: [preset()], fetch: fetchImpl });
    const result = await client.speak({ text: 'good morning' });
    assert.equal(result.extension, 'mp3');
    assert.equal(result.mime, 'audio/mpeg');
    assert.equal(result.voice, 'nova', 'the capability voice is the default');
    assert.equal(result.data.byteLength, 3);
    const body = JSON.parse(String(calls[0].init.body)) as Record<string, unknown>;
    assert.deepEqual(body, {
      model: 'tts-1',
      input: 'good morning',
      voice: 'nova',
      response_format: 'mp3',
    });

    const wav = new MediaClient({
      config: mediaConfig(),
      presets: [preset()],
      fetch: recorder([binary(audio, 'audio/wav')]).fetchImpl,
    });
    const spelled = await wav.speak({ text: 'hi', voice: 'alloy', format: 'wav' });
    assert.equal(spelled.extension, 'wav');
    assert.equal(spelled.voice, 'alloy', 'the argument wins over the configured voice');
  } finally {
    restore();
  }
});

test('media client: an image is decoded from b64_json, and a url is fetched without the key', async () => {
  const restore = withKey();
  try {
    const png = Buffer.from('89504e47', 'hex');
    const { calls, fetchImpl } = recorder([
      json({ data: [{ b64_json: png.toString('base64'), revised_prompt: 'a red cube' }] }),
    ]);
    const client = new MediaClient({ config: mediaConfig(), presets: [preset()], fetch: fetchImpl });
    const inline = await client.image({ prompt: 'a cube', size: '1024x1024' });
    assert.equal(inline.extension, 'png');
    assert.equal(inline.revisedPrompt, 'a red cube');
    assert.equal(inline.data.byteLength, 4);
    const body = JSON.parse(String(calls[0].init.body)) as Record<string, unknown>;
    assert.deepEqual(body, { model: 'gpt-image-1', prompt: 'a cube', n: 1, size: '1024x1024' });

    const hosted = new MediaClient({
      config: mediaConfig(),
      presets: [preset()],
      fetch: recorder([
        json({ data: [{ url: 'https://cdn.example.com/out.jpg' }] }),
        binary(new Uint8Array([1, 2]), 'image/jpeg'),
      ]).fetchImpl,
    });
    const remote = await hosted.image({ prompt: 'a cube' });
    assert.equal(remote.extension, 'jpg');
    assert.equal(remote.mime, 'image/jpeg');
  } finally {
    restore();
  }
});

test('media client: the image download carries no Authorization header', async () => {
  const restore = withKey();
  try {
    const calls: Array<{ url: string; headers: Headers }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), headers: new Headers(init?.headers) });
      if (String(input).startsWith('https://cdn.'))
        return new Response(new Uint8Array([1]), { status: 200, headers: { 'content-type': 'image/png' } });
      return new Response(JSON.stringify({ data: [{ url: 'https://cdn.example.com/a.png' }] }), { status: 200 });
    }) as typeof fetch;
    const client = new MediaClient({ config: mediaConfig(), presets: [preset()], fetch: fetchImpl });
    await client.image({ prompt: 'x' });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].headers.get('Authorization'), 'Bearer sk-test-key');
    assert.equal(calls[1].headers.get('Authorization'), null, 'a pre-signed CDN url must not see the key');
    assert.match(calls[0].headers.get('user-agent') ?? '', /^beecode\/\d+\.\d+\.\d+/, 'the provider call names beeCode and its version');
  } finally {
    restore();
  }
});

test('media client: video polls until the render completes, then downloads the clip', async () => {
  const restore = withKey();
  try {
    const polls: number[] = [];
    const { calls, fetchImpl } = recorder([
      json({ id: 'vid-1', status: 'queued' }),
      json({ id: 'vid-1', status: 'in_progress' }),
      json({ id: 'vid-1', status: 'completed' }),
      binary(new Uint8Array([0, 1, 2, 3]), 'video/mp4'),
    ]);
    const client = new MediaClient({
      config: mediaConfig(),
      presets: [preset()],
      fetch: fetchImpl,
      sleep: async (ms) => {
        polls.push(ms);
      },
    });
    const result = await client.video({ prompt: 'a cat surfing', seconds: 4 });
    assert.equal(result.id, 'vid-1');
    assert.equal(result.extension, 'mp4');
    assert.equal(result.data.byteLength, 4);
    assert.deepEqual(polls, [1000, 1000], 'one poll interval per pending status');
    assert.deepEqual(
      calls.map((call) => `${call.init.method ?? 'GET'} ${call.url}`),
      [
        'POST https://api.example.com/v1/videos',
        'GET https://api.example.com/v1/videos/vid-1',
        'GET https://api.example.com/v1/videos/vid-1',
        'GET https://api.example.com/v1/videos/vid-1/content',
      ],
    );
    const body = JSON.parse(String(calls[0].init.body)) as Record<string, unknown>;
    assert.deepEqual(body, { model: 'sora-2', prompt: 'a cat surfing', seconds: 4 });
  } finally {
    restore();
  }
});

test('media client: a failed video render ends the wait with the provider’s own words', async () => {
  const restore = withKey();
  try {
    const { fetchImpl } = recorder([json({ id: 'vid-2', status: 'queued' }), json({ id: 'vid-2', status: 'failed' })]);
    const client = new MediaClient({
      config: mediaConfig(),
      presets: [preset()],
      fetch: fetchImpl,
      sleep: async () => {},
    });
    await assert.rejects(() => client.video({ prompt: 'x' }), /vid-2 failed/);
  } finally {
    restore();
  }
});

test('media client: a provider error keeps its status and body, and never the key', async () => {
  const restore = withKey();
  try {
    const { fetchImpl } = recorder([
      () => new Response(JSON.stringify({ error: { message: 'invalid model' } }), { status: 400, statusText: 'Bad Request' }),
    ]);
    const client = new MediaClient({ config: mediaConfig(), presets: [preset()], fetch: fetchImpl });
    const error = await client.image({ prompt: 'x' }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    assert.ok(error instanceof MediaError);
    assert.match((error as Error).message, /image request to \/images\/generations failed: 400 Bad Request/);
    assert.match((error as Error).message, /invalid model/);
    assert.equal((error as Error).message.includes('sk-test-key'), false);
  } finally {
    restore();
  }
});

test('media client: a refused container is retried in the one the provider names', async () => {
  const restore = withKey();
  try {
    const audio = new Uint8Array([1, 2, 3, 4]);
    const { calls, fetchImpl } = recorder([
      json(
        {
          error: {
            message:
              "litellm.BadRequestError: OpenAIException - Error code: 400 - {'detail': " +
              "\"response_format 'mp3' is not supported by DeepSeek TTS. Use 'wav' or 'pcm'.\"}",
          },
        },
        400,
      ),
      binary(audio, 'audio/wav'),
    ]);
    const client = new MediaClient({ config: mediaConfig(), presets: [preset()], fetch: fetchImpl });
    const result = await client.speak({ text: 'good morning' });

    assert.equal(result.extension, 'wav', 'the retry answered, not the refusal');
    assert.equal(result.mime, 'audio/wav');
    assert.equal(result.data.byteLength, 4);
    assert.equal(calls.length, 2, 'one extra request, no more');
    const retried = JSON.parse(String(calls[1].init.body)) as Record<string, unknown>;
    assert.equal(retried.response_format, 'wav', 'pcm is skipped: a browser cannot play raw samples');
    assert.equal(retried.input, 'good morning', 'only the container changed');
  } finally {
    restore();
  }
});

test('media client: a refusal that names no container is not retried', async () => {
  const restore = withKey();
  try {
    const { calls, fetchImpl } = recorder([
      json({ error: { message: 'model group tts is not available' } }, 400),
    ]);
    const client = new MediaClient({ config: mediaConfig(), presets: [preset()], fetch: fetchImpl });
    await assert.rejects(() => client.speak({ text: 'hi' }), /400/);
    assert.equal(calls.length, 1, 'a provider failure is reported as itself');
  } finally {
    restore();
  }
});

test('nextSpeechFormat reads the provider refusal, and ignores everything else', () => {
  const refusal = new Error(
    "tts request to /audio/speech failed: 400 Bad Request — response_format 'mp3' is not supported by DeepSeek TTS. Use 'wav' or 'pcm'.",
  );
  assert.equal(nextSpeechFormat(refusal, 'mp3'), 'wav');
  assert.equal(nextSpeechFormat(refusal, 'wav'), undefined, 'never asks for what just failed');
  assert.equal(
    nextSpeechFormat(new Error("response_format 'wav' is not supported. Use 'opus'."), 'wav'),
    'opus',
  );
  assert.equal(
    nextSpeechFormat(new Error("response_format 'flac' is not supported. Use 'pcm' or 'opus'."), 'flac'),
    'opus',
  );
  assert.equal(
    nextSpeechFormat(new Error("'mp3' is not a supported audio format"), 'mp3'),
    'wav',
    'a refusal that offers nothing still names a format',
  );
  assert.equal(nextSpeechFormat(new Error('401 Unauthorized'), 'mp3'), undefined);
  assert.equal(nextSpeechFormat('boom', 'mp3'), undefined, 'a bare string is not a format refusal');
});

/** A stand-in for the local provider: no whisper, no piper, no spawn. */
function localStub(ready: { asr?: boolean; tts?: boolean } = { asr: true, tts: true }) {
  const calls: string[] = [];
  /** The provider is handed the capability's settings whole, so record them the way it sees them. */
  const label = (settings?: { presetId?: string; localEngine?: string }): string =>
    `${settings?.presetId ?? '-'}${settings?.localEngine ? `+${settings.localEngine}` : ''}`;
  const stub = {
    available: (
      capability: 'asr' | 'tts',
      settings?: { presetId?: string; localEngine?: string },
    ) => {
      calls.push(`available ${capability} ${label(settings)}`);
      return Boolean(ready[capability]);
    },
    transcribe: async (input: { filename: string; language?: string }) => {
      calls.push(`transcribe ${input.filename} ${input.language ?? '-'}`);
      return { text: 'spoken words', model: 'ggml-base.en' };
    },
    speak: async (
      input: { text: string; voice?: string },
      settings?: { presetId?: string; localEngine?: string },
    ) => {
      calls.push(`speak ${input.text} ${input.voice ?? '-'} ${label(settings)}`);
      return {
        data: new Uint8Array([7, 7]),
        extension: 'wav',
        mime: 'audio/wav',
        model: 'en_US-lessac-medium',
        voice: 'en_US-lessac-medium',
      };
    },
  };
  return { calls, local: stub as unknown as LocalMedia };
}

/** Any call at all is a bug: the local provider must not touch the network. */
const noNetwork = (() => {
  throw new Error('local speech must not open a connection');
}) as unknown as typeof fetch;

test('local: speech capabilities need no preset, no endpoint and no key', async () => {
  const { calls, local } = localStub();
  const client = new MediaClient({
    config: mediaConfig({
      asr: capability({ presetId: LOCAL_MEDIA_PRESET }),
      tts: capability({ presetId: LOCAL_MEDIA_PRESET }),
      image: capability({ enabled: false }),
      video: capability({ enabled: false }),
    }),
    presets: [],
    fetch: noNetwork,
    local,
  });
  assert.equal(client.enabled('asr'), true, 'local whisper counts as usable with no preset configured');
  assert.equal(client.enabled('tts'), true);
  assert.deepEqual(client.enabledCapabilities().sort(), ['asr', 'tts'], 'nothing is offered for image or video');

  const heard = await client.transcribe({
    data: new Uint8Array([1, 2, 3]),
    filename: 'clip.wav',
    mime: 'audio/wav',
    language: 'en',
  });
  assert.deepEqual(heard, { text: 'spoken words', model: 'ggml-base.en' });

  const spoken = await client.speak({ text: 'hello there', format: 'wav' });
  assert.equal(spoken.extension, 'wav');
  assert.equal(spoken.voice, 'en_US-lessac-medium');
  assert.deepEqual(
    calls.filter((call) => !call.startsWith('available ')),
    ['transcribe clip.wav en', 'speak hello there - local'],
    'both halves ran on this machine',
  );
});

test('local: image and video stay unavailable and say why when called anyway', async () => {
  const { local } = localStub();
  const client = new MediaClient({
    config: mediaConfig({
      image: capability({ presetId: LOCAL_MEDIA_PRESET, model: 'gpt-image-1' }),
      video: capability({ presetId: LOCAL_MEDIA_PRESET, model: 'sora-2' }),
    }),
    presets: [preset()],
    fetch: noNetwork,
    local,
  });
  assert.equal(client.enabled('image'), false, 'whisper and piper draw no pictures');
  assert.equal(client.enabled('video'), false);
  await assert.rejects(() => client.image({ prompt: 'a cat' }), /serves speech only/);
  await assert.rejects(() => client.video({ prompt: 'a cat' }), /serves speech only/);
});

test('local: a capability whose halves are not on disk is not offered, and an unwired provider says so', async () => {
  const { local } = localStub({ asr: false, tts: false });
  const missing = new MediaClient({
    config: mediaConfig({
      asr: capability({ presetId: LOCAL_MEDIA_PRESET }),
      tts: capability({ presetId: LOCAL_MEDIA_PRESET }),
    }),
    presets: [],
    fetch: noNetwork,
    local,
  });
  assert.equal(missing.enabled('asr'), false, 'no weights yet means the capability is not advertised');
  assert.deepEqual(missing.enabledCapabilities(), []);

  const unwired = new MediaClient({
    config: mediaConfig({ asr: capability({ presetId: LOCAL_MEDIA_PRESET }) }),
    presets: [],
    fetch: noNetwork,
  });
  await assert.rejects(
    () => unwired.transcribe({ data: new Uint8Array([1]), filename: 'a.wav', mime: 'audio/wav' }),
    /local provider is not available in this build/,
  );
});

test('media client: an image with a reference is an edit — multipart to /images/edits', async () => {
  const restore = withKey();
  try {
    const png = Buffer.from('89504e47', 'hex');
    const { calls, fetchImpl } = recorder([json({ data: [{ b64_json: png.toString('base64') }] })]);
    const client = new MediaClient({ config: mediaConfig(), presets: [preset()], fetch: fetchImpl });
    const result = await client.image({
      prompt: 'make it night',
      size: '1024x1024',
      image: { data: new Uint8Array([137, 80, 78, 71]), mime: 'image/png', name: 'source.png' },
    });
    assert.equal(calls[0].url, 'https://api.example.com/v1/images/edits');
    assert.ok(calls[0].init.body instanceof FormData, 'the edit body is multipart');
    assert.equal(new Headers(calls[0].init.headers).get('content-type'), null, 'fetch sets the boundary');
    const form = calls[0].init.body as FormData;
    assert.equal(form.get('model'), 'gpt-image-1');
    assert.equal(form.get('prompt'), 'make it night');
    assert.equal(form.get('size'), '1024x1024');
    assert.ok(form.get('image') instanceof Blob, 'the source image is a file part');
    assert.equal(result.extension, 'png');
  } finally {
    restore();
  }
});

test('media client: an image without a reference still posts JSON to /images/generations', async () => {
  const restore = withKey();
  try {
    const { calls, fetchImpl } = recorder([json({ data: [{ b64_json: Buffer.from('89504e47', 'hex').toString('base64') }] })]);
    const client = new MediaClient({ config: mediaConfig(), presets: [preset()], fetch: fetchImpl });
    await client.image({ prompt: 'a cat' });
    assert.equal(calls[0].url, 'https://api.example.com/v1/images/generations');
    assert.equal(typeof calls[0].init.body, 'string');
  } finally {
    restore();
  }
});

test('media client: a video with a reference posts multipart input_reference to /videos', async () => {
  const restore = withKey();
  try {
    const { calls, fetchImpl } = recorder([
      json({ id: 'vid-9', status: 'completed' }),
      binary(new Uint8Array([0, 0, 0, 24]), 'video/mp4'),
    ]);
    const client = new MediaClient({ config: mediaConfig(), presets: [preset()], fetch: fetchImpl, sleep: async () => {} });
    await client.video({
      prompt: 'the same scene at dusk',
      seconds: 4,
      reference: { data: new Uint8Array([1, 2, 3]), mime: 'video/mp4', name: 'clip.mp4' },
    });
    assert.equal(calls[0].url, 'https://api.example.com/v1/videos');
    assert.ok(calls[0].init.body instanceof FormData, 'the video body is multipart');
    const form = calls[0].init.body as FormData;
    assert.equal(form.get('prompt'), 'the same scene at dusk');
    assert.equal(form.get('seconds'), '4');
    assert.ok(form.get('input_reference') instanceof Blob, 'the reference is the input_reference part');
  } finally {
    restore();
  }
});

test('local: the engine switch reaches the provider, and a legacy preset id still does', async () => {
  const cases: Array<{ settings: Partial<MediaCapabilityConfig>; label: string }> = [
    { settings: { presetId: LOCAL_MEDIA_PRESET }, label: LOCAL_MEDIA_PRESET },
    {
      settings: { presetId: LOCAL_MEDIA_PRESET, localEngine: 'kokoro' },
      label: `${LOCAL_MEDIA_PRESET}+kokoro`,
    },
    { settings: { presetId: LOCAL_KOKORO_MEDIA_PRESET }, label: LOCAL_KOKORO_MEDIA_PRESET },
  ];
  for (const { settings, label } of cases) {
    const { calls, local } = localStub();
    const client = new MediaClient({
      config: mediaConfig({
        asr: capability({ presetId: LOCAL_MEDIA_PRESET }),
        tts: { ...capability(settings), voice: 'af_heart' },
      }),
      presets: [],
      local,
      fetch: noNetwork,
    });
    assert.equal(client.enabled('tts'), true, `${label} counts as a local capability`);
    const spoken = await client.speak({ text: 'hello there', voice: 'af_heart' });
    assert.equal(spoken.mime, 'audio/wav');
    assert.deepEqual(
      calls,
      [`available tts ${label}`, `speak hello there af_heart ${label}`],
      `${label} reaches the provider, which is where the engine is chosen`,
    );
  }
});
