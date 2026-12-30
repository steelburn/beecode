/**
 * The local media toolchain: the executables beeCode needs when speech, sound or video has
 * to be handled on this machine rather than by a paid endpoint (docs/media-playback.md).
 *
 * Two kinds of component live here, and the difference is legal, not technical:
 *
 *  - `bundled`     — the licence allows redistribution inside the installer, so the binary
 *                    travels with the app (`resources/media`, copied outside the asar).
 *  - `first-run`   — it does not, so the app installs it into `~/.beecode/toolchain` the
 *                    first time a capability needs it, on the user's own initiative.
 *
 * Playback needs nothing at all: the Electron renderer plays every format Chromium decodes,
 * so an `<audio>`/`<video>` element is the whole dependency. `ffmpeg` appears here only
 * because probing a container and transcoding for ASR are not playback.
 *
 * This module is data and pure helpers, so both the service (which resolves and installs)
 * and the renderer (which explains the licences in Settings) read exactly the same table.
 */

import {
  PIPER_DEFAULT_VOICE,
  PIPER_STARTER_VOICES,
  PIPER_VOICES,
  piperVoiceUrl,
} from './piperVoices';

/** How a component is allowed to reach the machine. */
export type ToolchainDelivery = 'bundled' | 'first-run';

/** What a component is needed for. */
export type ToolchainPurpose = 'asr' | 'tts' | 'playback';

/** How a release archive is packed. Zip is unpacked in-process; tar needs the host `tar`. */
export type ToolchainArchive = 'zip' | 'tar.gz' | 'tar.xz';

/** One downloadable archive for a platform. */
export interface ToolchainRelease {
  /** Platform the asset is built for (`win32`, `linux`, `darwin`). */
  platform: NodeJS.Platform;
  /** Architecture, when the asset is not universal. */
  arch?: 'x64' | 'arm64';
  url: string;
  /** How the archive is packed — the installer picks its unpacker from this. */
  format: ToolchainArchive;
  /** Size of the archive in bytes — the cap a download is held to. */
  bytes: number;
  /**
   * SHA-256 of the archive. Required for a hash-checked install; an empty string means the
   * release asset has not been pinned yet and the installer reports the download as
   * unverified instead of pretending otherwise.
   */
  sha256: string;
}

/** One executable the app can start. */
/**
 * One weight file a component loads when it runs (docs/media-playback.md). Weights are not
 * archives: each is a single file that lands in the shared `models` folder of the toolchain
 * home, so reinstalling a binary never re-downloads them.
 */
export interface ToolchainModel {
  /** File name inside the toolchain's `models` folder. */
  file: string;
  url: string;
  /** Size in bytes — the cap the download is held to, and what Settings shows. */
  bytes: number;
  /** SHA-256 of the file; '' while the asset is not pinned. */
  sha256: string;
  /** One line Settings shows next to it. */
  label: string;
  /**
   * Not part of the component's own Install: this file is fetched only when something asks
   * for it by name — the Voice Gallery adds one piper voice at a time this way
   * (docs/voice-mode.md).
   */
  optional?: boolean;
}

/**
 * A component that runs as a Python program out of the interpreter the app already ships,
 * instead of a binary of its own (docs/media-playback.md). Kokoro is the one: its ONNX
 * runtime and phonemiser are wheels, so Install pip-installs them into the component folder
 * rather than unpacking an archive.
 */
export interface ToolchainPython {
  /** Pip requirements, pinned to exact versions so an install is reproducible. */
  packages: string[];
  /** Voices the engine answers to by name — what Settings offers and a call is held to. */
  voices: string[];
  /** The voice a call gets when it names none. */
  defaultVoice: string;
}

