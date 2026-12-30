# Changelog

All notable changes to beeCode will be documented in this file.

`## [Unreleased]` at the top holds work on `main` that has no release yet. Each release
below it opens with `## [x.y.z] - YYYY-MM-DD`, newest first, and groups its entries under
**Added**, **Changed** and **Fixed**, in that order; a subsection with nothing in it is left
out. An entry is a bullet that opens with a bold sentence naming what changed and then
explains why it changed, wrapped at 100 columns, so a release can be read without the code.

## [Unreleased]

### Added

- **One switch grants every workspace write without a card.** `filesystem.autoRunWorkspace`
  (off by default) is the blanket form of `filesystem.autoRun`: while it is on, any write the
  file policy already allows — a source file, a test, a configuration file — runs without an
  approval card instead of being refused as an autonomous refusal, so a hands-off run does not
  have to be handed a glob per folder. It removes the card, not the boundary: `workspaceOnly`
  confinement, `writable: false` and the read-only knowledge folders still refuse, and every
  write stays in the audit trail. Settings → Permissions → Files and folders renders it as
  *Write anywhere in the workspace without asking* with a warning beside it while it is on,
  and the permissions page of first-run setup offers the same switch, so a grant can be made
  while the app is being set up.
- **The interpreter rule has a switch beside its two trusted lists.** `shell.autoRunInterpreter`
  (Settings → Permissions → Terminal commands, "Run interpreter commands without asking") is a
  boolean that removes the rule for every form it gates: with it on, code on the command line (`-c`,
  `-e`, `-m`, a bare `-`), a bare interpreter, `npm install` and `npx`/`dlx` run without an approval
  card whichever tier the prefix sits in, so a prefix left in `needsApproval` is not asked about
  either. Two things still hold — a `blocked` word refuses the line, and a chain or a redirect is
  carded before the rule is read. It ships `false`, and the panel shows a warning for as long as it
  is on, because it removes a boundary rather than widening one. First-run setup's permissions page
  offers the same switch next to the mode choice.
- **An unattended session can write its own scratch and slates.** `policy.json` (now version 9)
  gains `filesystem.autoRun`: workspace-relative globs whose writes run without an approval card
  and are still audited. The default, `[".beecode/tmp/**", ".beecode/slates/**", "docs/**"]`, is
  where the system prompt sends disposable output, where `create_slate` / `update_slate` keep
  their documents and where a document written for a person lands, so `fs_write`,
  `create_slate` and `update_slate` work in `autonomous` mode without
  moving the workspace boundary: every other write keeps its card and is still refused
  unattended. Matching resolves the target through `realpath` and compares the workspace-relative
  path, so a symlink or junction pointing out of the workspace never matches; an absolute glob,
  one carrying `..`, or one that would match every path (`**`) is refused when the policy is
  saved and again on every match, and a knowledge folder stays read-only whatever the list says.
  A policy stored by an earlier version gets the two globs unioned in; a policy already at the
  current version keeps an emptied list empty. **Settings → Permissions → Files** shows the globs
  editable, with the default spelled out, one line saying these writes skip the card and
  one-click buttons that add `docs/**`, `src/**`, `tests/**` or `.local/**` to the list: a user
  whose unattended run has to save a document should not have to know glob syntax to allow it.
- **Only a chain counts as a chain.** `CHAIN_CHARACTERS` had grown to carry `^`, `%`, `!`, `(`,
  `)` and a dollar sign beside `&`, `|`, `<`, `>`, `;` and a backtick, so a read-only command the
  user had already allowed was refused with a message about chaining: `git log --format=%H`,
  `dir "C:\Program Files (x86)"` and `git commit -m "fix!"` each named a character that expands,
  escapes or groups and never starts a second command. The set is now the chaining and
  redirecting characters alone — `$( )` stays on that side because it does run a command — and
  the rest moved to `EXPANSION_CHARACTERS`. The line under the auto-run list is generated from
  both lists, the ones `isChainedCommand` builds its rule from, so the explanation cannot drift
  away from the gate.
- **A program the user trusts can be opted in to run unattended.** `shell.trustedAutoRun` is a
  hand-written list of prefixes exempt from the tier guarantee, so a workflow that is
  `npm run test` end to end no longer costs a card on every call and an unattended run can build
  and check its work. It is the deliberate exception and nothing else writes it: the model cannot
  reach `policy.json`, an entry trusts exactly the prefix it names (`npx prettier` trusts
  nothing else that starts with `npx`), a prefix that chains is refused when the policy is saved,
  and the Settings
  panel carries the list with a line saying plainly that an entry really does start with nobody
  watching.
- **Inline code can be trusted one prefix at a time.** `shell.trustedInline` is the second
  hand-written opt-in beside `shell.trustedAutoRun`: the interpreter prefixes whose
  code-on-the-line the user is willing to run unattended, so `python -c print(1)` no longer
  stops a hands-off run that has to ask an interpreter something. It is read only for an
  `inline` invocation and the flag is part of the prefix, so `python -c` covers
  `python -c print(1)` and neither `python -m venv .venv`, an install, nor `node -e
  process.exit(0)`; a chain is still a card — the `;` inside
  `python -c "import sys; print(sys.version)"` included, which is what a script file is for —
  and a `blocked` word still refuses the line. A fresh install ships the list empty,
  **Settings → Permissions → Terminal commands** carries it, and the load keeps a prefix that an
  older policy named in `autoRun` where the user put it.

### Changed

- **An interpreter prefix that pins its script runs without a card, and the default auto-run tier
  is much wider.** `shell_run` gated `node`, `npm`, `python` and the rest by their program name
  alone, so `npm run build` and `python tools/report.py` each cost a card and an unattended run
  stopped at the first thing it needed to check, which is what made hands-off mode mostly
  unusable. `interpreterInvocation` now reads the invocation instead: a prefix that pins the code
  to a file — a script path, one of the project's own scripts, a version probe — belongs to
  `autoRun` without being listed, while the code carried on the command line (`-c`, `-e`,
  `-m`, a bare `-`), a bare interpreter, a package-manager verb that installs (`npm install`,
  `npm ci`) or writes outside the workspace and a runner that fetches what it runs (`npx`,
  `pipx`, `deno`, `wsl`) stay in `needsApproval`. The default `autoRun` list grows from seven
  read-only prefixes to the read-only set — git `show`/`rev-parse`/`ls-files`/`blame`/
  `describe`/`shortlog`, `git stash list`, `ls`, `tree`, `cat`, `head`, `tail`, `findstr`,
  `wc`, `where`, `which`, `pwd`, `printf` — plus the project's own scripts and checks
  (`npm run`, `npm test`, `pnpm run`, `yarn run`, `pytest`, `tsc --noEmit`); `npm run` leaves
  the asking tier, and `npx` raises a card instead of being refused outright. `tierForPrefix`, the
  migration and the Settings panel read the same rule, so a stored `policy.json` is re-tiered
  when it loads, and **Restore the default commands** puts the widened set back. Hands-off mode
  still refuses what no tier allows — a chained line, or inline code — and the refusal now names
  the way out: write the code to a file and run that, or list the form under
  `shell.trustedInline`.
- **A chained command is an approval card instead of a dead end.** `evaluateShell` answered a
  line that chains or redirects with a denial the user could not authorize, so `git status &&
  git diff` — two prefixes already in the auto-run list — was refused outright, and the reason
  the model read blamed chaining for characters that never chain. The gate now answers with one
  card that shows the whole line, so nothing in it runs unattended and nothing is refused before
  the user has seen it. Newlines and the redirect characters are still never matched by a
  prefix, so no chain runs by itself.

### Fixed

- **The model picker opens under its trigger again.** `place()` in `searchSelect.ts` computed the
  width, the height cap and the top offset but never assigned `left`, so the `position: fixed`
  panel fell back to its static position — the left edge of the body — and the filter list floated
  over the sidebar instead of hanging from the model button. It now starts at the trigger’s left
  edge, right-aligns to it when that would run past the window edge, and is clamped to the
  viewport.
- **A block-list entry keeps its own spacing.** `blockedMatches` trimmed the entry before
  comparing, which turned the seeded `format ` entry — written with a trailing space so that it
  catches `format c:` — into a substring of `--format=`, so `git log --format=%H` was refused as
  a disk format. The entry is compared with its spacing intact and the token-wise match is
  unchanged, so `rm -rf /` and `rm -r -f /` are still caught.
- **A refusal no longer suggests finding another way around the gate.** The unattended-mode
  refusal ended with "find another way to do it", which is an instruction to look for an
  unguarded path — the one thing an approval gate exists to prevent. It now names the path, the
  rule that held it (no `filesystem.autoRun` glob, or a read-only knowledge folder) and that the
  action can be proposed to the user. The shell denial for an interpreter said "raise it as an
  approval request", which has no mechanism behind it — the tool call is the request — and now
  says the program is an interpreter, that running it needs a person to approve the call, and
  that an unattended session will refuse it.
- **A shell migration keeps every prefix, and a fresh install can run read-only commands.**
  `splitTiers` was already a partition, but `migratePolicy` rebuilt the shell block from the
  legacy `allowedCommands` list alone: the version 7 migration that shipped with 0.4.8
  classified an empty list and dropped the stored `autoRun`, so eight prefixes (`git status`,
  `git diff`, `git log`, `git branch`, `dir`, `echo`, `copy`, `type`) sat in neither tier and
  were hard-denied. Both stored tiers are now kept, the seeded read-only set is unioned in
  (`git status`, `git diff`, `git log`, `git branch`, `dir`, `type`, `echo` — never `copy`,
  which writes a file the file policy never sees), and the run logs one line with the counts.
  Re-seeding only happens below the current policy version, so an `autoRun` emptied on
  purpose stays empty; **Settings → Permissions → Terminal commands** gains a "Restore the
  default read-only commands" action for a list the migration emptied.
- **Rolling a permission snapshot back reports the interpreter switch as restored access.**
  `autoRunInterpreter` was the one switch missing from the `SWITCHES` list in
  `policyHistory.ts`, so an undo that re-enabled `shell.autoRunInterpreter` reported a generic
  "changed" instead of the access it hands back, which is what every other auto-run switch
  already produced.

## [0.4.8] - 2026-12-30

### Changed

- **A local media preset is approved by the policy, not refused by the mode.** `media_transcribe`
  and `media_speak` on whisper.cpp / Piper / Kokoro bill nothing, so `policy.json` (now
  version 7) gains `media.autoRunLocal` — the media twin of `shell.autoRun`, defaulting to
  `["asr", "tts"]` and editable in **Settings → Permissions → Media**. A capability listed
  there runs without an approval card and is no longer refused in `autonomous` mode; a
  capability pointed at a hosted provider still asks, and an unattended attempt at one is still
  refused and audited as `autonomous-refusal`. Before this, autonomous mode refused every
  media and delegation call outright, local or not.

### Fixed

- **The local transcription row in Settings → Media no longer draws its parts over each
  other.** The detected-machine line, the whisper picker, the accuracy toggle, the
  spoken-language select and the pinned-language note were children of one `.settings-row` —
  a horizontal flex row — so the note ran through the picker and the checkbox sat inside the
  language select. The row is now a column field: the detected line on top, the three
  controls in a wrapping row of their own beneath it, the note last. Both selects carry
  `.settings-input` like the rest of the card instead of the unstyled `select` class, and a
  probe that is missing or throws says so instead of leaving an empty row.

## [0.4.7] - 2026-12-30

### Added

- **Local transcription picks its whisper model from the detected hardware, and the decoder is
  always told which language to speak.** A capability probe
  (`src/service/media/asrProbe.ts`, `src/shared/asrTiering.ts`) reads RAM and cores from Node
  and the GPU from `app.getGPUInfo('complete')`, caches the answer to disk, and selects from
  one table: T3 (CUDA 6 GB+ VRAM or macOS arm64) `large-v3-turbo` at f16, T2 (16 GB RAM and 6
  threads) `large-v3-turbo` at q5_0, T1 (8 GB) `small` at q8_0, T0 (below) `base` at q5_0. An
  8 GB laptop and a 32 GB workstation no longer load the same weight file.
- **A load gate re-reads free memory at model load and drops a tier while the model's peak plus
  0.8 GB of headroom is not there.** A T3 machine with 40 Chrome tabs therefore degrades to T2
  instead of thrashing the page file, and Settings says that it did.
- **q4 and smaller are no longer selectable.** The quant floor is a whitelist honoured both
  when the settings are normalised and where the weight file is resolved: q4 roughly doubles
  the word error rate on Malay, Turkish, Arabic and Tamil for very little English gain.
- **Language handling: detection runs on at least 15 seconds of concatenated audio, the
  detected language is cached per user, a pinned language nothing may override, and `-l` is
  always passed to the decoder.** It is `auto` when nothing is known, because whisper's own
  default is English — which turns every Malay or Turkish clip into gibberish. A rolling buffer
  feeds the detector, a clip under 5 seconds never re-detects, and a re-detection waits for two
  low-confidence transcripts in a row (`src/service/media/asrLanguage.ts`).
- **An accuracy toggle on T2 and T3 swaps `large-v3-turbo` for `large-v3`, labelled with the
  memory it costs.** It covers the Thai, Arabic and Turkish cases where the turbo model
  translates inside the transcript instead of transcribing.
- **After 100 transcriptions a median real-time factor above 1.0 drops the tier one step, once
  per install.** Settings notes it: a silent downgrade would be worse than the slowness.
- **Settings → Media gained one row saying what was detected and what was picked.** It reads
  `Detected: 16 GB RAM, 6 cores, no GPU → recommended large-v3-turbo q5_0 (~1 GB)`, and carries
  a model dropdown that overrides the recommendation. See `docs/asr-tiering.md`.
