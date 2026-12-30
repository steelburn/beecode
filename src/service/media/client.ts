import type {
  MediaCapability,
  MediaConfig,
  MediaVoiceGallery,
  ModelPreset,
} from '../../shared/protocol';
import { isLocalMediaPreset } from '../../shared/mediaToolchain';
import type { LocalMedia, LocalVoices } from './local';
import { clientIdentifier } from '../llm/identity';
import { normalizeBaseUrl, resolveApiKey } from '../llm/types';

/**
 * The media pipeline (docs/media.md): speech to text, text to speech, image generation and
 * video generation.
 *
 * Every call rides an ordinary model preset: the preset supplies the endpoint and the
 * credential exactly as it does for the chat loop, so no media key is stored anywhere new.
 * The provider protocol assumed here is the OpenAI-compatible one (`/audio/transcriptions`,
 * `/audio/speech`, `/images/generations`, `/videos`), which is what every preset whose
 * baseUrl ends in `/v1` speaks.
 *
 * The client is transport-only: it returns bytes and metadata and never touches the disk.
 * Writing the file is the tool's job, so the client can be exercised with a fake fetch.
 */

/** A media call that could not be made: feature off, no preset, no key, or the provider refused. */
export class MediaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaError';
  }
}

export interface MediaClientDeps {
  config: MediaConfig;
  presets: readonly ModelPreset[];
  /** Injected by tests; the real client uses the global fetch. */
  fetch?: typeof fetch;
  /** The local provider, used when a capability names the `local` preset (no endpoint, no key). */
  local?: LocalMedia;
  /** Injected by tests: video polling needs a clock it can fast-forward. */
  sleep?: (ms: number) => Promise<void>;
}

/** Everything one call needs, resolved from the capability settings and its preset. */
export interface ResolvedMedia {
  capability: MediaCapability;
  preset: ModelPreset;
  /** Preset baseUrl without a trailing slash — requests are `${baseUrl}${path}`. */
  baseUrl: string;
  model: string;
  apiKey: string | undefined;
  voice?: string;
}

export interface TranscribeInput {
  data: Uint8Array;
  filename: string;
  mime: string;
  language?: string;
}

export interface TranscribeResult {
  text: string;
  model: string;
  /** The language the decoder used, when one was pinned, cached or detected. */
  language?: string;
  /** True when this run re-detected the language over the buffered audio (docs/asr-tiering.md). */
  languageDetected?: boolean;
}

export interface SpeakInput {
  text: string;
  /** Overrides the capability's configured voice. */
  voice?: string;
  /** `mp3` (default), `wav`, `opus`, `aac`, `flac` or `pcm`. */
  format?: string;
}

export interface MediaBytes {
  data: Uint8Array;
  extension: string;
  mime: string;
  model: string;
}

export interface SpeakResult extends MediaBytes {
  voice: string;
}

/** A reference file the model edits or conditions on: a picture or a clip, read by the caller. */
export interface MediaReference {
  data: Uint8Array;
  mime: string;
  name: string;
}

export interface ImageInput {
  prompt: string;
  /** Provider size string, e.g. `1024x1024`. */
  size?: string;
  /** Source image. When set the call is an edit: `POST /images/edits` as multipart. */
  image?: MediaReference;
}

export interface ImageResult extends MediaBytes {
  /** The prompt the provider actually used, when it rewrote ours. */
  revisedPrompt?: string;
}

export interface VideoInput {
  prompt: string;
  /** Clip length in seconds; the provider clamps to what its model allows. */
  seconds?: number;
  size?: string;
  /**
   * A reference the clip is conditioned on: an image (image-to-video) or a video
   * (video-to-video). Sent as multipart `input_reference`, the OpenAI-compatible field.
   */
  reference?: MediaReference;
  /** Overrides `media.videoTimeoutSeconds` for one call. */
  timeoutSeconds?: number;
}

export interface VideoResult extends MediaBytes {
  /** Provider-side render id, kept for the tool result so a slow render can be chased. */
  id: string;
  /** Seconds the render took, wall clock. */
  waitedSeconds: number;
}

/** Said when a capability names `local` but no local provider was wired in at all. */
const LOCAL_UNAVAILABLE =
  'the local provider is not available in this build — point the capability at a preset from models';