export interface ToolchainComponent {
  id: string;
  /** Name shown in Settings. */
  label: string;
  purpose: ToolchainPurpose;
  /** One line on what it does for the app. */
  summary: string;
  /**
   * Why it travels with the installer, or why it cannot. Shown verbatim in Settings, so it
   * says the licence, not a marketing line.
   */
  license: {
    name: string;
    /** True only when redistribution inside the installer is permitted. */
    redistributable: boolean;
    note: string;
  };
  delivery: ToolchainDelivery;
  /** Executable names (with extension) the resolver looks for, in order. */
  binaries: string[];
  /** Folder name under the bundled and installed roots. */
  folder: string;
  /** Release assets, one per platform. */
  releases: ToolchainRelease[];
  /**
   * Weight files the executable loads, in manifest order. A component that needs none
   * (ffmpeg) leaves this out.
   */
  models?: ToolchainModel[];
  /**
   * Present when the component runs as a Python program instead of a binary: Install
   * pip-installs these requirements and no archive is unpacked.
   */
  python?: ToolchainPython;
}

/**
 * One piper voice as the files it takes to speak with it, from the catalogue
 * (src/shared/piperVoices.ts): the weights and the JSON that names the voice's sample rate
 * and phoneme set. The samples the gallery plays are not manifest models — the engine never
 * loads them and the gallery fetches one only when it is asked to play it.
 *
 * The voices one Install fetches are required; the rest of the catalogue is `optional`, so
 * installing piper stays a sensible download and the gallery adds a single voice afterwards.
 */
function piperVoiceModels(): ToolchainModel[] {
  // The default voice leads: the picker lists the manifest in its own order, so this is
  // what keeps "Default" and the first row the same voice.
  const ordered = [
    ...PIPER_VOICES.filter((voice) => voice.voice === PIPER_DEFAULT_VOICE),
    ...PIPER_VOICES.filter((voice) => voice.voice !== PIPER_DEFAULT_VOICE),
  ];
  return ordered.flatMap((voice) => {
    const optional = !PIPER_STARTER_VOICES.includes(voice.voice);
    return [
      {
        file: `${voice.voice}.onnx`,
        label: `${voice.voice} — the voice's weights`,
        url: piperVoiceUrl(voice, 'weights'),
        bytes: voice.weights.bytes,
        sha256: voice.weights.sha256,
        optional,
      },
      {
        file: `${voice.voice}.onnx.json`,
        label: `${voice.voice} — the voice's own settings`,
        url: piperVoiceUrl(voice, 'config'),
        bytes: voice.config.bytes,
        sha256: voice.config.sha256,
        optional,
      },
    ];
  });
}

/**
 * The components themselves.
 *
 * whisper.cpp is MIT, so its binary can ship (the weights are MIT too, but are fetched).
 * Piper cannot: it links
 * espeak-ng, which is GPL-3.0, and shipping that inside an MIT app drags a copyleft
 * obligation onto the whole bundle. ffmpeg is LGPL-2.1-or-later only when built without the
 * GPL parts, and even then its H.264/AAC decoders sit under the MPEG-LA pools — a patent
 * question that a per-download install sidesteps entirely.
 */