- **The audit trail is hash-chained, verifiable and keeps a month of history.** Every record
  carries `prev` (the hash before it, or `genesis`) and `hash` (sha256 over its canonical
  JSON), so an edited line or a removed one shows up on the next walk — `audit.verify`, one
  line in the Activity panel, and a marker on the record that does not verify. Verification
  spans the rotated files, and 0.4.4 records without a hash read as pre-chain history instead
  of a broken file. Rotation now goes to dated `audit-YYYYMMDD.jsonl` files and keeps 14 of
  them (`config.audit.retainedFiles`, 1–365), oldest pruned last, instead of overwriting
  `audit.jsonl.1` and losing the older half. See `docs/desktop-permissions.md`.

### Changed

- **The Download button in the What's new dialog becomes a progress bar the moment it is
  pressed, and cannot be pressed twice.** The installer download runs in the main process,
  so the dialog that offered it now shows what that job is doing — `Downloading 35%` over a
  track filled with the bytes reported, the bar full while the installer starts, then an
  unbounded bar and `Installing…` while it runs. A failure drops the bar and puts the button
  back; while anything is in flight the button is hidden and disabled, so a second click
  cannot reach the main process. `whatsNewProgress` in `src/renderer/whatsNew.ts`.
- **The shell allow-list is two tiers instead of one list, and a chained command is refused
  before either tier is consulted.** `policy.json` (now version 6) splits `shell.autoRun` —
  `git status`, `dir`, `echo` and friends, which never ask — from `shell.needsApproval`, which
  asks every time and covers the interpreters (`node`, `npm`, `gh`, `ffmpeg`). `a && b`, a
  pipe or a redirect is one command per call, never a bypass. A 0.4.4 `allowedCommands` list
  is split into the two tiers on load with a warning naming what moved, and an interpreter
  hand-edited into `autoRun` is moved back the same way. Rules live in
  `src/shared/shellPolicy.ts`.
- **Autonomous mode goes through the policy gate like every other mode.** It used to switch
  the gate off for the whole run; now a call that still needs approval is refused with an
  actionable message to the model and an `autonomous-refusal` audit entry. A tool the user
  listed in `agent.autoApproveTools` still runs, and a schedule can carry the explicit
  widening it needs as `grants` in `scheduler.json`.
- **Stored API keys are sealed with the wallet key instead of sitting in plain text.**
  `secrets.json` values are now `enc:v1:<iv>:<tag>:<ciphertext>`, a fresh IV per value, sealed
  by `src/service/sealing.ts` from `BEECODE_WALLET_KEY` or `~/.beecode/wallet.key`. An
  existing plain-text file is sealed in one atomic pass after a `secrets.json.plain.bak` copy
  is written, and that copy is deleted on the next start; with no key the store refuses to
  write rather than falling back to plain text, and Settings says which of the two it is.
- **The packaged app no longer ships source maps.** `npm run dist` builds with `--no-maps`,
  `electron-builder.yml` excludes `dist/**/*.map` as a backstop, and the installer check fails
  on a map or a `sourceMappingURL` comment in the asar. The win32 asar went from 11.2 MB to
  4.3 MB with the seven maps gone.
- **The smoke harness is its own bundle (`dist/smoke.js`) and is loaded only when `--smoke` is
  on the command line.** `dist/main.js` dropped from 577 KB to 425 KB and no probe string
  ships in it. The gate now redirects `BEECODE_HOME`/`BEECODE_WORKSPACE` at a temp root and
  fails if the user's real `slates` stores changed (`src/main/smokeRun.ts`).
- **The renderer monoliths are being split along their seams.** `tail.ts` (the transcript tail
  and its pill), `schedulePanel.ts` (the scheduler section) and `permissionsPanel.ts` (the
  permission editor) plus `formControls.ts` now sit beside `main.ts` and `panels.ts`; the
  remaining sections are named in the commit messages.

### Fixed

- **A shell command that timed out or was cancelled now takes its whole process tree with
  it.** Killing the shell left the real work running; `src/service/procTree.ts` kills the
  tree (`taskkill /T /F` on Windows, the process group elsewhere) and the result settles from
  the shell's own exit instead of hanging on a surviving grandchild's pipe.
- **A window-title pattern that does not compile can no longer break the permission gate, and
  it is refused at save time.** Patterns are compiled once per policy (`compileTitlePatterns`),
  a broken one matches nothing and denies its rule with the pattern named, and Settings
  refuses to save one before it ever reaches the gate.
- **A corrupt `secrets.json` no longer wipes the stored keys.** It is moved aside
  byte-identical to `secrets.json.corrupt-<epoch>` (newest three kept) and writing stops for
  the rest of the run instead of saving an empty object over it.
- **The downloaded installer is verified before it is launched.** The release channel now
  carries `sha256`, the streamed file is hashed and removed on a mismatch, the check is
  repeated immediately before launch, and a release without a digest is never fetched or run
  — the badge offers the release page instead.
- **A provider that stops answering now fails the turn instead of hanging it.** 60 s to the
  first token and 30 s between chunks (`FIRST_TOKEN_MS`/`IDLE_MS`, `src/service/llm/client.ts`)
  abort the request and close the socket; silence before the first token is retried, silence
  after one is reported with the partial text kept.

- **A `ui` fence that assigns a single widget now draws it even when the statement is not named
  `root`.** The parser demanded a statement literally called `root`, so a fence that wrote
  `tbl = Table(…)` dropped back to its source under a `UI · not rendered` bar although the tree
  was complete. `uiParse` (`src/shared/uiLang.ts`) now takes the only component a fence assigns
  as the entry; a fence that assigns several components without `root` still fails, and the
  error names them.
- **A reply whose `ui` fence does not compile now goes back to the model instead of shipping as
  source.** The `UI · not rendered` bar is renderer-only, so a broken widget used to end the turn
  with the model believing it had drawn one. `uiFenceErrors` (`src/shared/slateFence.ts`) reports
  the fences the compiler refused, and the agent loop (`src/service/session/AgentLoop.ts`) sends
  the compiler's own message back as a user message so the reply can be re-sent; the broken reply
  stays in the transcript under a note naming the widget. Budgeted at `MAX_UI_RETRIES` (2) turns
  per message, so a model that keeps the mistake ships its source rather than looping.

- **Autonomous mode no longer auto-approves `media_*` or `subagent_delegate`.** Both
  previews short-circuited `requiresApproval` on `mode === 'autonomous'`, so an unattended run
  could spend media credit and delegate work with no card while a shell or desktop call of the
  same shape was refused. Neither preview looks at the mode now: the loop refuses the call like
  any other gated tool and records `autonomous-refusal`.

## [0.4.6] - 2026-12-30

### Added

- **Settings → Voice can test the microphone and play back what it heard.** The card offered only
  the two input switches, so a muted microphone or a headset that filters on its own looked
  exactly like a working one. **Test microphone** records four seconds through `recordMicTest()`
  (`src/renderer/voice.ts`) — the same `audioConstraints(...)` a real recording uses, with the
  capture always released — and plays the clip straight back in the window. The button stops a
  capture early and plays what was picked up so far, then stops the playback; leaving Settings →
  Voice silences it.

### Changed

- **Every model request now names beeCode and its version.** Requests carried only the Node
  runtime's own `User-Agent`, so a provider's logs and rate limits could not tell which client
  called. Chat, model-listing and media traffic now send `beecode/<version>` as `User-Agent`
  (`src/service/llm/identity.ts`), and the Copilot `Editor-Version` header reports the real
  version instead of the hardcoded `beeCode/1.0`.
- **The permission screen's app picker is now a searchable list.** Settings → Permissions →
  "Add an app" opened a native `<select>` over every Start Menu program, which on a normal
  Windows install is a scroll-only popup of a hundred-plus rows. It now uses the same
  searchable select as the model pickers (`src/renderer/searchSelect.ts`): the trigger keeps
  the box the `<select>` had, the panel filters as you type and is driven from the keyboard,
  and the asynchronously scanned list still repaints the trigger when it lands.

### Fixed

- **"Install another" in the skill wizard now offers the rest of the gallery instead of the skill
  just installed.** The button reset the panel and re-read the same entry, so the wizard came
  straight back to the skill the user had just finished verifying. It now asks the gallery card
  for the view it was opened from (`openSkillWizard(item, from)` in
  `src/renderer/galleryPanel.ts`) and lists up to twelve other skills from it, marking the ones
  already on disk; picking one swaps the entry under review and review, install and verify then
  run against the new one. `anotherEntries()` filters that list — skills only, never the entry
  in hand — and the button falls back to closing the wizard when there is no gallery to ask. The
  header no longer stays on "Install <the skill just verified>" while the picker is up, and when
  the search that found the entry matches nothing else the picker asks again without it
  (`query: ''`) and says the list is the rest of the gallery, instead of coming back empty.
- **The skill wizard now verifies only the skill it just installed.** The verify step was fed
  the service's whole re-scanned shelf, so installing one skill reported "Installed 21 skills"
  and buried the new folder in every skill already on the machine. `gallery.install` answers
  with both the full scan and the folders it wrote, and `freshlyInstalled()`
  (`src/renderer/skillWizard.ts`) narrows the panel to the written ones by folder or name; an
  install the scanner does not list yet now fails loudly instead of passing as a shelf dump.
  When the entry drags a collection along, the panel also splits the count (`Installed 3 skills —
  1 chosen + 2 bundled`) and tags each bundled row, so a pack install no longer reads as three
  equally chosen skills.
- **The model picker opens as a centred palette, so it is readable over an internal browser
  page.** A `WebContentsView` paints above the entire renderer DOM, so the picker's dropdown
  panel sat half hidden behind an open browser tab and no `z-index` could lift it. The trigger
  keeps its place in the top bar; the list now opens in the middle of the window over a dimmed
  scrim, which the dock's overlay test reads as the page being covered, so the view detaches
  for the popup's lifetime and returns on close. A dropdown that has to stay a dropdown is
  clamped against the page's own rectangle instead (`stageBand`).

## [0.4.5] - 2026-12-29

### Fixed

- **A parked browser page now waits for a frame instead of a fixed 90 ms before an action runs.**
  `browser_screenshot` could fail with Chromium's `UnknownVizError` whenever the reparented view
  had not painted yet; `BrowserHost.waitForFrame` asks the page for two animation frames, with a
  500 ms ceiling, so a capture or a debugger click only runs once the view really has a surface.
  A capture viz still refuses for want of a frame is repeated after the next frame, up to three
  times, before the error reaches the agent.

## [0.4.4] - 2026-12-29

### Added

- **beeCode can start at login, so schedules run after a reboot.** The switch is in the tray menu on
  Windows and macOS, and it starts the app in the tray.
- **A scheduled run that reaches a sign-in page is told to stop.** It raises a "sign-in needed"
  notification.
- **A reply can now carry a widget instead of a wall of text.** A `ui` fence holds a small component
  DSL — assignments of `Table`, `List`, `KeyValue`, `Callout`, `Tabs` and `Stack` calls — that the
  transcript paints as a real widget. The grammar lives in `src/shared/uiLang.ts`, the components
  are declared once in `src/shared/uiRegistry.ts`, and the prompt text the model reads is generated
  from that same declaration, so the two cannot drift. Every value the model supplies is escaped
  (`src/shared/uiCompile.ts`) and no `<script>` is ever emitted. The fence is compiled only once it
  closes, so a half-written widget stays a code block, and a widget that does not compile keeps its
  source with the reason underneath instead of vanishing. A long fence promotes to a slate exactly
  like a long `html` block. A widget that asks the reader something is the next entry; the bundled
  runtime is still open — see `docs/generative-ui-plan.md`.
- **A widget can now ask you a question and get the answer back.** `Choice` (pick one) and `Ask`
  (one line of text) collect a reply, and a widget that uses them is always promoted out of the
  transcript into a **live** slate, however short it is — the transcript can paint a widget but
  cannot post anything back, so a form there is refused with the reason instead of being painted
  dead. The form the page collects is compiled from the same declaration as its markup, so the
  submit schema cannot promise a field the page does not render: the page posts
  `{ submissionId, fields }` to its own `.../submit` path, the store validates it against that
  schema, and the answer lands in `slate_submissions` for the next turn. A display-only widget still
  carries no script and stays a static slate.
- **A widget's submit runtime is now a served file, not an inline script.** The script that collects
  a form and posts it used to be a string embedded in the compiled page. It is now a built asset
  (`ui-runtime.js`, about 1.5 kB) that the live host serves from the page's own origin and that a
  packaged archive ships beside its page, so the answer still works off a static host. A page whose
  version declared no form keeps both the script tag and the script permission, and a version
  written for a newer runtime is refused rather than run with the wrong one.
- **You can see when the agent is using your desktop.** An orange outline surrounds every screen and
  the tray says briefly what it is doing, so you are not left guessing. The outline goes away when
  the run stops.
- **The internal browser explains Google's sign-in block.** Google refuses sign-in from embedded
  browsers, which left a dead-end page. A notice under the toolbar now says to use the site's own
  email or username and password instead. Google sign-in itself still does not work there.
- **Sign in using Chrome or Edge, on any site.** A dock button, and the notice after Google refuses
  the internal browser, offer a button that opens the site in a temporary, empty browser profile and
  copies that site's login cookies back once you close the window. Logins kept only in session
  cookies or page storage do not carry over. See `docs/browser-external-signin.md`.
