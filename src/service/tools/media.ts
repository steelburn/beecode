/**
 * The media tools: `media_transcribe`, `media_speak`, `media_image` and `media_video`
 * (docs/media.md).
 *
 * A tool exists only while two things agree: the capability's own `media.<cap>.enabled`
 * (Settings → Media) and a preset in `models` that it names. Until then nothing is
 * registered, so the model is never offered a call that could only fail — and the catalogue
 * stays exactly as it was.
 *
 * Each tool writes its output as a real file and returns the path, the same contract
 * `desktop_screenshot save` uses: the bytes outlive the turn, the user can open them and a
 * later call can point at a path instead of paying for the same generation twice.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { isLocalMediaPreset } from '../../shared/mediaToolchain';
import type { MediaCapability, MediaConfig, ModelPreset } from '../../shared/protocol';
import { paths, type ToolContext, type ToolDefinition } from '../../shared/tools';
import { MediaClient, MediaError } from '../media/client';
import type { LocalMedia } from '../media/local';
import { canEditImage, canVideoToVideo, type ModelModalities } from '../media/capabilities';
import type { PolicyEngine } from '../policy';
import { errorResult, jsonResult, str } from './registry';

export interface MediaToolDeps {
  config: MediaConfig;
  presets: readonly ModelPreset[];
  /** The engine asked before a caller-chosen path is written. Omitted only by tests. */
  policy?: PolicyEngine;
  /** The local provider: a capability pointed at the `local` preset runs on this machine. */
  local?: LocalMedia;
  /** The modalities of the model a media tool would call, when the catalogue is known. Omitted = no check. */
  referenceModalities?: (kind: 'image' | 'video') => ModelModalities | undefined;
  /** Injectable for tests: the provider calls and the video poll clock. */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Injectable clock so generated file names are stable in tests. */
  now?: () => Date;
}

