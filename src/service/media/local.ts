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
  localTtsEngine,
  modelsFor,
  toolchainComponent,
  type LocalMediaSettings,
  type ToolchainComponent,
  type ToolchainModel,
  type ToolchainPython,
} from '../../shared/mediaToolchain';
import type { MediaVoiceGallery } from '../../shared/protocol';
import { MediaError, type SpeakInput, type SpeakResult, type TranscribeInput, type TranscribeResult } from './client';
import { asrPlan, recordRtf, type AsrPlan } from './asrProbe';
import { LanguageTracker, readTranscriptInfo } from './asrLanguage';
import { fetchPinnedFile, modelPath, modelsDir, modelPresent } from './models';
import {
  PIPER_DEFAULT_VOICE,
  PIPER_VOICES,
  findPiperVoice,
  piperVoiceUrl,
} from '../../shared/piperVoices';
import { pythonHome, toolchainState } from './toolchain';
import { prependSilence } from './wav';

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

/**
 * The voices a local speech engine can be told to use, out of the pack its install put on
 * disk (docs/voice-mode.md). Reported so Settings and the composer picker can say which
 * names exist instead of leaving the user to guess one that silently falls back.
 */
export interface LocalVoices {
  /** The engine that speaks: `kokoro` (a python pack) or `piper` (a file per voice). */
  engine: string;
  /** Every voice name the pack offers, in the order the manifest declares them. */
  voices: string[];
  /** The voice spoken with when the caller names none. */
  defaultVoice: string;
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

/**
 * Whisper always transcribes; which component speaks is the capability's engine switch
 * (`localEngine`, or the legacy `local:kokoro` preset id).
 */
function componentFor(capability: LocalCapability, settings: LocalMediaSettings | undefined): string {
  if (capability === 'asr') return 'whisper';
  return localTtsEngine(settings?.presetId, settings?.localEngine) === 'kokoro' ? 'kokoro' : 'piper';
}

/** The voice pack Kokoro loads next to its model: the second weight file of the component. */
const KOKORO_VOICE_PACK = '.bin';

/** What a Kokoro call needs once the caller has resolved the component and its readiness. */
interface KokoroSpeech {
  component: ToolchainComponent;
  state: LocalMediaState;
  text: string;
  /** The voice settings asked for, if any. */
  voice: string | undefined;
  /** Temp folder the program and the WAV live in for the length of the call. */
  work: string;
  signal: AbortSignal | undefined;
}

/**
 * Leading silence in front of every local speech clip, in milliseconds
 * (docs/media-playback.md). Both engines need it: the first audible sample lands 31-60 ms
 * into a piper clip and 43-160 ms into a Kokoro one, so neither has headroom to lose. An
 * audio endpoint that was idle until the clip arrived costs 100-300 ms to open — Windows
 * powers a WASAPI sink down, Bluetooth re-acquires in about half a second — and that cost
 * is paid out of the first word. The lead is what gets eaten instead.
 */
export const SPEECH_LEAD_MS = 250;

/**
 * The program Kokoro runs (docs/media-playback.md): load the pinned wheel out of the
 * component folder, speak one line, write a 16-bit mono WAV.
 *
 * It is written into the work folder at call time rather than shipped as a file, so the
 * code that pins `kokoro-onnx` and the code that calls it cannot drift apart. The text
 * arrives on stdin: no shell quoting, no command-line length limit.
 */
const KOKORO_SPEAK_SCRIPT = `"""Speak one line with Kokoro. Written by beeCode at call time."""
import sys
import wave


def main(argv):
    lib, model, voices_file, voice, out = argv[1:6]
    sys.path.insert(0, lib)
    text = sys.stdin.read().strip()
    if not text:
        print("there is nothing to speak", file=sys.stderr)
        return 2
    import numpy as np
    from kokoro_onnx import Kokoro

    kokoro = Kokoro(model, voices_file)
    audio, rate = kokoro.create(text, voice=voice, speed=1.0, lang="en-us")
    samples = np.clip(np.asarray(audio, dtype=np.float32), -1.0, 1.0)
    with wave.open(out, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(int(rate))
        wav.writeframes((samples * 32767.0).astype("<i2").tobytes())
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
`;

/** The voice Kokoro speaks with: the one asked for when it exists, else the default. */
function kokoroVoice(python: ToolchainPython, wanted: string | undefined): string {
  const voice = (wanted ?? '').trim();
  return python.voices.includes(voice) ? voice : python.defaultVoice;
}

export class LocalMedia {
  private readonly run: LocalRunner;
  /** The rolling audio buffer and low-confidence streak the language rules read. */
  private readonly languageTracker = new LanguageTracker();

