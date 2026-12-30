import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_THREADS,
  asrCapabilityReport,
  asrPlan,
  capabilityProbe,
  gatedSelection,
  probeCacheFile,
  readProbeCache,
  recordRtf,
  resetProbeMemo,
  threadsFor,
  type ProbeSource,
} from './asrProbe';
import { SLOW_NUDGE_SAMPLES, selectTier } from '../../shared/asrTiering';

const GB = 1024 ** 3;

/**
 * Run `fn` with BEECODE_HOME pointed at a throwaway folder, so the probe cache and the RTF
 * state land in the temp dir instead of the developer's real ~/.beecode.
 */
function withHome<T>(fn: () => T): T {
  const previous = process.env.BEECODE_HOME;
  const home = mkdtempSync(join(tmpdir(), 'beecode-asr-'));
  process.env.BEECODE_HOME = home;
  resetProbeMemo();
  try {
    return fn();
  } finally {
    resetProbeMemo();
    if (previous === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previous;
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {
      /* Windows keeps a handle for a moment; the temp dir is disposable */
    }
  }
}

/** The 31 GB box with 12 GB free from the acceptance criteria. */
function midRange(over: Partial<ProbeSource> = {}): ProbeSource {
  return {
    totalmem: () => 31 * GB,
    freemem: () => 12 * GB,
    threads: () => 12,
    platform: () => 'win32',
    arch: () => 'x64',
    gpu: () => ({ kind: 'none', vramGB: 0 }),
    ...over,
  };
}

/** A workstation: CUDA card with 8 GB of VRAM, 32 GB of RAM, plenty free. */
function workstation(over: Partial<ProbeSource> = {}): ProbeSource {
  return midRange({
    totalmem: () => 32 * GB,
    freemem: () => 24 * GB,
    threads: () => 16,
    gpu: () => ({ kind: 'cuda', vramGB: 8 }),
    ...over,
  });
}

test('the probe returns the agreed shape for a 31 GB machine with 12 GB free', () => {
  withHome(() => {
    const probe = capabilityProbe(midRange());
    assert.equal(probe.tier, 'T2');
    assert.equal(probe.arch, 'x64');
    assert.equal(probe.threads, 12);
    assert.equal(probe.ramTotalGB, 31);
    assert.equal(probe.ramFreeGB, 12);
    assert.deepEqual(probe.gpu, { kind: 'none', vramGB: 0 });
    assert.equal(probe.selectedModel, 'large-v3-turbo');
    assert.equal(probe.selectedQuant, 'q5_0');
    assert.match(probe.reason, /RAM/i);
    assert.match(probe.reason, /thread/i);
    assert.ok(probe.peakRamGB <= 1.2, String(probe.peakRamGB));
    assert.equal(typeof probe.probedAt, 'number');
  });
});

test('the probe is cached to disk, and the free-memory figure is re-read rather than cached', () => {
  withHome(() => {
    let free = 12 * GB;
    const source = midRange({ freemem: () => free });
    const first = capabilityProbe(source);
    assert.equal(existsSync(probeCacheFile()), true, 'probe cache file was not written');
    assert.equal(readProbeCache()?.tier, 'T2');

    resetProbeMemo(); // a new session
    free = 9 * GB;
    const second = capabilityProbe(source);
    assert.equal(second.tier, first.tier, 'the tier is cached, it does not change with free RAM');
    assert.equal(second.ramFreeGB, 9, 'free RAM must be read now, never served from the cache');
    assert.equal(second.probedAt, first.probedAt, 'the rest of the probe comes from the cache');
  });
});

test('a probe cache from a different machine is not trusted', () => {
  withHome(() => {
    capabilityProbe(midRange());
    resetProbeMemo();
    const other = capabilityProbe(midRange({ totalmem: () => 8 * GB, threads: () => 4 }));
    assert.equal(other.tier, 'T1');
    assert.equal(other.ramTotalGB, 8);
  });
});

test('a CUDA workstation with 6 GB+ of VRAM is T3 on f16', () => {
  withHome(() => {
    const probe = capabilityProbe(workstation());
    assert.equal(probe.tier, 'T3');
    assert.equal(probe.gpu.kind, 'cuda');
    assert.equal(probe.selectedModel, 'large-v3-turbo');
    assert.equal(probe.selectedQuant, 'f16');
  });
});

test('macOS arm64 is T3 without any VRAM being read', () => {
  withHome(() => {
    const probe = capabilityProbe(
      midRange({
        platform: () => 'darwin',
        arch: () => 'arm64',
        totalmem: () => 16 * GB,
        gpu: () => ({ kind: 'apple-silicon', vramGB: 0 }),
      }),
    );
    assert.equal(probe.tier, 'T3');
    assert.equal(probe.gpu.kind, 'apple-silicon');
    assert.equal(probe.gpu.vramGB, 0);
  });
});

// ---------------------------------------------------------------------------------------------
// Load gate — checked at load, with free memory read at that moment.
// ---------------------------------------------------------------------------------------------

test('free memory under the model need plus 0.8 GB drops the tier at load', () => {
  withHome(() => {
    // The probe says T3 (2.5 GB peak), but there is only 2 GB free right now.
    const gated = gatedSelection(
      selectTier({
        arch: 'x64',
        platform: 'win32',
        threads: 16,
        ramTotalGB: 32,
        ramFreeGB: 24,
        gpu: { kind: 'cuda', vramGB: 8 },
      }),
      { freemem: () => 2 * GB },
    );
    assert.equal(gated.dropped, true);
    assert.equal(gated.selection.tier, 'T2');
    assert.match(gated.reason ?? '', /dropped from T3/);
  });
});

test('the plan carries the drop so the UI can say so', () => {
  withHome(() => {
    const plan = asrPlan({}, workstation({ freemem: () => 2 * GB }));
    assert.equal(plan.dropped, true);
    assert.equal(plan.tier, 'T2');
    assert.equal(plan.model, 'large-v3-turbo');
    assert.equal(plan.quant, 'q5_0');
    assert.equal(plan.file, 'ggml-large-v3-turbo-q5_0.bin');
    assert.match(plan.reason, /dropped from T3/);
  });
});

test('the same workstation with room to spare keeps T3', () => {
  withHome(() => {
    const plan = asrPlan({}, workstation());
    assert.equal(plan.dropped, false);
    assert.equal(plan.tier, 'T3');
    assert.equal(plan.quant, 'f16');
    assert.equal(plan.file, 'ggml-large-v3-turbo.bin');
    assert.equal(plan.threads, MAX_THREADS, 'whisper is not given more than 8 threads');
  });
});

// ---------------------------------------------------------------------------------------------
// The plan: threads, language, overrides
// ---------------------------------------------------------------------------------------------

test('a 31 GB box with 12 GB free plans large-v3-turbo q5_0 and does not drop', () => {
  withHome(() => {
    const plan = asrPlan({}, midRange());
    assert.equal(plan.tier, 'T2');
    assert.equal(plan.model, 'large-v3-turbo');
    assert.equal(plan.quant, 'q5_0');
    assert.equal(plan.file, 'ggml-large-v3-turbo-q5_0.bin');
    assert.equal(plan.dropped, false);
    assert.equal(plan.threads, MAX_THREADS);
  });
});

test('threads passed to whisper are clamped to a sane range', () => {
  assert.equal(threadsFor(12), 8);
  assert.equal(threadsFor(4), 4);
  assert.equal(threadsFor(1), 2);
  assert.equal(threadsFor(0), 2);
});

test('a pinned language always reaches the plan', () => {
  withHome(() => {
    const plan = asrPlan({ language: 'ms' }, midRange());
    assert.equal(plan.language, 'ms');
  });
});

test('a cached detected language reaches the plan when nothing is pinned', () => {
  withHome(() => {
    assert.equal(asrPlan({ detectedLanguage: 'tr' }, midRange()).language, 'tr');
    assert.equal(asrPlan({}, midRange()).language, undefined);
  });
});

test('the user override beats the recommendation', () => {
  withHome(() => {
    const plan = asrPlan({ whisperModel: 'small' }, midRange());
    assert.equal(plan.model, 'small');
    assert.equal(plan.file, 'ggml-small-q5_1.bin');
  });
});

test('the accuracy toggle swaps in large-v3 on a T2 machine and is off by default', () => {
  withHome(() => {
    assert.equal(asrPlan({}, midRange()).model, 'large-v3-turbo');
    const accurate = asrPlan({ whisperAccuracy: true }, midRange());
    assert.equal(accurate.model, 'large-v3');
    assert.ok(accurate.peakRamGB > 1.0, 'large-v3 is the expensive one');
  });
});

test('a quant below the floor never reaches the plan', () => {
  withHome(() => {
    const plan = asrPlan({ whisperQuant: 'q4_0' as never }, midRange());
    assert.notEqual(plan.quant, 'q4_0');
    assert.ok(['q5_0', 'q8_0', 'f16'].includes(plan.quant), plan.quant);
    assert.ok(plan.file.startsWith('ggml-'), plan.file);
    assert.ok(!/-q4/.test(plan.file), plan.file);
  });
});

test('the Settings report carries what was detected and what the plan picked', () => {
  withHome(() => {
    const report = asrCapabilityReport({}, midRange());
    assert.match(report.detected, /^Detected: 31 GB RAM, 12 cores, no GPU → recommended large-v3-turbo q5_0/);
    assert.equal(report.tier, 'T2');
    assert.equal(report.slowNudge, false);
    assert.equal(report.file, 'ggml-large-v3-turbo-q5_0.bin');
  });
});

// ---------------------------------------------------------------------------------------------
// The slow-machine nudge: it fires once, and it drops one tier.
// ---------------------------------------------------------------------------------------------

test('100 slow transcriptions fire the nudge once and set the ceiling', () => {
  withHome(() => {
    let fired = 0;
    for (let i = 0; i < SLOW_NUDGE_SAMPLES; i += 1) {
      if (recordRtf(1.7, 'T2').nudged) fired += 1;
    }
    assert.equal(fired, 1, 'the nudge must fire exactly once');
    // And it stays fired: the next hundred slow runs are already accounted for.
    for (let i = 0; i < SLOW_NUDGE_SAMPLES; i += 1) {
      assert.equal(recordRtf(1.7, 'T2').nudged, false);
    }
  });
});

test('the nudge persists across sessions, caps the tier and does not fire again', () => {
  withHome(() => {
    // 100 slow samples on a workstation: the next plan comes back one tier down.
    for (let i = 0; i < SLOW_NUDGE_SAMPLES; i += 1) recordRtf(1.8, 'T3');
    resetProbeMemo();

    const plan = asrPlan({}, workstation());
    assert.equal(plan.tier, 'T2', 'the nudge capped T3 at T2');
    assert.match(plan.reason, /slow-machine nudge/i);

    // More slow samples must not walk it down again.
    for (let i = 0; i < SLOW_NUDGE_SAMPLES; i += 1) {
      assert.equal(recordRtf(1.8, 'T2').nudged, false);
    }
    resetProbeMemo();
    assert.equal(asrPlan({}, workstation()).tier, 'T2');
  });
});

test('fast transcriptions never fire the nudge', () => {
  withHome(() => {
    for (let i = 0; i < SLOW_NUDGE_SAMPLES * 2; i += 1) {
      assert.equal(recordRtf(0.4, 'T2').nudged, false);
    }
    resetProbeMemo();
    assert.equal(asrPlan({}, workstation()).tier, 'T3');
  });
});