/** Input containers the transcription endpoint accepts, by extension. */
const AUDIO_MIMES: Record<string, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/opus',
  flac: 'audio/flac',
  webm: 'audio/webm',
  aac: 'audio/aac',
};

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** `2026-05-12-153000` — sorts chronologically and is legal on Windows (no colons). */
function stamp(now: Date): string {
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

function slug(text: string | undefined, fallback: string): string {
  const cleaned = (text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return cleaned || fallback;
}

/** A trimmed string argument, `''` when absent. */
function arg(args: Record<string, unknown>, key: string): string {
  return (str(args, key) ?? '').trim();
}

/** Where generated media lands: the configured folder, else beeCode's own `media/`. */
function mediaDir(deps: MediaToolDeps, ctx: ToolContext): string {
  const configured = deps.config.outputDir?.trim();
  return configured ? resolve(ctx.cwd, configured) : paths().media;
}

/**
 * Absolute path for one generated file. A `save` that names a file (`art.png`) is used as
 * given; anything else (`out`, `out/`) is the folder the generated name is dropped into.
 */
function mediaPath(
  deps: MediaToolDeps,
  ctx: ToolContext,
  args: Record<string, unknown>,
  capability: MediaCapability,
  extension: string,
  label: string,
): { path: string; chosen: boolean } {
  const name =
    `${stamp((deps.now ?? (() => new Date()))())}-${capability}-` + `${slug(label, 'output')}.${extension}`;
  const requested = arg(args, 'save');
  if (!requested) return { path: join(mediaDir(deps, ctx), name), chosen: false };
  const abs = resolve(ctx.cwd, requested);
  const folder = requested.endsWith('/') || requested.endsWith('\\') || extname(abs) === '';
  return { path: folder ? join(abs, name) : abs, chosen: true };
}

/** Reference MIME types the media endpoints take, by extension. */
const REFERENCE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  mp4: 'video/mp4',
  webm: 'video/webm',
};

/**
 * Read the optional `reference` argument (an image or video the model edits or conditions on).
 * It goes through the same file policy as `media_transcribe`: a read of a path the model
 * named is judged, and an unsupported extension is refused before any bytes move.
 */
async function readReference(
  deps: MediaToolDeps,
  ctx: ToolContext,
  args: Record<string, unknown>,
  kind: 'image' | 'video',
): Promise<{ ok: true; file?: { data: Uint8Array; mime: string; name: string } } | { ok: false; error: string }> {
  const requested = arg(args, 'reference');
  if (!requested) return { ok: true };
  const abs = resolve(ctx.cwd, requested);
  const extension = extname(abs).slice(1).toLowerCase();
  const mime = REFERENCE_MIME[extension];
  const modalities = deps.referenceModalities?.(kind);
  if (kind === 'image' && modalities && !canEditImage(modalities)) {
    return { ok: false, error: `the selected model does not accept image input (input_modalities lacks image); choose an image-to-image model or drop \`reference\`` };
  }
  if (kind === 'video' && modalities && !canVideoToVideo(modalities)) {
    return { ok: false, error: `the selected model does not accept video input (input_modalities lacks video); choose a video-to-video model or drop \`reference\`` };
  }
  if (!mime || (kind === 'image' && !mime.startsWith('image/')) || (kind === 'video' && !mime.startsWith('video/'))) {
    return { ok: false, error: `reference must be a ${kind} file, got ${requested}` };
  }
  if (deps.policy) {
    const decision = deps.policy.evaluateFile(abs, false, [...ctx.workspaceRoots, mediaDir(deps, ctx)]);
    if (!decision.allowed) return { ok: false, error: `policy refused to read ${abs}: ${decision.reason}` };
  }
  let data: Uint8Array;
  try {
    data = new Uint8Array(await readFile(abs));
  } catch (error) {
    const code = (error as { code?: string }).code;
    return {
      ok: false,
      error: code === 'ENOENT' ? `reference file not found: ${requested}` : `could not read reference ${requested}: ${message(error)}`,
    };
  }
  return { ok: true, file: { data, mime, name: basename(abs) } };
}

/**
 * Ask the file policy about a target. A file beeCode names itself is not the user's
 * business; a path the model picked is, and is judged like any other write.
 */
function verdict(
  deps: MediaToolDeps,
  ctx: ToolContext,
  path: string,
  chosen: boolean,
): { allowed: boolean; reason: string } {
  if (!chosen || !deps.policy) return { allowed: true, reason: '' };
  const decision = deps.policy.evaluateFile(path, true, [...ctx.workspaceRoots, mediaDir(deps, ctx)]);
  return { allowed: decision.allowed, reason: decision.reason };
}

function message(error: unknown): string {
  return error instanceof MediaError ? error.message : `${(error as Error).message ?? String(error)}`;
}

/**
 * Does this call need a human?
 *
 * A hosted preset bills a provider, so it always asks, and the card says what it will cost. A
 * capability pointed at `local` spends only time, and that is the one thing
 * `policy.media.autoRunLocal` may approve: listed there, the call runs without a card; not
 * listed, it asks like anything else. `autonomous` mode is the user's blanket answer, so the
 * loop approves what asks and a billed call runs unattended. The file policy still judges every
 * path either way.
 */
function mediaPreview(
  deps: MediaToolDeps,
  capability: MediaCapability,
  summary: string,
  detail: string,
  local = false,
): {
  requiresApproval: boolean;
  summary: string;
  reason: string;
} {
  const tail = local ? 'runs on this machine, nothing is billed' : 'billed by the media provider';
  const approved = local && (deps.policy?.allowsLocalMedia(capability) ?? false);
  return {
    requiresApproval: !approved,
    summary,
    reason: `${detail} — ${tail}${approved ? '; policy approves local runs of this capability' : ''}`,
  };
}

/** `media_transcribe` — speech to text, one audio file in, the transcript out. */
function transcribeTool(client: MediaClient, deps: MediaToolDeps): ToolDefinition {
  return {
    name: 'media_transcribe',
    description:
      'Transcribe an audio or video file to text. Give `path` to a ' +
      'file the session can read, e.g. a recording the user dropped into the workspace. Returns ' +
      'the transcript; nothing is written to disk. Needs a preset whose model is a transcription ' +
      'model (whisper-1, gpt-4o-transcribe) — or the local provider, when the service runs ' +
      'whisper.cpp on this machine and nothing is uploaded.',
    mutating: false,
    group: 'media',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Audio or video file to transcribe (workspace-relative or absolute).' },
        language: {
          type: 'string',
          description: 'Optional ISO-639-1 language code of the audio (e.g. "en"), to skip detection.',
        },
      },
      required: ['path'],
    },
    summarize: (args) => `transcribe ${arg(args, 'path')}`,
    preview: (args) =>
      mediaPreview(
        deps,
        'asr',
        `Transcribe ${arg(args, 'path')}`,
        isLocalMediaPreset(deps.config.asr.presetId)
          ? 'whisper.cpp transcribes the file on this machine'
          : 'the audio is uploaded to the configured preset',
        isLocalMediaPreset(deps.config.asr.presetId),
      ),
    handler: async (args, ctx) => {
      const requested = arg(args, 'path');
      if (!requested) return errorResult('media_transcribe needs a `path` to an audio or video file');
      const abs = resolve(ctx.cwd, requested);
      if (deps.policy) {
        const decision = deps.policy.evaluateFile(abs, false, [...ctx.workspaceRoots, mediaDir(deps, ctx)]);
        if (!decision.allowed) return errorResult(`policy refused to read ${abs}: ${decision.reason}`);
      }
      try {
        const data = await readFile(abs);
        const extension = extname(abs).slice(1).toLowerCase();
        const language = arg(args, 'language');
        const result = await client.transcribe(
          {
            data: new Uint8Array(data),
            filename: abs.split(/[\\/]/).pop() ?? 'audio',
            mime: AUDIO_MIMES[extension] ?? 'application/octet-stream',
            ...(language ? { language } : {}),
          },
          ctx.signal,
        );
        return jsonResult({
          text: result.text,
          characters: result.text.length,
          model: result.model,
          file: abs,
        });
      } catch (error) {
        return errorResult(message(error));
      }
    },
  };
}

