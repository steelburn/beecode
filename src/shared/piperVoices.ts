/**
 * The piper voices beeCode offers, and the files that hold them (docs/voice-mode.md).
 *
 * piper speaks with one voice file at a time, so a voice is a download like any other
 * weight. This is the catalogue the Voice Gallery lists: every entry pinned to the byte —
 * the weights, the JSON that names its sample rate and phonemes, and the sample piper
 * publishes for it, which is what lets the gallery play a voice before it is downloaded.
 *
 * The list is curated, not complete. rhasspy's repository ships 41 English voices and the
 * piper build this app pins (v1.2.0) refuses to load 23 of them: their phoneme map keys a
 * diphthong such as `aɪ` against two codepoints and the loader insists on one, so it aborts
 * before speaking. `src/service/media/local.test.ts` checks the maps of every entry here
 * against what the manifest pins, and a voice that did not load would be a row whose Hear
 * button and spoken replies are both silent.
 */

/** Size and digest of one file from rhasspy/piper-voices. */
export interface PiperFilePin {
  bytes: number;
  sha256: string;
}

export interface PiperVoice {
  /** The name the engine and the config use: `en_US-kristin-medium`. */
  voice: string;
  /** What the gallery calls it. */
  name: string;
  /** `English (US)`, `English (GB)` — the gallery's grouping and sort. */
  language: string;
  quality: 'low' | 'medium' | 'high';
  speakers: number;
  /** Where the files live in rhasspy/piper-voices. */
  /** Where the voice lives in the repository, below its language group (`en/`). */
  folder: string;
  /** The weights themselves. */
  weights: PiperFilePin;
  /** The `.onnx.json` that names the voice's sample rate and phoneme set. */
  config: PiperFilePin;
  /** The sample piper publishes, heard before anything is installed. */
  sample: PiperFilePin;
}

/** Where every piper file is fetched from. */
export const PIPER_VOICE_BASE = 'https://huggingface.co/rhasspy/piper-voices/resolve/main';

/**
 * The voice the app speaks with until another is picked. The manifest lists it first, so
 * the picker's "Default" option and its first row are the same voice.
 */
export const PIPER_DEFAULT_VOICE = 'en_US-lessac-medium';

/**
 * The voices one Install fetches. The gallery carries the rest: enough choice to be worth
 * having, and a sensible download — piper adds about 63 MB per voice.
 */
export const PIPER_STARTER_VOICES: readonly string[] = [
  'en_US-lessac-medium',
  'en_US-kristin-medium',
  'en_US-john-medium',
];

/**
 * Every voice the gallery offers, in the order the catalogue lists them (by folder, then
 * by name) — the gallery groups them by language before it shows them.
 */