export const TOOLCHAIN_COMPONENTS: ReadonlyArray<ToolchainComponent> = [
  {
    id: 'whisper',
    models: [
      // The multilingual weights. Which of these is fetched is decided by the capability
      // probe, not by the manifest: a 8 GB laptop installs small q8_0, a 32 GB workstation
      // large-v3-turbo q5_0. Only the 99-language floor is required, so a fresh install can
      // always transcribe in any language before the tier model has been downloaded.
      //
      // ggml-base and ggml-small publish no q5_0 file upstream; q5_1 is the same 5-bit size
      // with better scales, so it is above the floor and never below it.
      {
        label: 'ggml-base q5_1 — 99-language floor (installed by default)',
        file: 'ggml-base-q5_1.bin',
        url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q5_1.bin',
        bytes: 59_707_625,
        sha256: '422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898',
      },
      {
        label: 'ggml-small q5_1',
        file: 'ggml-small-q5_1.bin',
        url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin',
        bytes: 190_085_487,
        sha256: 'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb',
        // Optional: fetched on demand once the capability probe names it
        // (docs/asr-tiering.md). Only the floor model travels with an Install.
        optional: true,
      },
      {
        label: 'ggml-small q8_0 — tier T1',
        file: 'ggml-small-q8_0.bin',
        url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q8_0.bin',
        bytes: 264_464_607,
        sha256: '49c8fb02b65e6049d5fa6c04f81f53b867b5ec9540406812c643f177317f779f',
        // Optional: fetched on demand once the capability probe names it
        // (docs/asr-tiering.md). Only the floor model travels with an Install.
        optional: true,
      },
      {
        label: 'ggml-large-v3-turbo q5_0 — tier T2',
        file: 'ggml-large-v3-turbo-q5_0.bin',
        url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin',
        bytes: 574_041_195,
        sha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2',
        // Optional: fetched on demand once the capability probe names it
        // (docs/asr-tiering.md). Only the floor model travels with an Install.
        optional: true,
      },
      {
        label: 'ggml-large-v3-turbo q8_0',
        file: 'ggml-large-v3-turbo-q8_0.bin',
        url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q8_0.bin',
        bytes: 874_188_075,
        sha256: '317eb69c11673c9de1e1f0d459b253999804ec71ac4c23c17ecf5fbe24e259a1',
        // Optional: fetched on demand once the capability probe names it
        // (docs/asr-tiering.md). Only the floor model travels with an Install.
        optional: true,
      },
      {
        label: 'ggml-large-v3-turbo f16 — tier T3',
        file: 'ggml-large-v3-turbo.bin',
        url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin',
        bytes: 1_624_555_275,
        sha256: '1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69',
        // Optional: fetched on demand once the capability probe names it
        // (docs/asr-tiering.md). Only the floor model travels with an Install.
        optional: true,
      },
      {
        label: 'ggml-large-v3 q5_0 — accuracy toggle at T2',
        file: 'ggml-large-v3-q5_0.bin',
        url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-q5_0.bin',
        bytes: 1_081_140_203,
        sha256: 'd75795ecff3f83b5faa89d1900604ad8c780abd5739fae406de19f23ecd98ad1',
        // Optional: fetched on demand once the capability probe names it
        // (docs/asr-tiering.md). Only the floor model travels with an Install.
        optional: true,
      },
      {
        label: 'ggml-large-v3 f16 — accuracy toggle at T3',
        file: 'ggml-large-v3.bin',
        url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3.bin',
        bytes: 3_095_033_483,
        sha256: '64d182b440b98d5203c4f9bd541544d84c605196c4f7b845dfa11fb23594d1e2',
        // Optional: fetched on demand once the capability probe names it
        // (docs/asr-tiering.md). Only the floor model travels with an Install.
        optional: true,
      },
    ],
    label: 'Whisper (speech to text)',
    purpose: 'asr',
    summary: 'Transcribes a recorded clip locally, with no endpoint and no key.',
    license: {
      name: 'MIT',
      redistributable: true,
      note:
        'whisper.cpp is MIT, so the binary ships inside the installer. The model weights ' +
        'are MIT as well, but they are fetched, not bundled.',
    },
    delivery: 'bundled',
    binaries: ['whisper-cli.exe', 'whisper-cli', 'main.exe', 'main'],
    folder: 'whisper',
    releases: [
      {
        platform: 'win32',
        arch: 'x64',
        url: 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.7.6/whisper-bin-x64.zip',
        format: 'zip',
        bytes: 3_675_974,
        sha256: '0d2eca299c248f965bd0341bcb219db4b433c7f0c0ce2200d4df85765e8156a9',
      },
      {
        // The v1.7.6 release publishes no Linux asset. The `b`-tag builds do, and b5907 is the
        // newest one that carries whisper-bin-ubuntu-x64.tar.gz — the same binary the Windows
        // zip holds, built for glibc x86_64 with its shared libraries beside it.
        platform: 'linux',
        arch: 'x64',
        url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-ubuntu-x64.tar.gz',
        format: 'tar.gz',
        bytes: 10_413_708,
        sha256: 'a6199027fe5b4239c84171d2bca4c0ff44ec86a515494d5a39b237b212d429bd',
      },
    ],
  },
  {
    id: 'piper',
    // The first voice is the one piper speaks with when Settings names none (the picker's
    // `Default` option), so the order here is the default order.
    models: piperVoiceModels(),
    label: 'Piper (text to speech)',
    purpose: 'tts',
    summary: 'Speaks a reply locally, with no endpoint and no key.',
    license: {
      name: 'MIT, with GPL-3.0 espeak-ng inside',
      redistributable: false,
      note:
        'Piper phonemises through espeak-ng, which is GPL-3.0. Bundling it would put a ' +
        'copyleft binary in the installer, so the app fetches it on first use instead.',
    },
    delivery: 'first-run',
    binaries: ['piper.exe', 'piper'],
    folder: 'piper',
    releases: [
      {
        platform: 'win32',
        arch: 'x64',
        url: 'https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_windows_amd64.zip',
        format: 'zip',
        bytes: 30_000_000,
        sha256: '',
      },
      {
        // v1.2.0 is the release that carries a Linux build; the Windows zip above is older.
        platform: 'linux',
        arch: 'x64',
        url: 'https://github.com/rhasspy/piper/releases/download/v1.2.0/piper_amd64.tar.gz',
        format: 'tar.gz',
        bytes: 25_916_047,
        sha256: '467c17935d2a22dcce9dc9e08ba07485e29be813097e7cf08c5627aa09d32e42',
      },
    ],
  },
  {
    id: 'kokoro',
    models: [
      {
        label: 'Kokoro 82M (int8) — the voice model',
        file: 'kokoro-v1.0.int8.onnx',
        url:
          'https://github.com/thewh1teagle/kokoro-onnx/releases/download/' +
          'model-files-v1.1/kokoro-v1.0.int8.onnx',
        bytes: 114_119_327,
        sha256: 'ae315a79b623f244700e4afb9246c46a26066782e049ba174bf3ba433970ee9c',
      },
      {
        label: 'Kokoro voices — the 54 voices the model can speak with',
        file: 'voices-v1.0.bin',
        url:
          'https://github.com/thewh1teagle/kokoro-onnx/releases/download/' +
          'model-files-v1.1/voices-v1.0.bin',
        bytes: 28_214_398,
        sha256: 'bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d',
      },
    ],
    label: 'Kokoro (text to speech)',
    purpose: 'tts',
    summary:
      'Speaks a reply locally with Kokoro’s 82M voice model — a more natural speaker than ' +
      'piper, still with no endpoint and no key.',
    license: {
      name: 'Apache-2.0 model and runtime, with GPL-3.0 espeak-ng inside',
      redistributable: false,
      note:
        'Kokoro’s weights and the kokoro-onnx runtime are permissively licensed, but the ' +
        'phonemiser underneath calls espeak-ng, which is GPL-3.0 — and the runtime is a set ' +
        'of wheels rather than a binary, so it installs on first use instead of shipping.',
    },
    delivery: 'first-run',
    binaries: [],
    folder: 'kokoro',
    releases: [],
    python: {
      packages: [
        'kokoro-onnx==0.6.1',
        'onnxruntime==1.32.0',
        'numpy==2.5.5',
        'phonemizer==3.6.0',
        'espeakng-loader==0.2.4',
        'dlinfo==2.0.0',
        'joblib==1.6.0',
        'cloudpickle==3.1.3',
        'attrs==26.1.0',
        'flatbuffers==26.12.11',
        'protobuf==7.37.1',
        'packaging==26.4',
        'typing-extensions==4.16.0',
      ],
      voices: [
        'af_alloy',
        'af_aoede',
        'af_bella',
        'af_heart',
        'af_jessica',
        'af_kore',
        'af_nicole',
        'af_nova',
        'af_river',
        'af_sarah',
        'af_sky',
        'am_adam',
        'am_echo',
        'am_eric',
        'am_fenrir',
        'am_liam',
        'am_michael',
        'am_onyx',
        'am_puck',
        'am_santa',
        'bf_alice',
        'bf_emma',
        'bf_isabella',
        'bf_lily',
        'bm_daniel',
        'bm_fable',
        'bm_george',
        'bm_lewis',
        'ef_dora',
        'em_alex',
        'em_santa',
        'ff_siwis',
        'hf_alpha',
        'hf_beta',
        'hm_omega',
        'hm_psi',
        'if_sara',
        'im_nicola',
        'jf_alpha',
        'jf_gongitsune',
        'jf_nezumi',
        'jf_tebukuro',
        'jm_kumo',
        'pf_dora',
        'pm_alex',
        'pm_santa',
        'zf_xiaobei',
        'zf_xiaoni',
        'zf_xiaoxiao',
        'zf_xiaoyi',
        'zm_yunjian',
        'zm_yunxi',
        'zm_yunxia',
        'zm_yunyang',
      ],
      defaultVoice: 'af_heart',
    },
  },
  {
    id: 'ffmpeg',
    label: 'FFmpeg (probe and transcode)',
    purpose: 'playback',
    summary:
      'Reads the duration and format of a clip and converts it to what a transcriber expects. ' +
      'Playback itself does not use it — the app plays media in its own window.',
    license: {
      name: 'LGPL-2.1-or-later (no GPL parts)',
      redistributable: false,
      note:
        'An LGPL build may be redistributed, but its H.264 and AAC decoders are licensed by ' +
        'the MPEG-LA patent pools, and the licence text has to travel with the binary. The ' +
        'app therefore downloads it on first use and the user accepts that themselves.',
    },
    delivery: 'first-run',
    binaries: ['ffmpeg.exe', 'ffmpeg'],
    folder: 'ffmpeg',
    releases: [
      {
        platform: 'win32',
        arch: 'x64',
        url: 'https://github.com/GyanD/codexffmpeg/releases/download/7.1/ffmpeg-7.1-essentials_build.zip',
        format: 'zip',
        bytes: 90_000_000,
        sha256: '',
      },
      {
        // BtbN's lgpl variant: the licence above promises "no GPL parts", and this is the build
        // that keeps that promise. The asset is a rolling `latest`, so it carries no hash.
        platform: 'linux',
        arch: 'x64',
        url: 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-n8.1-latest-linux64-lgpl-8.1.tar.xz',
        format: 'tar.xz',
        bytes: 60_000_000,
        sha256: '',
      },
    ],
  },
];