  constructor(deps: LocalMediaDeps = {}) {
    this.run = deps.run ?? runCommand;
  }

  /** True when this capability can run on this machine right now. */
  available(capability: LocalCapability, settings?: LocalMediaSettings): boolean {
    return this.state(capability, settings).available;
  }

  /**
   * The voices this machine can speak with, once the files that hold them are installed.
   * Undefined while anything the engine needs is missing: a name that cannot load would
   * only fall back to the default, so the picker stays with the endpoint's own list.
   */
  voices(capability: LocalCapability, settings?: LocalMediaSettings): LocalVoices | undefined {
    const component = toolchainComponent(componentFor(capability, settings));
    if (!component) return undefined;
    if (!this.available(capability, settings)) return undefined;

    // A python pack carries its voices inside one file; the manifest names them, because
    // reading them back out of the weights is a job with no payoff at this size.
    const python = component.python;
    if (python && python.voices.length > 0) {
      return { engine: component.id, voices: [...python.voices], defaultVoice: python.defaultVoice };
    }

    // A plain engine carries one weight file per voice: the names are what is on disk.
    const suffix = WEIGHT_SUFFIX[capability];
    const voices = modelsFor(component)
      .filter((model) => model.file.toLowerCase().endsWith(suffix))
      .filter((model) => modelPresent(model))
      .map((model) => model.file.replace(/\.[^.]+$/, ''));
    if (voices.length === 0) return undefined;
    // The manifest lists the whole piper catalogue, so "first on disk" is not the default
    // voice — the catalogue names it (docs/voice-mode.md).
    const preferred = voices.includes(PIPER_DEFAULT_VOICE) ? PIPER_DEFAULT_VOICE : voices[0];
    return { engine: component.id, voices, defaultVoice: preferred as string };
  }

  /**
   * The voices the gallery offers, and whether each one is on disk already
   * (docs/voice-mode.md).
   *
   * Only a file-per-voice engine has a gallery: its voices are separate downloads, so each
   * can be heard before it is fetched and added one at a time. A python pack carries its
   * voices inside one file and reports them through `voices()` instead.
   */
  gallery(capability: LocalCapability, settings?: LocalMediaSettings): MediaVoiceGallery | undefined {
    const component = toolchainComponent(componentFor(capability, settings));
    if (!component || component.python) return undefined;
    if (capability !== 'tts') return undefined;

    const onDisk = new Set(
      modelsFor(component)
        .filter((model) => model.file.toLowerCase().endsWith(WEIGHT_SUFFIX[capability]))
        .filter((model) => modelPresent(model))
        .map((model) => model.file.replace(/\.[^.]+$/, '')),
    );

    return {
      engine: component.id,
      voices: PIPER_VOICES.map((voice) => ({
        voice: voice.voice,
        name: voice.name,
        language: voice.language,
        quality: voice.quality,
        sampleRate: voice.sampleRate,
        bytes: voice.weights.bytes + voice.config.bytes,
        installed: onDisk.has(voice.voice),
        isDefault: voice.voice === PIPER_DEFAULT_VOICE,
        audible: true,
      })),
    };
  }

