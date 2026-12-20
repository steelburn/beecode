/**
 * The local speech provider (docs/media-playback.md): whisper.cpp hears, piper speaks.
 *
 * This is the provider behind the reserved `local` preset id. Nothing here talks to a
 * network: both halves spawn an executable out of the toolchain and the weight files its
 * Install downloaded, which is why a capability pointed at `local` needs no endpoint and
 * no key at all. What it does need is both halves on disk — `state()` says so plainly
 * instead of letting a call fail with a spawn error.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import {
  modelsFor,
  toolchainComponent,
  type ToolchainComponent,
  type ToolchainModel,
} from '../../shared/mediaToolchain';
import { MediaError, type SpeakInput, type SpeakResult, type TranscribeInput, type TranscribeResult } from './client';
import { modelPath, modelsDir, modelPresent } from './models';
import { toolchainState } from './toolchain';

/** The capabilities the local provider serves. Image and video always need a provider. */
export type LocalCapability = 'asr' | 'tts';

/** How long whisper may take on one clip, and piper on one sentence. */
const TRANSCRIBE_TIMEOUT_MS = 5 * 60 * 1000;
const SPEAK_TIMEOUT_MS = 2 * 60 * 1000;
/** Characters of stderr kept for an error message. */
const STDERR_TAIL = 400;

/** What the local provider can do right now for one capability. */
export interface LocalMediaState {
  /** True when the executable and every weight file are on this machine. */
  available: boolean;
  /** The executable a call would spawn. */
  executable?: string;
  /** The weight file a call would load. */
  model?: string;
  /** Why it cannot run, phrased so the user knows what to press. */
  missing?: string;
}