/** Audio/video containers keyed by the format name the TTS endpoint accepts. */
const SPEECH_FORMATS: Record<string, { extension: string; mime: string }> = {
  mp3: { extension: 'mp3', mime: 'audio/mpeg' },
  wav: { extension: 'wav', mime: 'audio/wav' },
  opus: { extension: 'opus', mime: 'audio/opus' },
  aac: { extension: 'aac', mime: 'audio/aac' },
  flac: { extension: 'flac', mime: 'audio/flac' },
  pcm: { extension: 'pcm', mime: 'audio/pcm' },
};

/**
 * Containers a refused request may fall back to, best first. `wav` leads: it is a header
 * plus PCM, so it is both the widest supported and the one a browser can play.
 * `pcm` is deliberately absent — raw samples with no header, which no audio element plays.
 */
const SPEECH_FALLBACKS = ['wav', 'mp3', 'opus', 'flac', 'aac'];

/**
 * The container to try instead, read out of the provider's own refusal — or undefined when
 * the failure has nothing to do with the container, so every other error surfaces as itself.
 */
export function nextSpeechFormat(error: unknown, tried: string): string | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (!/response_format|audio format|container/i.test(message)) return undefined;
  const quoted = (text: string): string[] =>
    [...text.matchAll(/'([a-z0-9]+)'/gi)].map((match) => match[1].toLowerCase());
  // "Use 'wav' or 'pcm'" is the provider naming its own alternatives — read that clause
  // first, so a container the message merely mentions is never mistaken for one it takes.
  const offer = /\buse\b([^.;]*)/i.exec(message);
  const offered = quoted(offer ? offer[1] : message);
  const usable = offered.filter((name) => name !== tried && name in SPEECH_FORMATS);
  const pick = SPEECH_FALLBACKS.find((name) => usable.includes(name));
  if (pick) return pick;
  // A refusal that names no container we know: anything is better than what just failed.
  return tried === 'wav' ? undefined : 'wav';
}


/** Video containers by file extension, for the content type the render endpoint returns. */
const VIDEO_MIMES: Record<string, string> = {
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
};

const IMAGE_MIMES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
};

export class MediaClient {
  private readonly config: MediaConfig;
  private readonly presets: readonly ModelPreset[];
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly local: LocalMedia | undefined;

