# Startup performance: the budget a launch is held to

A launch must be **usable about two seconds after the window paints**, and everything the
user cannot see yet has to be paid for while they are still reading the greeting and typing
their first prompt. This document is the requirement, not a description of one afternoon's
profiling: it names what "usable" means, the numbers a change may not move, which work is
allowed to sit in front of the first usable frame, and how each deferred item announces
itself when it lands.

The numbers below were taken on the development machine against a real profile of
**114 sessions / 85 MB of transcripts** — the shape of history that made the old launch slow.
Before this work the service answered the ready gate at 6.6–8.9 s and the window was usable
at ~11.5 s. That is the regression this budget exists to prevent.

## What "usable" means

A launch is usable when all four hold at once:

1. the window has painted content — no blank pane;
2. the session rail shows its rows;
3. the composer is enabled and its placeholder reads like an invitation, not like a status;
4. a session is open, so pressing Enter sends the prompt the user just typed.

Explicitly **not** part of usable: tool lists, MCP servers, skills, plugins, the audit
trail, the snapshot gallery, the CLI-agent catalogue, and the transcript bodies of sessions
the user has not opened. All of those are panel furniture or history, and the window must
not wait for any of them.

## The budget

| milestone | budget | measured |
| --- | --- | --- |
| window paints content (session rail) | ≤ 1.0 s | ~0.6 s |
| boot card names the step in flight | ≤ 1.5 s | 1.3–1.4 s |
| service ready gate (`service started` in `service.log`) | ≤ 2.0 s | 1.56 s |
| session rail rows painted | ≤ 2.5 s | 2.0–2.6 s |
| **composer usable, transcript painted** | **≤ 3.0 s** | **2.2–2.8 s** |
| panel furniture finished (`loadPanels`) | ≤ 5.0 s | 3.1 s |
| MCP servers connected | no budget — behind the gate | ~6.9 s |
| CLI-agent catalogue probed | no budget — deferred | 6 s warm-up |

Two rules follow from the table:

* **Moving the usable line past 3 s is a regression**, whatever the cause.
* **Putting a deferred item back in front of the ready gate is a regression**, even if the
  item itself got faster. Re-measure both sides before trading one for the other.

## What may be awaited before the window is usable

Only what the user's first action literally needs:

```
env.llm + config.json      policy.json        supervisor health (service.health)
workspace list             session list (from the metadata index, not the transcripts)
```

Four rules keep it that way; a change that breaks one of them is what turned a 2 s launch
into an 11 s one:

1. **Nothing the user cannot see yet may be awaited before the ready gate.** MCP connect,
   session restore and the skill scan all answer questions asked later; they were one line
   each in `BeeCodeService.init()` and cost ~8 s together.
2. **No blocking I/O and no process spawn on a request path.** The CLI-agent catalogue was
   probed with `spawnSync` — nine serial `where` / `--version` spawns, 9.4 s on this machine
   (`hermes --version` alone burns the full 4 s probe timeout). Every request in the same
   boot fan-out queued behind it. `spawnSync` in a request handler is a defect.
3. **Expensive answers come from a cache or an index, and heal.** The CLI catalogue answers
   `checking PATH…` from cache and probes in the background; the session list answers from
   `_index.json` and re-parses only a file whose size or mtime moved.
4. **The renderer paints what it has.** The bulk load is split: the cheap half paints the
   rail and opens the newest session, the furniture loads behind that frame, and the
   composer is repainted the moment `state.ready` flips — a placeholder still reading
   "Loading your sessions…" on a usable window is a bug, not a cosmetic detail.

## What is deferred, and how the UI learns it landed

Each deferred item reports itself; nothing is polled and nothing is silently stale.

| work | deferred to | the UI learns via |
| --- | --- | --- |
| session restore (newest N, from the index) | behind the ready gate | the first `session.list` answer |
| MCP server connect | behind the gate, after the tool registry is rebuilt | `mcp.changed` event |
| skill scan | timer, `SKILL_WARM_DELAY_MS` = 2.5 s after boot | the next prompt, or a panel refresh |
| CLI-agent catalogue probe | cache-only on request; timer `PROBE_DELAY_MS` = 8 s; warm-up `AGENT_WARM_DELAY_MS` = 6 s after boot | `agents.changed` event |
| panel furniture | renderer `loadPanels()` after the first usable frame | the render that follows each RPC |
| transcript bodies | the first touch of a session (`session.open`) | `session.opened` |

