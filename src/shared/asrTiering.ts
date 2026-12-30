/**
 * Resource-aware tiering for local transcription (docs/asr-tiering.md).
 *
 * whisper.cpp is the only open engine with usable quality across ~99 languages, so the engine
 * never changes — what changes is *which* of its weight files a machine loads. A 8 GB laptop
 * and a 32 GB workstation running the same 3 GB model is how a page file starts thrashing, so
 * the model becomes a function of the hardware, with a user override on top.
 *
 * Everything here is pure: no `os`, no `electron`, no filesystem. The probe that reads the real
 * machine lives in `src/service/media/asrProbe.ts` and feeds its facts into `selectTier()`.
 */

/** The four tiers, richest first. A tier is a (model, quant) pair plus what it needs to fit. */
export type AsrTier = 'T3' | 'T2' | 'T1' | 'T0';

/** The only quantizations the app will load, weakest first. */
export type AsrQuant = 'q5_0' | 'q8_0' | 'f16';

/** What the GPU is: a CUDA card, Apple silicon, or nothing usable. */
export type GpuKind = 'cuda' | 'apple-silicon' | 'none';

export interface AsrGpu {
  kind: GpuKind;
  /** Reported VRAM in GB. `0` when the driver (or the platform) does not report it. */
  vramGB: number;
}

/** The hardware facts a tier is chosen from. */
export interface AsrHardware {
  /** `process.arch` — `arm64` on Apple silicon. */
  arch: string;
  /** `process.platform` — `darwin` on macOS. */
  platform: string;
  /** `os.cpus().length`: the thread count whisper is told to use. */
  threads: number;
  ramTotalGB: number;
  /** Free at probe time. The load gate re-reads this at model load, never trusting the probe. */
  ramFreeGB: number;
  gpu: AsrGpu;
}

/**
 * Quantization floor. q4 and int4 cost little on English and roughly double the WER on Malay,
 * Turkish, Arabic and Tamil, so they are not merely un-defaulted — they are not selectable.
 * This is a whitelist on purpose: a new quant name cannot slip in by being unknown.
 */
export const ALLOWED_QUANTS: readonly AsrQuant[] = ['q5_0', 'q8_0', 'f16'];
export const QUANT_FLOOR: AsrQuant = 'q5_0';

/**
 * Peak resident memory in GB for `(model, quant)` — the weights plus whisper.cpp's compute
 * buffers. A table rather than a formula on purpose: the numbers come from run-time measurement
 * (peak RSS of `whisper-cli`), so a model swap is a one-line edit and never a re-derivation.
 */
export const MODEL_PEAK_RAM_GB: Readonly<Record<string, Readonly<Partial<Record<AsrQuant, number>>>>> = {
  base: { q5_0: 0.4, q8_0: 0.5, f16: 0.7 },
  small: { q5_0: 0.5, q8_0: 0.7, f16: 1.0 },
  'large-v3-turbo': { q5_0: 1.0, q8_0: 1.4, f16: 2.5 },
  'large-v3': { q5_0: 1.9, q8_0: 2.6, f16: 3.5 },
};

/** What a model needs when its entry is missing from the table: assume the largest. */
const UNKNOWN_PEAK_RAM_GB = 3.5;

/** Free memory that must be left over on top of the model's peak, or the load gate drops a tier. */
export const LOAD_HEADROOM_GB = 0.8;

/** One row of the tier table. Ordered: the first row whose `test` passes wins. */
export interface AsrTierSpec {
  tier: AsrTier;
  /** Model family, e.g. `large-v3-turbo` (the file name adds the `ggml-` prefix and quant). */
  model: string;
  /**
   * The model an explicit accuracy toggle swaps in. Absent below T2: `large-v3` costs 2.6 to
   * 3.5 GB, which is not a size a 8 GB machine should be offered.
   */
  accuracyModel?: string;
  quant: AsrQuant;
  /** The machine rule in words, quoted verbatim in the `reason` string. */
  rule: string;
  test: (hw: AsrHardware) => boolean;
}

