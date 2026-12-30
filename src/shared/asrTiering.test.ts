import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALLOWED_QUANTS,
  ASR_TIERS,
  LANGUAGE_DETECT_SECONDS,
  LOAD_HEADROOM_GB,
  LOW_CONFIDENCE_STREAK,
  QUANT_FLOOR,
  SHORT_CLIP_SECONDS,
  SLOW_NUDGE_SAMPLES,
  SLOW_RTF_THRESHOLD,
  accuracyModelFor,
  allowedQuantsFor,
  applyCeiling,
  applyLoadGate,
  applyOverrides,
  decoderLanguage,
  describeProbe,
  evaluateSlowNudge,
  knownModels,
  median,
  nextTierDown,
  peakRamGB,
  resolveQuant,
  selectTier,
  shouldRedetectLanguage,
  whisperFile,
  type AsrHardware,
  type AsrQuant,
  type AsrSelection,
} from './asrTiering';

/** The machine every test starts from: a mid-range Windows box with no GPU. */
function hw(over: Partial<AsrHardware> = {}): AsrHardware {
  return {
    arch: 'x64',
    platform: 'win32',
    threads: 8,
    ramTotalGB: 16,
    ramFreeGB: 8,
    gpu: { kind: 'none', vramGB: 0 },
    ...over,
  };
}

function selection(over: Partial<AsrHardware> = {}): AsrSelection {
  return selectTier(hw(over));
}

// ---------------------------------------------------------------------------------------------
// Tier boundaries — the four rows of the table, one test each, first match wins.
// ---------------------------------------------------------------------------------------------

test('T3: a CUDA device with 6 GB of VRAM or more gets large-v3-turbo f16', () => {
  const picked = selection({
    threads: 16,
    ramTotalGB: 32,
    gpu: { kind: 'cuda', vramGB: 8 },
  });
  assert.equal(picked.tier, 'T3');
  assert.equal(picked.model, 'large-v3-turbo');
  assert.equal(picked.quant, 'f16');
  assert.ok(picked.peakRamGB >= 2.5 && picked.peakRamGB <= 3.5, String(picked.peakRamGB));
});

test('T3: macOS arm64 is T3 on its own, with no VRAM reported', () => {
  const picked = selection({
    platform: 'darwin',
    arch: 'arm64',
    threads: 10,
    ramTotalGB: 16,
    gpu: { kind: 'apple-silicon', vramGB: 0 },
  });
  assert.equal(picked.tier, 'T3');
  assert.equal(picked.quant, 'f16');
});

test('T3 is not reached by a CUDA card under 6 GB of VRAM', () => {
  const picked = selection({
    threads: 16,
    ramTotalGB: 32,
    gpu: { kind: 'cuda', vramGB: 4 },
  });
  assert.equal(picked.tier, 'T2');
});

test('T2: 16 GB of RAM and 6 threads gets large-v3-turbo q5_0', () => {
  const picked = selection({ threads: 6, ramTotalGB: 16, ramFreeGB: 8 });
  assert.equal(picked.tier, 'T2');
  assert.equal(picked.model, 'large-v3-turbo');
  assert.equal(picked.quant, 'q5_0');
  assert.ok(picked.peakRamGB <= 1.2, String(picked.peakRamGB));
});

test('T2 needs the threads as well as the RAM: 16 GB on 4 threads is T1', () => {
  assert.equal(selection({ threads: 4, ramTotalGB: 16 }).tier, 'T1');
});

test('T2 needs the RAM as well as the threads: 8 GB on 16 threads is T1', () => {
  assert.equal(selection({ threads: 16, ramTotalGB: 8 }).tier, 'T1');
});

test('T1: 8 GB of RAM gets small q8_0', () => {
  const picked = selection({ threads: 4, ramTotalGB: 8 });
  assert.equal(picked.tier, 'T1');
  assert.equal(picked.model, 'small');
  assert.equal(picked.quant, 'q8_0');
});

test('T0: anything below 8 GB gets base q5_0', () => {
  const picked = selection({ threads: 2, ramTotalGB: 4 });
  assert.equal(picked.tier, 'T0');
  assert.equal(picked.model, 'base');
  assert.equal(picked.quant, 'q5_0');
});

test('the table is a table: four rows, each with its own test, T0 last and unconditional', () => {
  assert.deepEqual(
    ASR_TIERS.map((spec) => spec.tier),
    ['T3', 'T2', 'T1', 'T0'],
  );
  for (const spec of ASR_TIERS) {
    assert.equal(typeof spec.test, 'function', spec.tier);
  }
  const floor = ASR_TIERS[ASR_TIERS.length - 1];
  assert.equal(floor.tier, 'T0');
  assert.equal(floor.test(hw({ threads: 1, ramTotalGB: 1, ramFreeGB: 0 })), true);
});

