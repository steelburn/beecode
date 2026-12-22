# Housekeeping — the app's own review pass

beeCode runs one session the user never starts: a **housekeeping** pass that reads the
telemetry the app already keeps, proposes policy changes that would have avoided the
workarounds it can see, and offers to archive the sessions nobody opened any more.

It is independent of chat and of the user's schedules: its own timer, its own state file,
its own panel. It never changes policy on its own — every recommendation waits for a click.

| Piece | State |
| --- | --- |
| digest of the audit trail, transcripts, log and policy | `src/service/housekeeping/collect.ts` |
| signals → suggestions, dedupe, dismissal memory, the policy patch | `src/service/housekeeping/rules.ts` |
| month-zip archiving, retention purge, restore | `src/service/housekeeping/archive.ts` |
| the timer, the gates, the optional model phrasing, the report store | `src/service/housekeeping/runner.ts` |
| RPC surface + wiring into the service | `src/service/service.ts` (`housekeeping.*` cases) |
| the panel | `src/renderer/housekeepingPanel.ts`, `src/renderer/styles/39-housekeeping.css` |
| the "Background" group in the rail | `src/renderer/sessionGroups.ts` |
| types, RPC names, config block | `src/shared/protocol.ts`, `src/shared/defaults.ts` |

## 1. What it looks at

`collect.ts` builds a **bounded digest** — the model never sees raw transcripts or the whole
audit log, and the pass costs nothing when there is nothing new. Sources:

| Source | What is taken from it |
| --- | --- |
| `audit.jsonl` | denials, failures, approvals, the tool that ran next |
| `<home>/sessions/*.json` | tool results that came back as `{ "error": … }` |
| `policy.json` | the allow-list as it stands, so a proposal can name an entry |
| `service.log` | warn/error lines, ids and numbers masked, counted |
| session summaries | title, times, `openedAt`, message count, bytes — no content |

The digest carries these signal kinds:

- **`workaround`** — a denied action followed, in the same session, within three tool calls
  and five minutes, by a *successful* call to a different tool that achieved the same thing
  (a `shell` denial answered with `file-read`, a blocked exe answered with a different one).
  This is the signal the whole feature exists for: the user paid for a missing permission
  with extra steps. `SUBSTITUTE_MAX_STEPS = 3`, `SUBSTITUTE_WINDOW_MS = 5 min`.
- **`policy-denied`** — a denial with no substitute: the task did not get done at all.
- **`failing-target`** — the same target failing repeatedly (missing exe, bad path, non-zero exit).
- **`always-approved`** — an entry that asks every single time it is used.
- **`stale-allow`** — an allow-list entry with no audit hit inside the window (default rules
  are excluded; only entries the user added are ever proposed for removal).
- **`log-noise`** — a repeated warning, masked so the same line from two runs folds together.

### Refusals are counted per family, never per audit line

The audit trail records the exact command line, so `curl -sL -o a.pdf https://…` and
`curl -I https://…` read as two unrelated refusals — and a recommendation built on one line is
a one-off allowance the user has to grant again tomorrow. `collect.ts` therefore groups
refusals into a **command family**: the program the line starts with (`commandRoot`, path and
`.exe` suffix stripped, so `"C:\…\curl.exe" -sL …` and `curl -I …` are one family).

Two consequences:

- **A single refusal is never a recommendation.** `WORKAROUND_MIN = 2` (a refusal plus the
  detour it caused) and `REFUSAL_MIN = 3` (a refusal with nothing to fall back on) apply to
  the family's **total** count across its `workaround` and `policy-denied` buckets, not to one
  audit line. One refusal is a correction: the agent tried, was told no and moved on.
- **The entry is a wildcard.** `allowedCommands` is matched with `startsWith`, so the change
  proposes the family's **prefix** (`curl `) instead of the line that was refused: one
  approval covers every variant. `HousekeepingSignal.prefix` carries it, `variants` says how
  many different commands the family covers, and the rationale spells it out — including a
  warning when the root is an interpreter (`node`, `powershell`, `python`, …), where a prefix
  grants arbitrary code rather than one command.