/** `media_speak` — text to speech, written to an audio file. */
function speakTool(client: MediaClient, deps: MediaToolDeps): ToolDefinition {
  return {
    name: 'media_speak',
    description:
      'Speak text out loud by generating an audio file and saving ' +
      'it in the session. Returns the file path. The voice comes from `voice` here or ' +
      'media.tts.voice in Settings; the model (tts-1, gpt-4o-mini-tts) must be a speech model. ' +
      'With the local provider the service runs piper on this machine instead, and nothing is ' +
      'sent anywhere.',
    mutating: true,
    group: 'media',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'What to say.' },
        voice: { type: 'string', description: 'Voice name, overriding the configured one (e.g. "alloy", "nova").' },
        format: {
          type: 'string',
          enum: ['mp3', 'wav', 'opus', 'aac', 'flac'],
          description: 'Audio container; mp3 unless given.',
        },
        save: {
          type: 'string',
          description: 'File or folder to write to. Defaults to beeCode’s own media folder.',
        },
      },
      required: ['text'],
    },
    summarize: (args) => `speak ${arg(args, 'text').slice(0, 60)}`,
    preview: (args) =>
      mediaPreview(
        deps,
        'tts',
        `Speak ${arg(args, 'text').length} characters`,
        'one audio file is generated',
        isLocalMediaPreset(deps.config.tts.presetId),
      ),
    handler: async (args, ctx) => {
      const text = arg(args, 'text');
      if (!text) return errorResult('media_speak needs `text` to speak');
      const format = arg(args, 'format').toLowerCase() || 'mp3';
      const target = mediaPath(deps, ctx, args, 'tts', format, text);
      const gate = verdict(deps, ctx, target.path, target.chosen);
      if (!gate.allowed) return errorResult(`policy refused to write ${target.path}: ${gate.reason}`);
      try {
        const voice = arg(args, 'voice');
        const result = await client.speak({ text, ...(voice ? { voice } : {}), format }, ctx.signal);
        await mkdir(dirname(target.path), { recursive: true });
        await writeFile(target.path, result.data);
        return jsonResult({
          file: target.path,
          bytes: result.data.byteLength,
          voice: result.voice,
          model: result.model,
        });
      } catch (error) {
        return errorResult(message(error));
      }
    },
  };
}

/** `media_image` — one image from a prompt, written to a PNG. */
function imageTool(client: MediaClient, deps: MediaToolDeps): ToolDefinition {
  return {
    name: 'media_image',
    description:
      'Generate an image from a text prompt, or edit one when `reference` names an image file ' +
      'Saves the file and returns its path. The model must be an ' +
      'image model (gpt-image-1, dall-e-3, or an OpenAI-compatible image-edit model); each call is ' +
      'billed by the provider, so write the prompt carefully the first time.',
    mutating: true,
    group: 'media',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What the image should show.' },
        size: { type: 'string', description: 'Provider size string, e.g. "1024x1024".' },
        reference: { type: 'string', description: 'Optional image file to edit (png, jpeg or webp), read from the session.' },
        save: { type: 'string', description: 'File or folder to write to. Defaults to the media folder.' },
      },
      required: ['prompt'],
    },
    summarize: (args) => `image ${arg(args, 'prompt').slice(0, 60)}`,
    preview: (args) =>
      mediaPreview(
        deps,
        'image',
        `Generate image: ${arg(args, 'prompt').slice(0, 80)}`,
        'one image file is generated',
      ),
    handler: async (args, ctx) => {
      const prompt = arg(args, 'prompt');
      if (!prompt) return errorResult('media_image needs a `prompt`');
      const target = mediaPath(deps, ctx, args, 'image', 'png', prompt);
      const gate = verdict(deps, ctx, target.path, target.chosen);
      if (!gate.allowed) return errorResult(`policy refused to write ${target.path}: ${gate.reason}`);
      try {
        const size = arg(args, 'size');
        const reference = await readReference(deps, ctx, args, 'image');
        if (!reference.ok) return errorResult(reference.error);
        const result = await client.image(
          { prompt, ...(size ? { size } : {}), ...(reference.file ? { image: reference.file } : {}) },
          ctx.signal,
        );
        // The provider may answer JPEG or WebP: keep the extension honest about the bytes.
        const path =
          result.extension === 'png' ? target.path : target.path.replace(/\.png$/, `.${result.extension}`);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, result.data);
        return jsonResult({
          file: path,
          bytes: result.data.byteLength,
          model: result.model,
          ...(result.revisedPrompt ? { revisedPrompt: result.revisedPrompt } : {}),
        });
      } catch (error) {
        return errorResult(message(error));
      }
    },
  };
}