// ---------------------------------------------------------------------------------------------
// The acceptance case: 31 GB machine, 12 GB free.
// ---------------------------------------------------------------------------------------------

test('a 31 GB box with 12 GB free is T2 with large-v3-turbo q5_0, and the reason names RAM and threads', () => {
  const picked = selection({ threads: 12, ramTotalGB: 31, ramFreeGB: 12 });
  assert.equal(picked.tier, 'T2');
  assert.equal(picked.model, 'large-v3-turbo');
  assert.equal(picked.quant, 'q5_0');
  assert.ok(picked.peakRamGB <= 1.2, `peak RAM ${picked.peakRamGB}`);
  assert.match(picked.reason, /31 GB RAM/);
  assert.match(picked.reason, /12 threads/);
  assert.match(picked.reason, /T2/);
});

// ---------------------------------------------------------------------------------------------
// Load gate
// ---------------------------------------------------------------------------------------------

test('the load gate drops a tier when free memory is short of peak plus headroom', () => {
  const t3 = selection({ threads: 16, ramTotalGB: 32, gpu: { kind: 'cuda', vramGB: 8 } });
  assert.equal(t3.tier, 'T3');
  // 2.5 GB peak + 0.8 GB headroom = 3.3 GB; 2 GB free cannot hold it.
  const gated = applyLoadGate(t3, 2.0);
  assert.equal(gated.dropped, true);
  assert.equal(gated.selection.tier, 'T2');
  assert.match(gated.reason ?? '', /dropped from T3/);
});

test('the load gate leaves the selection alone when the headroom is there', () => {
  const t3 = selection({ threads: 16, ramTotalGB: 32, gpu: { kind: 'cuda', vramGB: 8 } });
  const gated = applyLoadGate(t3, 12);
  assert.equal(gated.dropped, false);
  assert.equal(gated.selection.tier, 'T3');
  assert.equal(gated.selection.model, 'large-v3-turbo');
  assert.equal(gated.reason, undefined);
});

test('the load gate boundary is peak + 0.8 GB exactly: at it passes, under it drops', () => {
  const t2 = selection({ threads: 8, ramTotalGB: 16 });
  const needed = t2.peakRamGB + LOAD_HEADROOM_GB;
  assert.equal(applyLoadGate(t2, needed).dropped, false);
  assert.equal(applyLoadGate(t2, Math.floor((needed - 0.01) * 100) / 100).dropped, true);
});

test('the load gate walks down more than one tier when memory is very short', () => {
  const t3 = selection({ threads: 16, ramTotalGB: 32, gpu: { kind: 'cuda', vramGB: 8 } });
  const gated = applyLoadGate(t3, 0.9);
  assert.equal(gated.dropped, true);
  assert.notEqual(gated.selection.tier, 'T3');
  assert.ok(gated.selection.peakRamGB + LOAD_HEADROOM_GB > 0.9 || gated.selection.tier === 'T0');
});

test('the load gate never refuses to transcribe: zero free memory lands on T0', () => {
  const t2 = selection({ threads: 8, ramTotalGB: 16 });
  const gated = applyLoadGate(t2, 0);
  assert.equal(gated.selection.tier, 'T0');
  assert.equal(gated.selection.model, 'base');
  assert.equal(gated.dropped, true);
});

// ---------------------------------------------------------------------------------------------
// Quantization floor — no code path may select q4 or smaller.
// ---------------------------------------------------------------------------------------------

test('every tier in the table sits at or above the quant floor', () => {
  for (const spec of ASR_TIERS) {
    assert.ok(ALLOWED_QUANTS.includes(spec.quant), `${spec.tier} uses ${spec.quant}`);
    assert.notEqual(spec.quant, 'q4_0' as unknown as AsrQuant, spec.tier);
  }
  assert.equal(QUANT_FLOOR, 'q5_0');
  assert.deepEqual([...ALLOWED_QUANTS], ['q5_0', 'q8_0', 'f16']);
});

test('a q4 quant from a hand-edited settings file is ignored, not passed through', () => {
  for (const bad of ['q4_0', 'q4_1', 'q3_K_S', 'q2_K', 'int4', 'IQ4_XS']) {
    const picked = applyOverrides(selection(), { quant: bad as unknown as AsrQuant });
    assert.ok(ALLOWED_QUANTS.includes(picked.quant), `${bad} -> ${picked.quant}`);
    assert.equal(picked.quant, resolveQuant(picked.model, QUANT_FLOOR));
  }
});