/**
 * The table. First match wins, so it is ordered richest-first and the last row is unconditional
 * — that is what makes T0 the floor rather than a case that can be forgotten.
 */
export const ASR_TIERS: readonly AsrTierSpec[] = [
  {
    tier: 'T3',
    model: 'large-v3-turbo',
    accuracyModel: 'large-v3',
    quant: 'f16',
    rule: 'CUDA device with 6 GB+ VRAM, or macOS arm64',
    test: (hw) =>
      (hw.gpu.kind === 'cuda' && hw.gpu.vramGB >= 6) ||
      (hw.platform === 'darwin' && hw.arch === 'arm64'),
  },
  {
    tier: 'T2',
    model: 'large-v3-turbo',
    accuracyModel: 'large-v3',
    quant: 'q5_0',
    rule: '16 GB+ RAM and 6+ threads',
    test: (hw) => hw.ramTotalGB >= 16 && hw.threads >= 6,
  },
  {
    tier: 'T1',
    model: 'small',
    quant: 'q8_0',
    rule: '8 GB+ RAM',
    test: (hw) => hw.ramTotalGB >= 8,
  },
  {
    tier: 'T0',
    model: 'base',
    quant: 'q5_0',
    rule: 'anything below',
    test: () => true,
  },
];

/** The model and quantization a machine was told to use, with the reasoning kept for the UI. */
export interface AsrSelection {
  tier: AsrTier;
  model: string;
  quant: AsrQuant;
  peakRamGB: number;
  /** Why this tier: the rule that matched, the hardware it matched against. */
  reason: string;
}

/** Peak RAM for `(model, quant)`, from the measurement table. */
export function peakRamGB(model: string, quant: AsrQuant): number {
  const peak = MODEL_PEAK_RAM_GB[model]?.[quant];
  return typeof peak === 'number' ? peak : UNKNOWN_PEAK_RAM_GB;
}

/** True for every quant this app is allowed to load. `q4_0`, `q4_K_M`, `int4` are not. */
export function isQuantAllowed(quant: string): boolean {
  return (ALLOWED_QUANTS as readonly string[]).includes(quant);
}

/** Every model family the app can load: the keys of the measured peak-RAM table. */
export function isKnownModel(model: string): boolean {
  return Object.prototype.hasOwnProperty.call(MODEL_PEAK_RAM_GB, model);
}

/** Every model family the dropdown offers, cheapest first. */
export function knownModels(): string[] {
  return ['base', 'small', 'large-v3-turbo', 'large-v3'];
}

/**
 * The quants a tier may use, floor first. q8_0 is offered from T1 up: below that there is no
 * memory to spend on it, and q5_0 is what the tier was sized for.
 */
export function allowedQuantsFor(tier: AsrTier): AsrQuant[] {
  const floor = [QUANT_FLOOR, 'q8_0'] as AsrQuant[];
  if (tier === 'T0') return [QUANT_FLOOR];
  return floor;
}

/** Round to one decimal: every number the UI shows is in GB to a tenth. */
export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** The row of the table a tier names. Throws only on a programming error, never on input. */
export function tierSpec(tier: AsrTier): AsrTierSpec {
  const spec = ASR_TIERS.find((candidate) => candidate.tier === tier);
  if (!spec) throw new Error(`unknown ASR tier ${tier}`);
  return spec;
}

/** One line about the GPU, for the reason string and the Settings row. */
export function describeGpu(gpu: AsrGpu): string {
  if (gpu.kind === 'apple-silicon') return 'Apple silicon';
  if (gpu.kind === 'cuda') return gpu.vramGB > 0 ? `CUDA ${round1(gpu.vramGB)} GB` : 'CUDA';
  return 'no GPU';
}

/**
 * Pick the tier for a machine. First matching row wins; `ASR_TIERS` ends in an unconditional
 * row, so this cannot come back empty.
 */