  constructor(deps: MediaClientDeps) {
    this.config = deps.config;
    this.presets = deps.presets;
    this.local = deps.local;
    this.fetchImpl = deps.fetch ?? ((...args) => fetch(...args));
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** True when a capability is switched on and pointed at this machine, not at an endpoint. */
  private usesLocal(capability: MediaCapability): boolean {
    const settings = this.config[capability];
    return Boolean(settings?.enabled) && isLocalMediaPreset(settings.presetId);
  }

  /**
   * Local whisper and the local speakers serve speech only: they have nothing to say about
   * an image or a clip. Which speaker is local — the preset plus the engine switch — is
   * the capability's own settings, so they are passed on whole.
   */
  private localAvailable(capability: MediaCapability): boolean {
    if (capability !== 'asr' && capability !== 'tts') return false;
    return Boolean(this.local?.available(capability, this.config[capability]));
  }

  /** True when the capability is switched on and its provider can actually run. */
  enabled(capability: MediaCapability): boolean {
    const settings = this.config[capability];
    if (!settings?.enabled || !settings.presetId) return false;
    if (isLocalMediaPreset(settings.presetId)) return this.localAvailable(capability);
    return this.presets.some((preset) => preset.id === settings.presetId);
  }

  /**
   * The voices a local speaker can say, when text to speech runs on this machine and the
   * pack that holds them is installed. Absent for an endpoint, whose names are the fixed
   * OpenAI-compatible set, and for a local engine whose files are not on disk yet.
   */
  voicePack(): LocalVoices | undefined {
    if (!this.usesLocal('tts')) return undefined;
    return this.local?.voices('tts', this.config.tts);
  }
  /**
   * The voices a file-per-voice engine can offer, with what each costs and whether it is
   * on disk already (docs/voice-mode.md). Absent for an endpoint — there is no local
   * catalogue to browse — and for an engine that carries its voices in one pack.
   */
  gallery(): MediaVoiceGallery | undefined {
    if (!this.usesLocal('tts')) return undefined;
    return this.local?.gallery('tts', this.config.tts);
  }

  /**
   * piper's published sample for one voice, so the gallery can be heard before the weights
   * are fetched. Only a local engine has samples to give.
   */
  async preview(
    voice: string,
  ): Promise<{ data: Uint8Array; mime: string; voice: string; cached: boolean }> {
    if (!this.usesLocal('tts')) {
      throw new MediaError(
        'voice previews come from the local piper voices — text to speech points at an endpoint',
      );
    }
    if (!this.local) throw new MediaError(LOCAL_UNAVAILABLE);
    return this.local.preview(voice);
  }

  /** Capabilities the tools should be registered for. */
  enabledCapabilities(): MediaCapability[] {
    const capabilities: MediaCapability[] = ['asr', 'tts', 'image', 'video'];
    return capabilities.filter((capability) => this.enabled(capability));
  }

  /**
   * Resolve one capability to its endpoint. Everything the model could get wrong is turned
   * into one actionable sentence here rather than a bare 401 from the provider later.
   */
  resolve(capability: MediaCapability): ResolvedMedia {
    const settings = this.config[capability];
    if (!settings?.enabled) {
      throw new MediaError(
        `media capability "${capability}" is switched off — enable it in Settings → Media (${capability}.enabled)`,
      );
    }
    if (!settings.presetId) {
      throw new MediaError(
        `media capability "${capability}" has no preset — set media.${capability}.presetId to a preset id from models`,
      );
    }
    if (isLocalMediaPreset(settings.presetId)) {
      throw new MediaError(
        `media capability "${capability}" is set to the local provider, which serves speech only ` +
          '(asr and tts) — point this capability at a preset from models',
      );
    }
    const preset = this.presets.find((candidate) => candidate.id === settings.presetId);
    if (!preset) {
      throw new MediaError(
        `media capability "${capability}" points at preset "${settings.presetId}", which no longer exists in models`,
      );
    }
    let apiKey: string | undefined;
    try {
      apiKey = resolveApiKey(preset);
    } catch (error) {
      throw new MediaError(
        `media capability "${capability}" has no usable key for preset "${preset.id}": ${(error as Error).message}`,
      );
    }
    const resolved: ResolvedMedia = {
      capability,
      preset,
      baseUrl: normalizeBaseUrl(preset),
      model: settings.model?.trim() || preset.model,
      apiKey,
    };
    const voice = settings.voice?.trim();
    if (voice) resolved.voice = voice;
    return resolved;
  }

  /** Speech to text. `POST /audio/transcriptions` with the audio as multipart form data. */
  async transcribe(input: TranscribeInput, signal?: AbortSignal): Promise<TranscribeResult> {
    if (this.usesLocal('asr')) {
      if (!this.local) throw new MediaError(LOCAL_UNAVAILABLE);
      // The ASR capability settings carry the model override, pinned language and accuracy
      // toggle the local provider needs (docs/asr-tiering.md).
      return this.local.transcribe(input, this.config.asr, signal);
    }
    const target = this.resolve('asr');
    const form = new FormData();
    const bytes = new Uint8Array(input.data);
    form.append('file', new Blob([bytes], { type: input.mime }), input.filename);
    form.append('model', target.model);
    form.append('response_format', 'json');
    if (input.language) form.append('language', input.language);

    const response = await this.send(target, '/audio/transcriptions', { method: 'POST', body: form }, signal);
    const body = await response.text();
    const text = parseTranscript(body);
    if (text === undefined) {
      throw new MediaError(`speech-to-text returned no text (model ${target.model})`);
    }
    return { text, model: target.model };
  }

  /**
   * Text to speech. `POST /audio/speech` — the provider answers with the audio bytes.
   *
   * Not every backend speaks the container we would pick: one answers 400 "response_format
   * 'mp3' is not supported by DeepSeek TTS. Use 'wav' or 'pcm'." The refusal names its own
   * alternatives, so one retry in a container the provider does support costs one extra
   * request and no configuration.
   */
  async speak(input: SpeakInput, signal?: AbortSignal): Promise<SpeakResult> {
    if (this.usesLocal('tts')) {
      if (!this.local) throw new MediaError(LOCAL_UNAVAILABLE);
      return this.local.speak(input, this.config.tts, signal);
    }
    const target = this.resolve('tts');
    const voice = input.voice?.trim() || target.voice || 'alloy';
    const asked = (input.format ?? 'mp3').toLowerCase();
    const first = asked in SPEECH_FORMATS ? asked : 'mp3';
    try {
      return await this.speakIn(target, input.text, voice, first, signal);
    } catch (error) {
      const retry = nextSpeechFormat(error, first);
      if (!retry) throw error;
      return this.speakIn(target, input.text, voice, retry, signal);
    }
  }

  private async speakIn(
    target: ResolvedMedia,
    text: string,
    voice: string,
    format: string,
    signal?: AbortSignal,
  ): Promise<SpeakResult> {
    const container = SPEECH_FORMATS[format] ?? SPEECH_FORMATS.mp3;
    const response = await this.send(
      target,
      '/audio/speech',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: target.model, input: text, voice, response_format: format }),
      },
      signal,
    );
    const data = new Uint8Array(await response.arrayBuffer());
    if (data.byteLength === 0) {
      throw new MediaError(`text-to-speech returned an empty body (model ${target.model})`);
    }
    return { data, extension: container.extension, mime: container.mime, model: target.model, voice };
  }

  /**
   * Image generation or edit. `POST /images/generations` — base64 in the body, or a URL we
   * fetch. With `input.image` it is an edit: `POST /images/edits`, multipart, the
   * OpenAI-compatible shape LiteLLM and most gateways accept.
   */
  async image(input: ImageInput, signal?: AbortSignal): Promise<ImageResult> {
    const target = this.resolve('image');
    let response: Response;
    if (input.image) {
      const form = new FormData();
      form.set('model', target.model);
      form.set('prompt', input.prompt);
      form.set('n', '1');
      if (input.size) form.set('size', input.size);
      form.set(
        'image',
        new Blob([input.image.data as BlobPart], { type: input.image.mime }),
        input.image.name,
      );
      // No Content-Type here: fetch sets the multipart boundary itself.
      response = await this.send(target, '/images/edits', { method: 'POST', body: form }, signal);
    } else {
      const payload: Record<string, unknown> = { model: target.model, prompt: input.prompt, n: 1 };
      if (input.size) payload.size = input.size;
      response = await this.send(
        target,
        '/images/generations',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        signal,
      );
    }
    const body = (await this.parseJson(response, '/images/generations')) as {
      data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string }>;
    };
    const first = body.data?.[0];
    if (!first) throw new MediaError(`image generation returned no image (model ${target.model})`);

    let data: Uint8Array;
    let format = 'png';
    let mime = IMAGE_MIMES.png;
    if (first.b64_json) {
      data = new Uint8Array(Buffer.from(first.b64_json, 'base64'));
    } else if (first.url) {
      // The URL is short-lived and pre-signed, so it is fetched without the Authorization
      // header — sending the key to a CDN would leak it outside the configured endpoint.
      const download = await this.fetchImpl(first.url, signal ? { signal } : {});
      if (!download.ok) {
        throw new MediaError(`image download failed: ${download.status} ${download.statusText}`.trim());
      }
      mime = download.headers?.get?.('content-type')?.split(';')[0]?.trim() || mime;
      format = Object.keys(IMAGE_MIMES).find((key) => IMAGE_MIMES[key] === mime) ?? format;
      data = new Uint8Array(await download.arrayBuffer());
    } else {
      throw new MediaError(`image generation returned neither b64_json nor url (model ${target.model})`);
    }
    const result: ImageResult = { data, extension: format, mime, model: target.model };
    if (first.revised_prompt) result.revisedPrompt = first.revised_prompt;
    return result;
  }

  /**
   * Video generation. `POST /videos` starts a render, `GET /videos/{id}` reports progress and
   * `GET /videos/{id}/content` downloads the finished clip. Rendering takes minutes, so the
   * poll interval and the overall wait come from `media.videoPollSeconds` / `videoTimeoutSeconds`.
   */
  async video(input: VideoInput, signal?: AbortSignal): Promise<VideoResult> {
    const target = this.resolve('video');
    const startedAt = Date.now();
    let started: Response;
    if (input.reference) {
      const form = new FormData();
      form.set('model', target.model);
      form.set('prompt', input.prompt);
      if (typeof input.seconds === 'number') form.set('seconds', String(input.seconds));
      if (input.size) form.set('size', input.size);
      form.set(
        'input_reference',
        new Blob([input.reference.data as BlobPart], { type: input.reference.mime }),
        input.reference.name,
      );
      // No Content-Type here: fetch sets the multipart boundary itself.
      started = await this.send(target, '/videos', { method: 'POST', body: form }, signal);
    } else {
      const payload: Record<string, unknown> = { model: target.model, prompt: input.prompt };
      if (typeof input.seconds === 'number') payload.seconds = input.seconds;
      if (input.size) payload.size = input.size;
      started = await this.send(
        target,
        '/videos',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
        signal,
      );
    }
    const created = (await this.parseJson(started, '/videos')) as { id?: string; status?: string; error?: { message?: string } };
    const id = created.id;
    if (!id) {
      throw new MediaError(
        `video generation did not return a render id (model ${target.model}): ${created.error?.message ?? 'no id in response'}`,
      );
    }

    const pollMs = Math.max(1, this.config.videoPollSeconds) * 1000;
    const timeoutSeconds = Math.max(1, input.timeoutSeconds ?? this.config.videoTimeoutSeconds);
    const deadline = startedAt + timeoutSeconds * 1000;
    let status = (created.status ?? 'queued').toLowerCase();
    while (status !== 'completed' && status !== 'succeeded') {
      if (status === 'failed' || status === 'cancelled' || status === 'error') {
        throw new MediaError(`video render ${id} ${status} (model ${target.model})`);
      }
      if (Date.now() >= deadline) {
        throw new MediaError(
          `video render ${id} did not finish in ${timeoutSeconds}s` +
            ` — it may still complete provider-side; raise media.videoTimeoutSeconds to wait longer`,
        );
      }
      if (signal?.aborted) {
        throw new MediaError(`video render ${id} was cancelled before it finished (model ${target.model})`);
      }
      await this.sleep(pollMs);
      const poll = await this.send(target, `/videos/${encodeURIComponent(id)}`, { method: 'GET' }, signal);
      const state = (await this.parseJson(poll, `/videos/${encodeURIComponent(id)}`)) as { status?: string; error?: { message?: string } };
      if (state.error?.message) {
        throw new MediaError(`video render ${id} failed: ${state.error.message}`);
      }
      status = (state.status ?? status).toLowerCase();
    }

    const content = await this.send(
      target,
      `/videos/${encodeURIComponent(id)}/content`,
      { method: 'GET' },
      signal,
    );
    const data = new Uint8Array(await content.arrayBuffer());
    if (data.byteLength === 0) throw new MediaError(`video render ${id} produced an empty file`);
    const mime = content.headers?.get?.('content-type')?.split(';')[0]?.trim() || VIDEO_MIMES.mp4;
    const extension = Object.keys(VIDEO_MIMES).find((key) => VIDEO_MIMES[key] === mime) ?? 'mp4';
    return {
      data,
      extension,
      mime,
      model: target.model,
      id,
      waitedSeconds: Math.round((Date.now() - startedAt) / 1000),
    };
  }

  /**
   * Parse a provider JSON body. A proxy error page or an empty answer becomes a readable
   * MediaError that names the route, not a raw SyntaxError.
   */
  private async parseJson<T = unknown>(response: Response, path: string): Promise<T> {
    const text = await response.text().catch(() => '');
    try {
      return JSON.parse(text) as T;
    } catch {
      const snippet = text.trim().slice(0, 200);
      throw new MediaError(`${path} returned a non-JSON body${snippet ? `: ${snippet}` : ' (empty)'}`);
    }
  }

  /** One authenticated JSON/binary request, with the provider's error text kept readable. */
  private async send(
    target: ResolvedMedia,
    path: string,
    init: RequestInit,
    signal?: AbortSignal,
  ): Promise<Response> {
    const url = `${target.baseUrl}${path}`;
    const headers = new Headers(init.headers);
    // Media rides the same presets as chat, so it names the client the same way.
    if (!headers.has('user-agent')) headers.set('user-agent', clientIdentifier());
    if (target.apiKey) headers.set('Authorization', `Bearer ${target.apiKey}`);
    const response = await this.fetchImpl(url, { ...init, headers, signal: signal ?? init.signal });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      const detail = body.trim().slice(0, 400);
      throw new MediaError(
        `${target.capability} request to ${path} failed: ${response.status} ${response.statusText}` +
          (detail ? ` — ${detail}` : ''),
      );
    }
    return response;
  }
}

/** The transcript: JSON `{ text }` normally, or a bare string when the provider answers plainly. */
function parseTranscript(body: string): string | undefined {
  const trimmed = body.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as { text?: unknown };
    if (typeof parsed.text === 'string') return parsed.text;
  } catch {
    // Not JSON: some OpenAI-compatible servers answer `text/plain` despite response_format=json.
  }
  return trimmed;
}
