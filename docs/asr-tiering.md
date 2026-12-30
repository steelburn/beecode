# Resource-aware multilingual ASR tiering

Local speech-to-text runs on **whisper.cpp** (`npm run media:fetch`, `src/service/media/local.ts`),
and it stays on whisper.cpp: no Python sidecar, no CTranslate2, no PyTorch, no faster-whisper.
Whisper is the only open model family with usable quality across ~99 languages — Parakeet
covers about 25 European languages, Moonshine and Distil-Whisper are English only, so neither
would satisfy the multilingual requirement.

What changes is not the engine but **which weight file a machine loads**. An 8 GB laptop and a
32 GB workstation running the same 3 GB model is how a page file starts thrashing, so the model
becomes a function of the detected hardware, with a user override on top.

| Concern | Code |
| --- | --- |
| Tier table, quant floor, load gate, language rules, slow-machine nudge (pure) | `src/shared/asrTiering.ts` |
| Hardware probe, disk cache, plan, RTF counters | `src/service/media/asrProbe.ts` |
| Rolling audio buffer and the detection run's state | `src/service/media/asrLanguage.ts` |
| GPU read (`app.getGPUInfo`) out of the main process | `src/main/gpuInfo.ts` |
| Settings row | `src/renderer/asrModelPanel.ts` |
| Weight files, pinned sizes and digests | `src/shared/mediaToolchain.ts` |

## 1. Capability probe

`capabilityProbe()` returns one object, cached to disk (`<home>/asr-probe.json`) because the
values do not change between sessions:

```ts
{ tier, arch, threads, ramTotalGB, ramFreeGB, gpu: { kind, vramGB },
  selectedModel, selectedQuant, reason }
```

- RAM and threads come from `os.totalmem()` and `os.cpus().length`.
- The GPU comes from `app.getGPUInfo('complete')` in the main process, which is the only place
  Electron exists: `d.auxAttributes.videoMemory` is treated as VRAM, and on macOS arm64 the
  kind is reported as `apple-silicon` instead of trying to read video memory at all. The main
  process writes `<home>/gpu.json` and the service reads it.
- The cache is only reused while it still describes this machine (`ramTotalGB` and `threads`
  match), and `ramFreeGB` is always re-read — it is the one number that must not be stale.

Tier rules, first match wins:

| Tier | Condition | Model | Quant | Peak RAM |
| --- | --- | --- | --- | --- |
| T3 | CUDA device with 6 GB+ VRAM, or macOS arm64 | large-v3-turbo (large-v3 for the accuracy toggle) | f16 | 2.5 – 3.5 GB |
| T2 | 16 GB+ RAM and 6+ threads | large-v3-turbo | q5_0 | ~1 GB |
| T1 | 8 GB+ RAM | small | q8_0 | ~0.7 GB |
| T0 | anything below | base | q5_0 | ~0.4 GB |

The table is one data structure (`ASR_TIERS`), not nested conditionals: each row carries its
own `test(hardware)`, so a future model swap is a one-line edit. The last row is unconditional,
so `selectTier()` cannot come back empty.