export function selectTier(hw: AsrHardware): AsrSelection {
  const spec = ASR_TIERS.find((candidate) => candidate.test(hw)) ?? ASR_TIERS[ASR_TIERS.length - 1];
  return {
    tier: spec.tier,
    model: spec.model,
    quant: spec.quant,
    peakRamGB: peakRamGB(spec.model, spec.quant),
    reason: `${spec.tier} (${spec.rule}): ${round1(hw.ramTotalGB)} GB RAM, ${hw.threads} threads, ${describeGpu(hw.gpu)}`,
  };
}

/** The user's overrides of the recommendation. Every field is optional: absent means "trust the probe". */
export interface AsrOverrides {
  /** A model family picked from the dropdown. Never trusted blindly: the quant floor still holds. */
  model?: string;
  /** The accuracy toggle: `large-v3` instead of `large-v3-turbo`, T2 and T3 only. */
  accuracy?: boolean;
  /** q8_0 instead of the tier's default, when the machine has the memory for it. */
  quant?: AsrQuant;
}

/** True when the accuracy toggle may be offered: the tier has a bigger model to swap in. */
export function accuracyAvailable(tier: AsrTier): boolean {
  return !!tierSpec(tier).accuracyModel;
}

/** The model the accuracy toggle would load, when the tier has one. */
export function accuracyModelFor(tier: AsrTier): string | undefined {
  return tierSpec(tier).accuracyModel;
}

/**
 * Apply the user's overrides to a selection. The quant floor is enforced here as well as at the
 * point of use: a stale or hand-edited settings file cannot get q4 into the decoder.
 */
export function applyOverrides(selection: AsrSelection, overrides: AsrOverrides = {}): AsrSelection {
  const spec = tierSpec(selection.tier);
  let model = selection.model;
  if (overrides.accuracy && spec.accuracyModel) model = spec.accuracyModel;
  if (overrides.model && overrides.model.trim()) model = overrides.model.trim();
  let quant = selection.quant;
  if (overrides.quant && isQuantAllowed(overrides.quant)) {
    // Below T1 there is no memory for q8_0; the tier's own quant stands.
    if (overrides.quant === 'q8_0' && selection.tier === 'T0') quant = QUANT_FLOOR;
    else if (overrides.quant === 'f16' && selection.tier !== 'T3') quant = QUANT_FLOOR;
    else quant = overrides.quant;
  }
  return {
    ...selection,
    model,
    quant: resolveQuant(model, quant),
    peakRamGB: peakRamGB(model, resolveQuant(model, quant)),
  };
}

/** The outcome of the load gate: the selection that actually fits, and what was said about it. */
export interface GatedSelection {
  selection: AsrSelection;
  /** True when the gate had to drop at least one tier. */
  dropped: boolean;
  /** What happened, when it did. The UI shows this verbatim. */
  reason?: string;
}

/**
 * The load gate. Called at model load, with the free memory read *then* — the probe is cached to
 * disk and its `ramFreeGB` may be hours old. A T3 machine with 40 Chrome tabs has to come out of
 * this as T2 instead of paging.
 *
 * Drops a tier at a time until the model's peak plus headroom fits; a machine with nothing free
 * at all walks down to T0 and still tries, because the smallest model is the last thing worth
 * trying before giving up on local transcription.
 */
export function applyLoadGate(selection: AsrSelection, ramFreeGB: number): GatedSelection {
  const startIndex = ASR_TIERS.findIndex((spec) => spec.tier === selection.tier);
  const first = startIndex < 0 ? ASR_TIERS.length - 1 : startIndex;
  let current: AsrSelection = selection;
  let dropped = false;

  for (let index = first; index < ASR_TIERS.length; index += 1) {
    if (index > first) {
      const spec = ASR_TIERS[index];
      current = {
        ...selection,
        tier: spec.tier,
        model: spec.model,
        quant: spec.quant,
        peakRamGB: peakRamGB(spec.model, spec.quant),
        reason: `${spec.tier} (${spec.rule}): dropped from ${selection.tier} — ${round1(ramFreeGB)} GB free is under the ${round1(selection.peakRamGB + LOAD_HEADROOM_GB)} GB that ${selection.model} ${selection.quant} needs (${round1(selection.peakRamGB)} GB + ${LOAD_HEADROOM_GB} GB headroom)`,
      };
      dropped = true;
    }
    const needed = round1(current.peakRamGB + LOAD_HEADROOM_GB);
    if (ramFreeGB >= needed) {
      return dropped
        ? { selection: current, dropped: true, reason: current.reason }
        : { selection: current, dropped: false };
    }
  }

  // Even T0 does not fit: still return it — whisper will be slow, but the alternative is
  // refusing to transcribe at all, and the reason explains the state.
  return { selection: current, dropped, reason: current.reason };
}