export const PIPER_VOICES: readonly PiperVoice[] = [
  {
    voice: 'en_GB-alan-low',
    name: 'Alan',
    language: 'English (GB)',
    quality: 'low',
    speakers: 1,
    folder: 'en_GB/alan/low',
    weights: { bytes: 63104526, sha256: 'a1f60584620a2bed203de823d08f5abb336fb15f3d6f33f8c341e3e2cabf5dde' },
    config: { bytes: 4170, sha256: 'c8164cc04b6ce102c651ce4a1e788e8429fa638501fca0723860718d4b44637e' },
    sample: { bytes: 79245, sha256: '834a4d7590d3101e763a692c50226df3cb5736898e2784bd5945f2a76016ea8c' },
  },
  {
    voice: 'en_GB-cori-high',
    name: 'Cori',
    language: 'English (GB)',
    quality: 'high',
    speakers: 1,
    folder: 'en_GB/cori/high',
    weights: { bytes: 114219352, sha256: '470b4dd634c98f8a4850d7626ffc3dfc90774628eeef6605a6dd8f88f30a5903' },
    config: { bytes: 4963, sha256: '9e7fb5b5671612c22f3c81cbe46c1ae87b031a4632bcb509e499dad6f1e2adec' },
    sample: { bytes: 95280, sha256: '46ce2b83a7c717cd0e0cba19e339cbbfdeee092966241ab8f885fa54c68751f2' },
  },
  {
    voice: 'en_GB-southern_english_female-low',
    name: 'Southern English Female',
    language: 'English (GB)',
    quality: 'low',
    speakers: 1,
    folder: 'en_GB/southern_english_female/low',
    weights: { bytes: 63104526, sha256: 'f2f37aed1b3a093476f719d1379ba0c0b1b1cf6f1ef99288e2ebf502971a07c3' },
    config: { bytes: 4189, sha256: 'a1af43310f8756161506e849a2863d342a98b0853af9e2437581d39e9922d0e5' },
    sample: { bytes: 69021, sha256: 'f08db8ed3609286e01377111a065aeabbd60e9cb2308fc0d88a543495971333d' },
  },
  {
    voice: 'en_US-amy-low',
    name: 'AMY',
    language: 'English (US)',
    quality: 'low',
    speakers: 1,
    folder: 'en_US/amy/low',
    weights: { bytes: 63104526, sha256: 'a5a91abb7de0f104358a25aded480ddacf1ff0762886325886ec406a2e86aab3' },
    config: { bytes: 4164, sha256: '2250a9a605b8dc35a116717fadc5056695dd809e34a15d02f72a0f52d53d3ebb' },
    sample: { bytes: 77193, sha256: '5aebce1dfd5cedd9d4740500aefddd042a18cf63d1cca97e110e89966107ba0e' },
  },
  {
    voice: 'en_US-bryce-medium',
    name: 'Bryce',
    language: 'English (US)',
    quality: 'medium',
    speakers: 1,
    folder: 'en_US/bryce/medium',
    weights: { bytes: 63531379, sha256: 'dc9caa6c313199ffb5ac698b6e542fa6cba388aeaf2731e25262e33b9810aef1' },
    config: { bytes: 4966, sha256: '7ceb1bc4af6d4e41b6d1edbb86c67e91e01eaa71f66db4cd0ae92ac704d415be' },
    sample: { bytes: 108122, sha256: '2e481ccf72278743b7a37739502a8eae7433a08edc4867217d74c4e3c49985c3' },
  },
  {
    voice: 'en_US-john-medium',
    name: 'John',
    language: 'English (US)',
    quality: 'medium',
    speakers: 1,
    folder: 'en_US/john/medium',
    weights: { bytes: 63531379, sha256: '789c6c875726e627ddee93d51d8727859abe9c091c3d141591f4b83c2072e988' },
    config: { bytes: 4965, sha256: 'af60f177b6b550f3d7a302720c0fb89e7f94a82b5dca464775ef63b1c69ba09a' },
    sample: { bytes: 97118, sha256: '5e81ac34067678c46888a052cf4b2a5aa973f20aa0b012b9f3aa242a11969ecf' },
  },
  {
    voice: 'en_US-kathleen-low',
    name: 'Kathleen',
    language: 'English (US)',
    quality: 'low',
    speakers: 1,
    folder: 'en_US/kathleen/low',
    weights: { bytes: 63104526, sha256: '87adf17f5326bc0782282147a8b9788406236245f0f9b0e68dacb651bc1de8b6' },
    config: { bytes: 4169, sha256: '39ebab88416edce0f63781754651788620cb97b9bb73ddf3c01f28e29a648feb' },
    sample: { bytes: 64737, sha256: '7f6c67f0e91347cdd953d81491a820ce484f8a239c951932f30ca8fcd15d1fab' },
  },
  {
    voice: 'en_US-kristin-medium',
    name: 'Kristin',
    language: 'English (US)',
    quality: 'medium',
    speakers: 1,
    folder: 'en_US/kristin/medium',
    weights: { bytes: 63531379, sha256: '5849957f929cbf720c258f8458692d6103fff2f0e3d3b19c8259474bb06a18d4' },
    config: { bytes: 4968, sha256: '5681426d4aead22195de70531eeeeddb46493cfaffc5764b2ea3db73428b651c' },
    sample: { bytes: 98782, sha256: '1dae7f1de1230ee75c89225af7a4dad4adb37097ae57c0e3ea8a812cab77f1e8' },
  },
  {
    voice: 'en_US-lessac-high',
    name: 'Lessac',
    language: 'English (US)',
    quality: 'high',
    speakers: 1,
    folder: 'en_US/lessac/high',
    weights: { bytes: 113895201, sha256: '4cabf7c3a638017137f34a1516522032d4fe3f38228a843cc9b764ddcbcd9e09' },
    config: { bytes: 4883, sha256: 'db42b97d9859f257bc1561b8ed980e7fb2398402050a74ddd6cbec931a92412f' },
    sample: { bytes: 78282, sha256: 'eabd9e164e56e5b7d6ac36fecdb8c632e82f0fad7e73eb14a471ef95206f883d' },
  },
  {
    voice: 'en_US-lessac-low',
    name: 'Lessac',
    language: 'English (US)',
    quality: 'low',
    speakers: 1,
    folder: 'en_US/lessac/low',
    weights: { bytes: 63201294, sha256: 'f7d01dde371555732c4c314111ac79672b1a5ce2fc19266ab42178fd8df7f375' },
    config: { bytes: 4882, sha256: '45754dfdebb3b8661c3fc564713772deec6e064feeb5b4e9594857dc7305193a' },
    sample: { bytes: 73089, sha256: '9fe62789fbd487bb967a73067a0e0eef92db1160533390e4a99c9fdfbabeaa3f' },
  },
  {
    voice: 'en_US-lessac-medium',
    name: 'Lessac',
    language: 'English (US)',
    quality: 'medium',
    speakers: 1,
    folder: 'en_US/lessac/medium',
    weights: { bytes: 63201294, sha256: '5efe09e69902187827af646e1a6e9d269dee769f9877d17b16b1b46eeaaf019f' },
    config: { bytes: 4885, sha256: 'efe19c417bed055f2d69908248c6ba650fa135bc868b0e6abb3da181dab690a0' },
    sample: { bytes: 83453, sha256: '50952249253e66f8d448ace6a8b1ca32eee1209aa41a81898d83e71979c86c52' },
  },
  {
    voice: 'en_US-libritts-high',
    name: 'Libritts',
    language: 'English (US)',
    quality: 'high',
    speakers: 904,
    folder: 'en_US/libritts/high',
    weights: { bytes: 136673811, sha256: '9127a559e11603f10b366d1a20ac7426826081dbc521de4c2420c57728d73f0f' },
    config: { bytes: 20163, sha256: '2efdc6d7f954588b8180132cbd9b8001933fdd00932c92bc92fd0d2028a9eb3d' },
    sample: { bytes: 86784, sha256: 'fa31ed4050f4e50c62f5b4d9903d8c97ffd20fd339259097c246b13b7dc42e16' },
  },
  {
    voice: 'en_US-libritts_r-medium',
    name: 'Libritts R',
    language: 'English (US)',
    quality: 'medium',
    speakers: 904,
    folder: 'en_US/libritts_r/medium',
    weights: { bytes: 78580914, sha256: '10bb85e071d616fcf4071f369f1799d0491492ab3c5d552ec19fb548fac13195' },
    config: { bytes: 20123, sha256: 'b471dc60d2d8335e819c393d196d6fbf792817f40051257b269878505bc9afb3' },
    sample: { bytes: 76967, sha256: '8272eb7c8b944b401423efad5af2d65271ddb091a38e5e7cfb49545bfc74c3d0' },
  },
  {
    voice: 'en_US-ljspeech-high',
    name: 'Ljspeech',
    language: 'English (US)',
    quality: 'high',
    speakers: 1,
    folder: 'en_US/ljspeech/high',
    weights: { bytes: 114199011, sha256: '5d4f08ba6a2a48c44592eed3ce56bf85e9de3dd4e20df90541ae68a8310c029a' },
    config: { bytes: 4970, sha256: '7e1f4634af596d83cca997fb7a931ba80b70f8a316a2655ee69c55365e0ace14' },
    sample: { bytes: 102001, sha256: 'f48b933bbbfd8cafd851df52da851d130d3f68aeb50aa0d10291f15bb46e1f97' },
  },
  {
    voice: 'en_US-ljspeech-medium',
    name: 'Ljspeech',
    language: 'English (US)',
    quality: 'medium',
    speakers: 1,
    folder: 'en_US/ljspeech/medium',
    weights: { bytes: 63531379, sha256: '6f52a751e2349abe7a76735eb09dc1875298c77ea2342ffd2fef79ff81b87f22' },
    config: { bytes: 4972, sha256: '141d612cc0a95ed7efc1ca936b845c2364967f2e9217c5dbfcf69fc4d6c65860' },
    sample: { bytes: 103447, sha256: '082d5adf95158748ace6f08cd013bafad6a01e3a457e9e5c06f92e3732824db5' },
  },
  {
    voice: 'en_US-norman-medium',
    name: 'Norman',
    language: 'English (US)',
    quality: 'medium',
    speakers: 1,
    folder: 'en_US/norman/medium',
    weights: { bytes: 63531379, sha256: 'b9739443232a80a59c7d18810dd856899bf16a7964725f5ab81ea49b1351cb71' },
    config: { bytes: 4968, sha256: '6c2db7f558a4a8deb9fe822583c1c5105f6c4e834dd0f9de8ad17a888ee9fe1d' },
    sample: { bytes: 91296, sha256: '6875560f2e23e73733ecf7a992fbde6056e0a9589d0edac483e4ddd9f20b7ec9' },
  },
  {
    voice: 'en_US-ryan-high',
    name: 'Ryan',
    language: 'English (US)',
    quality: 'high',
    speakers: 1,
    folder: 'en_US/ryan/high',
    weights: { bytes: 120786792, sha256: 'b3990d7606e183ec8dbfba70a4607074f162de1a0c412e0180d1ff60bb154eca' },
    config: { bytes: 4166, sha256: 'c6d3b98f08315cb4bebf0d49d50fc4ff491b503c64b940cd3d5ca28543b48011' },
    sample: { bytes: 91225, sha256: '0b04d5c8fba5be2842709e6c6212210c6f53b7076dfbd0109e8930d8f6fd7ba4' },
  },
  {
    voice: 'en_US-ryan-low',
    name: 'Ryan',
    language: 'English (US)',
    quality: 'low',
    speakers: 1,
    folder: 'en_US/ryan/low',
    weights: { bytes: 63104526, sha256: '8d21a085cc4c0010f1f3e91d5008c8691277ccfa744eb0d747becd33a3444baf' },
    config: { bytes: 4165, sha256: 'b27147e56b0525962609f82f58171f4618cbf17c6fb043d7d724ff28cc4aed60' },
    sample: { bytes: 63081, sha256: '5d256567ef239ff61a4dc53b73f5c2a3e16d244c3501a56e66e1418c3de7b6af' },
  },
];

/**
 * The language group a voice is filed under: `en_US/lessac/medium` lives under `en/`. The
 * folder alone 404s, because rhasspy groups every locale of a language one level down.
 */
function languageGroup(folder: string): string {
  const locale = folder.split('/')[0] ?? '';
  return locale.split('_')[0] || locale;
}

/** The URL of a file of a voice, relative to {@link PIPER_VOICE_BASE}. */
export function piperVoiceUrl(voice: PiperVoice, file: 'weights' | 'config' | 'sample'): string {
  const path =
    file === 'weights'
      ? `${voice.folder}/${voice.voice}.onnx`
      : file === 'config'
        ? `${voice.folder}/${voice.voice}.onnx.json`
        : `${voice.folder}/samples/speaker_0.mp3`;
  return `${PIPER_VOICE_BASE}/${languageGroup(voice.folder)}/${path}`;
}

/** One catalogue voice by the name the engine and the config use. */
export function findPiperVoice(voice: string): PiperVoice | undefined {
  const wanted = voice.trim();
  return PIPER_VOICES.find((entry) => entry.voice === wanted);
}