- **A design proposal for filling browser logins from the Safe Wallet is in
  `docs/wallet-autofill.md`.** It is a proposal only; none of it is implemented.
- **A gallery skill nobody could place is now placed by the model, and the answer is verified.**
  When neither the page's recipe nor the repository listing names the folder a `SKILL.md` sits
  in — some repositories nest skills two levels deep — the install asks the configured model for
  up to five candidate paths. It only proposes: each path is probed, and the first one that
  answers is the one that is read. With no model configured the install is exactly as it was.
- **A failed skill install can now be handed to the agent, and the agent can install from a
  link.** `skill_install` takes a `url` (a raw `SKILL.md` or a `.zip`) or an install line
  (`npx skills add owner/repo --skill slug`) and runs the wizard's own installer, so the
  download, the zip checks and the recorded provenance are identical and the model only has to
  name the file. When `gallery.install` answers `manual`, the skill wizard's footer swaps
  *Install* for **Fix with AI**, prefilling the composer with the skill, repository, source
  page, site recipe and the failure reason — the prompt is not sent until you press Enter.
- **An install from a link now writes the files a skill's instructions point at.** A bare
  `SKILL.md` arrived on its own while the `assets/` and `references/` files it names stayed in
  the repository, so the model followed instructions for a file that was not there. Those
  siblings are read from the directory the markdown came from and written beside it; a `.zip`
  already carries its own and fetches nothing extra, and a sibling that does not answer is still
  reported as missing rather than failing the install.

### Changed

- **Windows desktop control now runs on a resident native helper instead of PowerShell.** Actions
  are much faster, and a saved `windows` driver setting moves to it automatically.
- **The changelog now has one shape for every release.** Entries sit under Added, Changed
  or Fixed in that order, open with a bold sentence and wrap at 100 columns, and
  `src/shared/changelog.test.ts` fails when a release drifts from that shape.

### Fixed

- **A gallery skill install no longer calls a spent GitHub quota a missing `SKILL.md`.** The
  listing came from the anonymous GitHub tree API (60 requests an hour), and a `403` there looked
  exactly like a repository with no such file, so an install that could not look said "no SKILL.md
  found". The listing now falls back to ungh.cc, which needs no token and carries no quota, every
  path that answered is remembered in `gallery-resolved.json`, and when nothing works the install
  names the real reason instead.
- **A `ui` fence that failed to compile now says so on its bar.** The block it falls back to looked
  exactly like any other fence, and the reason underneath read as the model's ordinary prose
  because `.ui-error` had no stylesheet rule. The bar now reads `UI · not rendered` and the reason
  is a small warning-tinted caption tucked under the block.
- **The About page now shows the workspace the window is actually using.** It read the folder from
  the snapshot taken at launch, so after switching folders it still said "not chosen yet" while the
  Workspace tab already showed the new one.
- **Removing a model provider or choosing the default model is now saved.** Neither marked Settings
  as changed, so the old value could come back.
- **Settings Undo covers tool switches, coding agents, housekeeping and permissions.** Undo asks
  first when it would restore access.
- **Removing a Safe Wallet entry takes a second click.** The stored secret cannot be recovered.
- **A settings save no longer fails when Windows has the file open for a moment.** The write is
  retried.
- **The AI cursor no longer stays on the page after it has acted.** The pointer, its label and the
  ring around the last element used to sit there until the tab was closed; they now clear themselves
  a couple of seconds after the last action, the way the desktop marker always did.
- **The cua driver types characters instead of pressing them as hotkeys, and brings the window
  forward first.** Plain text sent as keys was lost or acted on the wrong window.
- **A window handle left over from another desktop driver now says what to do.** The message asks
  for a fresh window list, so the run can recover after the driver is switched.
- **A `SKILL.md` URL the detail sheet already resolved is tried before any path is guessed.**
  The install re-walked the recipe candidates and a repository listing for an answer it had
  been handed, spending a rate-limited request on it. The candidate list is now deduped and
  opens with that URL.

## [0.4.3] - 2026-12-28

### Changed

- **Update checks read `latest.json` from the latest release, with the GitHub API as fallback.** The
  API allows 60 unauthenticated requests per hour per IP, which other tools share, so a check could
  fail with `GitHub answered 403`. The release workflow now publishes the file with the installers.

## [0.4.2] - 2026-12-28

### Added

- **Settings → About names what this build is, what it runs on and where it keeps its files.** The
  page paints the version, the Electron, Chromium and Node versions, the platform and the
  architecture (a new `AppInfo.arch` the main process sends), the config folder, the workspace and
  the service's pid, with the update check, the changelog and the source link beside them. It
  answers the "which build am I actually running" question that used to need a terminal, and it is
  the one place the folders can be read without opening a file manager.

### Changed