`reason` is the row's prose rule plus what was read, e.g. `T2 (16 GB+ RAM and 6+ threads): 31 GB
RAM, 12 threads, no GPU`.

## 2. Load gate

`os.freemem()` is read **at model load**, not at probe time. If free memory is less than the
model's peak requirement plus `LOAD_HEADROOM_GB` (0.8 GB), the selection drops one tier at a
time until it fits, and the reason records it:

```
T2 (16 GB+ RAM and 6+ threads): dropped from T3 — 2 GB free is under the 2.5 GB that
large-v3-turbo f16 needs (2.5 GB + 0.8 GB headroom)
```

A T3 machine with 40 Chrome tabs therefore degrades to T2 instead of thrashing the page file;
on a 31 GB box with 12 GB free this gate is the difference between working and paging. A machine
with nothing free at all walks down to T0 and still tries: the smallest model is the last thing
worth trying before refusing to transcribe. `GatedSelection.dropped` reaches the Settings row and
the `media.asr` report, so a drop is never silent.

## 3. Quantization floor

q4 and int4 cost little on English and roughly double the WER on Malay, Turkish, Arabic and
Tamil. They are not merely un-defaulted — they are **not selectable**:

- `ALLOWED_QUANTS = ['q5_0', 'q8_0', 'f16']` is a whitelist, so a new quant name cannot slip in
  by being unknown; `QUANT_FLOOR = 'q5_0'`.
- The floor is enforced in `applyOverrides()` (a stale or hand-edited settings file) and again
  in `resolveQuant()` at the point of use.
- `q8_0` is offered from T1 up (`allowedQuantsFor()`), when the user has the memory for it.

**Deviation worth knowing about:** `ggerganov/whisper.cpp` publishes no `ggml-base-q5_0`, no
`ggml-small-q5_0` and no `ggml-large-v3-q8_0`. The table keeps the specified quant, and
`resolveQuant()` maps to the file that actually exists — `q5_0` on `base`/`small` resolves to the
published `q5_1` (same 5-bit width, better scales, still above the floor), and `q8_0` on
`large-v3` resolves down to `q5_0`. Nothing below the floor is reachable through that mapping.

## 4. Language handling

Auto-detection on clips under about 5 seconds is unreliable: it confuses Malay with Indonesian,
Turkish with Azerbaijani, and sometimes labels Malay as Danish. Three fixes, all in
`asrTiering.ts` and applied by `LanguageTracker`:

1. **Detection on at least 15 seconds** of concatenated audio (`LANGUAGE_DETECT_SECONDS`). A
   chunked transcription keeps a rolling 30-second buffer of the audio it just transcribed, so
   the detector is never fed one 4-second chunk. A clip shorter than `SHORT_CLIP_SECONDS` (5)
   never triggers a re-detection at all.
2. **Cache the detected language per user** (`media.asr.detectedLanguage`), and re-detect only
   after `LOW_CONFIDENCE_STREAK` (2) low-confidence transcripts in a row. Confidence is the mean
   probability of the emitted tokens out of whisper's JSON output; when the build reports no
   probabilities the transcript is taken at face value rather than re-detecting in a loop. The
   service persists a new detection itself (`cacheDetectedLanguage`) — the renderer never has to
   round-trip the whole config for it.
3. **Pin a language** (`media.asr.language`). A pinned language is never overridden by anything,
   and the decoder is always given `-l`. That includes `-l auto` when nothing is known: leaving
   the flag out lets whisper fall back to its own default of English, which turns every Malay or
   Turkish clip into gibberish. This one change improves accuracy more than any model swap in the
   table.

Detection runs *after* the transcript it was triggered by, never before: it is the next clip that
benefits, and a returned transcript is not re-decoded behind the user's back. A failed detection
is swallowed — it never fails a transcription.

## 5. Accuracy toggle

`large-v3-turbo` is the default because of its decode speed, but it degrades on some non-English
pairs — notably Thai, Arabic and Turkish — where it occasionally translates inside the transcript
instead of transcribing. `media.asr.whisperAccuracy` swaps in `large-v3` for T2 and T3 only, and
the Settings row labels it with its extra memory cost (1.9 GB at q5_0 against 1.0 GB). It is never
the default.

## 6. Settings row

One row in Settings → Media (`src/renderer/asrModelPanel.ts`, RPC `media.asr`) that shows what was
detected and what got picked:

```
Detected: 16 GB RAM, 6 cores, no GPU → recommended large-v3-turbo q5_0 (~1 GB)
[ model dropdown ]
```

The recommendation is a default, not a lock: users who know their machine pick `large-v3`, and
someone speaking Malay pins Malay. The load gate's drop and the slow-machine nudge are appended
to the row as notes — a degradation the user cannot see is a bug.

## 7. Slow-machine nudge

After `SLOW_NUDGE_SAMPLES` (100) transcriptions, if the median real-time factor exceeds
`SLOW_RTF_THRESHOLD` (1.0), the tier ceiling drops one step and the row says so once. It is
recorded in `<home>/asr-state.json` (`slowNudge`, `ceiling`), so it fires **at most once per
install** and every later load picks a model this machine was measured to keep up with. The RTF
of each transcription is decode seconds over audio seconds, measured from the same `whisper-cli`
run that produced the text.

## Tests

`src/shared/asrTiering.test.ts` covers the four tier boundaries, the 31 GB / 12 GB acceptance
case, the load-gate boundary at peak + 0.8 GB, the quant floor from every angle, the accuracy
toggle, the language rules and the nudge. `src/service/media/asrProbe.test.ts` covers the probe
cache, the plan, the persisted ceiling and the RTF counters against a throwaway `BEECODE_HOME`;
`src/service/media/asrLanguage.test.ts` covers the JSON reading, the rolling buffer and the
re-detection rules. **No test downloads a model** — the probe takes an injectable `ProbeSource`.

## Open items

- Only the required weight file (the `base` floor) is fetched by an install. The manifest
  declares the multilingual weights with pinned sizes and digests, but nothing yet fetches the
  file a tier picks on demand: an undownloaded tier model falls back to a weight file that is
  installed. This is the next thing to build here.
- `q8_0` is offered by `allowedQuantsFor()` from T1 up, but the Settings row does not surface a
  quant picker yet — only the model dropdown and the accuracy toggle.