test('resolveQuant never returns anything below the floor', () => {
  for (const model of knownModels()) {
    for (const quant of ['q4_0', 'q2_K', 'int4', ''] as unknown as AsrQuant[]) {
      assert.ok(ALLOWED_QUANTS.includes(resolveQuant(model, quant)), `${model} ${String(quant)}`);
    }
  }
});

test('q8_0 is exposed from T1 up and not on T0', () => {
  assert.ok(allowedQuantsFor('T1').includes('q8_0'));
  assert.ok(allowedQuantsFor('T2').includes('q8_0'));
  assert.ok(allowedQuantsFor('T3').includes('q8_0'));
  assert.equal(allowedQuantsFor('T0').includes('q8_0'), false);
  for (const tier of ['T0', 'T1', 'T2', 'T3'] as const) {
    for (const quant of allowedQuantsFor(tier)) {
      assert.ok(ALLOWED_QUANTS.includes(quant), `${tier} offers ${quant}`);
    }
  }
});

test('an override that asks for q8_0 on T0 falls back to the floor', () => {
  const t0 = selection({ threads: 2, ramTotalGB: 4 });
  assert.equal(applyOverrides(t0, { quant: 'q8_0' }).quant, QUANT_FLOOR);
});

// ---------------------------------------------------------------------------------------------
// Accuracy toggle
// ---------------------------------------------------------------------------------------------

test('large-v3-turbo is the default: the accuracy toggle is not applied on its own', () => {
  assert.equal(selection({ threads: 16, ramTotalGB: 32 }).model, 'large-v3-turbo');
  assert.equal(
    applyOverrides(selection({ threads: 16, ramTotalGB: 32 }), { accuracy: false }).model,
    'large-v3-turbo',
  );
});

test('the accuracy toggle swaps in large-v3 on T2 and T3 only', () => {
  const t2 = selection({ threads: 16, ramTotalGB: 32 });
  const accurate = applyOverrides(t2, { accuracy: true });
  assert.equal(accurate.model, 'large-v3');
  assert.ok(accurate.peakRamGB > t2.peakRamGB, 'large-v3 costs more memory than the turbo');

  const t3 = selection({ threads: 16, ramTotalGB: 32, gpu: { kind: 'cuda', vramGB: 8 } });
  assert.equal(applyOverrides(t3, { accuracy: true }).model, 'large-v3');

  const t1 = selection({ threads: 4, ramTotalGB: 8 });
  assert.equal(accuracyModelFor('T1'), undefined);
  assert.equal(applyOverrides(t1, { accuracy: true }).model, 'small');
  assert.equal(accuracyModelFor('T0'), undefined);
});

test('the accuracy toggle stays above the quant floor on a T2 machine', () => {
  const picked = applyOverrides(selection({ threads: 8, ramTotalGB: 16 }), { accuracy: true });
  assert.ok(ALLOWED_QUANTS.includes(picked.quant), picked.quant);
});

// ---------------------------------------------------------------------------------------------
// Weight file names
// ---------------------------------------------------------------------------------------------

test('whisperFile names the file the way whisper.cpp publishes it', () => {
  assert.equal(whisperFile('large-v3-turbo', 'q5_0'), 'ggml-large-v3-turbo-q5_0.bin');
  assert.equal(whisperFile('large-v3-turbo', 'f16'), 'ggml-large-v3-turbo.bin');
  assert.equal(whisperFile('small', 'q8_0'), 'ggml-small-q8_0.bin');
});

test('knownModels covers every model the table can pick', () => {
  const models = knownModels();
  for (const spec of ASR_TIERS) {
    assert.ok(models.includes(spec.model), spec.model);
    if (spec.accuracyModel) assert.ok(models.includes(spec.accuracyModel), spec.accuracyModel);
  }
  assert.equal(peakRamGB('large-v3-turbo', 'f16'), 2.5);
});

// ---------------------------------------------------------------------------------------------
// Settings row description
// ---------------------------------------------------------------------------------------------

test('describeProbe renders the detected hardware and the pick in one line', () => {
  const line = describeProbe(hw({ threads: 6, ramTotalGB: 16 }), selection({ threads: 6, ramTotalGB: 16 }));
  assert.match(line, /^Detected: 16 GB RAM, 6 cores, no GPU → recommended large-v3-turbo q5_0/);
  assert.match(line, /~1 GB/);
});

test('describeProbe names the GPU when there is one', () => {
  const hardware = hw({ threads: 16, ramTotalGB: 32, gpu: { kind: 'cuda', vramGB: 12 } });
  assert.match(describeProbe(hardware, selectTier(hardware)), /CUDA 12 GB/);
});