**Why the refusal happened decides whether an entry is proposed at all.** `refusalClass` reads
the reason the policy wrote into the audit line: `prefix` ("command does not start with an
allowed prefix") is repairable by an allow-list entry; `blocked` ("command contains blocked
pattern") is not — the guard is evaluated before the allow-list, so no entry can lift it. A
`blocked` family is still reported (twelve refusals of `curl` is worth knowing) but as prose
only, and the rationale says why.

## 2. What it proposes

Each signal becomes at most one suggestion (`HousekeepingSuggestion`), keyed by a stable
change id, deduped, ordered by weight and capped at 8 per report. The change itself is one
of a **closed set** (`HousekeepingChange`) — add an executable, add a browser site, promote
an app rule, remove an entry — and **the payload is built in code from the digest entry**.
The model may choose which signals deserve the user's attention and write the sentence and
the rationale; it cannot invent a path, a host or a rule. That is the property that keeps a
hallucination out of `policy.json`.

If the model is unavailable, or `useModel` is off, the report still renders: the rule engine
picks the top signals and the rationale stays factual ("shell was denied 6 times …").

Applying a suggestion goes through the normal `policy.set` path, so the change is written to
`policy.json` and shows up in the audit trail under `action: 'housekeeping'` like any other
policy write.

**Dismissal memory**: dismissals are counted per change id in `housekeeping.json`. One is a
nudge — the suggestion comes back on the next pass, flagged `reappeared`, and the row says so
("dismissed before — dismissing again stops it") with a **Dismiss again** button. Two on the
same change and it stays gone: the user has decided (`rules.ts`, `dismissal.count >= 2`). A
change that was applied is suppressed the same way, so an old report never re-proposes
something already in the policy.

**Buried, not dropped**: a twice-dismissed row leaves `report.suggestions` but is kept in
`report.buried` (built by `rules.ts`, and moved there by `Runner.dismiss()` when the count
reaches two), so the panel can offer **Undo dismissal**. `housekeeping.undismiss` clears the
count and puts the row back where the pass would have ranked it — actionable rows first,
newest first — with its `reappeared` flag removed. Nothing is re-derived; the report already
holds the row, and the next pass agrees because the dismissal is gone.

### The prompt the model sees

What leaves the machine is a bounded digest — never the audit file. Measured against a real
`audit.jsonl` (2000 lines scanned **locally**, 61 signals): the prompt is **5 733 characters
(≈1 600 tokens)** against a hard **6 000-character ceiling** that is enforced on the real
serialization after every signal is pushed, so the cap holds for whatever the data looks like.

- **Targets are clipped to 150 characters** with whitespace flattened, so one long
  `powershell …` command line can no longer crowd out ten short, useful signals.
- **Secrets are masked** before the prompt is built: `-ApiKey sk-live-…` becomes `sk-***`,
  `Authorization: Bearer …` becomes `Authorization: ***`. The full text stays in the local
  audit log, where the evidence expander reads it.
- **Backing signals go first.** Signals that carry a policy edit are placed ahead of
  context-only ones, so hitting the ceiling drops the least useful rows first.
- **The change payload is not sent** — only its `changeKind`. The exact policy edit is built
  in code from the local signal, so nothing the model writes can reach `policy.json`.

The model only decides which signals are worth surfacing and how to word them. Ranking the
resulting rows happens locally: **rows that carry an applyable policy edit sort first**, ahead
of prose-only advice, and prose rows describing the same `(kind, action, target)` are merged
into one row with a summed count. On the audit log above that replaces 8 rows of "outlook keeps
failing ×3, ×3, ×3" with the actionable allow-list rows — including the `workaround` and
`policy-denied` signals that a plain cap of 8 used to cut.

The pass logs its real work as `signal(s) scanned from N audit line(s) locally` — N is the
scan size, not the payload.

The call asks for up to 4000 output tokens: a thinking model writes its reasoning before the
JSON, and at 1200 the reply came back with `finish=length` and no text at all (measured:
4244 chars of reasoning, 0 chars of text) — the pass now names that in a warning instead of
silently falling back.

The model call resolves the configured `defaultModelId` preset first (falling back to the
first preset only when none is configured); an empty or unparseable reply logs a warning
instead of silently degrading to rule wording.

## 3. What it archives

`openedAt` is what separates "old" from "abandoned". It is stamped by `session.touch`, which
the renderer fires when a session is opened (`openSession` in `main.ts`) — the click itself
is the signal, so no timestamp is invented for a session nobody opened.

A session is a candidate when it is older than `archiveAfterDays` **and** was never opened
inside it, and it is *not*:

- pinned, or a schedule's target,
- holding an unfinished to-do,
- currently streaming a turn,
- already archived.

Archiving is a **month zip**: `<home>/sessions/archive/YYYY-MM.zip` holds the session files,
written and verified before the live file is removed, so a failed write cannot lose a
session. `restore` pulls one back out of the zip and puts it in the rail again. Files past
`deleteAfterDays` are dropped by the purge, which is the only irreversible step.

The default is **propose only**: the report lists the candidates, the panel shows them with
tick boxes and a confirm box. `autoArchive` is an opt-in switch.

## 4. When it runs

`HousekeepingRunner` (modelled on the scheduler's runner) wakes on its own timer
(`intervalHours`, default 24) and passes three gates before doing any work:

1. **due** — `nextRunAt` has passed and the service is not stopping,
2. **idle** — no turn is in flight (`runWhenIdle`): a pass never competes with the user,
3. **fingerprint** — the digest's signal counts and archive candidates are hashed. If the
   hash matches the last report, the pass stops there: an untouched day costs nothing, and
   the standing report is left alone rather than replaced by an empty one.

State lives in `<home>/housekeeping.json` and is `HousekeepingState`: `lastRunAt`,
`nextRunAt`, the `cursor` (last audit timestamp folded into a report), the last report —
which carries the fingerprint the gate compares — plus the per-change `dismissals` counters
and the `applied` change ids.

`stop()` is **awaited** by `service.shutdown()`, before the transcript flush: a pass writes
into the app home, and a write that lands after shutdown returns lands in a folder the
caller may already be removing.

## 5. The RPC surface

| Method | Args | Returns |
| --- | --- | --- |
| `housekeeping.get` | — | `HousekeepingState` (status, report, config) |
| `housekeeping.run` | `{ local? }` | `HousekeepingState` after a manual pass |
| `housekeeping.apply` | `{ id }` | `{ applied, report, reason? }` |
| `housekeeping.dismiss` | `{ id }` | `{ dismissed, report }` |
| `housekeeping.undismiss` | `{ id }` | `HousekeepingState` — the count cleared, the row back |
| `housekeeping.archive` | `{ ids? }` | archive counts + the report |
| `housekeeping.restore` | `{ sessionId }` | `{ restored }` |
| `session.touch` | `{ sessionId }` | `{ openedAt }` |

The seven the panel and the rail call (`get`, `run`, `apply`, `dismiss`, `undismiss`, `archive`,
`restore`) and `session.touch` are in `RENDERER_METHODS` (`src/shared/bridge.ts`) — the main
process rejects a method the renderer calls that is not listed there.

### Getting an archived session back

`housekeeping.get` also returns `archived: ArchivedSession[]` — one row per zip entry, read
straight out of the month-zips by `listArchived` (the zips are the only record, so there is no
side index to drift). It is **never persisted**: the state file stays small and cannot disagree
with the files. `ArchivedSession` carries only what a row needs — id, title, workspace, the
`YYYY-MM` zip it is in, message count, bytes.

Two places reach it:

| Where | What it does |
| --- | --- |
| Housekeeping tab → **Archived (n)** card | Lists what the zips hold with a **Restore** button per row | 
| Rail search box | Archived hits appear under **Archived (n)** while a query is typed; clicking one restores and opens it |

Both call the same `housekeeping.restore { sessionId }`, which pulls the transcript out of the
zip, writes it back into `<home>/sessions` and returns `{ restored: false }` when the archive no
longer holds it (a purge past `deleteAfterDays`). The renderer then re-reads `session.list` so
the session is back in the rail, not just in the archive card.

The rail search (`sessionSearch.ts`, pure and unit-tested) asks the same question of both
halves of the store: live sessions from `state.sessions`, archived ones from the last
`housekeeping.get`. Matching is a case-insensitive substring weighted by where it lands — title
prefix, then title, then workspace or id — ties broken by recency. An empty query leaves the
workspace rollup exactly as it was; the archive only appears once something is searched for.

## 6. The panel and the rail

The **Housekeeping** tab renders the stored report and nothing else: opening it never
triggers a pass and never calls a model. It shows last/next pass, the cadence, the two
switches, one row per recommendation with **Apply / Dismiss / evidence**, a **Dismissed twice**
card with **Undo dismissal** per buried row, and the archive card. "Evidence" expands to the
counted audit lines the suggestion came from, so accepting a proposal is never a leap of faith.

The panel's root is `div.hk-panel`, deliberately **not** `.panel-body`: the host
`#panel-body` already is the scroll container, and a second one inside it was rebuilt on
every render — which threw the reader back to the top after each tick, dismiss or apply. With
one container the offsets `clear()` holds across a rebuild are the ones the reader set.

The pass's own session has `origin: 'housekeeping'`. In the rail those sessions leave their
workspace and share one collapsed **Background** group at the bottom (`BACKGROUND_GROUP_KEY`
in `sessionGroups.ts`), so a background pass can never push a conversation down the list —
and the user can still open one and ask a follow-up.

## 7. The decisions it was built to

Six answers fixed the shape of this before any code was written. They are the reason the pieces
above look the way they do, so a later change that contradicts one should be a deliberate one.

| Decision | Chosen | What it forces |
|---|---|---|
| Does anything apply itself? | **No auto-apply, ever** — recommendations only | A pass can propose, never act. Applying a policy change is always a user click on one row, and it lands in the audit trail like any other policy edit. Archiving is the one opt-in exception (`retention.autoArchive`, off by default) |
| Local rules only, or the model? | **Both** | The digest and the suggestions are computed locally and stand on their own with no model and no network. Phrasing the sentences is the model's only job, and it is one call, bounded, with the change itself built in code from the digest — nothing the model says can become a policy entry that was not measured |
| How is "the user opened this" known? | **`openedAt` in the transcript** | Retention is driven by the last open, not by the last write. Opening a session stamps it (`session.touch`), and nothing background — a restore, a nudge to the rail — is allowed to stamp it |
| Where do the results show up? | **Its own panel** | Not a card in Activity: the report is the reason the pass exists and it carries actions (Apply, Dismiss, Undo, Restore, Archive) |
| How often? | **Daily, and the cadence is the user's** | `intervalHours` in the config, editable from the panel; two gates on top of it (nothing new since the last pass, a turn in flight) so a day of not working costs nothing |
| The pass's own session? | **Under "Background" in the rail** | Visible enough to open and ask a follow-up, out of the main list so it does not read as a conversation the user started |

## 8. Deliberately not done

- **No auto-apply of policy changes.** Ever. The pass proposes; the user applies.
- **No silent deletion of a session with content in it.** The purge only touches what
  archiving already moved into a zip.
- **No housekeeping run triggered by opening the panel**, by a session count, or by the
  audit log growing — the gates in §4 are the only entry points.
- **No restore-on-hover in the archive card.** The **Archived (n)** card and the rail search
  both restore through `housekeeping.restore`; a restored transcript is back in the rail, never
  copied into two places. Unzipping `<home>/sessions/archive/YYYY-MM.zip` by hand still works
  and gives the same result.