/** `media_video` — one clip from a prompt, written to an MP4 after the render finishes. */
function videoTool(client: MediaClient, deps: MediaToolDeps): ToolDefinition {
  return {
    name: 'media_video',
    description:
      'Generate a short video clip from a text prompt, or condition it on a reference when ' +
      '`reference` names an image (image-to-video) or a video (video-to-video). Saves the file ' +
      'and returns its path. Rendering takes minutes, so the call waits ' +
      'for the render (up to media.videoTimeoutSeconds) and is billed by the provider.',
    mutating: true,
    group: 'media',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What the clip should show.' },
        seconds: {
          type: 'number',
          description: 'Clip length in seconds (the provider clamps to what its model allows).',
        },
        size: { type: 'string', description: 'Provider size string, e.g. "1280x720".' },
        reference: {
          type: 'string',
          description: 'Optional image (png, jpeg, webp) or video (mp4, webm) file to condition the clip on.',
        },
        save: { type: 'string', description: 'File or folder to write to. Defaults to the media folder.' },
      },
      required: ['prompt'],
    },
    summarize: (args) => `video ${arg(args, 'prompt').slice(0, 60)}`,
    preview: (args) =>
      mediaPreview(
        deps,
        'video',
        `Generate video: ${arg(args, 'prompt').slice(0, 80)}`,
        'one video file is generated after the render finishes',
      ),
    handler: async (args, ctx) => {
      const prompt = arg(args, 'prompt');
      if (!prompt) return errorResult('media_video needs a `prompt`');
      const target = mediaPath(deps, ctx, args, 'video', 'mp4', prompt);
      const gate = verdict(deps, ctx, target.path, target.chosen);
      if (!gate.allowed) return errorResult(`policy refused to write ${target.path}: ${gate.reason}`);
      try {
        const size = arg(args, 'size');
        const seconds = typeof args.seconds === 'number' ? args.seconds : undefined;
        const reference = await readReference(deps, ctx, args, 'video');
        if (!reference.ok) return errorResult(reference.error);
        const result = await client.video(
          {
            prompt,
            ...(seconds === undefined ? {} : { seconds }),
            ...(reference.file ? { reference: reference.file } : {}),
            ...(size ? { size } : {}),
          },
          ctx.signal,
        );
        const path =
          result.extension === 'mp4' ? target.path : target.path.replace(/\.mp4$/, `.${result.extension}`);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, result.data);
        return jsonResult({
          file: path,
          bytes: result.data.byteLength,
          model: result.model,
          renderId: result.id,
          waitedSeconds: result.waitedSeconds,
        });
      } catch (error) {
        return errorResult(message(error));
      }
    },
  };
}

/**
 * The media tools the current config can actually run. Registration itself is the gate: a
 * capability that is off, or names a preset that no longer exists, contributes no tool at all.
 */
export function mediaTools(deps: MediaToolDeps): ToolDefinition[] {
  const client = new MediaClient({
    config: deps.config,
    presets: deps.presets,
    local: deps.local,
    fetch: deps.fetch,
    sleep: deps.sleep,
  });
  const tools: ToolDefinition[] = [];
  if (client.enabled('asr')) tools.push(transcribeTool(client, deps));
  if (client.enabled('tts')) tools.push(speakTool(client, deps));
  if (client.enabled('image')) tools.push(imageTool(client, deps));
  if (client.enabled('video')) tools.push(videoTool(client, deps));
  return tools;
}