/** One component by id. */
export function toolchainComponent(id: string): ToolchainComponent | undefined {
  return TOOLCHAIN_COMPONENTS.find((entry) => entry.id === id);
}

/** The components a media capability needs before it can run locally. */
/** The weight files a component needs before it can run, in manifest order. */
export function modelsFor(component: ToolchainComponent): ToolchainModel[] {
  return component.models ?? [];
}

/** True when a weight file is pinned to a hash, so a download can be verified. */
export function modelIsPinned(model: ToolchainModel): boolean {
  return /^[0-9a-f]{64}$/i.test(model.sha256.trim());
}

/**
 * The preset id that names the local provider instead of an endpoint (docs/media-playback.md).
 *
 * A capability whose `presetId` is this runs the toolchain's own whisper and piper, so no
 * endpoint and no key are involved at all. It is a preset id rather than a new setting on
 * purpose: every place that reads `media.<cap>.presetId` already handles it, and choosing
 * between "this machine" and "a paid endpoint" stays one choice. Which engine speaks is a
 * second, separate switch (`media.tts.localEngine`) so a different voice never means
 * re-picking the preset.
 */
export const LOCAL_MEDIA_PRESET = 'local';

/**
 * The preset id the Kokoro speaker used to be selected with, before `localEngine` existed.
 *
 * Still recognised so a config written by an older build keeps speaking through Kokoro:
 * `normalizeMediaCapability` folds the id into `presetId: 'local'` plus
 * `localEngine: 'kokoro'`, and Settings no longer offers it as a preset of its own.
 */
