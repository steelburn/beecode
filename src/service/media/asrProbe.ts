/**
 * The capability probe for local transcription (docs/asr-tiering.md): what this machine is, and
 * therefore which whisper weight file it should load.
 *
 * The probe reads `os.totalmem()`, `os.cpus().length` and the GPU the main process reported, and
 * caches the answer to disk — RAM size, core count and the GPU do not change between sessions, so
 * paying for a GPU query on every start would buy nothing. `os.freemem()` is the exception: it is
 * read, but never trusted across a session. The load gate re-reads it when a model is loaded.
 *
 * No Electron here: `app.getGPUInfo` lives in the main process, which writes what it found to
 * `gpu.json` under the beeCode home (`src/main/gpuInfo.ts`).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, arch as osArch, freemem, platform as osPlatform, totalmem } from 'node:os';
import { join } from 'node:path';
import {
  accuracyAvailable,
  accuracyModelFor,
  applyCeiling,
  applyLoadGate,
  applyOverrides,
  decoderLanguage,
  describeProbe,
  evaluateSlowNudge,
  knownModels,
  nextTierDown,
  round1,
  selectTier,
  whisperFile,
  type AsrGpu,
  type AsrHardware,
  type AsrSelection,
  type AsrTier,
  type GatedSelection,
} from '../../shared/asrTiering';
import type { LocalMediaSettings } from '../../shared/mediaToolchain';
import type { AsrCapabilityReport } from '../../shared/protocol';
import { beeCodeHome } from '../../shared/tools';

const GIB = 1024 ** 3;

/** The cached probe: exactly the object the Settings row and the model loader both read. */
export interface AsrProbeResult {
  tier: AsrTier;
  arch: string;
  threads: number;
  ramTotalGB: number;
  ramFreeGB: number;
  gpu: AsrGpu;
  selectedModel: string;
  selectedQuant: string;
  /** Why this tier: the rule that matched, plus the hardware it matched against. */
  reason: string;
  /** Peak resident memory the chosen model needs — what the load gate measures free RAM against. */
  peakRamGB: number;
  /** Epoch ms of the probe, so a stale cache can be spotted. */
  probedAt: number;
}

/** Where the probe reads the machine from. Injected in tests; the defaults are the real thing. */
export interface ProbeSource {
  totalmem: () => number;
  freemem: () => number;
  threads: () => number;
  platform: () => string;
  arch: () => string;
  gpu: () => AsrGpu;
}

/** Free memory right now, in GB. The only fact the load gate trusts from this moment. */
export function freeRamGB(source: Pick<ProbeSource, 'freemem'> = { freemem }): number {
  return round1(source.freemem() / GIB);
}

/** Total physical memory in GB. */
export function totalRamGB(source: Pick<ProbeSource, 'totalmem'> = { totalmem }): number {
  return round1(source.totalmem() / GIB);
}

/**
 * Apple silicon has no VRAM to read and no CUDA to fall back to: the unified memory pool is the
 * RAM, and the model that fits it is what T3 means there. Everything else comes from the main
 * process, which is the only place `app.getGPUInfo` exists.
 */
export function defaultGpu(): AsrGpu {
  if (osPlatform() === 'darwin' && osArch() === 'arm64') return { kind: 'apple-silicon', vramGB: 0 };
  return readReportedGpu();
}

/** The GPU the main process wrote when it started. Absent or unreadable means "no GPU". */
export function readReportedGpu(): AsrGpu {
  try {
    const raw = JSON.parse(readFileSync(gpuFile(), 'utf8')) as Partial<AsrGpu>;
    const kind = raw.kind === 'cuda' || raw.kind === 'apple-silicon' ? raw.kind : 'none';
    const vramGB = typeof raw.vramGB === 'number' && Number.isFinite(raw.vramGB) ? raw.vramGB : 0;
    return { kind, vramGB };
  } catch {
    return { kind: 'none', vramGB: 0 };
  }
}

/** `gpu.json` — written by the main process, read here. */
export function gpuFile(): string {
  return join(beeCodeHome(), 'gpu.json');
}

/** The probe cache file. */
export function probeCacheFile(): string {
  return join(beeCodeHome(), 'asr-probe.json');
}

/** The runtime counters: real-time factors and whether the slow-machine nudge already fired. */
export function asrStateFile(): string {
  return join(beeCodeHome(), 'asr-state.json');
}

/** The real machine, as the probe sees it. */
export function defaultSource(): ProbeSource {
  return {
    totalmem,
    freemem,
    threads: () => cpus().length,
    platform: osPlatform,
    arch: osArch,
    gpu: defaultGpu,
  };
}

/** The hardware facts a tier is chosen from, read once. */
export function probeHardware(source: ProbeSource = defaultSource()): AsrHardware {
  return {
    arch: source.arch(),
    platform: source.platform(),
    threads: source.threads(),
    ramTotalGB: totalRamGB(source),
    ramFreeGB: freeRamGB(source),
    gpu: source.gpu(),
  };
}

/** The probe is read once per process: a transcription must not pay for a GPU file read. */
let memo: AsrProbeResult | undefined;