  /**
   * The sample piper publishes for a voice: what lets the gallery be heard before anything
   * is downloaded (docs/voice-mode.md).
   *
   * It is fetched once, checked against the digest the manifest pinned, and kept in memory
   * for the life of the service — a sample is ~90 KB and is not a weight file, so it is
   * never written into the models folder.
   */
  async preview(voice: string): Promise<{ data: Uint8Array; mime: string; voice: string; cached: boolean }> {
    const entry = findPiperVoice(voice);
    if (!entry) throw new MediaError(`"${voice}" is not a voice the gallery offers`);
    const hit = sampleCache.get(entry.voice);
    let data = hit;
    if (!data) {
      data = await fetchPinnedFile({
        file: `${entry.voice}.sample.mp3`,
        url: piperVoiceUrl(entry, 'sample'),
        bytes: entry.sample.bytes,
        sha256: entry.sample.sha256,
      });
      sampleCache.set(entry.voice, data);
    }
    return { data: new Uint8Array(data), mime: 'audio/mpeg', voice: entry.voice, cached: hit !== undefined };
  }

  /**
   * What a call would use, and what is missing when it cannot run.
   *
   * Read from disk on every call: installing the toolchain in Settings must make the
   * provider usable without restarting anything.
   */
  state(capability: LocalCapability, settings?: LocalMediaSettings): LocalMediaState {
    const component = toolchainComponent(componentFor(capability, settings));
    if (!component) return { available: false, missing: `no ${capability} component is in the manifest` };

    const status = toolchainState(component);
    const executable = status.executable;
    const model = this.model(capability, component, settings);
    if (component.python) {
      // A Python component is ready only when the interpreter, the wheels and the weight
      // files are all on disk, and `toolchainState` is the one that reads all three.
      if (status.ready && executable && model) {
        return { available: true, executable, model: modelPath(model) };
      }
      return {
        available: false,
        missing: status.missing ?? 'not installed yet — Settings → Media → Media toolchain → Install',
      };
    }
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
      missing: `${missing} not installed yet — Settings → Media → Media toolchain → Install`,
    };
  }

  /**
   * The detection pass: whisper with `-l auto` over the buffered audio, read out of the JSON it
   * writes. Only ever called with at least 15 seconds of concatenated speech (docs/asr-tiering.md),
   * and never fatal — the transcript it is helping has already been returned to the user.
   */
  private async detectLanguage(
    state: { executable?: string; model?: string },
    plan: AsrPlan,
    work: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const wav = this.languageTracker.wav();
    if (!wav || !state.executable || !state.model) return undefined;
    const input = join(work, 'detect.wav');
    const prefix = join(work, 'detect');
    try {
      writeFileSync(input, wav);
      const result = await this.run(
        state.executable,
        [
          '-m',
          state.model,
          '-f',
          input,
          '-l',
          'auto',
          '-ojf',
          '-of',
          prefix,
          '-np',
          '-t',
          String(plan.threads),
        ],
        undefined,
        TRANSCRIBE_TIMEOUT_MS,
        signal,
      );
      if (result.code !== 0) return undefined;
      const json = `${prefix}.json`;
      if (!existsSync(json)) return undefined;
      return readTranscriptInfo(readFileSync(json, 'utf8'))?.language;
    } catch {
      return undefined;
    }
  }