export const LOCAL_KOKORO_MEDIA_PRESET = 'local:kokoro';

/** Which engine a local speaker runs. `local` has always meant piper. */
export type LocalTtsEngine = 'piper' | 'kokoro';

/**
 * The quantizations the local whisper engine may be asked for. q4 and smaller are absent on
 * purpose, not merely un-defaulted: they roughly double the WER on Malay, Turkish, Arabic and
 * Tamil (docs/asr-tiering.md).
 */
export type WhisperQuant = 'q5_0' | 'q8_0' | 'f16';

/** The local speakers Settings offers, in the order it offers them. */
export const LOCAL_TTS_ENGINES: ReadonlyArray<{ id: LocalTtsEngine; label: string; note: string }> = [
  { id: 'piper', label: 'piper', note: 'the smaller download, installed by default' },
  { id: 'kokoro', label: 'Kokoro', note: 'the larger download, the more natural voice' },
];

/**
 * What the local provider reads out of a capability's settings: the preset that points at
 * this machine, and — text to speech only — the engine switch. `MediaCapabilityConfig`
 * satisfies this, so callers pass the capability straight through.
 */
export interface LocalMediaSettings {
  presetId?: string;
  /** Text to speech only: the engine the Settings switch is set to. */
  localEngine?: string;
  /** Speech to text: the model family and quant the user picked, overriding the probe. */
  whisperModel?: string;
  whisperQuant?: WhisperQuant;
  /** Speech to text: the accuracy toggle — `large-v3` instead of `large-v3-turbo`. */
  whisperAccuracy?: boolean;
  /** Speech to text: a pinned language, handed to the decoder on every transcription. */
  language?: string;
  /** Speech to text: the cached language detection, so a short clip never re-detects. */
  detectedLanguage?: string;
}