Every one of those timers is `unref()`'d: a deferred warm-up must never be the reason the
process stays alive. And the deferred work must not make an explicit ask slower — pressing
*Detect* in Settings still awaits the probe and reports the CLI version immediately.

## The session metadata index

The rail needs one line per session (id, title, updated, counts), not 85 MB of conversation
bodies. `src/service/session/persistence.ts` keeps a sidecar `_index.json` beside the
transcripts:

* one `{ mtimeMs, size, summary }` entry per session, written debounced (~1 s) and flushed on
  shutdown;
* `summaries(workspace?)` stats each transcript and returns the cached summary when size and
  mtime are unchanged — only a moved file is parsed again;
* an entry the index lacks, a corrupt or missing index, or a file that stopped parsing falls
  back to a real read and rewrites the entry, so the index **heals** instead of going stale;
* `INDEX_VERSION` guards the shape: an older index is rebuilt, never trusted;
* `list()` (full transcripts, used by pruning) skips `_index.json`, and `list()` is
  single-flight so a startup restore and the renderer's first `session.list` share one pass;
* `SessionManager.restore(limit)` loads only the newest `limit` summaries — the rest of the
  history is loaded when a session is opened.

Measured on the 85 MB profile: cold `session.list` 3.3 s (index being built), warm 1.5 s,
index file 35 KB.

## The boot card contract

The window paints before the service answers, so the first thing on screen is a boot card
and a disabled composer that both read one phase.

`src/renderer/bootPhase.ts` derives the phase from `(supervisor, timedOut, ready)`:

* `opening` → `failed` → `restarting` → `starting`, and no card once the window is usable;
* a service that answered outranks a stale timeout verdict;
* **a timeout verdict must not outlive the watch that produced it.** `timeoutSurvives()` drops
  it as soon as the supervisor reports `starting`, `restarting` or `ready`, so a service that
  came back on its own is never reported as failed.

`bootPlaceholder(phase)` gives the composer the same sentence the card shows, so the composer
never reads like a status line. The ⟳ retry clears the verdict on the click and paints
synchronously; `pollService` carries a generation so a superseded poll chain cannot stamp a
failure over the chain the user just started.

## How to measure

**Service side — `~/.beecode/logs/service.log`**, timestamps relative to process start:

```
env.llm loaded            ← service process is up
service started           ← the ready gate answered (budget 2.0 s)
sessions restored         ← behind the gate, must NOT be in front of it
sessions scanned / skills scanned
mcp server connected …    ← behind the gate, no budget
```

**Window side — a CDP probe.** Launch Electron with a remote-debugging port and read, from
the renderer, `performance.now()` at the moment each of these first becomes true: a boot-card
node exists, the rail has rows, the composer's send button is enabled, the transcript has
content. That is how the numbers in the budget table were taken (window content 0.6 s, boot
card 1.3 s, rail 2.0 s, usable 2.2 s, furniture 3.1 s). Keep the probe out of the repository;
it is a measuring stick, not a test.

Two practical notes for anyone repeating it: the agent shell exports
`ELECTRON_RUN_AS_NODE=1`, which must be stripped from the child env or the app dies on
`registerSchemesAsPrivileged`; and `npm`/`npx` are not spawnable directly here — use
`cmd /c npm …`.

**The guard — `npm run smoke`** drives a real launch and fails on a broken window. It does not
enforce the *timing*; the budget is enforced by measuring before and after a change that
touches the boot path, and by the unit tests below.

## Invariants that are tested

| invariant | test |
| --- | --- |
| a cold catalogue answers in <200 ms without spawning, and a slow CLI does not block a 30 ms timer | `src/service/subagents/probe.test.ts` |
| the index is reused (a stale title comes back without parsing), an external add/remove is picked up, a corrupt index is ignored and rewritten | `src/service/session/persistence.test.ts` |
| MCP servers connect behind the ready gate and announce themselves | `src/service/service.test.ts` |
| the timeout verdict decays on `restarting` / `ready`; the placeholder differs per phase | `src/renderer/bootPhase.test.ts` |