- **CI runs the check job on Linux as well as Windows.** The job was a single `windows-latest` run
  because the suite assumed Windows everywhere — 29 of its tests failed on an `ubuntu-latest`
  runner, on hardcoded `C:\` paths, `;`-separated `PATH` fixtures and a drive-lettered `python`
  probe. Those fixtures are platform-neutral now, and the two tests that really are Windows-only —
  the `tesseract` candidate list and the Shell frame host lookup — skip themselves off `win32`, so
  the same steps run on both runners. `src/renderer/styles/**` also declares `eol=crlf` in
  `.gitattributes`: the stylesheet guard rejects a bare LF, and it only passed locally because of
  `core.autocrlf`.
- **A release is built by the three self-hosted runners instead of by hand.** The installers were
  made on the developer's machine — electron-builder on Windows for the `.exe`, a bash script
  rsynced into WSL for the AppImage and the `.deb` — because no single host can make every target: a
  `.dmg` is macOS-only, an AppImage and a `.deb` Linux-only, and the output under `release/` was a
  state nobody else could reproduce. `.github/workflows/release.yml` now runs one job per installer
  target on the Windows, Linux and macOS runners when a `v*` tag is pushed, and each job publishes
  what it built the moment it is done (`scripts/publish-release.mjs`): no job waits on another, so a
  platform that is offline or broken costs its own installer and nothing else — the `.deb` has a job
  of its own precisely because it needs `fakeroot`, which the Linux runner does not have. The notes
  are the changelog section itself, read out of `CHANGELOG.md` by `scripts/release-notes.mjs`, so
  they cannot drift from the file the release commit wrote; the macOS `.dmg` no release has carried
  so far is built by this too. The release steps are written down in `CONTRIBUTING.md`.
- **The README screenshots are recaptured, and the capture now pins its own window geometry.** The
  hero image, the two collapsed-panel states, the three `setup-*.png` and `knowledge-sources.png`
  still showed the window the island layout replaced: they were captured on 2026-12-20, before that
  shell change, and `--capture-docs` had since only re-shot the settings dialog. The set was three
  sizes at once as well — 1258x784 for the settings shots, 1264x801 for the rest, 1899x1205 for
  `terminal-panel.png`, which was taken on a 150% desktop — because the content area was whatever
  the OS frame left of the 1280x840 window. `runDocsCapture` now calls `setContentSize(1264, 801)`
  before it settles, and reports an error when the window manager refuses it, so all fourteen images
  come out one size on any display; the browser surface, whose capture used to fail in the clamped
  window, now lands in the composite.
- **Every documentation surface is brought back to what the code does, and the repository reads as a
  project on GitHub.** `docs/service-protocol.md` gained the 59 JSON-RPC methods and 12 events that
  had no row (plugins, gallery, scheduler, housekeeping, memory, slates, media, goals and to-dos,
  workspace, agents), `docs/architecture.md` gained the map of the subsystems the service owns,
  `docs/slates.md` names the store module that actually exists, and the README's script table lists
  every command in `package.json`, the three `verify` checks under their own `npm run verify:driver`
  / `verify:llm` / `verify:installer` names and the `scripts/verify/*.mjs` paths they run.
  `package.json` says where the project lives. The background housekeeping pass got the help topic
  it never had, which was the one panel the help panel did not explain. For the repository itself:
  `CONTRIBUTING.md`, `SECURITY.md`, a `docs/README.md` index, issue and pull-request templates, and
  a CI workflow running typecheck, styles, tests and the build on Node 24.
- **Electron 45.8.2, and Node 24.24.0 with it.** Electron's embedded Node is what the app really
  runs on — main, the preload and `dist/service.js` all execute on it — so the dev toolchain is
  pinned to the same version instead of trailing it: `.nvmrc` and `engines.node` say 24.24.0,
  `@types/node` follows (`^24.19.5`), and the esbuild targets move to `node24` / `chrome156` so the
  bundles may use what the runtime already has. Three breaking changes between 42 and 45 reached the
  code. The `clipboard` module is the asynchronous, W3C-shaped one now: `writeText` returns a
  promise and `writeImage` / `readImage` are gone, so an image is written as a PNG `ClipboardItem`
  (the clipboard bridge in `ipc.ts`, the browser's *Copy link address*) and read back as one in the
  diagram-copy probe. The synchronous `safeStorage` trio is deprecated in favour of the async one,
  so `walletKey` is async and re-seals a key the OS has moved to a new backend while reading it.
  Node 24 also began reporting DEP0190 against the subagent probe, which ran the `.cmd` shims
  (`codex.cmd`, `claude.cmd`) with `shell: true` plus an argument — a deprecation and an unquoted
  command line at once, so a shim under a path with a space never ran and a prompt carrying one was
  split apart. All three spawns (both probes and a CLI run) go through the existing `spawnSpec`,
  which prefixes `cmd /d /s /c` and quotes every argument. Nothing else moved: every dialog already
  passes `defaultPath`, so the new "a dialog without one opens in the Downloads folder" default
  cannot change where a picker starts; the app neither captures the screen nor touches the
  sandboxed-preload globals that 45 removed. Typecheck, 1861 tests, the build and the Electron smoke
  gate are green (the smoke gate still reports its two known failures: gallery fill and settings
  switch).
- **The Settings nav is ordered by relevance instead of by history.** The old list was in the order
  the sections had been written, so Voice came before Models — the one thing that has to be right
  before anything answers at all — and Workspace sat above the agent's own settings. The nav now
  reads the way the app is set up: General and Appearance for the app itself, Models, Agents, Tools
  and Permissions for who answers and what it may do, Desktop and Workspace for what it may touch,
  Voice and Media for how it speaks and plays, MCP & skills and Scheduled runs for extending and
  automating it, and About last (Safe Wallet keeps its developer-mode slot just above it). The
  settings search catalogue is filed in the same order, so a tie in the ranking no longer favours a
  section that sits lower down. Only the order moved — every section keeps its name, its id and its
  path, and both orders are pinned by a test now.
- **Media is an ordinary feature: Settings → Experimental is now Settings → Media and the
  `features.experimentalMedia` master switch is gone.** The master flag only ever said "this spends
  money", which each capability's own tick box already says, and it made the whole pipeline
  invisible to a user who wanted it. The four capabilities (`media.asr`, `media.tts`, `media.image`,
  `media.video`) are now the entire gate: each ships off, so nothing is registered and no tool
  reaches the model until one is ticked, and the section keeps a nav item of its own under the new
  name. A `config.json` that still carries the old flag is read as usual — the flag enables nothing
  on its own and the next save writes the config without it — and `docs/experimental-media.md` is
  now `docs/media.md`.
- **The side panel's tab strip insets itself by the card's corner radius, so its labels stop sitting
  inside the curve.** The strip's top inset was the tab's own fixed 11px, while the corner above it
  reads `--radius-16` and therefore grows with `--curve` - at 1.75 that is 28px, and the first row
  of labels hugged the arc. The strip's padding now reads the radius rung
  (`calc(var(--radius-16) - var(--space-11))`), so the labels start where the corner stops at any
  curve, with 8px of side padding to keep the pin off the top-right corner as well.
- **A collapsed side panel leaves a rail of its own tab icons instead of a strip pinned to the
  window edge.** The 18px `«` handle was the last piece of the flush grid: once the shell became
  islands it lay across the workspace card's rounded corner. The panel now keeps its third column at
  `--panel-rail-w` (50px) when it collapses, and the column holds a card of tab icons — one per
  panel tab, cloned from the tabs themselves at boot so the two cannot drift apart, with
  `selectPanelTab` shared by the strip and the rail. The tabs gained 14px icons to make that
  possible. `chromeStrips()` in `renderer/nativeStage.ts` learned that a 50px rail is renderer
  chrome a native page must stop in front of; the smoke probe reports the rail's width and tab
  count, and the "both columns away" arithmetic now subtracts the rail and its gap instead of
  assuming the workspace owns the whole window.
- **The window is an island shell: the rail, the workspace and the side panel are cards on a
  recessed canvas, and their 1px dividers are gone.** A design comparison with Hyperframes showed
  why the `--curve` experiment read weaker than expected — roundness comes from the silhouette of a
  *region* on a contrasting canvas, not from the corners of the controls inside it, and no radius
  rung was large enough to round a region. `.app` pads and gaps the three columns by 10px over
  `--bg-inset`, each region takes the new `--radius-16` rung plus the new `--elev-card`, and the
  column grips, the reveal tab and the unpinned panel sheet moved with that padding, and the column
  arithmetic the smoke gate asserts now subtracts the canvas frame instead of assuming a flush
  shell. Written up in `docs/design-review-hyperframes.md`.
- **Two elevation steps per scheme (`--elev-card`, `--elev-float`) replace the one-off shadows.** A
  shadow is close to invisible on a dark surface, so each step is a hairline of light plus a shadow
  — the trick `--sheen` already used — which is what makes a card's edge legible without a border.
  `--elev-float` is what the floating panel sheet used to carry as a literal
  `-16px 0 36px rgba(0, 0, 0, 0.38)`.
- **The composer's tool strip is a pill inside a pill.** Loose icons on the input box read as a row
  of unrelated buttons; the four tools now sit in one container pill and the tool that is on, or
  under the pointer, is a second pill inside it. The send and stop buttons are round, matching the
  microphone.
- **Every corner in the app now comes from one `--curve` multiplier, set to 1.75 for a curvier
  look.** The radius rungs were fixed pixels (`--radius-4: 4px`) and a dozen rules spelled their own
  corner out in px, so changing how round the app looks meant editing forty rules and hoping none
  was missed. The rungs are `calc(<n>px * var(--curve))` now and those literals read a rung, so 1 is
  the old scale and the whole UI gets rounder or squarer by editing one number in
  `styles/01-tokens.css`.

### Fixed

- **A registry `Path` value splits on `;` whatever the host path delimiter is.** `splitRegistryPath`
  in `src/service/executables.ts` split the `REG_SZ` value on `path.delimiter`, which is `:` on
  macOS and Linux, so a multi-entry `Path` collapsed into one entry off Windows. The registry stores
  the list `;`-delimited on every host, so that is what the split uses now.
- **The desktop controller tests no longer race their own audit log on cleanup.** The audit append
  is async and the `rm` could reach the folder first, which failed with `ENOTEMPTY` on a Linux
  runner; the tests flush before they delete, and the mock driver gets a `notepad` stub on `PATH`
  instead of reaching for the Windows binary.
- **`npm run docs:screenshots` no longer leaves a `dist-test/` folder in the repository root.** The
  knowledge-sources shot stages a fixture workspace by resolving two levels up from `docs/images`,
  which landed outside the `.local/` scratch root every other generator uses (`scripts/paths.mjs`).
  The fixture now resolves to `.local/dist-test/docs-workspace`, where generated output belongs.
- **A `desktop` block in `config.json` is adopted as the file holds it now, not as it held it when
  the watch fired.** The watch reads the file a quarter second after the last change and adopts what
  it read, so a save landing in that window let the older document in behind it: Settings switching
  the driver away from `cua` went back to `cua`, and the save — comparing against the block the
  adoption had just reverted — saw no change and skipped its rebuild. It surfaced as "switching away
  from cua is just as immediate" failing on CI's Windows runner. Adoption now reads the file itself
  and stands aside while a save of its own is running.

## [0.4.1] - 2026-12-27

### Added

- **Settings has a search box.** Settings is thirteen sections of cards, and "where do I change the
  model" had to be answered by clicking through them. The box at the top of the nav searches every
  section at once (`src/renderer/settingsSearch.ts`): a query is matched against a catalogue of card
  headings and field labels plus the words people actually type — `theme`, `dark mode`, `api key`,
  `cron`, `subagent` — every word has to match, and a title that starts with what was typed outranks
  one that merely mentions it. Picking a hit opens the section the setting lives in, scrolls the
  card into view and lights it for a moment, then clears the box so the nav is back with that
  section selected; the Safe Wallet is only offered while developer mode is on. A test fails when a
  card is renamed and its catalogue entry is left behind, and `npm run smoke` types into the box,
  picks the hit and checks the section and the flash.
- **The Skills card installs from a pasted `npx skills add owner/repo[@slug]` line.** Installing a
  skill meant dropping a `SKILL.md` or a `.zip` or pasting a direct link, but gallery pages and
  READMEs print a command instead, so the line had to be decoded by hand. The box under the drop
  zone now takes the command: `parseSkillInstallCommand` (`src/shared/skillCommand.ts`) reads the
  repo, the skill (`@slug` or `--skill slug`) and the folder of a `…/tree/<branch>/<path>` link out
  of it - any runner (`npx`, `bunx`, `pnpm dlx`) and a copied `$` or backtick prompt marker aside -
  and `skill.install` walks the same `SKILL.md` candidates the gallery resolver already orders for
  that repo, installing the first one that answers and recording its URL as the skill's provenance.
  Anything that is not such a line is still a link, so the URL install is unchanged.
- **Settings → MCP & skills accepts a pasted configuration, not just one field at a time.** The *Add
  a server* card asked for a name, a transport and a command or URL, so a block copied out of a
  README had to be retyped by hand — and a Claude Desktop config with three servers had to be
  retyped three times. *Add from JSON* now reads the paste: `{"mcpServers": {...}}`, the
  `{"servers": {...}}` map VS Code and Cursor print, a bare name → definition map, or a single
  `{"command": ...}` object all land as every server the block names, each stored `enabled: false`
  with its command, arguments, `env`, `url` and `headers` (a command pasted as a string becomes
  argv, a number in an env map becomes text). Names are slugged and de-duplicated, a clash with a
  server already configured gets a `-2` suffix instead of overwriting it, and the code fence or
  prose around the JSON is ignored. When nothing in the JSON carries a `command` or a `url` the card
  says so rather than adding an empty definition. The reading lives in one shared parser
  (`parseMcpConfigText`), which the gallery wizard and the chat's `mcp_add` tool now use too, so a
  snippet that works in one place works in all of them.
- **A right-click inside the docked browser page now opens a native menu.** The dock had a
  right-click menu on its tab strip but none on the page, so the one place a browser is always
  right-clicked - a link, a picture, a field with a selection - did nothing at all. The rows are
  data (`pageMenuItems`), as the strip's are: Cut/Copy/Paste/Select all in an editable field, Open
  link in new tab and Copy link address on a link, Copy image on an image, over Back / Forward /
  Reload with the history steps greyed out where they have nowhere to go. A row only appears when
  the click gives it something to act on, so there is no dead "Copy" on an empty page. It is built
  only for the tab that is the view on screen and only inside the user-gesture window a real press
  opens, and a page that draws its own menu keeps it - Electron asks the host for the event only
  when the page left it alone. Prove it with `probe-page-menu`.

### Changed

- **Settings, Appearance offers the same scheme cards the top bar's panel does, not a glyph and a
  name.** The grid was a sun or a moon plus a word, so a scheme could only be judged by its name and
  then by applying it; the top bar's panel replaced that with a miniature card, and this grid -
  which the setup wizard's appearance page paints from the same code - now shows the same card: the
  app's chrome, a bubble and two lines, painted through the real stylesheet in that scheme's own
  colours. Both surfaces read one builder (`themeCard.ts`), so a scheme cannot look like one thing
  in the panel and another in Settings, and a user theme from the themes folder gets the same card
  as a built-in.
- **The docked browser's chrome buttons are icons now, and Clear asks before it wipes.** "take
  over", "mark", "cursor" and "clear" were four words sitting in the middle of the bar, wide enough
  to squeeze the address field; they are glyphs now - a mouse, a marker, a pointer, a bin - and the
  words moved into the tooltip and `aria-label`. Take-over swaps its icon to a bent-back arrow when
  the page is in your hands, so the state reads without a label. Clear throws away cookies, storage
  and cache with no undo, so it takes two clicks: the first arms the button (it turns red and swaps
  to a tick and the tooltip says "click again"), the second clears. Escape, losing focus or four
  idle seconds disarm it again.

## [0.4.0] - 2026-12-27

### Added

- **Chat verbosity has a picker in Configuration → Agents, and the help names the level setup
  picks.** The three levels (Quiet, Normal, Detailed) lived only in Settings → Appearance, so a user
  who went looking for verbosity where reply verbosity lives — Configuration → Agents, the card
  setup's slider writes to — found the reply slider and no chat equivalent. The Agents card now
  paints the row Appearance paints, from the same control, applying on press instead of on Save: it
  is a display preference, not a config.json value. The settings help topic names the second picker
  and spells out the wizard mapping — 1 or 2 **Quiet**, 3 **Normal**, 4 or 5 **Detailed** — so the
  help cannot promise something the slider does not do.
- **Setup's verbosity slider now moves the Chat tab as well as the replies.** It wrote
  `agent.verbosity` and nothing else, so a user who dragged it to "Verbose" still saw every tool
  card collapsed to its one-line head — what decides that is chat verbosity, a separate knob the
  wizard never mentioned. The one answer now sets both: 1–2 leaves the transcript quiet (answers,
  slates and failures), 3 is the transcript the app has always painted, 4–5 opens the tool cards.
  The level is applied on every tick, like the colour scheme, so the app behind the dialog repaints
  while the slider is dragged; the page names the chat level it is setting and the last page
  summarises it as `Chat shows`. Settings → Appearance still offers the three levels on their own,
  and a slider left untouched leaves the stored chat level alone.
- **Text size is a setting, not a design constant (`beecode.fontScale`, 85%–160%).** Every rung of
  the type scale is now a multiplier on `--font-scale` written on `<html>`, so one slider moves the
  rail, the transcript, panels and dialogs together — the app is legible to a young reader and to a
  reader who needs larger type alike. The slider sits in the theme panel, Settings → Appearance and
  the setup wizard's Appearance page; it applies on every tick, so a size is judged by looking at
  the app rather than at a number, and offers a Reset that appears only off the design size. It is
  applied at boot before the first paint, so nothing renders at the wrong size and then jumps. The
  last literal font sizes in `styles/`, two inline styles and the HTML preview's shadow-root
  stylesheet scale too — a literal would have been a hole in the setting.
- **The AI marker now covers typing, hotkeys and invokes, not only clicks and drags.** The three
  desktop actions that name a control rather than a coordinate raised no marker at all, so an agent
  filling a field or pressing a key looked like nothing happening. Each now resolves its target
  first and marks it with its own glyph: the arrow on the button `desktop_invoke` presses, the
  I-beam on the element `desktop_set_value` fills or on the control that holds focus when
  `desktop_type` starts typing, the keycap for `desktop_hotkey`. The marker still arrives before the
  action — the point is resolved by a script of its own, since the acting script cannot report a
  point until it is already running — and a point that cannot be resolved, or a host that cannot
  draw, costs the marker rather than the action. The keystroke marker measures its window with UIA's
  bounding rectangle rather than `GetWindowRect`: PowerShell is DPI-unaware, so the latter answers
  in scaled units on a high-DPI display, and the first version missed the focused control and marked
  the window's scaled centre instead.
- **The desktop AI marker travels to what it is about to act on.** It used to be dropped on the
  target, so it explained no more than the click did: a cursor that has always been there is not a
  cursor you saw move. `DesktopMarker.show` now walks its window from where it was left — or from
  the real pointer, on its first journey — to the target, drawing the move arrow the whole way, and
  only swaps to the glyph of the action once it has landed. The journey uses the pointer glide's own
  rule, so the two cross the screen together: smoothstep, 0.9 ms a pixel, at least 160 ms and at
  most the budget the driver hands over (`travelMs`, the 520 of `desktop.pointerGlide`). A trip
  shorter than 8 DIP snaps instead. `probe-desktop-marker` samples the crossing and
  `probe-desktop-drag-paint` reads it back in the real Paint window, where the arrow lands and
  becomes the drag glyph before the stroke is drawn.
- **`desktop_drag` draws a line instead of a row of dots.** Asked to draw a line in Paint, the agent
  could only stamp clicks along the path: a click goes down and back up where it stands, so a canvas
  renders one dot each and the line never appears. `desktop_drag` is the gesture that was missing —
  `BeeMouse.Drag` presses at the first point, holds the button while the pointer crosses in 6 px
  steps paced 6 ms apart, and releases on the last point, all inside one C# call because the button
  cannot stay down across two PowerShell invocations. Both ends go through the same guard as a click
  (`pointerGuardPs`, shared so a second pointer gesture cannot be guarded more loosely than the
  first), so a drag that would end over another application is refused before the button goes down.
  The policy gains the `drag` action, granted to every bundled rule that may be clicked and
  backfilled for policies written before it existed (v5), and the desktop marker rises at the press
  point for the whole stroke. `scripts/probes/probe-desktop-drag.*` proves the stroke live against a
  WinForms form that logs every mouse message and paints what it receives: one press held for the
  whole crossing, the delivered moves heading for the target (Windows coalesces 84 steps into ~12
  messages), and ink along the line with none on a parallel control line.
- **`desktop_drag` announces itself with its own glyph: the pointer with a dotted trail.** It was
  raising the click arrow, which says "one click is coming" about a gesture that is three — press,
  travel, release. The drag glyph is the same default pointer in an accent of its own (`#a3e635`)
  with three fading dots trailing behind it, so it reads at a glance as a pointer being moved while
  the button is held; the arrow alone cannot say that, which is why this is the one kind that adds
  to the shared vocabulary's shape as well as its colour. It is the sixth glyph the browser cursor
  and the desktop marker both carry — the browser has no drag action yet, so there it is drawn and
  proven but never raised. `DesktopMarkerKind` gains `'drag'` and the driver passes it with the
  drag; `probe-desktop-marker` reads the drag glyph back off the page with the other five.
- **The AI cursor's click glyph is the default pointer in its own colour, not a crosshair.** A
  crosshair is a shape neither Windows nor a web page ever shows you, so it read as "something is
  being aimed at" rather than "something is being clicked". Every glyph is now a cursor you already
  recognise, carrying the accent of the action it announces: the travel arrow is the default pointer
  in `#4c8dff`, and a click is that same pointer in `#ff4d6d`, anchored on its tip. Both overlays
  are pinned by a test asserting the two arrows are one path and that every glyph is drawn in its
  own accent.
- **The desktop AI marker draws a different glyph per action kind, not only a different colour.** A
  red ring and a purple ring are the same ring in one glance, so the marker now carries the browser
  cursor's five shapes — the default arrow to travel, the same arrow in another colour to click, an
  I-beam to type, a mouse to scroll and a keycap to press a key — anchored on the point the action
  hits and drawn in the same accents. The page moved to `src/main/desktopMarkerPage.ts`, a plain
  string module, so a test can compare its glyph set with the browser cursor's and fail if the two
  ever drift apart. The kind now travels with the marker: the driver passes `'click'` with the click
  it announces, and a kind the page does not know falls back to the click arrow rather than drawing
  nothing. `scripts/probes/probe-desktop-marker.*` reads back, per kind, which glyph the page really
  displays.
- **Every browser action now has its own AI cursor glyph, in its own colour.** The overlay was a
  single blue arrow that pulsed for `click` and `type` only; it now changes shape and accent with
  the action — the default arrow to travel (`#4c8dff`), the same arrow to click (`#ff4d6d`), an
  I-beam to type (`#22d3a6`), a mouse to scroll (`#ffb020`) and a keycap to press a key (`#a78bfa`)
  — each inside a halo ring, with a heavier label and a stronger pulse on the action it announces.
  `scripts/probes/probe-ai-cursor.mjs` drives all five and reads back over CDP which glyph is
  displayed and what colour it paints in.
- **A desktop click now raises an AI marker on its target before the pointer travels.** The OS
  cursor cannot be restyled, so `src/main/desktopMarker.ts` draws the marker as a transparent,
  always-on-top, click-through window centred on the point, coloured per kind and hidden again once
  the travel plus a short hold has passed. It crosses the process line as the `desktop/marker` host
  request, because the service owns the click and main owns the window, and `desktop.pointerMarker`
  (Settings → Desktop) switches it off — backfilled to on for configs written before the field
  existed.
- **The pointer is seen before it acts: a desktop click glides the real mouse to its target, and the
  internal browser's AI cursor now leads every pointer-ish action.** A click used to teleport the OS
  pointer and press in the same instant, leaving the click itself as the only evidence of intent;
  `BeeMouse.Glide` walks the pointer there in eased steps (0.9 ms per pixel, capped at 520 ms) and
  the existing 150 ms settle holds it on the target before `Down`. `desktop.pointerGlide` (on by
  default, Settings → Desktop control) restores the jump. In the browser the AI cursor already led
  `click` and `type`; `hover` and `scroll` now do too, and a keystroke parks it on the focused
  element — a scroll puts it in the middle of the viewport, where the wheel event lands.
- **A right-click inside a browser page is measured rather than assumed: a live probe settles
  whether a native menu is safe before the dock grows one.** Electron emits `webContents`
  `context-menu` only when the page did not claim the event, so a dock menu cannot double up with a
  web app that draws its own, and a CDP right click arms the same gesture window a real one does —
  which means the menu needs no preload and its rows can be gated on the user gesture, exactly as
  `target="_blank"` already is. `scripts/probes/probe-context-menu.*` drives a scratch host over a
  page with no listener, a page that preventDefaults `contextmenu` and draws its own menu, an
  editable field, a link and an agent-issued right click, and reports each case by name.
- **The internal browser closes from its own tab, and asks whether to hibernate the pages or drop
  them.** The Browser tab in the top strip carries the same ✕ as every other tab; while the
  workspace still holds live pages the host asks first — *Hibernate pages* writes each page to
  `<userData>/browser-tabs/<workspace digest>/tab-<id>.json` (url, title, zoom, scroll, owning
  session) and parks the view, *Close browser* drops them, *Cancel* does nothing. There is nothing
  to ask when the set is empty (the dock just closes) or already asleep (the records are simply
  dropped). Hibernated tabs are marked in the dock strip, and reopening the browser rebuilds them on
  demand.
- **A workspace's pages hibernate to disk when you switch away, and come back when you return
  (`browser.hibernateInactiveWorkspaces`, default on).** A set is not flushed while anything is
  still using it — an agent action in flight, its session still working, the page loading, the user
  driving the page, or a tab touched in the last 20 seconds — and the flush retries every 5 s until
  it is safe. Returning to the workspace adopts the records into whatever free tab slots the cap
  leaves, so a restored set can never push a workspace past `browser.maxTabs`.
- **You can take the page back: the address bar, reload, stop and zoom are in the dock.** *Take
  over* turns the address field into a real one (Enter navigates, Esc restores what the agent had
  open) and refuses mutating agent actions until you hand the page back. The reload slot doubles as
  stop while a page is loading, zoom steps 10% at a time with the percentage as a reset, and *clear
  data* wipes the partition's storage and cache — the same thing the new `browser_clear` service
  tool does.
- **The browser's tab strip is a real tablist.** Tabs are `<button role="tab">` with
  `aria-selected`, a roving tab index, ←/→/Home/End to move and Delete or Backspace to close, and
  the close button sits beside the tab instead of inside it; `17-browser.css` gains the focus styles
  they need.
- **`docs/browser.md` describes the sandbox model, the `browser_*` tools, the policy knobs and where
  hibernated tabs live.**
- **A Voice Gallery page: hear any piper voice before downloading it, then install just that one.**
  Piper ships one weight file per voice, so the previous pin of a single voice left a one-entry
  picker. `src/shared/piperVoices.ts` now carries the catalogue the pinned piper build can actually
  load — 77 voices across 30 languages, each pinned to the byte with its weights, its config and
  piper's own published sample — and the manifest requires only the starter three
  (`en_US-lessac-medium`, the default, plus `en_US-kristin-medium` and `en_US-john-medium`), so one
  Install stays ~190 MB instead of ~5 GB. The gallery is a page of its own on the main area, beside
  the Skills & MCP gallery, opened from a **Voices** button in the top bar that appears only while a
  local piper engine reports a catalogue (a kokoro pack or a hosted endpoint has nothing to
  download, so no button and no page): `media.voiceGallery` lists every voice with its language,
  quality and download size grouped under language headings, a filter narrows them by name or
  language, `media.voicePreview` plays piper's sample (sha256-checked, cached in memory, never
  written into the models folder), **Use** picks an installed voice — the same choice the composer's
  dropdown makes — and **Get** calls `media.toolchain.install` with a `voice`, fetching that voice's
  `.onnx` and its `.onnx.json` and nothing else before the picker lists it. Voices whose phoneme map
  maps a diphthong to two codepoints are left out: the pinned piper build refuses them at load time,
  which is 116 of rhasspy's 193 published voices. Each row also names the rate its voice speaks at —
  `16 kHz`, `22.05 kHz`, `44.1 kHz` — read from the voice's own config rather than the quality tier,
  which does not decide it (`fr_FR-tom-medium` is 44.1 kHz, `es_MX-ald-x_low` 22.05 kHz), and a
  one-line legend in the header explains what the tiers and that chip mean.
- **An installed voice pack says which voices it can speak, and every one of them can be heard
  before it is picked.** `media.voice` now reports the local pack as `MediaVoiceState.pack` —
  Kokoro's manifest names, or the piper weight files actually on disk — so the composer picker and
  the *Voice* row in Settings offer real voices instead of the OpenAI-compatible guess, and offer
  nothing while the component is missing. A **Hear** button beside the picker and on each Settings
  row speaks a sample sentence in that voice (`voice.audition`), cutting off whatever was playing;
  hearing a voice never changes the saved choice.
- **Anything in a message copies in one click — text, a code or output block, a table, a picture, a
  chart or a diagram.** Each block now carries a bar naming what it holds and a copy button that
  paints a glyph — a check when the copy landed, a cross when the clipboard refused it — with the
  words kept as the button's accessible name, so one square does not reflow the bar (`output` for a
  fence with no language), a table copies as tab-separated rows a spreadsheet pastes without a
  dialog, a figure copies as a PNG — an `<svg>` chart or diagram has its computed paint inlined
  before rasterizing, so the picture is not black — and every message ends with a "Copy message" row
  carrying its raw Markdown. Pictures needed a path text did not: a new `writeClipboardImage` bridge
  method decodes the data URL in the main process and writes it with `clipboard.writeImage`. The
  pass is re-runnable, so a streaming reply never stacks a second set of controls.
- **Replies may now be up to 32000 tokens (was 8192).**
- **Tool arguments are streamed as they are generated, and the system prompt and history are
  prompt-cached.**
- **`fs_edit` changes a file in place instead of rewriting it whole.**
- **`media_image` and `media_video` accept a reference file.** The model's input modalities are read
  from the provider's catalogue first, so a reference the model cannot take is refused before the
  bytes are sent and billed.
- **Configuration records the edits it auto-saves, so one can be undone.** "Undo Changes" opens a
  "Recent changes" card listing the fields each save moved — a credential is listed there as
  `changed` and never spelled out, and API keys cannot be restored either way. Ticking rows and
  pressing "Undo selected" puts only those fields back, leaving every other edit alone; a new model
  has to be named or removed first. The list is per session and keeps the last 20 entries.
- **Kokoro speaks locally as a second text-to-speech engine, picked by a Settings switch.** piper is
  still the default; a **Local engine** dropdown beside the Voice field in the Media card switches
  between `piper` and `kokoro` and stores the choice as `media.tts.localEngine`, so the preset stays
  *Local (this machine — no endpoint, no key)* either way, an existing configuration keeps piper and
  changing the speaker never means re-picking the provider. A `local:kokoro` preset id written by
  the previous build is folded into `presetId: "local"` + `localEngine: "kokoro"` when the
  configuration loads, so nothing has to be re-picked by hand. Kokoro is a Python program, so the
  toolchain learned to install a component that runs on the shipped interpreter:
  `pip install --target` of pinned `name==version` requirements into the component's own folder —
  removing the folder uninstalls it — with readiness read from the installed `dist-info` metadata
  plus the hash-verified model and voice pack. Nothing is bundled, because the phonemiser it needs
  is GPL-3.0 espeak-ng; the 54 voices arrive with the voice pack and `af_heart` is used unless
  another is named.

### Changed

- **The help catches up with the sample-card picker, the text-size slider and the browser's sleeping
  tabs.** The Settings topic still had the ◐ button in the topbar *cycling* the colour schemes,
  which stopped being true when the button became a panel of sample cards; the topic now describes
  the panel, and the typography section names the 85%–160% text-size slider that sits in Appearance,
  in that panel and in the appearance step of first-run setup. The browser topic gains the tab
  strip, hibernating on a workspace switch and the `browser.maxDownloadMb` ceiling — all of it was
  in `docs/browser.md` and none of it reachable from inside the app.
- **The transcript stays locked to its newest entry, and the pill over it is the lock's off
  switch.** Following new output used to be forgotten on a session switch — scroll up in one
  conversation, open another, and the new one sat frozen mid-history with the lock off — while a
  column scrolled up with nothing new arriving offered no way back at all. Opening or starting a
  conversation now arms the lock again, and the pill appears the moment the reader scrolls up: it
  reads "Jump to the latest message" while nothing has arrived, turns into "New messages" once
  output lands meanwhile, and one click — or sending a prompt — glides to the bottom and locks the
  column to the latest entry again (`renderer/tailPill.ts`).
- **The workspace terminal is a tab on the main area, not a drawer under the chat.** It hung below
  the composer, so opening it stole height from the conversation and the scrollback was pinned to a
  fixed 280px strip. It now opens beside the gallery, the browser and the help: the tab strip
  carries the title, the card fills the pane and the scrollback takes whatever height the command
  line leaves it. The topbar `>_` button, `` Ctrl+` `` and Escape still toggle it and the button
  still shows whether it is up, and the card gained a close control that drops the tab. A repaint no
  longer rebuilds the panel, so a half-typed command survives switching tabs and back. The docs shot
  `terminal-drawer.png` becomes `terminal-panel.png`.
- **The theme button opens a panel of sample cards instead of cycling.** Cycling showed the schemes
  one press at a time, so choosing between them meant remembering what the last one looked like. The
  panel shows a card per scheme — System, Light, Dark and every shipped or user palette in catalogue
  order — each a miniature of the app painted in the scheme it offers, resolved through the real
  stylesheet, so no colour is restated and a palette dropped into `themes/` gets an accurate card on
  the same terms as a built-in. Pressing a card repaints at once and the panel stays open, so
  schemes can be compared side by side; the card in force wears the accent border. Pressing outside,
  Escape, blur, resize and scroll close it, Escape returning focus to the button. `nextThemeChoice`
  / `nextThemeMode` and their tests are gone: nothing cycles any more.
- **A download into the workspace has a ceiling (`browser.maxDownloadMb`, default 256 MB).** A
  download past it is cancelled while it is still being written, the partial file is removed, and
  the refusal is reported once with the limit that stopped it.
- **Opening one tab too many says which tab it cost.** `browser_open` returns the evicted tab ids
  with a note naming the cap, and a later call on an evicted id says the cap is why it is gone
  instead of a bare `unknown tab`.
- **Waiting for a page to settle is event driven.** `did-start-loading` / `did-stop-loading` (with a
  grace period, a quiet window and a timeout) replace the 100 ms poll, and the fixed 200 ms sleep
  after typing is gone, so a snapshot no longer depends on how fast the page is.
- **The app log stamps every line with an ISO timestamp.** The stamp no longer takes the place of
  the printf format string.
- **Every browser session re-arms its own sinks.** The download callbacks belonged to whichever
  caller created the partition first, so a second host on the same partition was never told about
  downloads.
- **The composer's reply-voice controls moved into one voice popup behind a chevron beside the
  microphone, leaving the tool strip four controls instead of seven.** The speak button, the voice
  picker, its Hear button and conversation mode all crowded the same row as the microphone, and in a
  narrow chat column the picker had to cut a voice name down to `en_US-kristin-m`. *Speak replies*,
  the full-width picker, *hear this voice* and conversation mode now open above that button, which
  turns amber while either switch is on, so the strip still answers "is voice on?" without being
  opened. The controls keep their ids and their capability gates — a mode the service would refuse
  stays hidden, inside the popup as before.
- **The Voices page got the gallery layout it was missing: a fixed header, one card per language and
  a row that says what each voice is before what can be done with it.** The pane it opens into is
  often only ~330 px wide, so the header keeps the filter in reach while the 77-voice catalogue
  scrolls under it, the language headings sit on cards that carry their own counts, and quality,
  `default`, `Installed` and `not loadable` became chips beside the name — the actions column is
  verbs only. A voice being auditioned says `Stop` and marks its row, the filter gains a clear (×)
  button and reports how many voices it kept, and an engine with no gallery states its reason in
  place of the list. The topbar button now draws a waveform rather than the speaker-and-waves it
  shared with the audition button, matching the crest on the page it opens. Pinned, the pin stands
  upright with a solid head because the panel holds its column; unpinned, it lies tilted and hollow
  — loose over the chat, dismissed by a click outside. At 13px the amber tint alone was too easy to
  read as the same control.
- **The README now shows the pin in both states.** The pair is captured from a real run — the
  panel's own band, pinned and unpinned — and the capture fails if the two glyphs come out the same,
  so the docs cannot drift back to one picture under two names.
- **The Linux build now emits a `.deb` and a `.tar.gz` next to the AppImage.** AppImage is the
  portable default, but it needs FUSE, which some managed desktops and CI images refuse; the Linux
  target list therefore also builds `beecode_<version>_amd64.deb` for Debian/Ubuntu and
  `beecode-<version>.tar.gz` for every other distribution.
- **A long model list is picked through a searchable picker instead of a native dropdown.** A
  provider can advertise 400+ models, and a native `<select>` popup can neither be typed into nor
  scanned — reaching `deepseek/deepseek-r1-0528` meant scrolling past everything above it. Every
  model field — the top-bar picker, the Models page and the wizard, and the media model override —
  now opens a panel with a filter box over the same list. The query is split into words, the matched
  runs are highlighted, groups with no hit drop out (a group whose name the query spells out stays
  whole), and the ranking is fixed — exact id, id prefix, name after the namespace, substring,
  scattered words — rather than the order the endpoint returned. ↑/↓, PageUp/PageDown, Enter, Esc
  and Tab drive it from the keyboard, the panel flips above the trigger when there is no room below,
  and a footer reports `12 of 431` (or how many of the total the 500-row cap is showing, so even a
  five-thousand-entry catalogue stays usable). Because the trigger is a button now, the catalogue is
  fetched when the picker opens instead of on every repaint.
- **Chat model pickers list only chat models.**
- **Shortcuts reach the desktop again.** The curated CUA driver is now launched as
  `cua-driver mcp --foreground --grant existing-profile`: without `--foreground` the driver accepts
  an input batch, reports it applied and moves nothing, so navigation keys never reached the app;
  `--grant existing-profile` reuses the profile grant the driver already has.
- **The Models page asks an endpoint for its model list once a minute instead of on every repaint.**
- **A reply that keeps getting cut off is retried in smaller pieces instead of ending the turn.**
  After a dropped stream the model is asked to continue with one tool call per reply and each file
  under about 150 lines, and the text received so far is kept. After three drops in a row the turn
  ends with a message naming the cause — the output limit or a dropped connection — rather than a
  raw stream error.

### Fixed

- **The smoke gate now runs against a throwaway home, so it stops writing into `~/.beecode`.** It
  already gave itself a scratch workspace and Electron profile, but `BEECODE_HOME` was left unset,
  so every `npm run smoke` filed its housekeeping sessions into the real session list, granted its
  test app in the real `policy.json`, attached its "Smoke shelf" to the user's knowledge folders and
  put the scratch path back into `workspace.recent` — the source of the leftover `smoke-workspace`
  groups in the rail. The home is recreated per run (`.local/dist-test/smoke-home`) and seeded with
  a config naming the scratch workspace and one fixture skill, so the Skills-card checks no longer
  depend on what the user has installed.
- **A session moved to another folder is now filed under the folder it moved to.** The rail rolls
  sessions up by workspace, but picking a new working directory moved only the session's `cwd`, so a
  conversation working in `D:\AI-Workspace` stayed under the group of the folder it was created in
  (`smoke-workspace`) while its own header showed the new path. Leaving the workspace now makes the
  folder it moved to its workspace — a move inside the workspace keeps the group as before — and a
  transcript an older build stored with the two out of step is re-filed when it is read — the
  conversation itself stays as it is, while the rail's cached index row is corrected in place, so
  the wrong group is gone from the list and from `_index.json` after one read.
- **The transcript stays locked to its newest entry while it grows, not only when a new entry
  lands.** Conversation mode made it obvious: an answer streaming into a bubble that is already on
  screen, the reader's own message, a tool card filling in, an image decoding after it arrived —
  none of those fire a scroll event or resize the box, so the lock claimed to be on while the view
  sat a screen behind and no pill came up to say otherwise. The transcript is now watched for
  growth, and growth re-pins the view while the lock is on; a reader who has already scrolled up in
  the same frame is left where they are, and their scroll turns the lock off.
- **A PDF now fills the box it is opened in instead of stopping 62vh down.** `.doc-pdf-frame`
  carried a viewport-relative height, so in a tall document pane the viewer ended 256 px above the
  pane's bottom edge and left a band of empty background under it. The cap is gone: the frame fills
  whatever holds it — the pane body becomes a column, its bottom inset matching the top one — and
  320px is only the floor for a host that gives it no height.
- **A window with no automation tree now says which state it is in, in one line.** `desktop_invoke`
  and `desktop_set_value` were the only UI Automation calls that did not wait for a lazily realised
  tree, so a WinUI window that had not finished laying out failed at once — and it failed with the
  PowerShell position record, the temp `.ps1` path and the CategoryInfo block, under a message that
  hedged between hidden, minimized and not laid out. All five UIA calls now wait 2.5 s
  (`Wait-AutomationRoot`), the error names the state (`the window is minimized`,
  `the window is hidden`, `the window reports no controls yet (still being laid out, or closing)`)
  and the tool that resolves it, `PowerShellError` carries the message line only (the record stays
  in `stderr`), and PowerShell's wrap at the 120-column pipe width is rejoined. Proven live by
  `scripts/probes/probe-desktop-error.mjs` against a hidden, a minimized, a closed and a working
  window.
- **The browser's AI cursor never actually drew.** Its overlay lives in a *closed* shadow root, and
  `move()` read the root back off the host element — where a closed root is `null` — then returned
  early because it found no `.pointer`. The overlay element existed and stayed parked at its
  off-screen starting position, so `browser.showCursor` had no visible effect. The root is now kept
  in the injected script's own scope, and `hide()` clears it. Found by
  `scripts/probes/probe-ai-cursor.mjs`, which was written to prove the new glyphs and instead proved
  the cursor was invisible.
- **A desktop click no longer refuses itself over one pixel.** `SendInput` normalises an absolute
  target into 0..65535 and Windows rounds it back to a pixel, so the click script's arrival check
  (`Cursor()` must equal `$x,$y`) failed every click on a display layout where that rounding is off
  by one — with the pointer exactly where it was asked to go. The check now allows a single pixel
  and still refuses anything further, which is the case where something really did move the pointer.
- **A link that opens a new window opens as a tab.** The user-gesture arm is taken from input the
  main process actually saw, so a click on a `target=_blank` link becomes a tab while a page opening
  a window on its own is still blocked.
- **A navigation that fails says why.** Chromium's `did-fail-load` code and description reach the
  tab state as `error` instead of an empty view.
- **Pressing Hear no longer throws the Voice Gallery back up the catalogue.** Every state change on
  the page — the sample being fetched, the clip starting, the clip ending, a voice being picked or
  installed — went through a `paint()` that cleared the list and rebuilt all 77 rows, and the
  reader's scroll offset did not survive it: a press of Hear left them ~230 px away from the row
  they had just pressed (measured in the running window). The rows are now built once and restated
  in place (chip, button, label, disabled state) while the voices on screen are the same set in the
  same order, so `clear()` — and with it the jump — only runs for a filter typed or a catalogue
  loaded. The Hear button the keyboard was on is also the same element afterwards instead of a fresh
  one.
- **Get in the Voice Gallery installs the voice again, and the page stops calling a voice installed
  when nothing was written.** `installComponent()` has a fast path for a machine whose binary and
  required weights are already in place — exactly the state every existing piper install is in — and
  it called `installModels()` without the `files` argument, so naming one voice fell back to the
  *required* weights, which were on disk already: zero files fetched, `ok: true`, and the page
  repeating that as the truth. The row stayed `Get` and the composer picker never gained the voice.
  The named files now travel through that path, and `installModels()` keeps fetching the required
  weights beside them when they are missing, so a voice installed on a fresh machine still leaves a
  working engine. The page also reads its note from the reloaded catalogue instead of the call's
  answer, so an install that leaves nothing behind says `did not install`.
- **A local speech clip no longer loses its first word when the audio device was idle.** Both local
  engines speak within 60–160 ms of the start of the clip, so a Windows endpoint that had powered
  down (or a Bluetooth headset re-acquiring, which takes about half a second) spent its wake-up out
  of the opening word, and only when nothing had played just before. Every local clip now starts
  behind 250 ms of silence (`SPEECH_LEAD_MS`), written in one place — `prependSilence()` in
  `src/service/media/wav.ts`, called from `LocalMedia.clip()`, so piper and Kokoro both get it.
  Measured on the real engines, the first audible sample moves from 60 ms to 317 ms (piper) and from
  62 ms to 312 ms (Kokoro).
- **The composer's voice icons appear as soon as the media toolchain is installed, without a
  restart.** `refreshVoice()` is what paints the mic, speak, voice-picker and converse controls, and
  it ran only at launch and on a config save — but whether the `local` preset can run is read off
  disk on every call (`LocalMedia.state`), so installing whisper.cpp or piper (or removing it)
  flipped the gate with nothing repainting the composer, and enabling the experimental media feature
  looked like it had done nothing until beeCode was restarted. The toolchain install/remove
  callbacks now repaint the voice controls, so does a finished `media.toolchain.progress` install
  (which covers an install started anywhere in the app), and a config save awaits the repaint
  instead of firing it off behind the panel's own repaint.
- **The model picker's list is readable again.** Its panel is a column flexbox with a capped height,
  and each option row carries `overflow: hidden` for the ellipsis — which zeroes a flex item's
  automatic minimum height, so 400+ rows shrank to fit and every option collapsed onto its own
  padding, leaving a list of unreadable slivers. Rows, group headings and the empty note are now
  `flex: none`, so a row keeps its full height whatever the provider advertises, and the smoke gate
  measures a painted row against its font size instead of trusting the markup.
- **`npm run verify:installer`, `verify:driver` and `verify:llm` run again.** The three npm scripts
  still pointed at the flat `scripts/verify-*.mjs` paths the harnesses had while they sat next to
  the build scripts; grouping the one-off harnesses under `scripts/verify/` moved the files but left
  `package.json` behind, so each script died at once with `MODULE_NOT_FOUND` and the packaged
  installer went unverified.
- **`npm test` runs the slate suite again on Node 22.** `src/shared/slateServe.test.ts` imports
  `node:sqlite` directly, and Node 22.5–23.3 only loads that builtin behind `--experimental-sqlite`,
  so the bundled test file died at require time with `ERR_UNKNOWN_BUILTIN_MODULE` and took its 13
  tests down with it — the slate host, including the submission sink the whole feature exists for,
  went untested on the very Node version the app ships on. The runner probes its own Node once and
  adds the flag only where it is needed: a Node from 23.4 on has `node:sqlite` unflagged and gets
  none, and one older than 22.5 would not gain the module from a flag either, so the real error is
  still what surfaces there.
- **Installing, updating or reinstalling the cua driver no longer dies on a `Read-Host` prompt.**
  Upstream's Windows installer asks `Read-Host` before it self-elevates via UAC to kill a wedged
  High-IL daemon, and beeCode runs it with `-NonInteractive` under the installer's own
  `$ErrorActionPreference = 'Stop'`, so a machine whose daemon was alive but not answering its pipe
  aborted with `Windows PowerShell is in NonInteractive mode` before anything was installed. That
  one call is now spliced to upstream's `-AutoConfirm` switch — the y/n question disappears, while
  the UAC dialog still appears so the user still consents to the kill.
- **The bundled Python shims are written with a trailing newline again.** The Linux port of
  `fetch-python.mjs` dropped the `\r\n` that ended each `python3.cmd` / `pip.cmd` shim, and
  `python.test.ts` caught it: every shim in `resources/python/` ended mid-line. The writer emits it
  again and the four shims on disk were rewritten to match.
- **The cua driver installer can no longer act on half a download on macOS and Linux.** beeCode ran
  upstream's `curl … | /bin/bash` one-liner as-is, which is right in a terminal and wrong under a
  spawn with no TTY: a connection that dropped mid-download left bash executing the half-written
  script and exiting 0, an empty 200 response did the same instantly, and the script's stdin *was*
  the pipe — so anything in it that reads stdin would swallow the rest of the installer rather than
  wait for an answer. The script is fetched to a temp file first now, refused when it comes back
  empty, and started with `/dev/null` as its stdin, and `curl` gets three retries and a connect
  timeout so a dropped connection is just a retry.
- **A macOS uninstall that needs admin now says so.** Removing the `/Applications/CuaDriver.app`
  bundle an earlier GUI install left behind goes through `sudo`, which cannot ask for a password
  under beeCode: the script's `set -e` dropped the rest of the uninstall, and Settings showed a bare
  exit code with the driver half removed. The failure now names what it needed and the command that
  finishes the job.
- **A Windows package built on a tree that last built Linux no longer ships the Linux whisper.**
  `scripts/fetch-media.mjs` counted a payload as vendored when *any* of the component's known
  executables was present, and that list holds the Windows and the Linux names, so a leftover
  `whisper-cli` satisfied it while packaging for Windows. The payload now has to carry an executable
  the host can start — a `.exe` on Windows, the bare name elsewhere — and is re-fetched otherwise,
  the way the Python runtime already re-vendors when the platform differs.
- **`npm run smoke` no longer needs a workspace folder to be configured.** With none open the app
  covers the whole UI with the workspace gate, so the slate, gallery, settings and dock checks
  measured that gate instead of the layout they are about and failed on a machine that had never
  picked a folder. The run now points the app at a throwaway workspace under `.local/dist-test/`,
  which also keeps the smoke slates and preview files out of the folder the user actually has open;
  `BEECODE_WORKSPACE` still wins when the caller names one.
- **The Media card's dropdowns now find OpenRouter's audio models.** OpenRouter names its audio
  models like its chat models (`google/gemini-2.5-flash-lite`, `openai/gpt-audio`,
  `google/lyria-3-clip-preview`), so the id pattern the rows narrowed by matched none of the 490
  entries the endpoint advertises and the rows read as if the endpoint served no speech model at
  all. A listed model is now matched on what its catalogue entry declares too: audio in for speech
  to text, audio out for speech synthesis, that modality out for images and video.
- **OpenRouter's image, video and audio models now reach the Media rows.** The plain `GET /models`
  is its text catalogue: a generation model is only listed under the `output_modalities` filter the
  site's Image / Video / Audio tabs count, so the rows saw 2 of the 37 video models and 15 of the 78
  image models. `models.list` now merges those three listings into the one it reports (591 ids
  instead of 490 on the live catalogue) and unions what each declares. A name that only looks like a
  family no longer wins either: `black-forest-labs/flux-3-1-video` is not offered as an image model,
  and `kling` no longer reaches into `thinkingmachines/inkling`.
- **A reply cut off mid-stream no longer ends the turn with `Error: terminated`.**
- **Copy buttons work under WSL.**
- **Browser workspaces under WSL no longer split by letter case.**
- **The Models page no longer saves itself in a loop, and a new model is kept once it has a model
  name.**
- **The setup wizard no longer sticks on "No model is configured yet." after a model has been
  saved.** `config.set` answered with the raw config, whose presets carry no `hasKey`, while
  `config.get` reports the flag — so the copy the renderer kept after "Use this model" said every
  preset was keyless and the step's Continue stayed disabled, on an OpenRouter sign-in and a pasted
  key alike. Both calls now answer with the same view, which also restores the key badge on the
  Models page after a save.
- **A sign-in started from Configuration → Models survives the page repainting.**
- **On Linux, a run notification is skipped when no notification service is running.** Electron
  reports notifications as supported on Linux even with no `org.freedesktop.Notifications` on the
  session bus, so every run notice logged libnotify proxy and D-Bus `ServiceUnknown` errors while
  being dropped anyway.

## [0.3.6] - 2026-12-23

### Added

- **Every release now publishes a Linux AppImage beside the Windows installer, and beeCode updates
  from it.**
- **Update checks follow the platform they run on.**
- **On Linux an update replaces the AppImage instead of running an installer.**
- **Chat verbosity: Settings → Appearance decides how much the Chat tab paints.**
- **The CUA desktop driver is one click away, and it manages its own install.**
- **Files and images can be pasted straight into the chat.**
- **Housekeeping runs on its own and turns the audit log into allow-list advice.**
- **Old sessions are archived instead of accumulating.**
- **The rail can search sessions.**
- **Housekeeping's own session is hidden under "Background".**
- **beeCode builds and runs on Linux.**

### Changed

- **A launch now explains itself instead of opening on a blank window.**
- **The title bar names the running build.**
- **Settings → Tools is a list of collapsible groups instead of one long scroll.**
- **Session titles are 120 characters instead of 60.**
- **The workspace root is source-only again: generated output now lives under `.local/`.**
- **Throwaway output in a session now goes to `.beecode/tmp/` instead of the workspace root.**

### Fixed

- **A quiet chat no longer swallows the media a tool just made.**
- **A file attached from outside the workspace no longer arrives as an error first.**
- **A step that only called tools no longer leaves an empty row in the transcript.**
- **The Settings → Models preset card reads in order and no control overlaps another.**
- **The CUA adapter speaks the surface `cua-driver` 0.84 actually publishes.**
- **The app is usable about two seconds after launch instead of ten or more.**
- **The chat no longer looks dead while a turn runs.**
- **The Housekeeping panel no longer jumps to the top.**
- **Long titles no longer spill out of the Housekeeping cards.**

## [0.3.5] - 2026-12-21

### Added

- **Generated media is shown in the transcript instead of only naming its file.**
- **Provider sign-in callbacks are caught on the machine that started them.**

### Changed

- **The Media card asks a provider's endpoint again when the preset behind it changes.**

### Fixed

- **Packaging or promoting a slate no longer fails with "is outside the workspace".**
- **Transcript entries keep their height as a conversation grows.**
- **OpenRouter sign-in finishes instead of failing with "Invalid code_challenge_method".**
- **Settings → Models reads as a form again where it used to print over itself.**

## [0.3.4] - 2026-12-20

### Added

- **The experimental media settings have a Configuration page of their own.**
- **The microphone's noise cancellation and sensitivity are now settings.**
- **Speech to text and text to speech can now run on this machine — whisper.cpp and piper, no
  endpoint and no API key.**
- **View, play and manage generated media inside the app.**
- **Speech and media tooling ships with the installer, or installs itself on first run.**
- **Pick the voice replies are spoken in.**
- **Voice replies start speaking while the answer is still being written.**
- **Conversation mode: speak, pause, and hear the answer — hands-free.**
- **An experimental media pipeline: speech to text, text to speech, image and video generation — off
  by default, and invisible until it is turned on.**
- **Experimental voice mode: talk to the agent, and hear it answer.**
- **Holding "+" asks which workspace the new session belongs to.**

### Changed

- **Installing a media component now fetches its model weights, so a fresh Install ends with a
  working engine.**
- **The voice gate, the media tool cards and the settings card know the local provider.**
- **The topbar has one column switch instead of two, and it is a hamburger that turns into an X.**

### Fixed

- **A working local provider is no longer listed as `local (missing)`.**
- **Piper installs speak as soon as they finish.**
- **The media-playback help text describes what the app actually does.**
- **The Files tab can walk back up out of a session folder, play its media, and hand it to
  Explorer.**
- **The transcript keeps following a streaming answer while the composer grows.**
- **A repaint no longer throws the page back to the top.**
- **The offset is put back over the browser's own nudge, not only when it reads 0.**
- **A refused or failed tool call now shows the invocation that failed.**
- **An edit made in Settings while a save was in flight is no longer lost.**
- **A tick on an external CLI agent is no longer undone by a repaint.**

## [0.3.3] - 2026-12-19

### Added

- **A generated document belongs to the user, not to the library that wrote it.**
- **The stamp sits at the plugin host, so no writer can slip past it.**
- **A leaked author is reported, not shipped quietly.**
- **A skill installs as a package, or says what is missing.**
- **Sign in to a provider instead of pasting an API key.**
- **The model field is a text box *and* a dropdown of what the provider reports.**
- **Independent read-only tool calls of one turn run at the same time.**
- **Two curated gallery entries put a desktop driver one click away.**
- **A help topic for computer use.**
- **`cua` as a desktop driver, backed by `cua-driver`.**
- **An MCP server that looks like a desktop driver is no longer trusted to grade its own homework.**
- **A flow that keeps repeating can be reviewed and turned into a skill.**
- **A subagent can be granted the internal browser — and only what it was granted.**

### Changed

- **The docs and their screenshots show the app the six-step wizard and the split settings nav
  actually ship.**
- **The memory notes are documented where they are shown.**

### Fixed

- **An allowed app that installs off `PATH` is found again.**
- **A flowchart’s dotted link keeps its label when it is written without spaces.**

## [0.3.2] - 2026-12-18

### Added

- **The first-run wizard ends by asking how the app should look.**
- **How workspaces work is explained where the folder is chosen.**
- **The glyph-only buttons now say what they are.**

### Changed

- **Settings is a menu of sections instead of one long page.**
- **The smoke run presses a colour scheme and reads the workspace guide.**

### Fixed

- **The Help tab keeps the reader’s place.**
- **The Scheduled runs page keeps what you typed, and refuses a schedule that can never fire.**

## [0.3.1] - 2026-12-16

### Added

- **The SharePoint sign-in form asks for the app registration id, so no environment variable is
  needed.**
- **SharePoint without a wallet entry: one sign-in instead of five technical fields.**
- **A refused Microsoft sign-in now says who has to act, and hands over the approval link.**
- **Extensible themes: a palette catalogue layered on the light/dark base.**
- **A palette can ask for frosted glass.**
- **Eleven more shipped palettes: the AetherOS set.**
- **Palettes can name their own typography.**
- **A new objective archives the old goal and the steps it ended on, instead of wiping them.**

### Changed

- **The Safe Wallet is its own Configuration section, behind Developer mode.**

### Fixed

- **`npm test` finishes again in a terminal, and the suite runs in about half the time.**
- **A SharePoint library knowledge source now names the credential it is missing.**
- **The admin-approval link actually opens Microsoft's consent page.**
- **A signed-in SharePoint source really reaches Graph, and the tests prove it end to end.**
- **The Help tab no longer turns its article into a one-character-wide column.**

## [0.3.0] - 2026-12-15

### Added

- **Replies can be dialled from terse to verbose, in first-run setup and in Configuration.**
- **Developer mode opens the Console.**
- **A session in the rail shows at a glance that it has slates.**
- **A session in the rail also shows that it has a browser tab.**
- **A live slate opens in the user's own browser.**
- **The transcript draws diagrams, SVG and images instead of printing their source.**
- **A subagent's memory write is now a proposal, not a note.**
- **The prompt says what is in each attached knowledge folder.**
- **Workspace notes are visible to the user, not just to the agent.**
- **Notes can be deleted, every scope has a ceiling, and a note write is a real mutation.**
- **A replaced note says what replaced it, and notes can be linked.**
- **A note about a file comes back when the agent opens that file.**
- **Skills and memory notes are read by one scanner.**
- **MCP servers and skills can be added straight from the chat.**
- **Skills are edited inline instead of recreated by hand.**
- **Skills installed while the app is running are picked up without a restart.**
- **A Safe Wallet holds the credentials remote folders need.**
- **Authenticated remote folders: Basic, API key, JWT, two-step sign-in and SharePoint.**
- **Files dropped on the Files tab visibly land.**
- **`npm run manual:check` drives the real app over the debugger for the flows only Electron can
  prove.**
- **A help system, in the app and over MCP.**

### Changed

- **The transcript no longer drags you back to the bottom while you read it.**
- **A message now appears where the action that raised it happened.**

### Fixed

- **The chat stays put in the single-panel layout while browser pages are open.**
- **A live slate can be run again after it was closed once.**
- **The gallery shows its Skill Categories, titled, above the market list.**
- **A Safe Wallet entry now signs in to a private `git` knowledge source.**
- **The prompt hint no longer runs across the attach and send buttons.**
- **The floating side panel no longer covers the composer.**
- **A portal sign-in keeps its model when the app restarts.**
- **Editing a permission no longer shuffles the app list.**
- **Signing in to the LLM portal from the first-run wizard connects it.**
- **The model chosen in the wizard is the model the app shows.**
- **Raising the step limit continues the stopped turn straight away.**
- **`config.json` is replaced, never truncated.**
- **The first-run wizard no longer opens on a step that is already answered.**
- **The README screenshots are taken through the debugger instead of `capturePage`.**
- **The Memory panel's notes folder opens.**
- **A running slate no longer buries its own controls, so "open in browser" is there.**
- **A live page comes back after the user looked at the chat.**
- **The Slates tile offers "open in browser" for the page it started.**
- **"Open in browser" is finally where the default setting can reach it.**
- **A slate opens live again after the first time.**

## [0.2.3] - 2026-12-14

### Added

- **`npm run docs:screenshots` captures the wizard's last two pages too.**
- **A first-run wizard asks for the three decisions the app cannot make alone: the workspace, the
  model, and the mode sessions start in.**
- **`npm run styles` guards the stylesheet structure.**
- **Setup offers no sample models: the model page is a sign-in, or a provider and its key.**

### Changed

- **No model presets ship any more, and an empty `models` list is valid config.**
- **The renderer stylesheet is split into layered modules instead of one 3,200-line file.**
- **Spacing, radius, type size and z-index come from named scales.**
- **Secondary type sizes move from 11px to 12px, and focus rings share one `--focus-ring`.**

### Fixed

- **A smoke probe that throws no longer hangs the gate.**

## [0.2.2] - 2026-12-08

### Changed

- **The gallery tab is remembered across launches.**
- **The internal browser bar is two fixed rows, Chrome-style.**

### Fixed

- **A parked workspace chip switches back to that workspace.**
- **The gallery's category row no longer looks empty while it is loading.**

## [0.2.1] - 2026-12-08

### Added

- **The internal browser can be pointed at — several times before sending.**
- **A live slate page takes marks as well.**
- **A created slate announces itself and is lit up where it is listed.**
- **The gallery's card has an Installed pane.**
- **Workspace files and folders answer a right-click.**
- **A run that needs you reaches you when beeCode is not the window in front.**
- **A scheduled run starts in the folder you choose.**

### Changed

- **The Gallery tab toggles.**
- **Dual-panel mode no longer offers a Chat tab.**

### Fixed

- **The side panel's resize grip no longer sits on top of the column beside it.** A grip is a 10px
  strip on the column boundary, so half of the neighbouring list's scrollbar answered the drag
  instead of the scroll.
- **Collapsing both side columns at once no longer leaves the collapsed rail's 240px track behind.**
  The rail kept a dead strip beside the workspace.
- **The workspace path sits under the session title.**
- **Open in Explorer opens something.**
- **The dependency alerts the build toolchain can clear in-range are cleared.**
- **The 17 alerts that remained are closed by lifting the vulnerable majors, not the builder.**

## [0.2.0] - 2026-12-07

### Added

- **The skill gallery is fed by a published snapshot and can be browsed by category.**
- **A gallery download reports how far along it is.**
- **The gallery opens from the top bar and its list scrolls and pages as you browse.**

### Changed

- **The gallery no longer reads agenticskills.io or skills.sh.**

### Fixed

- **The smoke's slate probe opens its own seeded slate instead of the first one listed.**
- **The smoke report shows the gallery's real category names.**

## [0.1.9] - 2026-12-04

### Added

- **A skill from the gallery installs through a wizard, and skills.sh is a second catalog.**
- **Browser tabs belong to a workspace, and the dock shows which workspaces hold them.**
- **LLM configuration can come straight from an LLM access portal.**
- **A knowledge source can be a URL, a WebDAV folder or a git repository.**
- **The MCP & Skills catalog is cached on disk, and the gallery paints as it loads.**

### Changed

- **The Skills & MCP gallery is a main-area tab.**
- **Opening a page splits the main area; turning the split off makes the page a tab.**
- **The session bar carries one folder control instead of two.**
- **A rendered document follows the app's colour scheme instead of carrying a theme switch of its
  own.**
- **Settings calls `agent.workingDir` the *agent working directory* and says what an empty field
  means.**
- **The session's workspace is printed under its title.**
- **The gallery loads one catalog at a time and shows what each is doing.**

### Fixed

- **A menu opened over the settings sheet is no longer buried by it.**
- **An open menu is no longer painted behind a native page.**
- **A pinned agent working directory is no longer lost on a workspace switch.**
- **Switching the workspace folder now reaches the internal browser.**

## [0.1.8] - 2026-12-03

### Added

- **Installing a gallery MCP server is a wizard that ends in a handshake, not a click.**
- **A definition that did not start can be removed again.**
- **The gallery installs npx-shaped entries on our side.**
- **Settings gains an MCP & Skills gallery backed by agenticskills.io.**
- **A slate can be packaged into a deployable archive.**
- **Every archive ships `serve.mjs`, the host it needs to be deployable.**
- **A session can be forked, and the fork shows up as a thread of its parent.**
- **Downloading an update runs in the background, and the installer starts itself.**
- **The main area can be split: the chat on the left, the page on the right.**
- **The right-hand panel slides out and pins.**
- **A screenshot can be kept, not just looked at.**
- **Screenshots can be masked, not just taken.**

### Changed

- **A gallery MCP install reports what the server did.**
- **A gallery collection asks before it seeds a pack.**
- **New Session (+) asks where the session starts.**
- **A live slate is no longer capped at 200 submissions.**
- **A packaged archive collects in bulk: the fixed 200-row ceiling is gone.**
- **A promoted slate is now an app of the workspace, not a copy in the tree.**
- **The archive's host sinks to SQLite instead of a log.**
- **The split is even, keeps the chat history, and remembers the width you give it.**
- **The side columns tuck themselves away instead of overflowing a small window.**
- **A screenshot is a mutating tool now.**

### Fixed

- **A tool that is installed but off the app's PATH is found again.**
- **A start that failed names the program it could not find.**
- **A gallery page's stand-in argument is caught before the install, not after it.**
- **The server a wizard just added is no longer an orphan card.**
- **Two installs in a row no longer double every MCP tool.**
- **The session bar drops words instead of overlapping them.**
- **The side panel no longer comes out behind the internal browser.**
- **The archive host stops documenting its three gaps and closes them.**
- **The way back to a tucked side panel stays clickable over the browser.**
- **A tucked side panel no longer keeps a strip of the browser for itself.**
- **The slide-out side panel is painted over the browser, not behind it.**
- **The input cannot be pushed out of the window by the browser dock.**
- **An unpinned side panel can be brought back.**
- **A slate tile keeps its buttons inside the card.**
- **The chat stops hugging the window edge when the columns are away.**
- **The composer no longer goes dead while the agent works.**
- **The switches in Settings → General show that they were clicked.**
- **Light mode is readable again wherever a surface floats over the page.**
- **A light desktop no longer opens a dark window.**
- **The release notes in the update dialog end on a whole line.**
- **`npx`-shaped MCP servers start on Windows again.**

## [0.1.7] - 2026-12-01

### Added

- **What's new after an install, and what is in the next release.**
- **Dropping onto the Files panel says where the file lands.**
- **Open the workspace folder in Explorer.**
- **Light and dark for the whole app.**

### Changed

- **The Files tab follows the disk.**
- **The model picker lists what the providers actually offer.**
- **Every native page now obeys one overlay rule, and a new host cannot opt out.**

### Fixed

- **Hiding both side columns no longer empties the window.**
- **A "Download document" button that opens a new window now downloads in the dock.**
- **The topbar no longer comes apart when the window is narrow.**
- **Agent badges in the Subagents panel are pills again.**
- **The internal browser's page no longer lands on top of the plan panel or a dialog.**
- **A live slate page no longer floats over its pane — or through a dialog.**

## [0.1.6] - 2026-12-01

### Added

- **The agent can switch the user agent itself when a site insists.**
- **Middle-click closes a document tab.**

### Changed

- **The internal browser stops announcing itself as Electron.**
- **The topbar is drawn, not typed.**

### Fixed

- **The smoke gate no longer disturbs the desktop.**

## [0.1.5] - 2026-11-30

### Added

- **`ocr_screen` captures and reads the screen in one step.**
- **Plugins can capture the screen.**
- **An OCR plugin, with the model as fallback.**
- **A project skill can be made global.**
- **A slate runs live as soon as it opens — as a setting.**
- **A dock tab closes on middle-click, and you can turn that off.**
- **You can open the internal browser yourself, the way you open the Terminal.**

### Changed

- **OCR: the chain now finds tesseract, retries before escalating, and says when it was cut off.**
- **The Files tab no longer carries its own little preview.**
- **Workspace files follow the session you open.**

### Fixed

- **Open in the Slates tab did nothing.**
- **The agent can drive the browser while the dock is minimized or another tab is in front.**

## [0.1.4] - 2026-11-25

### Added

- **beeCode says when a newer installer has been published.**

### Fixed

- **The live page attached to nothing — `ERR_FAILED (-2)`.**
- **The smoke gate can no longer pass on that failure.**

## [0.1.3] - 2026-11-25

### Added

- **A self-contained slate can be live.**
- **A slate can be exported as a mini-app, and the contract is written down (slates, export).**
- **Reference host: `scripts/slate-host/mini-app-host.mjs`.**
- **A live slate can post its own form back to the app (slates, submit sink).**

### Changed

- **A plain workspace `.html` file now gets the live page too, not just a slate.**
- **A slate's document tab now runs the page instead of merely describing it.**
- **Permissions: apps are now added by picking them from a list of installed applications.** Start
  Menu shortcuts are resolved to the program file, instead of typing an `.exe` name.
- **The mode selector reads as a decision instead of prompt vocabulary: Ask first · Plan only · Work
  on it · Hands off.** It was ask / plan / act / autonomous; every mode carries a one-sentence hint
  on hover and the same labels in the default-mode and schedule pickers.
- **The permissions page and the approval prompt are written for a non-technical user.**
- **Switching session now re-points the slate surfaces too (slates, panel).**
- **Pinned the one vulnerable build dependency (minimatch, GHSA-g3hv-75wg-m249).**

### Fixed

- **An interactive html slate no longer previews as a blank pane.**
- **The three long-standing smoke failures are fixed, and none of them was an app bug.**

## [0.1.2] - 2026-11-24

### Added

- **A slate version can record what it was built from, and be refreshed (slates, recipes).**
- **A live slate now runs — in a sandbox of its own (slates, Tier B part 2).**
- **A slate can carry a consented origin allowlist (slates, Tier B part 1).**
- **A bundled Python runtime — with venv and pip — and one executable resolver for the whole app.**
- **Slates, phase 3 — the pipeline.**
- **Slates — a document the agent writes into its own tab instead of the transcript.**
- **Knowledge folders — shared, read-only shelves a workspace can read.**

### Fixed

- **An upgraded install kept denying the Python it ships.**
- **Quoted arguments in `shell_run`.**

## [0.1.1] - 2026-11-23

### Added

- **The Files panel previews documents, pictures, tables and logs.**
- **The file tools can also delete, move and create directories.**
- **Every tool can be switched off, not just gated.**
- **Both side columns size and hide on their own — and come back.**
- **Scheduled runs, from chat or from the settings dialog.**
- **Model is a dropdown fed by the endpoint.**
- **The API-key env var is optional, and now says so.**
- **Rendered Markdown and HTML in the Files preview.**
- **Documents and the browser open as main-area tabs.**
- **Workspace terminal.**
- **Install a skill by dropping it on the Skills card.**
- **Install a skill from a URL.**
- **One-click step-limit bump.**
- **`pi` agent.**
- **Settings can configure the whole app.**
- **Concurrent sessions.**
- **Workspace explorer.**
- **Workspace switcher and history.**
- **Per-workspace browser session.**
- **The goal panel can be minimised.**
- **A right-click menu on dock tabs.**
- **Delete a skill from the Skills card.**
- **Install a plugin in one step.**
- **Attach files to a prompt.**
- **Drop files onto the window to copy them into the workspace.**
- **The browser can download — into the workspace, and only there.**
- **The session rail rolls up per workspace.**

### Changed

- **The right column keeps the session, not the app.**
- **The chat composer gives its space back to the conversation.**
- **The application icon is the new beeCode mark.**
- **The version comes from `package.json`.**

### Fixed

- **The internal browser hid tabs past the first few.**
- **The main-area tab strip jumped back to the first tab on every document open.**
- **Driving the browser no longer forces the browser dock on screen.**
- **The Workspace Files view and the skill drop-zone were refused by the main process.**
- **Every panel started empty because boot was refused one RPC.**
- **The Subagents tab listed agents it could not delegate to.**
- **Ticking an external agent silently rewrote its label and args.**
- **A new session forgot the mode you were using.**
- **The prompt could be pushed out of view by the internal browser.**
- **The external-agent enable toggle did nothing.**
- **The Workspace Files view went stale.**
- **A truncated installer shipped as a working build.**
- **Plugin tools were never offered to the model.**
- **`pdf_generate` with `open: true` never showed the PDF.**
- **Saving external agents.**
- **The smoke check raced the first paint.**
- **The prompt you just sent is echoed in the transcript.**

## [0.1.0] - 2026-11-19

### Added

- **Plugins.**
- **Internal browser.**
- **MCP servers.**
- **Skills.**
- **New RPC methods.**
- **Editing MCP servers from that panel.**
- **A working directory per session, picked from the header.**
- **Markdown rendering proper.**
- **Charts from a fenced block.**
- **The system prompt names both capabilities, so the model knows what it may emit.**
  `src/service/llm/prompts.ts` documents which Markdown constructs and which chart spec are
  available.

### Changed

- **Electron 42.11.16, and Node >= 22.12 with it.**
- **Policy scoping follows the session, not the process.**
- **The Electron smoke now covers the Markdown and chart path, not just the unit tests.**
  `scripts/smoke.mjs` sends a sample assistant message through the real sandboxed renderer and
  asserts that the heading, list item, table row and chart element all came out.
- **`session.setCwd` and the Markdown/chart pipeline are documented.** `docs/service-protocol.md`
  documents the request, its response and its error cases; `docs/architecture.md` describes the
  pipeline and the DOM-free chart builder.
- **Caller-visible changes in the desktop tools.**
- **The release is verified end to end.** `tsc --noEmit` is clean, the new `markdown.test.ts` and
  `chart.test.ts` suites pass, the policy suite covers the extra-root grant and an out-of-root
  escape, the service end-to-end suite accepts a valid `setCwd` and rejects a missing folder, and
  build plus Electron smoke are green.
- **The Windows driver has its own page.** It is `docs/windows-driver.md`.
- **The README diagrams and screenshots were brought up to date.**

### Fixed

- **The desktop-observation layer can prove what it did, so "ok" means the window changed.**
- **`desktop_launch` reports the window, not the spawner.**
- **`desktop_screenshot` captures the window itself.**
- **Text is read back, so a mutation is verifiable.**
- **`desktop_ui_tree` is deterministic.**
- **Mutations prove their target before sending anything.**
- **`desktop_list_windows` builds both results from a single enumeration.** The filtered set is
  always a subset of the unfiltered one at the same instant.
- **`ask_user` actually asks.**
- **`todo_write` no longer stores an unrecognised status verbatim.** An invalid value falls back to
  `pending` instead of entering the session state as-is and rendering as an unknown class.
- **`fs_read`'s `maxBytes` schema default is now the value the handler enforces.** 262144 is the
  real truncation limit, and that is what the model is told.