/** One finished command. */
export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a command to completion. Injected by tests, which must not spawn anything. */
export type LocalRunner = (
  executable: string,
  args: string[],
  stdin: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<RunResult>;

export interface LocalMediaDeps {
  /** Replaces the real spawn. */
  run?: LocalRunner;
}

/** The component that transcribes, and the one that speaks. */
const COMPONENTS: Record<LocalCapability, string> = { asr: 'whisper', tts: 'piper' };

export class LocalMedia {
  private readonly run: LocalRunner;

  constructor(deps: LocalMediaDeps = {}) {
    this.run = deps.run ?? runCommand;
  }

  /** True when this capability can run on this machine right now. */
  available(capability: LocalCapability): boolean {
    return this.state(capability).available;
  }

  /**
   * What a call would use, and what is missing when it cannot run.
   *
   * Read from disk on every call: installing the toolchain in Settings must make the
   * provider usable without restarting anything.
   */
  state(capability: LocalCapability): LocalMediaState {
    const component = toolchainComponent(COMPONENTS[capability]);
    if (!component) return { available: false, missing: `no ${capability} component is in the manifest` };

    const executable = toolchainState(component).executable;
    const model = this.model(capability, component);
    if (executable && model) {
      return { available: true, executable, model: modelPath(model) };
    }
    const missing = [
      executable ? '' : `${component.label.split(' ')[0]}'s executable`,
      model ? '' : 'the model weights',
    ]
      .filter(Boolean)
      .join(' and ');
    return {
      available: false,
      missing: `${missing} not installed yet — Settings → General → Media toolchain → Install`,
    };
  }

  /** Speech to text, out of `whisper-cli`. */
  async transcribe(input: TranscribeInput, signal?: AbortSignal): Promise<TranscribeResult> {
    const state = this.state('asr');
    if (!state.available || !state.executable || !state.model) throw new MediaError(state.missing ?? '');
    const model = basename(state.model);

    const work = mkdtempSync(join(tmpdir(), 'beecode-asr-'));
    try {
      const source = join(work, `input${extensionFor(input.filename, input.mime)}`);
      writeFileSync(source, input.data);

      // whisper.cpp wants 16 kHz mono PCM, and a recording never arrives that way — the
      // toolchain's ffmpeg is what makes an mp3, an m4a or a 44.1 kHz wav usable. Without
      // it the clip is handed over as-is, and whisper's own refusal is the error.
      const audio = this.toWhisperWav(source, work);
      const prefix = join(work, 'transcript');
      const args = ['-m', state.model, '-f', audio, '-otxt', '-of', prefix, '-np'];
      const language = input.language?.trim();
      if (language) args.push('-l', language);

      const result = await this.run(state.executable, args, undefined, TRANSCRIBE_TIMEOUT_MS, signal);
      if (result.code !== 0) throw new MediaError(`whisper failed: ${tail(result.stderr)}`);

      const written = `${prefix}.txt`;
      if (!existsSync(written)) {
        throw new MediaError(`whisper wrote no transcript: ${tail(result.stderr)}`);
      }
      return { text: readFileSync(written, 'utf8').trim(), model };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  /** Text to speech, out of `piper`. */
  async speak(input: SpeakInput, signal?: AbortSignal): Promise<SpeakResult> {
    const state = this.state('tts');
    if (!state.available || !state.executable || !state.model) throw new MediaError(state.missing ?? '');

    const text = input.text.trim();
    if (!text) throw new MediaError('there is nothing to speak');

    const work = mkdtempSync(join(tmpdir(), 'beecode-tts-'));
    try {
      const out = join(work, 'speech.wav');
      const voice = this.voiceFile(input.voice) ?? state.model;
      const result = await this.run(
        state.executable,
        ['-m', voice, '-f', out],
        text,
        SPEAK_TIMEOUT_MS,
        signal,
      );
      if (result.code !== 0) throw new MediaError(`piper failed: ${tail(result.stderr)}`);
      if (!existsSync(out)) throw new MediaError(`piper produced no audio: ${tail(result.stderr)}`);

      const name = basename(voice).replace(/\.onnx$/i, '');
      return {
        data: new Uint8Array(readFileSync(out)),
        extension: 'wav',
        mime: 'audio/wav',
        model: name,
        voice: name,
      };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  /** The weight file a capability would load, when it is on disk. */
  private model(capability: LocalCapability, component: ToolchainComponent): ToolchainModel | undefined {
    const files = modelsFor(component).filter((model) => model.file.endsWith(WEIGHT_SUFFIX[capability]));
    return files.find((model) => modelPresent(model));
  }

  /** The installed voice a requested name refers to, so `voice: 'en_US-lessac-medium'` works. */
  private voiceFile(voice: string | undefined): string | undefined {
    const wanted = (voice ?? '').trim();
    if (!wanted) return undefined;
    const file = wanted.toLowerCase().endsWith('.onnx') ? wanted : `${wanted}.onnx`;
    const path = join(modelsDir(), basename(file));
    return existsSync(path) ? path : undefined;
  }

  /** Convert a clip to the 16 kHz mono WAV whisper.cpp reads, when ffmpeg can. */
  private toWhisperWav(source: string, work: string): string {
    const ffmpeg = toolchainComponent('ffmpeg');
    const executable = ffmpeg ? toolchainState(ffmpeg).executable : undefined;
    if (!executable) return source;
    const out = join(work, 'audio.wav');
    const result = runCommandSync(executable, [
      '-y',
      '-loglevel',
      'error',
      '-i',
      source,
      '-ar',
      '16000',
      '-ac',
      '1',
      '-c:a',
      'pcm_s16le',
      out,
    ]);
    return result.code === 0 && existsSync(out) ? out : source;
  }
}

/** The weight file suffix each capability loads: whisper models, piper voices. */
const WEIGHT_SUFFIX: Record<LocalCapability, string> = { asr: '.bin', tts: '.onnx' };

/** Extension for a clip, from its name first and its mime type second. */
function extensionFor(filename: string, mime: string): string {
  const fromName = extname(filename || '').toLowerCase();
  if (/^\.[a-z0-9]{2,5}$/.test(fromName)) return fromName;
  const fromMime = /^(?:audio|video)\/([a-z0-9.+-]+)$/i.exec(mime || '');
  if (fromMime) return `.${fromMime[1].split('+')[0]}`;
  return '.wav';
}

/** The last thing a command said, on one line, for an error message. */
function tail(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > STDERR_TAIL ? `…${flat.slice(-STDERR_TAIL)}` : flat || 'no output';
}

/** Spawn a command and wait for it, feeding `stdin` and keeping its output. */
function runCommand(
  executable: string,
  args: string[],
  stdin: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new MediaError(`${basename(executable)} did not finish in ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    const abort = () => {
      child.kill();
      reject(new MediaError('cancelled'));
    };
    signal?.addEventListener('abort', abort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(new MediaError(`${basename(executable)} could not start: ${error.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve({ code: code ?? 1, stdout, stderr });
    });

    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

/** The same for the short ffmpeg conversion, which has no timeout of its own to report. */
function runCommandSync(executable: string, args: string[]): { code: number } {
  try {
    const result = spawnSync(executable, args, { windowsHide: true, timeout: SPEAK_TIMEOUT_MS });
    return { code: result.status ?? 1 };
  } catch {
    return { code: 1 };
  }
}