// ---------------------------------------------------------------------------------------------
// Language handling
// ---------------------------------------------------------------------------------------------

test('a pinned language is never overridden by detection, whatever the clip length or streak', () => {
  for (const clipSeconds of [4, 20, 600]) {
    for (const lowConfidenceStreak of [0, 1, 2, 5]) {
      assert.equal(
        shouldRedetectLanguage({ pinned: 'ms', cached: 'id', lowConfidenceStreak, clipSeconds }),
        false,
        `pinned, ${clipSeconds}s, streak ${lowConfidenceStreak}`,
      );
    }
  }
});

test('a 4 second clip does not trigger re-detection when a language is cached', () => {
  assert.equal(
    shouldRedetectLanguage({ cached: 'ms', lowConfidenceStreak: LOW_CONFIDENCE_STREAK, clipSeconds: 4 }),
    false,
  );
  assert.ok(SHORT_CLIP_SECONDS >= 5, `short clip floor is ${SHORT_CLIP_SECONDS}`);
  assert.ok(LANGUAGE_DETECT_SECONDS >= 15, `detect window is ${LANGUAGE_DETECT_SECONDS}`);
});

test('re-detection needs more than 15 seconds of audio and two low-confidence runs in a row', () => {
  assert.equal(shouldRedetectLanguage({ cached: 'ms', lowConfidenceStreak: 1, clipSeconds: 30 }), false);
  assert.equal(shouldRedetectLanguage({ cached: 'ms', lowConfidenceStreak: 2, clipSeconds: 10 }), false);
  assert.equal(shouldRedetectLanguage({ cached: 'ms', lowConfidenceStreak: 2, clipSeconds: 30 }), true);
});

test('with nothing cached, detection is allowed once the window is long enough', () => {
  assert.equal(shouldRedetectLanguage({ lowConfidenceStreak: 0, clipSeconds: 4 }), false);
  assert.equal(shouldRedetectLanguage({ lowConfidenceStreak: 0, clipSeconds: 16 }), true);
});

test('decoderLanguage always passes the language when one is known, pinned first', () => {
  assert.equal(decoderLanguage({ pinned: 'ms', cached: 'id' }), 'ms');
  assert.equal(decoderLanguage({ cached: 'tr' }), 'tr');
  assert.equal(decoderLanguage({ pinned: '  ', cached: 'ar' }), 'ar');
  assert.equal(decoderLanguage({}), undefined);
});

// ---------------------------------------------------------------------------------------------
// Slow-machine nudge
// ---------------------------------------------------------------------------------------------

test('median averages the middle pair on an even count and ignores noise', () => {
  assert.equal(median([1.4, 0.5, 0.9]), 0.9);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(median([0.4]), 0.4);
  assert.equal(median([0.5, Number.NaN, 1.5]), 1);
});

test('the nudge waits for a hundred samples, then fires on a median above 1.0', () => {
  assert.equal(SLOW_NUDGE_SAMPLES, 100);
  assert.equal(SLOW_RTF_THRESHOLD, 1.0);
  const slow = Array.from({ length: SLOW_NUDGE_SAMPLES }, () => 1.6);
  assert.equal(evaluateSlowNudge(slow, false).nudge, true);
  assert.ok(evaluateSlowNudge(slow, false).medianRtf > 1.0);

  const fast = Array.from({ length: SLOW_NUDGE_SAMPLES }, () => 0.6);
  assert.equal(evaluateSlowNudge(fast, false).nudge, false);

  const notYet = Array.from({ length: SLOW_NUDGE_SAMPLES - 1 }, () => 1.6);
  assert.equal(evaluateSlowNudge(notYet, false).nudge, false);
});

test('the nudge fires once per install', () => {
  const slow = Array.from({ length: SLOW_NUDGE_SAMPLES }, () => 2.5);
  assert.equal(evaluateSlowNudge(slow, true).nudge, false);
});

test('the ceiling the nudge sets is one tier down and never below T0', () => {
  assert.equal(nextTierDown('T3'), 'T2');
  assert.equal(nextTierDown('T2'), 'T1');
  assert.equal(nextTierDown('T1'), 'T0');
  assert.equal(nextTierDown('T0'), 'T0');

  const t3 = selection({ threads: 16, ramTotalGB: 32, gpu: { kind: 'cuda', vramGB: 8 } });
  const capped = applyCeiling(t3, 'T2');
  assert.equal(capped.tier, 'T2');
  assert.match(capped.reason, /capped at T2/);
  assert.equal(applyCeiling(t3, undefined).tier, 'T3');
  // A ceiling above the selection changes nothing.
  assert.equal(applyCeiling(t3, 'T3').tier, 'T3');
});