/**
 * The quants upstream actually publishes per model family. `ggml-base` and `ggml-small` have no
 * q5_0 file on ggerganov/whisper.cpp — only q5_1, which is the same 5-bit size with more accurate
 * scales and therefore *above* the floor, never below it. `ggml-large-v3` has no q8_0.
 */
export const MODEL_QUANTS: Readonly<Record<string, Readonly<Partial<Record<AsrQuant, string>>>>> = {
  base: { q5_0: 'q5_1', q8_0: 'q8_0' },
  small: { q5_0: 'q5_1', q8_0: 'q8_0' },
  'large-v3-turbo': { q5_0: 'q5_0', q8_0: 'q8_0' },
  'large-v3': { q5_0: 'q5_0' },
};

/** The quant suffix upstream publishes for a model, or undefined when it publishes none. */
export function publishedQuant(model: string, quant: AsrQuant): string | undefined {
  if (quant === 'f16') return 'f16';
  return MODEL_QUANTS[model]?.[quant];
}

/**
 * The quant that will really be loaded: a model that has no file for the requested quant falls
 * back to the closest one it does have, and never below the floor.
 */
export function resolveQuant(model: string, quant: AsrQuant): AsrQuant {
  if (publishedQuant(model, quant)) return quant;
  if (publishedQuant(model, QUANT_FLOOR)) return QUANT_FLOOR;
  const known = ALLOWED_QUANTS.find((candidate) => publishedQuant(model, candidate));
  return known ?? QUANT_FLOOR;
}

/**
 * The whisper.cpp file name for a model and quant: `ggml-large-v3-turbo-q5_0.bin`, and the bare
 * `ggml-large-v3-turbo.bin` for f16.
 */
export function whisperFile(model: string, quant: AsrQuant): string {
  const suffix = publishedQuant(model, resolveQuant(model, quant));
  if (suffix === 'f16' || !suffix) return `ggml-${model}.bin`;
  return `ggml-${model}-${suffix}.bin`;
}

/** The Settings row: what was detected, and what got picked from it. */
export function describeProbe(
  hw: Pick<AsrHardware, 'ramTotalGB' | 'threads' | 'gpu'>,
  selection: AsrSelection,
): string {
  const gpu =
    hw.gpu.kind === 'apple-silicon'
      ? 'Apple silicon'
      : hw.gpu.kind === 'cuda'
        ? `CUDA ${round1(hw.gpu.vramGB)} GB`
        : 'no GPU';
  return (
    `Detected: ${round1(hw.ramTotalGB)} GB RAM, ${hw.threads} cores, ${gpu} → ` +
    `recommended ${selection.model} ${selection.quant} (~${round1(selection.peakRamGB)} GB)`
  );
}

// ---------------------------------------------------------------------------------------------
// Language handling
// ---------------------------------------------------------------------------------------------

/**
 * Seconds of audio whisper's language detection needs to be trusted. On a 4 second clip it
 * confuses Malay with Indonesian, Turkish with Azerbaijani and sometimes labels Malay as Danish;
 * on 15 seconds of concatenated audio it does not.
 */
export const LANGUAGE_DETECT_SECONDS = 15;

/**
 * Clips shorter than this never re-run detection. Below ~5 s the answer is a coin flip, and a
 * coin flip that overwrites a good cached language makes the next ten transcriptions worse.
 */
export const SHORT_CLIP_SECONDS = 5;

/** How many low-confidence transcriptions in a row it takes before the cached language is doubted. */
export const LOW_CONFIDENCE_STREAK = 2;