/** True when a configured preset id names the local provider, either engine. */
export function isLocalMediaPreset(presetId: string | undefined): boolean {
  const id = (presetId ?? '').trim().toLowerCase();
  return id === LOCAL_MEDIA_PRESET || id === LOCAL_KOKORO_MEDIA_PRESET;
}

/**
 * The speaker a capability runs: the explicit `localEngine` switch wins, and a preset id
 * that still carries the engine (`local:kokoro`) is honoured while the switch is unset.
 * An unknown engine name falls back to piper rather than failing a call.
 */
export function localTtsEngine(presetId: string | undefined, engine?: string): LocalTtsEngine {
  const chosen = (engine ?? '').trim().toLowerCase();
  if (chosen === 'piper' || chosen === 'kokoro') return chosen;
  return (presetId ?? '').trim().toLowerCase() === LOCAL_KOKORO_MEDIA_PRESET ? 'kokoro' : 'piper';
}


export function componentsFor(purpose: ToolchainPurpose): ToolchainComponent[] {
  return TOOLCHAIN_COMPONENTS.filter((entry) => entry.purpose === purpose);
}

/**
 * The release asset for this machine: the exact platform+arch match first, then a
 * platform-only match. Undefined when the component ships nothing here — which is the honest
 * answer for a platform the upstream project does not publish a build for.
 */
export function releaseFor(
  component: ToolchainComponent,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ToolchainRelease | undefined {
  const exact = component.releases.find((r) => r.platform === platform && r.arch === arch);
  if (exact) return exact;
  return component.releases.find((r) => r.platform === platform && !r.arch);
}

/** True when the archive is pinned to a hash, so an install can be verified. */
export function releaseIsPinned(release: ToolchainRelease): boolean {
  return /^[0-9a-f]{64}$/i.test(release.sha256.trim());
}