/** Drop the in-memory probe (tests, and after a Settings change that re-reads the machine). */
export function resetProbeMemo(): void {
  memo = undefined;
}

/** Build the probe result from a hardware read and the tier it selects. */
export function buildProbe(hw: AsrHardware, probedAt = Date.now()): AsrProbeResult {
  const selection = selectTier(hw);
  return {
    tier: selection.tier,
    arch: hw.arch,
    threads: hw.threads,
    ramTotalGB: round1(hw.ramTotalGB),
    ramFreeGB: round1(hw.ramFreeGB),
    gpu: hw.gpu,
    selectedModel: selection.model,
    selectedQuant: selection.quant,
    reason: selection.reason,
    peakRamGB: round1(selection.peakRamGB),
    probedAt,
  };
}

/** Read the cached probe, when there is one and it still describes this machine. */
export function readProbeCache(): AsrProbeResult | undefined {
  try {
    const raw = JSON.parse(readFileSync(probeCacheFile(), 'utf8')) as Partial<AsrProbeResult>;
    if (!raw || typeof raw.tier !== 'string' || typeof raw.selectedModel !== 'string') return undefined;
    return raw as AsrProbeResult;
  } catch {
    return undefined;
  }
}

/** Write the probe cache. Failure is not fatal: the next call simply probes again. */
export function writeProbeCache(result: AsrProbeResult): void {
  try {
    mkdirSync(beeCodeHome(), { recursive: true });
    writeFileSync(probeCacheFile(), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  } catch {
    /* a read-only home just means the probe runs again next time */
  }
}

/**
 * The probe, cached. The values do not change between sessions, so a cached answer is returned
 * as-is — with `ramFreeGB` refreshed, because that one number is exactly what must not be stale.
 */
export function capabilityProbe(source: ProbeSource = defaultSource()): AsrProbeResult {
  if (memo && memo.ramTotalGB === totalRamGB(source) && memo.threads === source.threads()) {
    return { ...memo, ramFreeGB: freeRamGB(source) };
  }
  const cached = readProbeCache();
  if (cached) {
    const refreshed: AsrProbeResult = { ...cached, ramFreeGB: freeRamGB(source) };
    // A machine that was re-imaged (or a cache copied to another box) gets re-probed when the
    // hardware it names is no longer the hardware we see.
    if (refreshed.ramTotalGB === totalRamGB(source) && refreshed.threads === source.threads()) {
      memo = refreshed;
      return refreshed;
    }
  }
  const built = buildProbe(probeHardware(source));
  writeProbeCache(built);
  memo = built;
  return built;
}

/** The selection a cached probe stands for. */
export function selectionOf(probe: AsrProbeResult): AsrSelection {
  return {
    tier: probe.tier,
    model: probe.selectedModel,
    quant: probe.selectedQuant as AsrSelection['quant'],
    peakRamGB: typeof probe.peakRamGB === 'number' && probe.peakRamGB > 0 ? probe.peakRamGB : 0,
    reason: probe.reason,
  };
}

/**
 * The load gate, run at model load with free memory read now. This is the call that turns a T3
 * machine with 40 Chrome tabs into a T2 one instead of a machine that pages.
 */
export function gatedSelection(
  selection: AsrSelection,
  source: Pick<ProbeSource, 'freemem'> = { freemem },
): GatedSelection {
  return applyLoadGate(selection, freeRamGB(source));
}

/**
 * The plan a transcription runs with: which weight file, how many threads, and which language
 * the decoder is told. One object, so the loader and the Settings row cannot disagree.
 */
export interface AsrPlan {
  tier: AsrTier;
  model: string;
  quant: string;
  /** The `ggml-*.bin` file the tier wants. */
  file: string;
  peakRamGB: number;
  threads: number;
  /** The language handed to `-l`, when one is known. */
  language?: string;
  reason: string;
  /** True when the load gate dropped a tier because free memory was short. */
  dropped: boolean;
}

/** whisper.cpp gets at most this many threads: beyond it, contention costs more than it adds. */
export const MAX_THREADS = 8;

/** The thread count handed to `whisper-cli -t`. */
export function threadsFor(probeThreads: number): number {
  return Math.max(2, Math.min(Math.floor(probeThreads) || 2, MAX_THREADS));
}

/**
 * Compose the plan: probe → slow-machine ceiling → user override → load gate (free memory read
 * now) → file name, threads and language. This is the one place the four decisions are joined.
 */
export function asrPlan(
  settings: LocalMediaSettings = {},
  source: ProbeSource = defaultSource(),
): AsrPlan {
  const probe = capabilityProbe(source);
  const state = readAsrState();
  const capped = applyCeiling(selectionOf(probe), state.ceiling);
  const chosen = applyOverrides(capped, {
    model: settings.whisperModel,
    accuracy: settings.whisperAccuracy,
    quant: settings.whisperQuant,
  });
  const gated = applyLoadGate(chosen, freeRamGB(source));
  const selection = gated.selection;
  return {
    tier: selection.tier,
    model: selection.model,
    quant: selection.quant,
    file: whisperFile(selection.model, selection.quant),
    peakRamGB: round1(selection.peakRamGB),
    threads: threadsFor(probe.threads),
    language: decoderLanguage({ pinned: settings.language, cached: settings.detectedLanguage }),
    reason: gated.reason ?? selection.reason,
    dropped: gated.dropped,
  };
}

/** Compose the Settings row from the probe, the nudge ceiling, the override and the load gate. */
export function asrCapabilityReport(
  settings: LocalMediaSettings = {},
  source: ProbeSource = defaultSource(),
): AsrCapabilityReport {
  const probe = capabilityProbe(source);
  const plan = asrPlan(settings, source);
  const state = readAsrState();
  const detected = describeProbe(
    { ramTotalGB: probe.ramTotalGB, threads: probe.threads, gpu: probe.gpu },
    selectionOf(probe),
  );
  const notes: string[] = [];
  if (plan.dropped) notes.push(plan.reason);
  if (state.slowNudge) {
    notes.push(
      `Dropped to ${state.ceiling ?? plan.tier} after 100 transcriptions ran slower than real time ` +
        '(median real-time factor above 1.0) — this machine keeps up better with a smaller model',
    );
  }
  if (settings.whisperModel && settings.whisperModel !== probe.selectedModel) {
    notes.push(`Using ${settings.whisperModel} ${settings.whisperQuant ?? plan.quant} — your pick, not the recommendation`);
  }
  return {
    tier: plan.tier,
    arch: probe.arch,
    threads: probe.threads,
    ramTotalGB: probe.ramTotalGB,
    ramFreeGB: probe.ramFreeGB,
    gpu: probe.gpu,
    selectedModel: probe.selectedModel,
    selectedQuant: probe.selectedQuant,
    reason: plan.reason,
    peakRamGB: plan.peakRamGB,
    detected,
    file: plan.file,
    ...(notes.length > 0 ? { note: notes.join(' · ') } : {}),
    accuracyAvailable: accuracyAvailable(plan.tier) && !!accuracyModelFor(plan.tier),
    models: knownModels().map((model) => ({ value: model, label: model })),
    slowNudge: state.slowNudge,
  };
}

// ---------------------------------------------------------------------------------------------
// Runtime counters (slow-machine nudge)
// ---------------------------------------------------------------------------------------------

/** What survives between runs: the measured real-time factors and the nudge that was fired. */
export interface AsrStateFile {
  /** Real-time factors of recent transcriptions (decode seconds per audio second). */
  rtfSamples: number[];
  /** True once the slow-machine nudge has fired — it never fires twice on one install. */
  slowNudge: boolean;
  /** The tier ceiling the nudge imposed, when it did. */
  ceiling?: AsrTier;
}

const EMPTY_STATE: AsrStateFile = { rtfSamples: [], slowNudge: false };

/** Read the runtime counters, or an empty state. */
export function readAsrState(): AsrStateFile {
  try {
    const raw = JSON.parse(readFileSync(asrStateFile(), 'utf8')) as Partial<AsrStateFile>;
    return {
      rtfSamples: Array.isArray(raw.rtfSamples)
        ? raw.rtfSamples.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
        : [],
      slowNudge: raw.slowNudge === true,
      ceiling: raw.ceiling,
    };
  } catch {
    return { ...EMPTY_STATE };
  }
}

/** Persist the runtime counters. Best effort: a read-only home loses the counters, not the run. */
export function writeAsrState(state: AsrStateFile): void {
  try {
    mkdirSync(beeCodeHome(), { recursive: true });
    writeFileSync(asrStateFile(), `${JSON.stringify(state)}\n`, 'utf8');
  } catch {
    /* nothing to do: the counters only feed a one-time nudge */
  }
}

/** The outcome of recording one transcription's real-time factor. */
export interface RtfRecording {
  state: AsrStateFile;
  /** True only on the transcription that crossed 100 samples with a median above 1.0. */
  nudged: boolean;
  medianRtf: number;
  /** The tier the machine was on, when the nudge fired. */
  fromTier?: AsrTier;
}

/**
 * Record one transcription's real-time factor and, on the hundredth, decide whether this machine
 * cannot keep up. `tier` is the tier that was actually used, so the nudge can drop exactly one
 * step from it.
 */
export function recordRtf(rtf: number, tier: AsrTier, state: AsrStateFile = readAsrState()): RtfRecording {
  if (!Number.isFinite(rtf) || rtf <= 0) {
    return { state, nudged: false, medianRtf: 0 };
  }
  const samples = [...state.rtfSamples, rtf].slice(-200);
  const verdict = evaluateSlowNudge(samples, state.slowNudge);
  const next: AsrStateFile = { ...state, rtfSamples: samples };
  if (!verdict.nudge) {
    writeAsrState(next);
    return { state: next, nudged: false, medianRtf: verdict.medianRtf };
  }
  const ceiling = nextTierDown(tier);
  next.slowNudge = true;
  next.ceiling = ceiling;
  writeAsrState(next);
  return { state: next, nudged: true, medianRtf: verdict.medianRtf, fromTier: tier };
}