  /** Speech to text, out of `whisper-cli`. */
  async transcribe(
    input: TranscribeInput,
    settings?: LocalMediaSettings,
    signal?: AbortSignal,
  ): Promise<TranscribeResult> {
    const state = this.state('asr', settings);
    if (!state.available || !state.executable || !state.model) throw new MediaError(state.missing ?? '');
    const model = basename(state.model);
    const plan = this.plan(settings);

    const work = mkdtempSync(join(tmpdir(), 'beecode-asr-'));
    try {
      const source = join(work, `input${extensionFor(input.filename, input.mime)}`);
      writeFileSync(source, input.data);

      // whisper.cpp wants 16 kHz mono PCM, and a recording never arrives that way — the
      // toolchain's ffmpeg is what makes an mp3, an m4a or a 44.1 kHz wav usable. Without
      // it the clip is handed over as-is, and whisper's own refusal is the error.
      const audio = this.toWhisperWav(source, work);
      const prefix = join(work, 'transcript');
      // -t: the thread budget the probe sized for this machine. -l: always passed when a
      // language is known, pinned or cached — the single change that buys the most accuracy
      // (docs/asr-tiering.md). The caller's own language is the last resort.
      const args = [
        '-m',
        state.model,
        '-f',
        audio,
        '-otxt',
        // The JSON output carries the language whisper used and, in its full form, the token
        // probabilities the confidence check is computed from (docs/asr-tiering.md).
        '-ojf',
        '-of',
        prefix,
        '-np',
        '-t',
        String(plan.threads),
      ];
      // Never leave the language unset: whisper's own default is English, which would turn
      // every Malay or Turkish clip into gibberish. Auto makes the decoder detect it.
      const language = plan.language ?? input.language?.trim();
      args.push('-l', language ?? 'auto');

      const started = Date.now();
      const result = await this.run(state.executable, args, undefined, TRANSCRIBE_TIMEOUT_MS, signal);
      if (result.code !== 0) throw new MediaError(`whisper failed: ${tail(result.stderr)}`);
      // The real-time factor feeds the slow-machine nudge: 100 transcriptions later, a median
      // above 1.0 means this machine cannot keep up and the tier drops once.
      const audioBytes = readFileSync(audio);
      const audioSeconds = wavSeconds(audioBytes);
      if (audioSeconds > 0) recordRtf((Date.now() - started) / 1000 / audioSeconds, plan.tier);

      const written = `${prefix}.txt`;
      if (!existsSync(written)) {
        throw new MediaError(`whisper wrote no transcript: ${tail(result.stderr)}`);
      }

      // Language. The clip is added to the rolling buffer first, then the rules decide whether
      // the cached language is doubtful enough to be worth 15 seconds of concatenated audio and
      // a detection run. Detection happens after the transcript, never before: it is the next
      // clip that benefits, and the transcript is never re-decoded behind the user's back.
      const json = `${prefix}.json`;
      const info = readTranscriptInfo(existsSync(json) ? readFileSync(json, 'utf8') : undefined);
      this.languageTracker.remember(audioBytes);
      const verdict = this.languageTracker.observe(info?.confidence, {
        language: settings?.language,
        detectedLanguage: settings?.detectedLanguage,
      });
      const detected =
        verdict.action === 'detect' ? await this.detectLanguage(state, plan, work, signal) : undefined;
      if (detected) this.languageTracker.detected();

      // What the user is told: a detection worth caching, else what the decoder was handed,
      // else what whisper says it used when it ran on `auto`.
      const used = detected ?? language ?? info?.language;
      return {
        text: readFileSync(written, 'utf8').trim(),
        model,
        ...(used ? { language: used } : {}),
        ...(detected ? { languageDetected: true } : {}),
      };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  /** Text to speech: `piper`, or Kokoro when the engine switch says so. */
  async speak(
    input: SpeakInput,
    settings?: LocalMediaSettings,
    signal?: AbortSignal,
  ): Promise<SpeakResult> {
    const component = toolchainComponent(componentFor('tts', settings));
    const state = this.state('tts', settings);
    if (!component || !state.available || !state.executable || !state.model) {
      throw new MediaError(state.missing ?? '');
    }

    const text = input.text.trim();
    if (!text) throw new MediaError('there is nothing to speak');

    const work = mkdtempSync(join(tmpdir(), 'beecode-tts-'));
    try {
      if (localTtsEngine(settings?.presetId, settings?.localEngine) === 'kokoro') {
        return await this.speakKokoro({ component, state, text, voice: input.voice, work, signal });
      }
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
      return this.clip(out, name, name);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  /**
   * Speak with Kokoro: the interpreter the app already ships runs the program above, which
   * loads the wheel pip installed into the component folder and writes one WAV.
   *
   * The voice pack is checked here rather than in `state()` because only a Kokoro call
   * needs it — the model on its own says nothing about whether the voices arrived.
   */
  private async speakKokoro(speech: KokoroSpeech): Promise<SpeakResult> {
    const { component, state, text, work, signal } = speech;
    const python = component.python;
    if (!python || !state.executable || !state.model) {
      throw new MediaError(state.missing ?? 'Kokoro is not installed yet');
    }
    // Every weight file is on disk by the time `state()` says yes; this is the manifest
    // being wrong, not a download being unfinished.
    const pack = modelsFor(component).find((model) => model.file.endsWith(KOKORO_VOICE_PACK));
    if (!pack) throw new MediaError('the Kokoro component declares no voice pack to load');

    const script = join(work, 'kokoro_speak.py');
    writeFileSync(script, KOKORO_SPEAK_SCRIPT, 'utf8');
    const out = join(work, 'speech.wav');
    const voice = kokoroVoice(python, speech.voice);
    const result = await this.run(
      state.executable,
      [script, pythonHome(component), state.model, modelPath(pack), voice, out],
      text,
      SPEAK_TIMEOUT_MS,
      signal,
    );
    if (result.code !== 0) throw new MediaError(`kokoro failed: ${tail(result.stderr)}`);
    if (!existsSync(out)) throw new MediaError(`kokoro produced no audio: ${tail(result.stderr)}`);

    return this.clip(out, basename(state.model).replace(/\.onnx$/i, ''), voice);
  }

  /**
   * The audio an engine just wrote, in the shape the client sends on: both engines read
   * back through here, and the lead of silence goes on at this one point.
   */
  private clip(out: string, model: string, voice: string): SpeakResult {
    return {
      data: prependSilence(new Uint8Array(readFileSync(out)), SPEECH_LEAD_MS),
      extension: 'wav',
      mime: 'audio/wav',
      model,
      voice,
    };
  }

  /** The weight file a capability would load, when it is on disk. */
  private model(
    capability: LocalCapability,
    component: ToolchainComponent,
    settings?: LocalMediaSettings,
  ): ToolchainModel | undefined {
    const files = modelsFor(component).filter((model) => model.file.endsWith(WEIGHT_SUFFIX[capability]));
    // piper keeps one voice per file and the manifest lists the whole catalogue, so with no
    // voice asked for the one to load is the catalogue's default — not whichever file sorts
    // first (docs/voice-mode.md).
    if (component.id === 'piper') {
      const preferred = files.find((model) => model.file === `${PIPER_DEFAULT_VOICE}.onnx`);
      if (preferred && modelPresent(preferred)) return preferred;
    }
    // whisper: the weight file the capability probe picked for this machine, then the user's
    // override (docs/asr-tiering.md). A tier model that has not been downloaded yet falls back
    // to whichever whisper file *is* installed, so an install that predates the model it was
    // assigned still transcribes instead of reporting the capability missing.
    if (component.id === 'whisper') {
      const plan = this.plan(settings);
      const preferred = files.find((model) => model.file === plan.file);
      if (preferred && modelPresent(preferred)) return preferred;
    }
    return files.find((model) => modelPresent(model));
  }

  /**
   * The transcription plan for these settings — which weight file, how many threads, which
   * language. Read through the probe once per load; a missing or unreadable home simply means
   * the machine is probed again (docs/asr-tiering.md).
   */
  plan(settings?: LocalMediaSettings): AsrPlan {
    return asrPlan(settings ?? {});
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

/**
 * The length of a WAV in seconds, from its header. Only used to turn a decode time into the
 * real-time factor the slow-machine nudge counts, so a malformed file answers 0 and the sample
 * is skipped rather than guessed.
 */
function wavSeconds(bytes: Buffer): number {
  let offset = 12;
  let byteRate = 0;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    if (id === 'fmt ' && offset + 16 <= bytes.length) byteRate = bytes.readUInt32LE(offset + 16);
    if (id === 'data') return byteRate > 0 ? size / byteRate : 0;
    offset += 8 + size + (size % 2);
  }
  return 0;
}

/** Samples already fetched, by voice: a Hear click repeats without another download. */
const sampleCache = new Map<string, Buffer>();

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