/** What the app knows about the language right now. */
export interface LanguageState {
  /** A language the user pinned. Nothing overrides it, ever. */
  pinned?: string;
  /** The language detection last agreed on, cached in settings. */
  cached?: string;
  /** Seconds of audio available for a detection run. */
  clipSeconds: number;
  /** Transcriptions in a row that came out low-confidence in the cached language. */
  lowConfidenceStreak: number;
}

/**
 * Whether to run language detection again. A pinned language is final; a cached one is only
 * doubted after two low-confidence transcriptions in a row *and* enough audio to do better.
 */
export function shouldRedetectLanguage(state: LanguageState): boolean {
  if (state.pinned) return false;
  if (!state.cached) return state.clipSeconds >= LANGUAGE_DETECT_SECONDS;
  if (state.clipSeconds < SHORT_CLIP_SECONDS) return false;
  if (state.lowConfidenceStreak < LOW_CONFIDENCE_STREAK) return false;
  return state.clipSeconds >= LANGUAGE_DETECT_SECONDS;
}

/**
 * The `language` argument for the decoder: the pinned language if there is one, else the cached
 * detection, else undefined (let whisper detect). Always passing a known language is the single
 * change that improves accuracy most, so this never returns undefined when it does not have to.
 */
export function decoderLanguage(state: Pick<LanguageState, 'pinned' | 'cached'>): string | undefined {
  const pinned = state.pinned?.trim();
  if (pinned) return pinned;
  const cached = state.cached?.trim();
  return cached || undefined;
}

// ---------------------------------------------------------------------------------------------
// Slow-machine nudge
// ---------------------------------------------------------------------------------------------

/** How many transcriptions are measured before the real-time factor is judged. */
export const SLOW_NUDGE_SAMPLES = 100;

/** Real-time factor above which transcription is no longer keeping up with speech. */
export const SLOW_RTF_THRESHOLD = 1.0;

/** Median of the samples. Even count averages the two middle values. */
export function median(samples: readonly number[]): number {
  const sorted = samples.filter((value) => Number.isFinite(value)).slice().sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

export interface SlowNudge {
  nudge: boolean;
  medianRtf: number;
}

/**
 * The slow-machine nudge: after 100 transcriptions, a median real-time factor above 1.0 means the
 * machine cannot keep up, so the tier drops once and the user is told. Not silent, and never a
 * second time on the same install.
 */
export function evaluateSlowNudge(samples: readonly number[], alreadyNudged: boolean): SlowNudge {
  const value = median(samples);
  if (alreadyNudged || samples.length < SLOW_NUDGE_SAMPLES) return { nudge: false, medianRtf: value };
  return { nudge: value > SLOW_RTF_THRESHOLD, medianRtf: value };
}

/** The tier one step below, or T0 when it is already there. */
export function nextTierDown(tier: AsrTier): AsrTier {
  const index = ASR_TIERS.findIndex((spec) => spec.tier === tier);
  if (index < 0 || index >= ASR_TIERS.length - 1) return 'T0';
  return ASR_TIERS[index + 1].tier;
}

/** Where a tier sits in the table: 0 for T3 (richest), 3 for T0. */
export function tierIndex(tier: AsrTier): number {
  const index = ASR_TIERS.findIndex((spec) => spec.tier === tier);
  return index < 0 ? ASR_TIERS.length - 1 : index;
}

/**
 * Cap a selection at a ceiling tier. The slow-machine nudge records its ceiling once per install,
 * so every later load picks a model this machine was measured to keep up with instead of the one
 * the probe recommended.
 */
export function applyCeiling(selection: AsrSelection, ceiling: AsrTier | undefined): AsrSelection {
  if (!ceiling) return selection;
  if (tierIndex(selection.tier) >= tierIndex(ceiling)) return selection;
  const spec = tierSpec(ceiling);
  return {
    tier: spec.tier,
    model: spec.model,
    quant: spec.quant,
    peakRamGB: peakRamGB(spec.model, spec.quant),
    reason: `${spec.tier} (${spec.rule}): capped at ${ceiling} after the slow-machine nudge at ${selection.tier}`,
  };
}
