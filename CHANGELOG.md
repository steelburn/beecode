# Changelog

All notable changes to beeCode will be documented in this file.

Each release groups its entries under **Added**, **Changed** and **Fixed**. An entry opens
with a bold sentence naming what changed and then explains why it changed, so a release can
be read without the code. `[Unreleased]` holds work on `main` that has no release yet.

## [Unreleased]

### Anthropic-format requests

- Replies may now be up to 32000 tokens (was 8192). One that still hits the limit is retried in smaller pieces, and a half-written tool call is not run.
- Tool arguments are streamed as they are generated, and the system prompt and history are prompt-cached. An endpoint that refuses either gets the request without it.

### Fixed

- **A reply cut off mid-stream no longer ends the turn with `Error: terminated`.** beeCode keeps
  the text that arrived, asks the model to continue in smaller pieces, and gives up with an
  explanation after three recoveries in a row.
- **Copy buttons work under WSL.** The renderer's `navigator.clipboard` is refused under WSL,
  so Copy failed. Copy now goes through Electron's clipboard in the main process (a
  `beecode:clipboard-write-text` IPC call, exposed as `bridge.writeClipboardText`) and tries it
  first; when that bridge is absent the browser fallbacks still run.
- **Browser workspaces under WSL no longer split by letter case.** WSL reports `linux` as the
  platform, but a Windows drive mounted at `/mnt/<drive>` is case-insensitive. `/mnt/d/Work` and
  `/mnt/d/work` were treated as two workspaces, each with its own cookies and Downloads tabs.
  Those paths are now case-folded, using a new `isWslDriveMount()` helper; Linux home paths stay
  case-sensitive.
- **The Models page no longer saves itself in a loop, and a new model is kept once it has a
  model name.** A repaint ended by marking the draft unsaved, which armed the auto-save, so
  the tab saved, repainted and saved again every few hundred milliseconds — and the churn
  destroyed whatever was being typed. A repaint now only writes the note, an unfinished card
  or an unsent key keeps the draft across one, and the auto-save waits while a field has
  focus. A preset needs a model name before the config carries it, so an unfinished card stays
  on screen instead of vanishing with the save.
- **A sign-in started from Configuration → Models survives the page repainting.** The flow is
  held outside its row, so the code box, a half-typed code and Cancel are still there after an
  auto-save repaints the tab.

### Added

- **`fs_edit` changes a file in place instead of rewriting it whole.** Until now the only
  write tool was `fs_write`, which replaces the entire file: a three-line change meant
  re-emitting every line, so models reached for an edit tool that does not exist
  (`fs_edit`, `edit_file`) and spent a turn on the refusal. `fs_edit` takes `oldText` and
  `newText` — `oldText` must occur exactly once unless `replaceAll` is set, nothing is
  written when it is missing or ambiguous, and the error names the lines that clash. Line
  endings follow the file, so a snippet pasted in LF form still lands in a CRLF file, and
  `fs_write`'s description now points at `fs_edit` for partial changes.

- **`media_image` and `media_video` accept a reference file.** `media_image` can edit an image
  from a reference (multipart `/images/edits`), and `media_video` can take one as
  `input_reference`. The reference is policy-gated, and a request is refused before it is sent
  when the model lacks the matching input modality; the modality is read from
  OpenAI-compatible and OpenRouter-style model metadata. A non-JSON provider response returns
  a clear error instead of a parse failure.

### Changed

- **Chat model pickers list only chat models.** ASR, TTS, image, video and embedding models
  cannot answer a message, so they are now hidden from the chat pickers.
- **The Models page asks an endpoint for its model list once a minute instead of on every
  repaint.** The reported list — or its warning — is reused for 60 s; **Refresh** and picking
  another preset still probe.

- **Shortcuts reach the desktop again.** Without `--foreground` the CUA driver answers a shortcut
  with `background_unavailable`, so only navigation keys got through. The MCP launch now passes
  `--foreground`, which lets shortcuts take focus and send input.

## [0.3.6] - 2026-12-23

### Added

- **Every release now publishes a Linux AppImage beside the Windows installer, and
  beeCode updates from it.** Until this version a release carried
  `beeCode.Setup.<version>.exe` alone, so a Linux user had to build the AppImage
  themselves to get the app at all. The same tag now ships both artifacts, each built on
  its own host.

- **Update checks follow the platform they run on.** The installer pick was written for a
  Windows-only release: it took the `.exe` asset and nothing else, so on Linux **Download**
  would have fetched an installer the machine cannot run. It now picks the asset this
  platform installs from — the `.exe` on Windows, the `.AppImage` on Linux — and returns
  nothing for a platform the release publishes nothing for, which leaves the release page in
  the browser as the way to get it.

- **On Linux an update replaces the AppImage instead of running an installer.** The
  downloaded AppImage is staged in the running one's folder and renamed over it — the one
  write that cannot leave half a binary behind, and one that works while the old file is
  still mounted — then started in its place. A folder that refuses the write leaves the
  running AppImage untouched and says where the download is.

- **Chat verbosity: Settings → Appearance decides how much the Chat tab paints.**
  *Quiet* keeps the answers, the slates, the failed cards and any card that carries a media
  preview, and hides the rest,
  *Normal* is the transcript as it was — every tool card collapsed to its one-line head —
  and *Detailed* opens every card so the arguments and the result read in the flow. A press
  repaints the transcript at once, and the choice is remembered per window beside the colour
  scheme, so it stays a display preference and never reaches the service. Reply verbosity is
  a separate setting in Configuration: this one changes what is shown, not what is written.

- **The CUA desktop driver is one click away, and it manages its own install.** The `cua`
  driver hands every `desktop_*` call to an external `cua-driver` binary, so picking it while
  the binary was missing only made the tools fail a call later, and picking it after a manual
  install still waited for a restart. **Settings → Desktop → Cua driver** now shows the
  version it found and offers *Use the CUA driver*: it installs the binary if it is absent,
  switches the driver on the spot — no restart, and the `desktop_*` tools already registered
  follow it, because the driver is swapped inside the live controller instead of replacing it
  (a new controller left those tools driving the previous driver). The same
  card installs, updates, reinstalls and removes the driver through upstream's own installer
  and uninstaller (beeCode writes neither) and paints their output line by line; a run that
  exits 0 without changing the machine is reported as a failure, and a `cua-driver` the
  adapter cannot find now says how to install it instead of echoing a spawn error. A
  `desktop` block written straight into `config.json` — a hand edit, or another tool
  rewriting the file — is adopted by a file watch instead of waiting for the next start, so
  both routes to the switch are live.

- **Files and images can be pasted straight into the chat.** Dropping a file on the composer
  attached it, while the clipboard — the way a screenshot actually arrives — did nothing: a
  picture copied from a screen or a browser carries no path, only bytes, and the renderer cannot
  write a file. A paste now works either way. A file copied in Explorer keeps its path; bytes go
  to a scratch folder through the main process (`src/main/pastedFiles.ts`) and are imported like
  any other attachment, so the copy into the workspace and the transcript chips are the ones a
  drop already produces. A pasted picture also keeps its pixels (`src/renderer/pasteFiles.ts`),
  so a vision model sees the screenshot without spending a tool call on it, and it rides the chip
  row with a thumbnail exactly like a marked area of a page. Text still pastes into the box.

- **Housekeeping runs on its own and turns the audit log into allow-list advice.** A
  background pass — once a day by default, the cadence set in its panel — reads the audit log,
  the session transcripts, `service.log` and the live policy, and looks for the patterns that
  cost the user time: a command the policy refused that was then worked around with another
  tool, a target that keeps failing, an allow-list entry nothing has touched in 90 days.
  Refusals are counted per command family, never per audit line, so a single refusal is not a
  recommendation: the family has to repeat, and the edit it proposes is the family's prefix
  (`copy `, `curl `) rather than the one refused line, which is what the allow-list's prefix
  match actually needs. Each recommendation carries the audit lines behind it and Apply /
  Dismiss buttons, and nothing is applied without the user. Signals reach the model only as a
  bounded, redacted digest (6000 characters, secrets masked, command lines clipped to 150
  characters) and only when "Let the model phrase" is on — the local rules produce the same
  recommendations without it. A suggestion dismissed once returns flagged, dismissed twice
  moves to "Dismissed twice", where it can be undone.

- **Old sessions are archived instead of accumulating.** The Housekeeping panel proposes the
  sessions idle past the retention horizon (30 days by default), zips them into
  `sessions/archive/YYYY-MM.zip` and takes them out of the rail — nothing is deleted. Archived
  sessions are listed under **Archived** with a Restore button and appear in the rail search,
  where clicking one restores and opens it. A session that is streaming or has an open to-do is
  never proposed. Auto-archiving is an opt-in switch; the default is propose-only.

- **The rail can search sessions.** A search box above the session list matches title, workspace
  and id, and — while a query is typed — flattens the workspace rollup into `Sessions (n)` plus
  `Archived (n)`, so a session that was archived is still findable.

- **Housekeeping's own session is hidden under "Background"** in the rail instead of sitting
  among the user's sessions.

- **beeCode builds and runs on Linux.** `fetch-python.mjs` fetched CPython for Windows only and
  the media manifest listed `win32` assets alone, so an AppImage built from this tree carried a
  `python.exe` and a `whisper-cli.exe`: it started, and every Python-backed feature and the
  voice stack were dead on arrival. Both fetchers now follow the host — python-build-standalone's
  `install_only_stripped` tarball for glibc x86_64, whisper.cpp's `whisper-bin-ubuntu-x64` from
  the `b5907` build — the manifest carries a `format` per release plus Linux rows for whisper,
  piper and ffmpeg, and `installComponent` unpacks a tarball through the host `tar` and sets the
  execute bit the archive never carries. `npx electron-builder --linux AppImage` on this tree
  produces an AppImage whose bundled `python3 -m pip` and `whisper-cli` both run; the Windows
  payload is unchanged.

### Changed

- **A launch now explains itself instead of opening on a blank window.** The window painted an
  empty transcript and a dead composer while the agent service booted, which reads as a broken
  app rather than a starting one. It now shows a boot card naming the step in flight
  (*Starting the agent service…*, then *Opening your workspace…*), a session rail that says it
  is loading, and a composer whose placeholder carries the same sentence; a service that fails
  to start names the failure and is retried with a press. `src/renderer/bootPhase.ts` derives
  the phase from the supervisor state plus one timeout verdict, so the verdict cannot outlive
  the watch that produced it and a service that comes back clears the failure copy.

- **The title bar names the running build.** The window title read *beeCode* and nothing else, so
  a bug report could not say which version it came from without opening Settings. The version now
  rides in the window title (`beeCode 0.3.6`), which the renderer writes through
  `document.title` as well as the `BrowserWindow` option because Chromium adopts the page
  title once the document loads; the same string sits beside the brand name in the rail, so it is
  visible without hunting for the window chrome. `scripts/smoke.mjs` asserts both, against the
  version in `package.json`.

- **Settings → Tools is a list of collapsible groups instead of one long scroll.** The section
  drew every group's switches at once — twelve cards and close to a hundred checkboxes — so
  finding one switch meant scrolling past the rest. Each group is now a `<details>` card that
  starts closed, headed by its label and an *on/total* pill that turns amber when the whole group
  is off, with *Expand all* / *Collapse all* beside the filter. Typing in the filter still opens
  every group that has a match, without recording that as the user's own choice, and the groups a
  user did open stay open across Settings openings. `src/renderer/panels.ts`,
  `src/renderer/styles/13-panel.css`.

- **Session titles are 120 characters instead of 60.** Clipping at 60 landed in the middle of
  a sentence for most prompts — 49 of 81 transcripts in a real history had a title of exactly
  60 characters — and the title is the only text the rail's search can match on, so truncated
  titles made sessions hard to find. The cap now lives in `src/shared/sessionTitle.ts`, and the
  index heals itself once: sessions whose title is still the 60-character clip are re-derived
  from their stored prompt (`persistence.ts`).

- **The workspace root is source-only again: generated output now lives under `.local/`.** A
  test run, a smoke run and a packaging run each dropped their own directory at the top level
  (`dist-test/`, `release-local/`, `app-out.log` / `app-err.log`), so the root read as a list of
  build debris. All of it now goes to one gitignored `.local/` — `dist-test/` (bundles, reports,
  throwaway Electron profiles), `logs/`, `release-local/` — with the paths defined once in
  `scripts/paths.mjs`. The one-off harnesses moved out of `scripts/` into `scripts/probes/`
  (live proof-of-behaviour probes) and `scripts/verify/` (checks against a built or shipped
  artifact, or the live model), leaving the npm-called scripts at the top. `dist/` and
  `release/` keep their names, which electron-builder and the docs assume.

- **Throwaway output in a session now goes to `.beecode/tmp/` instead of the workspace root.**
  An agent writing a patch script, a log or a screenshot dropped it beside the user's own
  source, so a workspace it had worked in for a few sessions read as a list of half-finished
  scripts. The system prompt now carries a `SCRATCH FILES` block naming the folder for anything
  regenerable — probe scripts, logs, screenshots, downloads, extracted archives — while a file
  the user asked for is still written where they asked for it. `ensureScratchDir`
  (`src/service/scratch.ts`) creates the folder as the turn starts, together with the
  `.beecode/.gitignore` the in-repo notes already relied on, so nothing left there can reach the
  user's next commit. A `.gitignore` the user wrote is never replaced.

### Fixed

- **A quiet chat no longer swallows the media a tool just made.** *Quiet* verbosity hid every
  tool card, and with them the picture, the clip or the recording a `media_image`,
  `media_video` or `media_speak` call had just written — the answer was gone with nothing
  left to click open. Quiet now keeps a card whose result carries a preview and shows it
  open — the preview alone, without the JSON receipt it replaces — while a card without
  one stays hidden as before.

- **A file attached from outside the workspace no longer arrives as an error first.** The file
  tools may only read inside the workspace and the knowledge shelves, so a file picked from a
  download folder was a refused read the moment the agent asked for it — a red tool card and
  a round of recovery before anything useful happened. The composer now copies such a file
  into the workspace at attach time and puts the copy on the chip (`importAttachments` in
  `src/main/workspaceFiles.ts`, over `beecode:attach-files`), so the turn opens with the file
  in reach; attaching the same file again reuses the copy that is already there instead of
  writing `report (2).txt` beside it. A hint names what was copied, and an attach that could
  not be copied — no workspace folder set, say — still goes through and says why the file may
  not open. Where the composer cannot help, the prompt marks the unreadable attachment as
  outside the workspace and says to copy it in, so the model no longer has to be refused to
  find out.

- **A step that only called tools no longer leaves an empty row in the transcript.** Its
  message body was painted even when the step carried no text, so every tool card was
  preceded by an empty bordered row; the body now exists only when there is something to put
  in it, and an entry with nothing to show at all takes no room in the column.

- **The Settings → Models preset card reads in order and no control overlaps another.** The
  card laid its fields on `.settings-grid` — `repeat(auto-fit, minmax(150px, 1fr))` — which
  in the settings body settles on four 150 px columns, and the Model field, a text input
  beside the advertised-model dropdown, had room for neither: the typed name ran under the
  select, and the Sign in and API key selects clipped their own text. The header is now a
  strip of its own (default radio, name, preset id, Remove), the body a two-up
  `.preset-grid` with the Model field across the full row, and the endpoint and key lines
  sit under a divider at the foot of the card.

- **The CUA adapter speaks the surface `cua-driver` 0.84 actually publishes.** It was written
  against the 0.28 manifest (`list_windows`, `get_window_state`, `click`, …) while the
  installer ships 0.84.1, which exposes four tools — `apps`, `computer`, `browser`,
  `recording` — so picking the CUA driver made every `desktop_*` call raise "has no
  `listWindows` tool". The adapter now selects an app with `apps {select: pid}`, observes it
  with `computer {}`, reads the controls off the numbered view it prints and acts with one
  batched `computer {actions: [...]}` carrying the single-use view id the driver hands out
  — which is why `McpCallResult` now keeps the content `blocks` and `_meta`: the screenshot
  and that id are not text. Two habits of the driver are handled where they bite: the
  `Windows: {...}` table is printed on the first observe of a selection only, so it is kept
  per app (without it a handle could no longer be resolved to a title and bounds once a
  second view arrived), and an app that cannot be captured answers `preview unavailable`,
  so `foregroundWindow()` walks past it to the next app and `listWindows()` skips it. What
  the surface lacks — focus, resize, launching with arguments, function keys, chords beyond
  `ctrl+a`/`s`/`z`/`f` — is refused with a capability error instead of a failed spawn.
  Input only reaches an app because the client starts `cua-driver mcp --foreground`: without
  the flag the driver acknowledges a batch and moves nothing. The actions themselves are
  0.84's shapes — `{insert: "text"}` for typing (an empty insert is skipped, the driver calls
  it an "empty insertion" and answers no view), `{key: "enter"}` and `{shortcut: "save"}` as
  plain strings rather than maps — and `{click: {point}}` is in view pixels counted from the
  window, so a screen point is translated to the window origin and a point outside it refused
  with the rectangle it missed. `close` presses the Close button, falls back to the dialog's
  Cancel button and then to Escape, so a modal can be dismissed. A Store app is reached
  through its frame host: `ApplicationFrameHost.exe` names neither the app nor its policy
  rule, so the frame's child process is read once per window and substituted — which is what
  makes Calculator match a `calculator` rule and answer `listWindows({exe})`. Two refusals
  are absorbed rather than surfaced: a view that went stale and a window that shifted under
  the driver ("pixels changed") each earn one retry with the fresh view the refusal hands
  back, and `readText` of an empty editor reports an empty Document row instead of the
  window title it used to fall back to.

- **The app is usable about two seconds after launch instead of ten or more.** Four things sat
  in front of the first usable frame. `agents.list` probed the CLI-agent catalogue with a
  blocking `spawnSync` per command — 9.4 s on this machine, with every other request of the
  boot fan-out queued behind it — and now answers from cache while the probe runs asynchronously
  behind the ready gate, announcing `agents.changed` when it lands. The MCP servers connect and
  the sessions restore after the gate instead of before it (`mcp.changed`), `session.list`
  reads a metadata sidecar (`_index.json`, validated by size and mtime and healed from the
  transcript) instead of parsing every transcript, and the skill scan runs on a timer 2.5 s after
  boot. The renderer paints the rail and opens a session from the cheap half of its bulk load,
  leaving the panel furniture (`loadPanels()`) to fill in behind the first usable frame.
  The budget the launch is held to, the deferrals that keep it, and how to measure a launch
  are written down in [docs/startup-performance.md](docs/startup-performance.md).

- **The chat no longer looks dead while a turn runs.** A long tool call, or a long think between
  two of them, put nothing on screen until the answer landed — a tool card only reports a call
  after the fact, and *quiet* hides the cards altogether. The chat now carries one live line
  above the composer for the whole turn (`Running read_file… · 12s`) at every chat verbosity,
  naming the tool in flight and counting the seconds once the wait is worth counting.
  `src/renderer/turnActivity.ts` owns the wording; the ticking clock is a separate `aria-hidden`
  span, so a screen reader hears the step once instead of the counter every second.

- **The Housekeeping panel no longer jumps to the top** when an archive box is ticked or a
  recommendation is applied. The panel was rendering its own `.panel-body` inside the panel's
  real one, so the inner div — recreated on every render — was the actual scroll container.

- **Long titles no longer spill out of the Housekeeping cards**, which also removed the
  horizontal scrollbar under the panel: the archive rows now stack the title over its metadata,
  giving the ellipsis the full width of the row.

## [0.3.5] - 2026-12-21

### Added

- **Generated media is shown in the transcript instead of only naming its file.** A
  `media_image`, `media_video` or `media_speak` result was a JSON receipt with a path in
  it, so a picture the assistant had just made was something to go and open. The tool card
  now renders the picture, clip or recording in place — through the same
  `app://beecode/file` route and allow-list the Media tab uses, with the card opened for it
  and the result JSON kept underneath (`src/renderer/toolMedia.ts`, called while the card is
  built in `src/renderer/toolCard.ts`).
- **Provider sign-in callbacks are caught on the machine that started them.** OpenRouter and
  Claude redirect the browser to `http://127.0.0.1:<port>/callback`; the service now listens on
  that port while the flow is open, matches the callback to its flow by the `state` it echoes
  (OpenRouter echoes none, so the single waiting flow takes it), runs the same key exchange the
  paste box runs and answers with a small "signed in" page. Finishing in the browser is enough:
  the Settings → Models card updates itself, and `LoginPrompt.auto` says so. The paste box
  stays for a browser on another machine, and a port that cannot be bound degrades to exactly
  the old behaviour. A settled flow keeps its outcome briefly, so a poll already in flight
  still reads `done` or `failed` instead of "no longer active".

### Changed

- **The Media card asks a provider's endpoint again when the preset behind it changes.** The
  probe cache was keyed by preset id, so a preset that was re-pointed at another base URL,
  given another key env var or signed in to kept showing the list its endpoint returned
  before. It is now keyed by the fields the answer depends on (id, provider, base URL, sign-in,
  key env var, whether a key is stored) and cleared on every sign-in flip — so a provider
  added to Models afterwards has no entry at all and its models reach the media dropdowns
  straight away.

### Fixed

- **Packaging or promoting a slate no longer fails with "is outside the workspace".** A slate
  lives in its session's folder, and a session can be pinned to or moved into a folder of its
  own (`session.setCwd`), so that folder is often not one of the configured workspace roots.
  The file tools already trust the session folder, but the two slate RPCs checked only
  `agent.workingDir` and `workspace.root` — so a session could write its slate and then never
  export it: the archive was refused by the workspace-only file policy. `slate.package` and
  `slate.promote` now evaluate against the session folder plus the workspace roots
  (`slateRoots`, `src/service/service.ts`), and the service end-to-end test packages and promotes
  a slate from a session moved out of the workspace.
- **Transcript entries keep their height as a conversation grows.** The transcript is a flex
  column, so every message and tool card is a flex item — and a flex item shrinks once the list
  is taller than the viewport. `.tool-card` clips with `overflow: hidden`, which makes its
  automatic minimum size zero: cards were squeezed below their own content instead of the
  transcript scrolling, so the longer a conversation ran the thinner each entry got, and an
  inline media preview collapsed into a 2px sliver. The entries are pinned with
  `.transcript > * { flex: 0 0 auto }` (`src/renderer/styles/08-transcript.css`), and the smoke
  check now appends twelve real cards to an overflowing transcript and asserts none of them is
  shorter than its content (`colStress.cardsSqueezed`, `scripts/smoke.mjs`).
- **OpenRouter sign-in finishes instead of failing with "Invalid code_challenge_method".**
  OpenRouter checks the PKCE method on the key exchange as well as on `/auth`, and the
  exchange sent only the code and its verifier, so a code the browser had just handed back was
  always refused. The exchange now names `S256` — the same method the authorize URL asks
  for — and the verifier it carries is checked against the challenge the flow started with.
- **Settings → Models reads as a form again where it used to print over itself.** Three
  defects met in the model field: the probe threw when a sign-in was missing, so the field
  showed Electron's raw `Error invoking remote method 'beecode:invoke'` wrapper instead of a
  sentence; the shared model field built one `settings-row` where the stylesheet expects the
  two-row `settings-model-field` the media card uses, so a long note printed across the
  select and the Refresh button; and the sign-in control had no layout class at all, which
  stacked the picker, the button, the code box and the note flush and let the code box run out
  of the 150px settings column. The probe now returns the "sign in from Settings → Models"
  sentence as a note, the sign-in control is a `.signin-field` column, and the preload strips
  `Error invoking remote method …` from every error the renderer shows.

## [0.3.4] - 2026-12-20

### Added

- **The experimental media settings have a Configuration page of their own.** They used to
  sit at the bottom of Settings → Models, where a switch that is off by default and billed
  per call was easy to miss. Settings → Experimental now carries the media pipeline card
  (the master switch and the four capability rows) and the local media toolchain, so Models
  is back to endpoints, presets and keys.
- **The microphone's noise cancellation and sensitivity are now settings.** Both live under
  Settings → Voice and are read when a recording starts, so a change applies from the next
  utterance: noise cancellation switches the browser's voice processing (noise suppression,
  echo cancellation, automatic gain) off for a headset that filters on its own, and the
  three-step sensitivity moves the level conversation mode takes for speech — low in a noisy
  room, high for a soft voice. The defaults are what the app did before, on and normal.
- **Speech to text and text to speech can now run on this machine — whisper.cpp and piper,
  no endpoint and no API key.** Voice mode and `media_transcribe` / `media_speak` reached
  speech only through an OpenAI-compatible endpoint, so the binaries the toolchain installs
  sat unused. A capability may now name the reserved preset `local`, which the service routes
  to a runner that spawns `whisper-cli` and `piper` from the toolchain, converting the clip
  to 16 kHz mono WAV with the toolchain's ffmpeg when it is present. Settings → Experimental offers
  it as "Local (this machine — no endpoint, no key)"; it is advertised only once the binary
  *and* its weights are on disk, it serves speech only (image and video are refused with a
  reason), and when something is missing it names the component to install instead of failing
  with a spawn error.

- **View, play and manage generated media inside the app.** A fenced `audio` or `video`
  block in a message now becomes a player, opening an audio or video file in the Files tab
  mounts the same player in the document pane, and a new **Media** tab lists every clip in
  the app's media folder, the configured `media.outputDir` and the open workspace — each row
  playing in place, with **Reveal** and **Remove**. Players seek because the
  `app://beecode/file` route now answers byte-range requests with audio and video MIME
  types. Nothing plays on its own: every player waits for a click.
- **Speech and media tooling ships with the installer, or installs itself on first run.** A
  shared manifest (`src/shared/mediaToolchain.ts`) decides per component whether it may be
  redistributed. whisper.cpp is MIT and travels inside the installer; piper (MIT, but linked
  against GPL-3.0 espeak-ng) and ffmpeg (LGPL build, but H.264/AAC sit under the MPEG-LA
  pools) cannot be bundled legally, so Settings → Experimental downloads them into
  `~/.beecode/toolchain` on first use, verifying SHA-256 when the manifest pins a hash.
  The bundled whisper.cpp v1.7.6 asset is pinned, so a truncated or swapped download
  fails the build instead of reaching `resources/media`; piper and ffmpeg remain
  unpinned until their release hashes are pinned, and an install of either then reports
  itself unverified. `scripts/fetch-media.mjs` refuses to vendor a component the
  manifest does not mark `bundled`, so the build cannot contradict the licence decision.
- **Pick the voice replies are spoken in.** The composer gains a voice select beside the
  speaker (`#voice-pick`): the provider default, the name `media.tts.voice` configures and
  the common OpenAI-compatible voices, remembered per window as `beecode.voice.name`. The
  choice travels with each `media.speak` call as a new optional `voice` argument, so the
  next sentence already uses it without a restart and without rewriting the voice the
  media tools speak with. The service refuses a name that is not one (over
  `VOICE_MAX_NAME_CHARS` or outside letters/digits/dot/dash/underscore) before any
  provider call. The in-app manual gains a **Talking instead of typing** topic and the
  composer icon table names the microphone, speaker, voice select and conversation
  button; [docs/voice-mode.md](docs/voice-mode.md) records the picker and the
  `voice` argument.
- **Voice replies start speaking while the answer is still being written.** A message is
  announced only once its stream has ended, so a long answer stayed silent until the very
  end. Every streamed chunk is now cut into finished sentences
  (`takeSpeakableSentences` — 40-character minimum group, 240-character cap on a run with no
  full stop) and spoken as it is written; the half-written tail is held for the next chunk and
  flushed when the message lands. A code fence is never read out, closed or still open.
- **Conversation mode: speak, pause, and hear the answer — hands-free.** A third composer
  button keeps the microphone open and uses a loudness gate (`VAD_SILENCE_MS`, 1100 ms of
  quiet) to decide an utterance is finished, so a spoken prompt needs no button press; the
  answer is asked for in two short sentences and read back cut to 260 characters, then it
  listens again. The microphone is closed while a turn runs and while a reply plays, so it
  never answers its own voice. Every assistant message is spoken as it arrives — a mid-turn
  update is read out while the agent keeps working, and the answer queues behind it — and the
  prompt directive asks for one short sentence up front when a task will take several steps.
  Done on top of the existing `media.transcribe` /
  `media.speak` RPCs — no protocol change, and it only appears when both halves are
  enabled.
- **An experimental media pipeline: speech to text, text to speech, image and video
  generation — off by default, and invisible until it is turned on.** Four capabilities
  (`media.asr`, `media.tts`, `media.image`, `media.video`) sit behind one master switch,
  `features.experimentalMedia`, and each needs a model preset for its endpoint and key: the
  same preset the chat loop already uses, so no media credential is stored anywhere new.
  The tools `media_transcribe`, `media_speak`, `media_image` and `media_video` are
  **registered** rather than merely refused while the feature is off, so the catalogue the
  model sees is unchanged for a user who never asked for them. Generated files are written
  as real files (in `<home>/media`, or `media.outputDir`) and returned by path, the same
  contract `desktop_screenshot save` uses, so a clip outlives the turn and a later call can
  point at it instead of paying for the same generation twice. The `media` tool group is
  not grantable to subagents, so a delegated child cannot spend money. Settings gains a
  **Experimental** page of its own holding a **Media (experimental)** card: one switch, then
  per-capability enable, preset, and a model dropdown filled from the endpoint's own model list
  (`models.list`, narrowed to the kind of model the capability sends) with a text input beside it
  that overrides the list for anything else (its empty choice names the model the preset would use,
  so "preset default" says what it means), a line saying how many of the ids the endpoint advertised
  the row got — or why none of them matched — and Refresh to ask again. Saving it is enough, because
  a `config.set` that changes the feature flag, a capability or the preset list now rebuilds the
  tool registries, so the tools appear (and disappear) without a restart. A capability that is
  ticked but whose preset no longer resolves — or never had one — is inert in the service, so the
  row says so instead of letting the switch promise a tool the model never sees, and the dangling
  preset stays listed as `(missing)` so the dropdown shows what the warning names. See
  [docs/experimental-media.md](./docs/experimental-media.md).
- **Experimental voice mode: talk to the agent, and hear it answer.** A microphone button in
  the composer records a clip, `media.transcribe` turns it into text and the transcript goes
  out through the ordinary send path, so a spoken prompt meets every guard a typed one meets;
  a speaker toggle (remembered as `beecode.voice.speak`) reads each finished reply back
  through `media.speak`. Both buttons are hidden until `media.voice` says the capability is
  on, so the composer never offers a control the service would refuse, and a capability that
  is switched on in Settings works without a restart. What is spoken is reduced first — code
  fences, tables, links and markup are dropped, and a long answer is cut at a sentence end
  near 1400 characters — so the billed audio carries words rather than diff syntax, and a
  hushed reply can never speak late. Both paid payloads have a ceiling that both ends
  enforce: the recorder stops itself after 90 seconds (sending what was said rather than
  dropping it) and the service refuses an oversized clip before it is even decoded, or text
  past 4000 characters, without calling a provider. The clip is re-encoded in the renderer
  from Chrome's WebM/Opus to 16-bit PCM WAV (16 kHz mono) before upload, so endpoints that
  refuse that container — Gemini through LiteLLM answers 400 "expected 16-bit PCM WAV or Ogg
  Opus" — accept it. The reply is fetched as MP3 and, when the TTS backend refuses that
  container (DeepSeek TTS answers "response_format 'mp3' is not supported … Use 'wav' or
  'pcm'"), retried once in a container the refusal itself names — WAV preferred, since PCM
  is raw samples a browser cannot play. The microphone permission is granted to beeCode's own
  origin only; the browser dock and the slates keep their deny-all partitions. See
  [docs/voice-mode.md](./docs/voice-mode.md).
- **Holding "+" asks which workspace the new session belongs to.** A plain click still
  drafts a session in the current workspace; a long press (450 ms) — or right click, the
  context-menu key or Shift+F10 — lists the active workspace plus every remembered one,
  and picking another switches the workspace first (persisted, explorer, docs and the
  permission gate re-rooted) and then starts the session there, so a session can begin in
  another workspace without a detour through the workspace menu. The click the browser
  fires on release is swallowed, so the menu it just opened is not dismissed by it.

### Changed

- **Installing a media component now fetches its model weights, so a fresh Install ends with a
  working engine.** The manifest pinned an executable and nothing to run it on: whisper.cpp
  needs a `ggml-*.bin` and piper an `.onnx` voice plus its `.onnx.json`. Each component now
  lists those weights with their size and SHA-256, and Install streams them under
  `~/.beecode/toolchain/…`, capping each download at the manifest size and verifying the
  pinned digest before the file is written — a mismatch is discarded, not kept. Remove deletes
  the weights with the binary, the state reports `models: { total, present, bytes }`, and a
  component whose binary is already on disk fetches only the weights missing beside it.

- **The voice gate, the media tool cards and the settings card know the local provider.** A
  speech capability switched on but pointed at `local` while the toolchain is absent now names
  the component to install instead of "pick a speech-to-text preset"; the approval card for
  `media_transcribe` / `media_speak` says "runs on this machine, nothing is billed" rather than
  naming a billed endpoint; and the Media settings card offers the local row and shows how many
  weight files are already on disk.

- **The topbar has one column switch instead of two, and it is a hamburger that turns
  into an X.** The side panel's chevron is gone from the icon strip — the panel already
  opens from its own tab strip, the pin and the edge handle — and the rail toggle moved
  out of the strip onto the column it hides: it leads the navigation column's own head at
  the window's far-left edge, clear of the "+" new-session button, and while the column
  is collapsed the topbar's first slot takes the same element back at the same offset.
  It draws as a hamburger while the column is shown and as an X while it is hidden, with
  the tooltip, `aria-label` and `aria-expanded` following the same state so the button
  always says what the click will do. The panels now collapse by unpinning (then clicking away) and
  come back from the edge handle, which is what the smoke probe exercises. The manual’s icon
  reference and the README's side-columns section follow the new placement, and the screenshots
  in docs/images were regenerated from it.

### Fixed

- **A working local provider is no longer listed as `local (missing)`.** The preset dropdown
  appended a dangling-id option whenever the configured id was absent from `models`, and
  `local` never appears there — it is the built-in provider behind whisper.cpp and piper — so
  the list carried a second `local` entry labelled `(missing)`, and that later copy was the
  one the select displayed. The fallback option is skipped when the local choice already
  covers the id, so both dropdowns read `Local (this machine — no endpoint, no key)` while the
  capability is live.
- **Piper installs speak as soon as they finish.** The release archive arrives wrapped in
  a folder of its own (`piper/piper.exe`), so unpacking it literally hid the binary one
  level below where the toolchain looks for it and Settings reported the component as
  installed while local TTS failed. `writeEntries` now strips a single wrapper folder, and
  a binary that an earlier install left in that wrapper is still found — no re-download,
  and a folder sharing the binary's name is no longer mistaken for it.

- **The media-playback help text describes what the app actually does.** It claimed speaking
  and transcribing already ran on this machine through three executables, while the code
  reached speech only through an endpoint and shipped no weights. The `media-playback` topic
  and `docs/media-playback.md` now describe the `local` preset, the weights Install fetches
  with their sizes and the checksum rule, and that installed binaries alone never make a
  capability live.

- **The Files tab can walk back up out of a session folder, play its media, and hand it to
  Explorer.** A session created in a folder outside the workspace made that folder a
  one-way trip: every trust list in the app knew only the workspace root, so `fs.list`
  reported no browsable parent, the `app://beecode/file` route refused the audio and video
  it was asked to serve (and the player blamed the format), and "Open" failed with "that
  path is outside the workspace". The service now counts a session's own folder as a root
  when it decides the parent walk, and a new `workspace.browseRoots` RPC names every folder
  the renderer may browse — the workspace, the knowledge folders and each session's folder —
  which the file route and `beecode:reveal-path` both use. A media error now reports a
  decode failure separately from a file the host could not serve, and a binary file no
  longer reports its preview as clipped.

- **The transcript keeps following a streaming answer while the composer grows.** The
  scroll listener read any offset short of the tail as the reader having scrolled up into the
  history, so when the composer took an extra line — its hint line appearing as the voice
  loop announced "transcribing" and "speaking", or the input wrapping — the view stopped
  following and the tail pill offered a jump nobody had left for. A scroll event that leaves
  the offset unchanged is now read as a resize rather than a reader move
  (`followTailAfterScroll`), and a ResizeObserver on the transcript pins the view back to
  the tail while it is following, since a resize fires no scroll event of its own.

- **A repaint no longer throws the page back to the top.** Every render rebuilds its
  surface with `clear()`, whose child removal collapses the scroll height and clamps the
  container to 0 — so ticking a switch in the experimental media card, changing its preset
  or any other control that repaints moved the reader from where they were to the top of
  the page between one click and the next. `clear()` now reads the offsets of the node and
  its scrollable ancestors first and puts them back on a microtask, once the caller has
  synchronously built the replacement content; a render that positions a container itself —
  a transcript pinned to the bottom, a terminal following its output — says so with
  `releaseScroll()`. Another settings section or side-panel tab is a different page rather
  than a repaint, so `resetScroll()` still opens it at the top.

- **The offset is put back over the browser's own nudge, not only when it reads 0.**
  `restoreHeldScroll()` skipped any container whose `scrollTop` was no longer 0, on the
  assumption that only the render could have moved it. The browser's scroll anchoring moves
  it too, while the replacement content lays out, so the guard read that nudge as intent
  and left the reader off by the height of the row that changed — 40px on a capability
  switch, more where a row grew or lost its warning. The restore is now authoritative:
  every connected container whose offset differs from the one `clear()` read gets that
  offset back, and the renders that place their own scroll opt out with `releaseScroll()`.

- **A refused or failed tool call now shows the invocation that failed.** A `shell_run`
  the policy blocks reached the transcript as `{ "error": "command does not start with an
  allowed prefix (…)", "denied": true }` — the card said the command was not allowed and
  nothing about *which* command, so the user could not tell what was blocked or why. The
  refusal now carries the command (and the working directory, when the file policy refuses
  it) itself, so the model learns which call was refused too. Fixing only that payload would
  have left the next tool with the same blind spot, so the invocation travels with every
  tool result: the `tool.result` event and the transcript entry carry the call's `args`
  (`toolArgs` on the entry, persisted with the session), and a failed card renders them above
  its result as a `call` block. Denials by the user and unknown-tool errors read the same
  way now.

- **An edit made in Settings while a save was in flight is no longer lost.** Saving
  repaints the dialog from the config the service just persisted (`saveConfig` ->
  `renderPanels`), which rebuilt the draft inside the render closure: a toggle clicked
  during that window was written into a draft that was about to be thrown away, and the
  closure that opened the dialog then painted its own draft back over the new DOM. The
  result was a page showing `saved ✓` with the toggle on while `config.json` still had it
  off, and the tick gone on the next visit. The draft now lives outside the render
  (`adoptSettingsDraft`, like the permissions draft before it): a dirty draft is reused by
  every repaint, a clean one is rebuilt from the config so outside changes still land, and
  closing the dialog drops it. The save also snapshots what it sends, so a save that did
  not carry a later edit says `saved ✓ — newer edits are not saved yet` instead of
  claiming everything is saved. Switching Settings pages no longer throws an unsaved draft
  away either — the pages are views of one draft.

- **A tick on an external CLI agent is no longer undone by a repaint.** `agents.save`
  re-probes every CLI on PATH, so the save takes seconds, and the card kept its enable
  state in the render closure: a repaint inside that window (switching Settings pages, the
  catalogue probe) rebuilt the checklist from the probe answer that predated the click.
  The service had already written the tick to `config.json`, so the box showed unticked
  while the config said enabled, and the tick came back after a restart. The draft now
  lives outside the render like the Settings one (`adoptAgentsDraft`): a tick survives the
  repaint, the save queue and its version are shared so two cards can never write at once,
  and a save that did not carry a later click says `agents saved ✓ — newer edits are not
  saved yet`. `Detect agents` folds its answer into the draft only when nothing has been
  clicked since it started, and closing the dialog drops the draft.

## [0.3.3] - 2026-12-19

### Added

- **A generated document belongs to the user, not to the library that wrote it.** A deck the
  agent built with python-pptx went out naming python-pptx’s own author (Steve Canny, created
  2013-01-27) in `docProps/core.xml`, with a stale Mac PowerPoint `app.xml` beside it, and
  `excel_export` emitted no document properties at all. `src/shared/documentProvenance.ts`
  now stamps every `.pptx` / `.docx` / `.xlsx` at write time — `dc:creator` and
  `cp:lastModifiedBy` set to the user, `dc:title` taken from the document’s own first slide
  title (the title placeholder, not the subtitle under it) / first heading / sheet name when
  absent, `dcterms:created` and `dcterms:modified` set to
  now, `cp:revision` 1, a library-fingerprinted `dc:description` dropped, and `docProps/app.xml`
  rebuilt with the right `Application`, `PresentationFormat`, `Slides` and `Notes` — while
  copying every other part of the package through byte-for-byte. PDFs get the same treatment
  through an appended incremental update (`/Author`, `/Title`, dates), so the pages are never
  re-serialised. The stamp runs after any shell or Python call that produced a document
  (`shell_run`), after `excel_export` and after `pdf_generate`, and needs neither the network
  nor an installed Office. `src/shared/documentAuthor.ts` decides the name: the signed-in
  Microsoft account’s display name (which the sign-in flow now also captures — it asks for the
  `openid profile` scope), else `documentAuthor` in `config.json`, else the OS account, with
  `beeCode` only as an explicit fallback for `pdf_generate`.

- **The stamp sits at the plugin host, so no writer can slip past it.** Stamping by hand at
  three call sites still left a plugin that writes a document through `api.fs.writeBuffer` — or
  renders one through `api.host.call('pdf/render', …)` — outside the net. Both now stamp as the
  bytes land (`src/plugins/host.ts`), `pdf/render` takes an optional `title` so the heading
  reaches `/Title` in the same pass, and the stamp became idempotent: a file that already names
  the user, carries its own title and a refreshed `app.xml` is left untouched, so calling it
  from every layer costs nothing. Failures and surviving leaks are collected per tool call in an
  `AsyncLocalStorage` sink and merged onto that call's result, so two concurrent calls of the
  same tool cannot cross-report each other's warnings.

- **A leaked author is reported, not shipped quietly.** `findProvenanceFingerprints` knows the
  markers a library template leaves behind — `python-pptx`, `python-docx`, `openpyxl`,
  `generated using`, `Steve Canny`, the 2013-01-27 template date, `Microsoft Macintosh
  PowerPoint`. A repaired leak is not a warning: `shell_run` lists every document it stamped
  in `documents[]` with the fingerprints that were on it, and a `warnings` entry naming the
  file appears only when the leak survived — the stamp was skipped because the file was locked
  or unreadable, or something wrote the file after us. `excel_export` and `pdf_generate` read
  their own output back for the same check, and a document written outside a tool call is
  caught by the sweep.
- **A skill installs as a package, or says what is missing.** `src/service/skills/package.ts`
  reads the `scripts/…`, `assets/…` and `references/…` paths and the manifests a `SKILL.md`
  refers to and compares them with what the archive carried. A markdown-only skill whose
  instructions need scripts still installs, but warns at install time and again in the `skill`
  tool’s reply, so the model is not handed a step it cannot run. Each install also writes
  `.beecode-skill.json` beside the `SKILL.md` recording the source URL and install date, and
  `SkillInfo` exposes `missing`, `installedFrom` and `installedAt`.
- **Sign in to a provider instead of pasting an API key.** Settings → Models and the setup
  wizard now offer a **Sign in** option beside the key field for Claude (Pro or Max),
  OpenRouter and GitHub Copilot. `src/service/providerLogin.ts` runs the two OAuth shapes
  those services use — an RFC 8628 device code typed on github.com/login/device for Copilot,
  and PKCE with a pasted callback for Claude and OpenRouter — and keeps what comes back in
  `llm-logins.json` (`0600`), so a secret still never reaches `config.json` or the renderer:
  a preset carries only the *name* of a sign-in (`ModelPreset.login`). A token is renewed
  before a request reads it — Claude's OAuth refresh token, and for Copilot a new short-lived
  session token minted from the stored GitHub token, since that is the only one the Copilot
  endpoint accepts. Requests built on a subscription token send the headers those endpoints
  expect (Anthropic's `anthropic-beta: oauth-2025-04-20` and the Claude Code preamble as the
  first system line; Copilot's `Copilot-Integration-Id`), and the Settings model probe sends
  them too, so testing a model tests the credential the chat will use. New RPCs `login.list`,
  `login.start`, `login.poll`, `login.complete`, `login.cancel` and `login.signOut`; the flows
  are covered by `src/service/providerLogin.test.ts`. Each flow uses the client id its
  provider publishes for its own CLI and behaves the way that client behaves — what a
  subscription allows is between the user and the provider.
- **The model field is a text box *and* a dropdown of what the provider reports.** A new
  shared renderer module (`src/renderer/modelField.ts`) keeps the typed input — an alias or a
  self-hosted name the endpoint does not list can still be written by hand — and adds a
  `<select>` beside it (`Pick a listed model (N)` / `No models listed`, disabled while empty).
  Picking an option writes the id *into* the input instead of replacing it, so the two never
  disagree. It lives in Settings → Models and on the setup wizard's model page alike, and the
  probe now also runs **after a sign-in completes**: previously it needed a key, so a
  signed-in preset listed nothing. Signing out stops it again, and `models.list` refreshes the
  login credential before building headers, so a stale Copilot session token is re-minted
  before the probe reads it. The wizard's list is per-session on purpose — there is no preset
  id to cache it under yet.
- **Independent read-only tool calls of one turn run at the same time.** `AgentLoop` now
  splits an assistant message's calls into ordered batches: consecutive read-only calls that
  cannot prompt (`mutating: false`, no `preview`, not `ask_user`, not a `browser_`/`desktop_`
  family tool) run concurrently in slices of six, while everything that writes, prompts or
  drives the desktop keeps a batch of its own — so the transcript, the `role: 'tool'` messages
  and the `tool.result` events still land in the order the model asked for. A `PARALLELISM`
  section in the system prompt tells the model to emit independent reads together and to
  prefer one `subagent_delegate` call with several `tasks[]` over several sequential ones.
  To-do items gained `group` and `dependsOn`, so a plan can say which steps go together and
  which have to wait. [docs/parallel-work.md](docs/parallel-work.md) covers the reasoning —
  including the worktree isolation for writing subagents, which is designed but not built.

- **Two curated gallery entries put a desktop driver one click away.** Searching the gallery
  for "cua", "deskdive" or "desktop" now finds *Cua Driver* ([trycua/cua](https://github.com/trycua/cua))
  and *DeskDive* ([lymvista/DeskDive](https://github.com/lymvista/DeskDive)): rows authored in
  beeCode, tagged with the new `beecode` source and served in front of the snapshot, installable
  through the same MCP wizard and `mcp.add` path as any other entry. They survive a page that
  straddles the two lists, and the card still shows them — with the fetch error — when the
  snapshot cannot be reached. The gallery's `source` filter can ask for `beecode` alone.
- **A help topic for computer use.** *Driving the desktop* explains the three ways a desktop
  gets driven (beeCode's own driver, an MCP server installed from the gallery, the
  `desktop.driver: "cua"` adapter), what each is allowed to touch and where the approval gate
  sits. It appears in the Help tab and in the Help MCP server like every other topic.
- **`cua` as a desktop driver, backed by `cua-driver`.** `src/service/desktop/cuaDriver.ts`
  implements `DesktopDriver` over `cua-driver mcp`, using the driver's published contract
  (window listing, window state, tree, screenshot on disk, `click`/`type_text`/`press_key`/
  `hotkey`) so the `desktop_*` tool family can act on macOS and Linux instead of quietly
  running against the mock driver. It reports `capabilities.activate: false` — cua-driver
  delivers input in the background, so `desktop_focus` is refused rather than reported as done
  — and refuses `desktop_launch`/`desktop_close` where the driver has no equivalent. A
  prototype: the Windows driver is still the default, and `deviceDriver()` falls back to today's
  platform gate when neither is configured.
- **An MCP server that looks like a desktop driver is no longer trusted to grade its own
  homework.** `shared/mcpDesktop.ts` recognises a driver from its tool vocabulary (pointer,
  keyboard, screen or window tools), a `desktop_*`-style family prefix, or a server named after
  one — Cua Driver, DeskDive, pyautogui, xdotool and friends. For those servers the server's own
  `readOnlyHint` is ignored, every tool needs approval, and neither `agent.autoApproveTools`
  nor "always allow" can pin it open; the server's card in Settings → MCP & skills says why.
  Setting `"trustReadOnlyHint": true` on that one server restores the old behaviour.

- **A flow that keeps repeating can be reviewed and turned into a skill.** `skill_review` is the
  curation half of the skills feature: hand it the `name` of an installed skill or the `content`
  of a draft SKILL.md (front matter optional) and it answers with coded findings — name shape, an
  empty, thin or too-long description, a description that only restates the name, a body that is
  thin or bloated, a playbook with no ordered steps, package files that are missing, and any
  backticked `snake_case` token that is not a tool in the live catalogue (`unknown-tool`) — plus
  the playbook text, so the model judges the skill instead of only counting characters.
  `src/service/skills/review.ts` holds the deterministic half. The tool is read-only and a nested
  agent may call it, but only a parent session can create or promote a skill. The new prompt block
  **REPEATED FLOWS BECOME SKILLS** says when to reach for it: draft, review, ask the user, then
  `skill_create` — rather than re-deriving the same steps every session.
- **A subagent can be granted the internal browser — and only what it was granted.** The
  supervisor decides: `subagent_delegate` takes a `capabilities` array drawn from
  `SUBAGENT_CAPABILITIES` (`browser` today). A nested catalogue is the subagent allowlist widened
  by the whole tool group of each granted capability, and a name the parent invented is refused
  with `{ grantable: [...] }` instead of being silently dropped, so an ungrantable group can never
  be unlocked by a string. The grant is recorded on the run, named in the approval preview, and
  spelled out to the child under **CAPABILITIES GRANTED BY YOUR PARENT** — with the note to use
  it rather than report back that it could not look something up. Without a grant the child keeps
  its read-only toolset; desktop, shell, file writes and MCP stay out of reach either way.

### Changed

- **The docs and their screenshots show the app the six-step wizard and the split settings nav
  actually ship.** `src/main/docsCapture.ts` still walked the old five-step wizard and the
  single-page settings dialog, so the README illustrated setup pages that no longer exist and a
  `settings-dialog.png` whose section was no longer the model list. The capture now goes through
  all six wizard steps, asserts that the appearance grid rendered its 18 schemes and that the
  ready page repeats five decisions, and clicks into the split settings nav — which adds
  `settings-models.png` (captured with `settings.modelCards` and the provider sign-in row) beside
  `settings-dialog.png` and `settings-mcp-skills.png`, with uniqueness pairs so the three
  sections can no longer come out byte-identical. `npm run docs:screenshots` regenerated all
  twelve images from a real run (`ok: true`, no errors, `captureVia: debugger`). The README's
  wizard walk-through and section names were rewritten against the code — **MCP & skills**,
  **Scheduled runs**, and **Safe Wallet** under developer mode — and its desktop-driver
  paragraph now names the `cua-driver` adapter and the mock fallback instead of claiming the
  driver is Windows-only. docs/windows-driver.md gained *The cua-driver adapter* (same
  interface, policy and audit; never downloaded by beeCode; why an MCP-wired `cua-driver` is
  pinned against auto-approval) and a `desktop.driver × platform` selection table.
  docs/computer-use-review.md, docs/mcp-and-skills.md, docs/architecture.md and
  docs/notestore.md lost their pre-split wording ("Configuration panel", "Integrations card",
  "Skills & memory panel"), naming the Settings dialog and its sections and the memory card on
  the Tools page instead — the same names the in-app help topics use.
- **The memory notes are documented where they are shown.** docs/notestore.md still described
  the `memory.list` / `memory.reveal` RPC as an unimplemented gap for a panel that "lists no
  memory at all", and cited `renderer/panels.ts:107` for it; the read-only table and the
  dangling-`[[key]]` list have shipped, they live on the **Tools** page, and the line number no
  longer points at anything.

### Fixed

- **An allowed app that installs off `PATH` is found again.** Picking PowerPoint in the
  permission editor stored only `powerpnt.exe`, and `desktop_launch` answered "could not find
  any of powerpnt.exe" — Office lives five levels down in `Microsoft Office\root\Office16` and
  appears on no `PATH` and in none of the install roots. The resolver now consults the
  registry's `App Paths` registration, which is where Windows itself looks a bare executable
  name up, and the click-to-run Office folders; a rule added through the picker also records
  the folder the program was found in as its allowed path, so the launcher starts from that
  folder first and the error says where it looked.
- **A flowchart’s dotted link keeps its label when it is written without spaces.** The model
  writes `C -.optional.-> P[...]` as readily as `C -. optional .-> P[...]`, and the arrow reader
  took the `o` of `optional` for the circle head of a `-.o` link, then stalled on the leftover
  `.->` and drew the “Diagram not rendered” card instead of the picture. The label of a dotted
  link is now read with or without the surrounding spaces, while a bare `-.->` still parses as an
  unlabelled dotted link.

## [0.3.2] - 2026-12-18

### Added

- **The first-run wizard ends by asking how the app should look.** Setup was four decisions and a
  summary page, so the window a new user was handed stayed whatever scheme their desktop
  preferred. The wizard now has an **Appearance** step: the same grid of schemes Settings offers,
  applied on the press rather than on Save — the window behind the dialog is the preview — with
  the summary page repeating the scheme back beside the folder, the model and the permissions.
  The grid marks the scheme in place instead of rebuilding the page, so a press leaves the
  keyboard focus in the group instead of dropping it to the document and jumping to the top.
- **How workspaces work is explained where the folder is chosen.** The rules sat on no surface at
  all: that the folder gates every file, search and shell tool, how to switch it, and that
  forgetting one is not deleting it. They are now one list
  (`src/shared/workspaceGuide.ts`) printed in two places — under the picker on the wizard's
  workspace page, and in a *Managing workspaces* card in Settings → Workspace.

- **The glyph-only buttons now say what they are.** The chrome is wordless by design — `◐`,
  `?`, `«`, the terminal prompt, the plug in the composer — and nothing in the manual named
  them, so the only way to learn a button was to hover it. A *What the icons do* topic in the
  Reference category lists them group by group (left rail, topbar, composer, and the `✕` and
  pin that appear everywhere), each with the shortcut it duplicates. It then does the panels
  the same way — the `⟳` and `↑ up` of the file card, the `▶ Live` switch on a document's
  toolbar, the `✎` and `✕` of a plan card, the `✕` that closes a tab, drops an attachment,
  hides the terminal or deletes a session — and says outright that the Memory card, the
  document toolbar and the gallery label their buttons in words, so nobody hunts for a glyph
  legend there.

### Changed

- **Settings is a menu of sections instead of one long page.** Every feature had added its own
  switches to the same scrolled form, so the endpoint, the working folder, the desktop cards and
  the subagent switches were one column. The dialog now has a section per subject — General,
  Appearance, Models, Workspace, Desktop, Agents, Tools, Permissions, Integrations, Automation —
  and each page renders only the cards it owns. **Appearance** is new (the colour schemes used to
  be reachable only through the ◐ button), **Models** takes the endpoint and the presets,
  **Workspace** the folder and the recent list, **Desktop** the desktop-control and browser
  cards, **Agents** subagents and the external CLI agents.
- **The smoke run presses a colour scheme and reads the workspace guide.** Settings →
  Appearance is gated on the real thing: the section must list at least two schemes, exactly one
  marked current, and pressing another has to repaint the ◐ button and then put the original
  scheme back; the workspace guide must list its rows with a title and a description each.

### Fixed

- **The Help tab keeps the reader’s place.** A repaint of the main area — a service update, a
  turn streaming in — rebuilt the whole Help card, which threw the reader back to the first
  topic with the topic list scrolled to the top, and selecting a topic rebuilt the list under
  the pointer as well. Selecting now moves the highlight in place, and a repaint reuses the
  card already in the pane, so the open topic and both scroll positions survive.

- **The Scheduled runs page keeps what you typed, and refuses a schedule that can never
  fire.** Every background fire repainted the page, and the form's draft lived in the render
  closure: a schedule firing while you edited another one discarded the half-typed rule *and*
  the id of the schedule being edited, so the next Save created a duplicate instead of updating
  it. The draft now outlives the repaint; an emptied working-folder picker clears the folder
  the schedule had before (it used to be unable to); Delete asks for a second click; Run now
  reports next to its own row with a link to the session it started instead of in the form's
  feedback line at the bottom of the page; and a one-off whose time has passed is refused at
  save time with an example in the future, where before it was stored enabled, showed "next —",
  could be resumed, and never ran. The rows also got their own stylesheet rules instead of
  borrowing the approved-app entry, which left the buttons unstyled and a prompt a wall of
  text, and the help topic no longer calls the page by a name the settings nav does not use.

## [0.3.1] - 2026-12-16

### Added

- **The SharePoint sign-in form asks for the app registration id, so no environment variable is
  needed.** Microsoft will not issue Graph tokens to the public client beeCode fell back to
  (`AADSTS65002`), which left `BEECODE_MS_CLIENT_ID` — a developer's answer — as the only way
  in. The form now has an **app registration id** field: the id travels to the service with
  `sharepoint.signInStart`, is checked to be a 36-character id before anything is sent to
  Microsoft (a typo is reported as a typo, not as an AADSTS code), and is kept in the Safe Wallet
  entry the sign-in produces, so the next SharePoint source prefills it. Leaving the field empty
  keeps the old behaviour.
- **SharePoint without a wallet entry: one sign-in instead of five technical fields.** Attaching a
  SharePoint library used to mean filling a Safe Wallet entry by hand — mode, tenant id, client
  id, scope and a secret — which nobody outside IT can do, and a pasted token expired within the
  hour. The SharePoint form now offers **sign in with Microsoft**: beeCode runs the OAuth device
  code flow, shows the short code to type, opens Microsoft's page in the browser, and files the
  refresh token as a `graph`-mode `sharepoint` entry the mirror already reads — then selects that
  entry, so "attach" is all that is left. Two RPCs (`sharepoint.signInStart` /
  `sharepoint.signInPoll`) keep the OAuth details in the service: the renderer never sees a
  tenant, a scope or a token (the app registration id it sends is public). See
  docs/service-protocol.md.

- **A refused Microsoft sign-in now says who has to act, and hands over the approval link.**
  Microsoft answers a refused device code sign-in with an AADSTS code, a trace id and a
  correlation id — unusable for the audience beeCode is built for. The three cases that
  actually happen are now spelled out: `AADSTS65001` / `90094` / `90095` mean a Microsoft 365
  administrator has to approve beeCode for the organisation, so the form shows an **approve for
  my organisation** button that opens Microsoft's admin consent page (the poll result carries
  the optional `adminConsentUrl`); `AADSTS53003` and friends mean the tenant blocks device code
  sign-in; `AADSTS65002` means the application beeCode signs in as is not authorised to request
  these permissions — the built-in client was used instead of the organisation's own app
  registration, so the message points at the app registration id field instead of blaming the
  wallet. Trace and correlation ids are stripped; an
  unknown code keeps Microsoft's wording with its AADSTS number intact. See
  docs/service-protocol.md.

- **Extensible themes: a palette catalogue layered on the light/dark base.** The theme button
  used to cycle three fixed modes and nothing else. A *palette* is now a named set of token
  overrides on top of one of those bases — it names the kind it paints over and only the
  tokens it changes, so a theme inherits the rest instead of restating forty values.
  Fifteen ship with the app (Midnight, Ember, Sepia, Liquid Glass and the eleven below), and
  any JSON file dropped into
  `~/.beecode/themes/` joins them on the next launch, with no rebuild and no change to a
  component stylesheet. Values are validated before they reach the document — an unknown
  token, a stray `;`, a `url(...)` — and one malformed file costs its own theme only. The
  window background follows the palette, and a theme deleted while it was selected falls back
  to the system instead of leaving a stuck window. See docs/theming.md.

- **A palette can ask for frosted glass.** An optional `effects` block —
  `{ "blur": 22, "saturate": 180 }`, numbers only — is turned by the renderer into
  `--glass-blur` / `--glass-saturate` plus a `data-effects` flag, and
  `src/renderer/styles/36-glass.css` answers with a `backdrop-filter` frost over an aurora
  painted onto the page background. **Liquid Glass** and **Frost Glassmorphism** are the
  shipped palettes that use it, and a user theme can declare the same block. `--bg` stays a
  flat colour, so the window background, the scrollbar gutters and the first frame are
  unaffected.

- **Eleven more shipped palettes: the AetherOS set.** The catalogue grows from four to
  fifteen. Seven paint a light base — Alabaster Editorial (warm paper), Nordic Slate (cool
  grey-blue), Matcha Botanical (soft green paper),
  Neo-Brutalist Pop (off-white with ink rules), Frost Glassmorphism (translucent white
  glass), Monochrome Swiss (white, ink and one crimson) and Dawn (apricot cream) — and four
  a dark one: Obsidian Terminal (slate black), Synthwave Midnight (indigo with neon rose),
  Solarized Amber (low-blue warm dark) and Deep Oceanic (water blue with cyan). Each is a
  plain `ThemePalette` in `src/shared/themes.ts` carrying its own status colours as well as
  the surfaces, so a palette no longer leans on the base scheme's reds and greens; Frost
  Glassmorphism declares `effects` (blur 16) and is therefore the second glass palette.
  (docs/theming.md, README, the theming help topic and the two glass-palette test
  assertions updated.)

- **Palettes can name their own typography.** A `fonts` block — `{ "display", "sans", "mono" }`,
  each a font stack — is written by the renderer to `--display`, `--sans` and `--mono`, so the
  fifteen shipped palettes now paint with the faces the AetherOS prototype recommends for them:
  Synthwave on Space Grotesk and DM Sans, Sepia on Newsreader with IBM Plex Mono, Neo-Brutalist
  on Archivo Black over Space Mono, and so on. The fourteen families ship with the app as woff2
  in `src/renderer/fonts/`, declared in `src/renderer/styles/00-fonts.css` — latin subset,
  variable where the family has one, 519 KB in total — because the first frame has to be right
  with the network off. `--display` is a new token, `var(--sans)` by default, that `h1`–`h4`
  read. A stack is validated as family names only, so a paren, a semicolon or a backslash is
  refused rather than escaped, and a user theme can declare the same block.

- **A new objective archives the old goal and the steps it ended on, instead of wiping them.**
  Setting a different goal used to leave no trace of the goal it replaced: its to-do list was
  either kept under a heading it no longer belonged to or cleared with no way back. A goal that
  is a different objective now moves the previous one — the goal text, the steps with their
  final marks and how many were still open — into a folded "N archived goals" list under the
  plan, and the new objective starts on a clean list. A reworded goal is still an edit and
  keeps its steps: two texts stay the same objective while they share at least 70% of their
  content words, so "ship the installer" and "ship the NSIS installer" do not archive anything,
  while unrelated work does. Clearing the goal leaves the steps alone, and the archive keeps the
  newest 20 goals, survives a session reload and goes away with the session.
  (`src/service/stores.ts`, `src/shared/protocol.ts`, `src/renderer/plan.ts`,
  `src/service/stores.test.ts`.)

### Changed

- **The Safe Wallet is its own Configuration section, behind Developer mode.** It used to be the
  last card of Configuration → MCP & skills, below the plugins and the skill drop target, where
  nothing pointed at it next to the credentials it actually feeds. It is now a **Safe Wallet**
  item in the settings dialog's nav with a section of its own. Because it is not ready for
  general release, that item appears only while `features.developerMode` is on — Developer
  mode is the switch unreleased surfaces use, so reaching the section without it falls back to
  General.

### Fixed

- **`npm test` finishes again in a terminal, and the suite runs in about half the time.** The
  Help MCP's entry-point guard was `require.main === module`, which is also true for the bundled
  test file: the stdio server attached itself to the runner's own stdin and the process never
  exited once its tests were done, so the whole run hung behind it. The guard now steps aside
  under `node --test`; the 121 test bundles are built a few at a time instead of one after
  another, which was over a minute of the gate on its own; and the slate host tests retry their
  temp-folder cleanup, which Windows could refuse with `EBUSY` just after killing the host.

- **A SharePoint library knowledge source now names the credential it is missing.** Attaching a
  SharePoint URL without a usable Graph credential failed deep inside the mirror with
  `SharePoint needs a Safe Wallet entry that produces a Microsoft Graph token` — a message that
  names neither the entry involved nor the way out. The source is now refused at attach time with
  the fix spelled out (Settings → MCP & skills → Safe Wallet, kind "SharePoint", mode "graph"),
  and an entry that exists but yields no token — a `cookie` session or a `shareLink` — is named
  with its mode instead of blamed in the abstract. A URL that points at a list
  (`…/Lists/Tasks/AllItems.aspx`) is refused as well: Graph would have walked the site's default
  document library instead, mirroring the wrong content with no error at all.
  (`src/service/service.ts`, `src/service/knowledgeMirror.ts`, `src/service/service.test.ts`,
  `src/service/sharepointMirror.test.ts`.)

- **The admin-approval link actually opens Microsoft's consent page.** The "approve for my
  organisation" link was built without a `scope`, which Microsoft's v2 `adminconsent` endpoint
  refuses outright (`AADSTS900144: The request body must contain 'scope'`) — so an administrator
  clicking it saw an error instead of the approval screen. The Graph scopes the sign-in asks for
  now travel with the link, and the URL is asserted in the sign-in tests.

- **A signed-in SharePoint source really reaches Graph, and the tests prove it end to end.** The
  device-code sign-in, the Safe Wallet entry it files and the mirror that needs that token used to
  be covered by separate tests, which left the join between them unverified. One integration test
  now walks the whole way: sign in, paste a SharePoint *list* URL (refused for its own reason — a
  list is not a document library — and no longer for the missing credential), then mirror a
  library through an offline Graph stub that asserts every request carries the bearer token the
  sign-in obtained.

- **The Help tab no longer turns its article into a one-character-wide column.** Split on — the
  default — the document pane is half the main area, so the card's fixed 200–280px topic list
  left the article a couple of dozen pixels: a topic read as a tower of single letters under an
  endless scrollbar, which is what "the Help page does not scroll" looks like. The card is its
  own query container now and the two columns stack below 620px of card width — the list on top,
  bounded by `fit-content` so a filtered list of two topics does not keep its share, the article
  on everything under it — and the sidebar returns as soon as the pane is wide enough. Picking
  another topic also opens it at its head instead of wherever the last one was scrolled to. The
  Electron smoke run measures the article width in the split pane and fails below 220px.
  (`src/renderer/styles/35-help.css`, `src/renderer/helpPanel.ts`, `src/main/main.ts`,
  `scripts/smoke.mjs`.)

## [0.3.0] - 2026-12-15

### Added

- **Replies can be dialled from terse to verbose, in first-run setup and in Configuration.**
  A new five-point `agent.verbosity` (default 3, "Balanced") is rendered as a slider in the
  First Run Wizard's permissions page and in the Agent card of Configuration, and both read
  their label from the same `verbosityLabel` that names the level. The value is not
  decorative: `buildSystemPrompt` emits one `ANSWER STYLE:` line from `verbosityDirective`,
  so level 1 answers in a sentence or two and level 5 walks through the details step by step.
  A missing or out-of-range value from an older config is clamped by `normalizeConfig`
  instead of reaching the prompt as `undefined`. (`src/shared/verbosity.ts`,
  `src/shared/protocol.ts`, `src/shared/defaults.ts`, `src/service/llm/prompts.ts`,
  `src/service/session/AgentLoop.ts`, `src/renderer/onboardingWizard.ts`,
  `src/renderer/panels.ts`, `src/renderer/main.ts`; five new offline tests over the scale,
  the clamp, the prompt line and the two new config fields.)

- **Developer mode opens the Console.** A new `features.developerMode` switch in
  Configuration enables an **Open DevTools** button and arms `Ctrl+Shift+I`; both call the
  new `beecode:devtools-open` IPC channel, which toggles detached DevTools on the focused
  window. The main window now always allows `devTools` (it used to follow the dev flag),
  since a sandboxed renderer with no route to the Console leaves nothing to debug with — the
  gate moved into the renderer, where it stays shut for a user who never asked for it.
  (`src/main/main.ts`, `src/main/ipc.ts`, `src/preload/preload.ts`, `src/shared/bridge.ts`,
  `src/renderer/panels.ts`, `src/renderer/main.ts`.)

- **A session in the rail shows at a glance that it has slates.** Each row now carries a small
  slate glyph with a count of the slates that session can open — its own drafts plus the
  workspace's promoted apps — so "which chat made that page" is answered before opening
  anything. The count comes from a new `SlateStore.count()`, two directory reads, and rides
  along with `session.list` instead of being asked for row by row; the rail row is updated
  when a slate is created or removed, so it follows the gallery without a refetch. A session
  with no slates has no marker at all.

- **A session in the rail also shows that it has a browser tab.** The row carries the same
  kind of badge for the dock: a window glyph with the number of tabs the session opened, so a
  page the agent left behind is visible in the rail without switching to that session. The
  tab already recorded the session that opened it (`Tab.sessionId`); `BrowserTabInfo` now
  publishes it, and the renderer counts it from the dock's own state — including the sets
  parked in other workspaces — because the tabs live in the main process and never reach
  `session.list`. A page you opened yourself belongs to the workspace, not to a
  conversation, so it marks no row.

- **A live slate opens in the user's own browser.** `slate://` is this app's private scheme,
  so no other browser can resolve the page — the live bar now has **open in browser**, and
  the host answers that by serving the same document a second time from a loopback port
  (`127.0.0.1`, random port) behind a token in the path, with the CSP, allowlist and submit
  endpoint of the copy shown in the app. The browser page is its own from then on: Stop in
  beeCode does not close it, and the port is closed when the app is. The token is the whole
  access check, so an unguessed path is the only thing a stray request from another page could
  find.

- **The transcript draws diagrams, SVG and images instead of printing their source.** A
  fenced `mermaid` block — a flowchart or a sequence diagram — is laid out by a new
  dependency-free renderer in `src/renderer/diagram.ts` and drawn as inline SVG, so it themes
  with the rest of the chat; a block long enough to promote still becomes a slate. An `svg`
  block is rendered through `<img>`, an inert document whose scripts never run, so an
  untrusted drawing needs no sanitiser. A `png`/`jpg`/`gif`/`webp` block holding base64 or a
  `data:` URL becomes a picture captioned with the pixel size read from its header, and
  `![alt](data:image/png;base64,…)` works inline. A block the parser cannot read comes back as
  a card naming the supported syntax instead of a wall of code, and the RENDERING section of
  the system prompt tells the model the three forms exist.
- **A subagent's memory write is now a proposal, not a note.** A delegated run may recall
  memory but no longer writes standing context: `memory_write` stages
  `proposals/<session>/<key>.md` beside the notes, invisible to the store, the prompt and
  every read tool, and the Memory section of the Skills & memory panel shows it as a review
  card with **Keep** and **Discard**. Nothing an agent staged is remembered until a person
  keeps it.
- **The prompt says what is in each attached knowledge folder.** Knowledge folders are
  indexed by the same scanner as memory notes and skills (a new `tree` layout), so the
  knowledge block names up to twelve markdown documents per folder with their titles, counts
  the rest (`… N more — fs_list <path>`) and reports any file it could not read.

- **Workspace notes are visible to the user, not just to the agent.** `memory_write`
  wrote into a hashed JSON map nobody could read: the Skills & memory panel listed only the
  tools, and the file was named after a hash of the working directory, so a note could be
  recalled by the agent but never inspected by the person it was about. Notes are now plain
  Markdown with front matter that the agent searches with `memory_list` / `memory_search`,
  and the Skills & memory panel lists them read-only — key, category, trust, age and
  summary — with **Open folder** to browse them in the user's own editor. Notes the parser
  rejects are counted and listed instead of silently dropped, and the injected summary says
  when it was truncated, so an incomplete memory can no longer pass for the whole of it. The
  existing JSON map is migrated on first read and stays reachable behind `memory.legacy`.

- **Notes can be deleted, every scope has a ceiling, and a note write is a real mutation.**
  A first pass of the note store left three holes: the agent could only ever add notes
  (a scope that filled up had no way back), `maxNotes` and `indexBudget` were documented
  but read by nothing, and `memory_write` was marked non-mutating, so a plan-mode session
  could write standing context the user never saw and never got an audit line.
  `memory_delete` removes a note by key, the cap is counted from disk before a write and
  the refusal names the tool that frees a slot, `indexBudget` sizes the two prompt blocks
  together (and an agent block squeezed out of that budget is named rather than dropped in
  silence), `memory_write` now refuses in plan mode and a user-scope write asks for
  approval because every workspace reads it, and both writes and deletes land in the audit
  log. The Memory panel also lists `[[key]]` references that point at a note which does
  not exist.

- **A replaced note says what replaced it, and notes can be linked.** `supersedes` was
  parsed and then honoured only in one direction: the older note vanished from the prompt
  with nothing in the file to explain why the agent had stopped recalling it. The replaced
  note now gets `superseded_by` written into its front matter, is hidden from the prompt
  blocks exactly like an expired note, and the Memory panel marks the row "superseded by …"
  so the note is visibly still a file rather than a memory that quietly disappeared. A new
  `memory_link` tool appends one `[[key]]` ref to a note; backlinks stay computed rather
  than stored, so linking twice is a no-op and a stale link cannot outlive the note it
  points at.

- **A note about a file comes back when the agent opens that file.** The prompt blocks are
  a fixed index: once the store outgrew the budget, a note could be dropped from the prompt
  and never be recalled at the moment it actually mattered. `NoteStore.describe()` now
  takes the files the turn has touched — `AgentLoop` collects the `path` of every `fs_*`
  call and passes it along — and attaches up to three notes whose `refs` name one of them,
  in a 200-char `ATTACHED` block that says the text is data. A note already rendered in the
  budgeted blocks is never repeated, and `memory.autoAttach` switches the block off. Two
  config keys that were declared and read by nothing now do what they say:
  `memory.writeIndexFile` writes the generated `index.md` beside the workspace notes — a
  sorted table for review and for a git diff, written through a tmp file and rename, never
  read back and never scanned as a note — and in-repo notes get a `.beecode/.gitignore` of
  `*`, so an agent's scratch note cannot land in the user's next commit unless
  `memory.commit` asks for it.

- **Skills and memory notes are read by one scanner.** The two knowledge surfaces had each
  grown their own `readdir`, their own front-matter reader and their own change-detection
  fingerprint, so the same broken file was quarantined by one and silently dropped by the
  other. `src/service/notestore/scan.ts` is now the single markdown scanner: it finds the
  files (flat for notes, one folder per skill for skills), parses front matter with the
  strict note parser, enforces the size ceiling, and reports a file it could not use —
  `oversize`, `unreadable`, or the parser's own reason — instead of dropping it. What a
  problem means is still the consumer's call: a note is quarantined and counted, a skill
  falls back to the old tolerant line-wise reader for front matter the note grammar refuses
  (a `description: >` block scalar, say), so every skill that loaded before still loads.
  The change digest is shared as well, so an edit to a skill is noticed by the same rule as
  an edit to a note.

- **MCP servers and skills can be added straight from the chat.** Installing one meant
  leaving the conversation for Settings → MCP & Skills and filling in a wizard, so asking the
  agent for a tool it did not have yet ended in a manual detour. Two mutating agent tools now
  do it: `mcp_add` accepts whatever the user actually has — a pasted `{"mcpServers": {...}}`
  block, a command line, or a URL — saves that definition, connects, and reports the tools the
  server answered with or the advice to fix the failure; `skill_create` writes a
  `SKILL.md` playbook the user described into the user skill folder and rescans so it loads in
  the same turn. Both go through the same functions as the gallery wizard, refuse a taken name
  without `overwrite`, and flag env values that are still placeholders. The composer's wrench
  button opens a menu with the three ways in — the Gallery tab, *Install an MCP server*,
  *Create a skill* — the last two seeding the composer instead of a form.
- **Skills are edited inline instead of recreated by hand.** The skills list could install,
  promote and delete a playbook but never open one, so fixing a wrong instruction meant
  finding the file on disk. `skill.author` is the RPC behind the new *Edit* button: the
  renderer sends the name and the markdown, the service writes the file the scan found — a
  project skill stays in the project, a user skill in `~/.beecode/skills` — and returns the
  rescanned list, so the next turn loads the new text. It refuses an empty or oversized
  playbook without writing, creates a skill when the name is new, and gives a folder that was
  only a `README.md` a real `SKILL.md` beside it instead of shredding the README.

- **Skills installed while the app is running are picked up without a restart.**
  `SkillStore.ensure()` rescanned the skill roots only when the working directory changed,
  so a playbook dropped into `~/.beecode/skills/` mid-session stayed invisible until the
  next launch. The store now keeps a cheap fingerprint of every root — entry names, mtimes
  and kind — and rescans the moment it moves.
- **A Safe Wallet holds the credentials remote folders need.** A remote source accepted a
  user name and a WebDAV password and nothing else, which left every authenticated endpoint
  out of reach. Credentials now live in one place — `~/.beecode/wallet.json`, AES-256-GCM
  sealed under a key Electron's `safeStorage` wraps — and the renderer is handed the field
  *names* only. Saving with an empty secret keeps the stored one, and a token obtained at
  run time (refreshed JWT, two-step session, Graph bearer) is cached on the entry with its
  expiry.
- **Authenticated remote folders: Basic, API key, JWT, two-step sign-in and SharePoint.**
  `knowledge.addSource` takes an `auth` naming a wallet entry instead of embedding a
  password, and the new `sharepoint` kind walks a Microsoft 365 document library through
  Graph — app-only client credentials, a delegated token, a sharing link (`/shares/u!…`)
  or a pasted `FedAuth`/`rtFa` cookie pair.
- **Files dropped on the Files tab visibly land.** The standing drop note breathes while a
  dragged file is over the window and the rows a drop just created fade in, so a copy that
  finished silently now looks finished.

- **`npm run manual:check` drives the real app over the debugger for the flows only
  Electron can prove.** Signing in through the wizard — endpoint, portal enable, key, model
  hand-off and the restart after it — and raising the step limit were checked by hand, so a
  regression looked exactly like a working build. The harness boots `dist/main.js` on a
  scratch `BEECODE_HOME` against a mock portal and a mock OpenAI-compatible model, asserts on
  the DOM, the config file and the requests the mock receives, and prints one PASS/FAIL line
  per claim; the step-limit phase covers both the idle resume and the resume queued behind a
  turn that is still running. Opt-in and outside `npm run check`: a phase waits for a real
  wizard and takes about a minute. A failed run keeps its scratch home for inspection.

- **A help system, in the app and over MCP.** The manual is one catalogue
  (`src/shared/helpTopics.ts`, 18 topics across four categories) read by two surfaces: a
  **Help** tab in the main area — the topbar `?`, `Ctrl+Shift+H`, searchable, remembered
  across restarts like the gallery — and a **Help MCP server** (`dist/help-mcp.js`) that
  serves the same topics to any MCP client as `help_topics`, `help_search` and `help_read`
  plus one `beecode-help://<id>` resource per topic. Without a second place to edit, the
  tab cannot drift from what an agent is told. `npm run help:mcp` runs the server; the
  Electron smoke gate opens the tab, filters it and closes it again
  (`src/renderer/helpPanel.ts`, `src/helpmcp/server.ts`, `docs/help.md`).

### Changed

- **The transcript no longer drags you back to the bottom while you read it.** New output
  forced the chat column to the tail on every render, so scrolling up to re-read a message
  was a fight against the app. The column now follows the tail only while it is there, a
  rebuild of the transcript keeps the reader's `scrollTop`, and output that arrives while
  you are up in the history raises a floating **New messages** pill — clicking it, or
  sending a prompt, glides to the bottom and arms the auto-follow again.

- **A message now appears where the action that raised it happened.** Every status message in
  the renderer went through one faint line under the composer, and around thirty of that line's
  call sites are actions taken in the right panel — slates, files, knowledge folders, doc tabs.
  A click inside the panel therefore answered in the far corner of the window, in the same grey
  as the idle placeholder, and with the panel unpinned it landed underneath the very panel that
  raised it. Those calls now report in a notice row under the panel's own tabs (`#panel-notice`),
  graded `info` / `warn` / `error`: an error waits for its dismiss button, the rest clears itself.
  The composer hint keeps prompt, session and model talk and colours its own warnings and
  errors instead of printing them in the idle grey. With the panel collapsed a panel message
  falls back to the corner notice stack, which carries the same three levels (an error card no
  longer fades on its own). The rule — source × level → channel, lifetime, class — is
  `renderer/status.ts`, kept pure so it is tested without a DOM.

### Fixed

- **The chat stays put in the single-panel layout while browser pages are open.** Every state the
  browser host reports — a tab's title changing, a page starting or finishing a load, a tab
  closing — was treated as a page that had just arrived, and in the single panel (split off) an
  arriving page claims the whole main area, so the Browser tab was activated again and again and
  the user was thrown out of the conversation a while after going back to it. Only an actual
  arrival — a page becoming visible — reveals the tab now (`src/renderer/main.ts`).
- **A live slate can be run again after it was closed once.** The renderer remembered the one
  automatic start per slate version in a set that was never cleared, so with
  `features.slateLiveByDefault` on, a page started the first time a slate opened and every
  later attempt on that same version was refused — reopening the slate, switching tabs, and
  Stop followed by the switch all did nothing. The bookkeeping is now an `AutoLiveGate`
  (`src/renderer/slateDocLive.ts`): a page that is actually up clears both marks, a closing tab
  releases its entry, and a page the user stopped stays stopped only until the switch is
  clicked — the latch follows the page, not the app's memory. The gate is DOM-free, so the
  four states (first paint, repaint, stopped, reopened) are covered by node tests.

- **The gallery shows its Skill Categories, titled, above the market list.** The row of
  category chips sat under the toolbar in the markup but nowhere on screen: it is a scroll
  container inside the card column, so its automatic minimum height is 0, and at the default
  flex-shrink a long list shrank it to a three-pixel sliver — a scrollbar line and nothing
  else. The row now keeps its own height and the result list is the only part that gives way,
  and the chips sit in a titled block — "Skill Categories" beside the bucket and entry counts
  — so "All", "Productivity", "Design & UI/UX" and the rest read as the filter they are
  rather than as anonymous buttons. The Electron smoke now measures that block and its title;
  before it only counted the chips in the DOM, which passed while they were invisible.

- **A Safe Wallet entry now signs in to a private `git` knowledge source.** Picking one for a
  `git` source resolved the entry and then dropped it: the clone ran anonymously and failed
  with git's bare `Authentication failed`, so a private repository could only be mirrored by
  embedding a token in the URL — plain text in `config.json`, and echoed back into the UI
  whenever the clone failed. A `basic` entry is now answered through a `GIT_ASKPASS` helper
  (a temp script that prints environment variables, so no secret is written to disk and
  nothing reaches the command line) and an API-key, JWT or two-step entry is sent as
  `http.extraHeader`; both travel as `GIT_CONFIG_*` variables. The system credential helper is
  cleared for the clone, because Git Credential Manager answers first otherwise and would hand
  git a stale credential for the same host. An entry that cannot work — a wallet credential on
  an `ssh://` remote, or a key that only lives in the query string — is now refused with an
  explanation, and credentials are scrubbed from the error that surfaces. The legacy
  user/password pair, which git never read, is hidden for git sources. A wallet entry may also
  be an **SSH key**: it covers `ssh://` and `git@host:` remotes, where no HTTP credential can
  reach. The key is written to a temp file created mode 600 for one clone and deleted afterwards,
  `ssh` is pinned to that identity (`IdentitiesOnly=yes`), a stored passphrase is answered by an
  askpass helper that refuses a host key it cannot verify, and an entry that was named but cannot
  sign in is refused with an explanation instead of falling back to an anonymous clone.

- **The prompt hint no longer runs across the attach and send buttons.** The placeholder
  carries the send and return keys, and in a narrow chat column it wrapped onto a second
  line that the one-line input painted over the strip the floating tools sit in. The input
  now sizes itself to its content — placeholder included — and re-fits whenever the chat
  column changes width.

- **The floating side panel no longer covers the composer.** Unpinned, the panel is a
  `position: fixed` sheet over the workspace, so the right 360px of the chat column — the
  send button and the hint line, the two things the bottom of the column exists for — sat
  underneath it. The chat column keeps the width it gains from floating (that widening is the
  whole point, and the layout probe in the smoke run depends on it), but the composer now
  keeps clear of the sheet while it is up (`padding-right: calc(var(--sheet-w) +
  var(--space-18))`), so its controls stay reachable.

- **A portal sign-in keeps its model when the app restarts.** The sync folded the issued key
  and endpoint into the preset list, but only in the service's memory: `config.json` kept the
  portal block with an empty preset list, so the next launch started holding a key it could not
  attribute to any model and the picker came up blank. The fold is written to disk now, and a
  failed write is logged as a warning instead of being reported as a failed sync.

- **Editing a permission no longer shuffles the app list.** The *Apps beeCode may use* card drew
  the rules in whatever order the policy array happened to hold, and every tick re-ran the whole
  panel, so the row the user had just touched could jump somewhere else in the list. The card now
  draws a stable alphabetical order of the rules (storage order is untouched), and a draft the
  panel is editing is chained to the draft it just wrote instead of to the policy it was drawn
  with, so two ticks inside one save round-trip no longer overwrite each other and flip a box back.
- **Signing in to the LLM portal from the first-run wizard connects it.** The portal ships
  switched off, and a sync against a portal that is off is a no-op — the wizard called
  `portal.sync` without ever turning it on, so it could report success while nothing had been
  configured. Setup now saves `enabled`, the end point and the account first (which also makes the
  next launch sync by itself) and adopts the config the sync returns. The end point field is read
  at submit time, so a host typed on that page is the host that is signed in to, and the *Sign in*
  button re-checks its own state as the fields change.
- **The model chosen in the wizard is the model the app shows.** Saving a model is not the same as
  showing it: the top-bar picker is built from config and the wizard only re-rendered the panels,
  so a first run ended with the picker still offering the model (or the absence of one) from before
  the wizard. Both wizard paths — sign-in and provider/key — now repaint the picker and probe the
  catalogue through one `adoptModelChange()`, the same pair Settings uses.
- **Raising the step limit continues the stopped turn straight away.** The note's button used to
  raise `agent.maxSteps` and then ask the user to send *continue* themselves. It now sends the
  resume prompt itself once the new limit is in config, queueing it behind a turn that somehow is
  still running, and says *continuing* instead of *send "continue" to resume*.

- **`config.json` is replaced, never truncated.** The writer opened the real file and wrote into
  it, so a process that died mid-write left a 0-byte `config.json` behind and the next launch
  came up with no settings at all — the manual check caught exactly that after a sign-in. The
  write now goes to `config.json.tmp` and is renamed into place, which is atomic, and the temp
  file is removed when the write fails.

- **The first-run wizard no longer opens on a step that is already answered.** `loadAll()` was
  guarded by a bare flag, so the second caller — the service-ready event and the poll both ask —
  returned while the first load was still running, and `maybeOpenSetup()` read a half-loaded
  state. On a slow start the wizard therefore opened on *Choose a workspace*, with Continue
  disabled, for a folder that was already configured. Callers now await the load in flight.

- **The README screenshots are taken through the debugger instead of `capturePage`.** A
  `capturePage` on a window whose DOM changed a moment earlier hands back the frame painted
  *before* that change: the two settings sections came out byte-identical, so did the two wizard
  pages, and the knowledge crop was pure white while its rows were in the DOM. Every capture now
  rasterises the renderer's current state through `Page.captureScreenshot` (with `capturePage`
  as the fallback, recorded as `captureVia` in the report), a shot whose ink share is under 0.4%
  counts as blank, the settings body is checked for ink in its own crop, and two shots with the
  same SHA-1 fail the run instead of shipping one picture under two names. All nine images in
  `docs/images/` were regenerated, and the README's model section no longer describes the sample
  presets that no longer ship.

- **The Memory panel's notes folder opens.** "Show the notes folder" answered
  `Could not open the notes folder: Error invoking remote method 'beecode:reveal-path':
  Error: that path is outside the workspace` — user-scope notes live under `BEECODE_HOME`,
  which by design is outside every workspace, and the reveal bridge only knew the workspace
  root. `src/main/revealTargets.ts` now names the roots the file manager may be pointed at —
  the live workspace plus beeCode's own `memory` folder, computed by the host and never
  taken from the path the renderer sends — so a repo-scope notes folder keeps working and the
  stale-renderer guard stays intact.
- **A running slate no longer buries its own controls, so "open in browser" is there.**
  The gallery gave a run the whole pane as its rectangle, and a live page is a native view
  painted *over* the DOM: the tile with `Stop` and `open in browser` ended up underneath
  the page, which is why the button was visible only for the moment between the click and
  the page attaching. A live bar now sits above the page — it names the run and carries
  both controls — and the page fills the pane minus that bar (`pageBox`), so the way out
  to the browser and the way to stop stay reachable for the whole run
  (`src/renderer/slateGallery.ts`, `src/renderer/styles/28-log.css`).

- **A live page comes back after the user looked at the chat.** Run v1, switch to Chat,
  switch back, Run v1 again and nothing appeared — for good, until the app was restarted.
  Two things together. The Slates gallery's stage watcher asked `!pane.isConnected`, and
  that pane (`#doc-pane`) stays in the document when the Chat tab takes over: it is only
  `hidden`, so the watcher never stood down and reported the empty rectangle it measured
  every frame — the renderer's word for "something covers the page". `SlateLiveHost` kept
  that verdict, so the next `show()` found itself under an overlay that was not there,
  attached nothing and answered `visible: false` with no error at all. The host now takes
  its covered verdict from the rectangle the run itself came with (`claimRunBounds`), and the watcher asks
  `stageOnScreen` (`isConnected && !hidden`) so a pane put away reports nothing.
  (`src/main/slate/host.ts`, `src/renderer/nativeStage.ts`, `src/renderer/slateGallery.ts`,
  `src/renderer/mainArea.ts`, `src/renderer/nativeStage.test.ts`; new probe
  `scripts/probe-slate-reopen.mjs` reproduces show → hide → stale zero bounds → show in a real
  Electron window and fails without the fix.)
- **The Slates tile offers "open in browser" for the page it started.** A slate is run
  from its tile — the `Run v1` button — not from a document tab, so the strip button added
  for document tabs sat on a surface nobody runs a slate from and the tile had no way out to
  a browser at all. The tile now carries the control for exactly as long as its own page is
  up, which is also the only window in which a loopback address exists to send
  (`src/renderer/slateGallery.ts`, `src/renderer/slateDocLive.ts`,
  `src/renderer/styles/28-log.css`, `src/renderer/slateDocLive.test.ts`).
- **"Open in browser" is finally where the default setting can reach it.** The button
  existed only in the live bar, and `features.slateLiveByDefault` hides that bar the moment
  the page is up — so in the default configuration a live page had no route to the user's own
  browser at all. The tab strip now carries the same button next to the switch that stops the
  page, drawn from the bar's own builder so there are not two of them, and only while a page
  is actually up: the loopback address the browser is sent to exists for exactly as long as
  the run does. `docLiveStripExternal` names that rule and is tested for the automatic mode,
  a page that is down, another tab's page and no target at all.
  (`src/renderer/mainArea.ts`, `src/renderer/slateDocLive.ts`,
  `src/renderer/styles/24-doc-pane.css`, `src/renderer/slateDocLive.test.ts`.)

- **A slate opens live again after the first time.** Chromium aborts a navigation the app
  itself replaces, so when a tab asked for its page again while the previous ask was still
  on its way — switching back to the tab, or a changed version's tab repainting 29 ms
  later — the abandoned `loadURL` rejected with ERR_ABORTED and the host published that
  abort as the answer: the live page was reported failed while it had in fact loaded, and
  the next attempt landed in the same race, so no slate opened live any more.
  `SlateLiveHost` now keeps that bookkeeping in `LiveNavigation`: only a navigation that
  actually starts takes a number, a second ask for the address already on its way joins
  that navigation instead of aborting it, and neither an abort a newer ask caused nor a
  joined ask's arrival can leave the address looking like it is still loading. A refusal
  now also says so where it happened: the live bar is rendered for
  a page that did not attach even with `slateLiveByDefault` on (the reason used to live
  only in the tab switch's tooltip), the reason is appended to
  `~/.beecode/logs/service.log`, and the smoke gate asserts both the re-show and the
  double ask. (`src/main/slate/host.ts`, new `src/main/slate/liveNav.ts`,
  `src/main/main.ts`, `src/renderer/slateDocLive.ts`, `src/renderer/mainArea.ts`,
  `scripts/smoke.mjs`; new offline tests `liveNav.test.ts` for the join/settle ordering
  and the per-tab match of a reported failure in `slateDocLive.test.ts`.)

## [0.2.3] - 2026-12-14

### Changed

- **No model presets ship any more, and an empty `models` list is valid config.** The four
  curated presets (`claude-sonnet`, `gpt-4.1`, `local`, …) made a fresh install look
  configured while nothing had been chosen: they pointed at endpoints nobody had a key for and
  at a local server that may not be running. `defaultConfig()` now starts with `models: []`
  and `defaultModelId: ''`, `normalizeConfig` accepts that instead of throwing "at least one
  model preset is required", and the app reads the empty list as "not set up yet": the model
  picker shows *No model — run setup*, a prompt opens the setup wizard instead of failing
  inside the service, and Settings → Model shows a *No model yet* card with the delete guard
  gone so the last preset can be removed. The service's own error now says *run setup* rather
  than pointing at a panel.

### Added

- **`npm run docs:screenshots` captures the wizard's last two pages too.** The README
  shows the permissions page and the summary page, but those two files came from a hand-driven
  run: the capture script only knew the app window, the dock, settings, the terminal and the
  side column, so regenerating the screenshots silently left the pair behind and the README
  drifted from the UI. The capture now opens setup the way a user does — Settings → **Run setup
  again** — walks to the permissions page, and records it and the summary page, asserting that
  four modes and three summary rows are on screen and reporting them as
  `wizard.permissions.choices` / `wizard.ready.rows` so a page that stops rendering fails the
  capture instead of shipping quietly.

- **A first-run wizard asks for the three decisions the app cannot make alone: the workspace,
  the model, and the mode sessions start in.** It opens once, on the first start that is not the
  offline smoke gate, and walks five pages — welcome, folder, model (sign in, or a provider
  and its key), permission mode, and a summary that repeats the answers back. Each page writes
  through the path Settings already uses (the folder picker, `config.set`, `session.setMode`),
  so a half-finished run leaves a working app and a folder-less app is still stopped by the
  workspace gate rather than by the wizard; skipping counts as done, so it does not nag on
  every launch, and Settings → **Run setup again** re-opens the same pages prefilled. The flag
  is one JSON file the main process owns, so a wiped renderer bundle cannot claim setup ran.
- **`npm run styles` guards the stylesheet structure.** It checks that every `@import`
  resolves, that each rule sits in the layer its file declares, that the scale tokens are
  defined, and that the `!important` count stays at today’s three, so the new layout cannot
  rot back into an unlayered pile.
- **Setup offers no sample models: the model page is a sign-in, or a provider and its key.**
  The page used to list the presets the app ships with and ask which one to use, so a fresh
  install could be "finished" by clicking a model nobody held a key for. It is now two tabs —
  sign in to the LLM portal (endpoint, account, password; the portal hands back the key, the
  endpoint and the model list), or name the provider family (Anthropic, OpenAI, Azure OpenAI,
  Ollama, any OpenAI-compatible endpoint), the model id and the key. The provider list is a set
  of endpoint kinds and never names a model, because the endpoint is the authority on what it
  serves. A local endpoint is allowed without a key; saving the manual tab replaces the model
  list with the one configured model, so Settings stops offering endpoints nobody chose, and the
  key still lands in `secrets.json` rather than `config.json`.

### Changed

- **The renderer stylesheet is split into layered modules instead of one 3,200-line file.**
  `styles.css` is now a 47-line entry that declares `@layer reset, tokens, base, components,
  utilities` and imports 34 numbered modules from `styles/`. The number in the filename *is*
  the cascade order inside `components`, so a rule’s position is readable from its name
  instead of being a line number 2,000 rows down. Nothing renders differently: every
  original rule is still present exactly once, the 728 token substitutions expand back to
  the literals they replaced, and the winning declaration for all 2,931 property/subject
  pairs was recomputed before and after the split.
- **Spacing, radius, type size and z-index come from named scales.** `--space-*`,
  `--radius-*`, `--font-size-*` and `--z-*` sit beside the palette, which keeps its existing
  names: `--rail-w` and `--panel-w` are written from TypeScript, and every colour differs
  between themes, so renaming those for symmetry alone would have been churn with real
  visual risk.
- **Secondary type sizes move from 11px to 12px, and focus rings share one `--focus-ring`**
  instead of three per-component colours.

### Fixed

- **A smoke probe that throws no longer hangs the gate.** `runSmokeCheck()` was awaited
  unguarded, so an exception inside the in-page probe left the window open and wrote no
  report at all: `npm run smoke` waited out its full 240 s timeout and then printed only
  "no report written", which said nothing about the cause. The throw is now logged with its
  stack and the process exits 1 straight away.

## [0.2.2] - 2026-12-08

### Changed

- **The gallery tab is remembered across launches.** Opening the gallery (the topbar switch
  or Ctrl+Shift+G) now keeps it in the tab strip for the next run, and closing it keeps it
  closed; when the gallery was the tab on screen the window reopens on it, otherwise the chat
  stays the landing view. Two `localStorage` flags carry it beside the split and column widths
  (`beecode.gallery.open`, `beecode.gallery.return`), both read at boot and both written behind
  a `try` so a window with storage disabled simply forgets the tab. Before, the flag lived only
  in memory: the tab vanished on restart with no trace of where it went, and the only way back
  was a keyboard shortcut the user had to know about.

- **The internal browser bar is two fixed rows, Chrome-style.** The tab strip, the tab counter
  and the URL field with its five buttons all shared one line, so the second or third tab was
  pushed into a scroller the user could not read — and the parked-workspace chips plus the
  "3 in another workspace" counter spent the width a tab needed. The strip now owns the top row
  at the full width of the bar and the address line sits on the row below, so the two no longer
  compete for width and the strip never shrinks to make room for the URL field. The URL field
  takes the leftover width of its row instead of a fixed 200px, tabs and parked chips are
  narrower (176px / 128px), and the counter reads "3 parked" with the longer sentence kept in
  its tooltip.

### Fixed

- **A parked workspace chip switches back to that workspace.** The chip told the dock which
  tab to aim at, but nothing asked the renderer to switch workspace, so the click went
  nowhere and the tabs of the other workspaces could not be reached from the bar at all. The
  dock now receives the renderer’s own switch path (`applyWorkspace`), and the option is
  required rather than optional so a future caller cannot mount a bar whose chips do
  nothing: the host holds the aim until that workspace is on screen, then brings its active
  tab forward.

- **The gallery's category row no longer looks empty while it is loading.** A cold start
  painted a single chip labelled "All" with no count, which reads as "the categories are gone"
  rather than "still reading"; the row now holds four dashed placeholders (`aria-busy` on the
  row) until the first `gallery.list` answer arrives, and falls back to the bare row when that
  read fails, so a dead service is still distinguishable from a slow one.

## [0.2.1] - 2026-12-08

### Added

- **The internal browser can be pointed at — several times before sending.** A *mark* button
  in the dock turns the page into a selection surface: drag a rectangle, type what is wrong
  with it in the card that appears next to the selection, then *Add another* (or Ctrl+Enter)
  and drag the next one. The overlay stays up between marks, *Undo* drops the last one, scroll
  is frozen so a mark cannot drift off the region it described, and *Send N areas* reports the
  whole set as one message. Each mark keeps its number badge inside its crop and the prompt
  lists the comments in the same order, so the model can line picture 3 up with "3." instead of
  guessing. The page script lives in the same isolated world as the AI cursor and draws into a
  closed shadow root — and listens to its own key events from inside that root, because a key
  event seen from outside is retargeted to the host element and Enter would vanish without a
  trace. The page cannot style or read any of it; Esc, Cancel, a tab switch or a navigation all
  tear it down. Main crops every rectangle with `capturePage`, writes the PNGs next to the other
  screenshots, and the marks enter the composer as numbered thumbnails beside the comments — the
  user still presses Enter, so nothing is sent behind their back. The prompt carries the pixels
  as image parts as well as the paths (new `PromptArgs.images`), which is what lets a vision
  model answer about regions without spending a file-read round trip on them.

- **A live slate page takes marks as well.** The dock's *mark* now sits on the bar above a
  running slate — and above a plain `.html` file run live — so a page that renders in its own
  tab can be pointed at exactly like one in the internal browser: drag, comment, *Add another*,
  *Send N areas*, and the crops land in the composer as numbered thumbnails. It is the same page
  script in an isolated world, so a slate's own scripts (which run in the main world) can neither
  see the overlay nor restyle it, and *Esc* inside the page ends the mark with the bar following
  through `annotating`. Three things differ from the dock: the page source is a function body and
  has to be evaluated inside one; a mark has no agent tab to hang from, so it is armed against
  the host's own view and ended by `hide`, a new `show`/`showFile` or the view going away; and a
  navigation never settles the page-side promise at all, so the host listens for
  `did-start-navigation` instead of waiting on it. The crop loop is now `cropMarks` in
  `src/main/browser/annotationShots.ts`, shared by both hosts, with the zoom correction covered
  by its own test.

- **A created slate announces itself and is lit up where it is listed.** `slate.update` fires
  for a new version of an existing slate as well as for a new one, so the renderer compares the
  `slate.list` reading it already holds against the one it just read and only a genuinely new
  id is announced: a corner notice naming the kind and the slate, with a *Show* action that
  opens the gallery at it, and a five-second pulse on the tile and on the sidebar row (both
  carry `data-slate-id`, so one class reaches whichever is on screen). The first reading of a
  session announces nothing — those slates predate the window.
- **The gallery's card has an Installed pane.** `Browse` reads the catalog; `Installed` answers
  what that catalog has actually put on this machine — every MCP server with its transport, tool
  count and connection state, and every `SKILL.md` folder with its source and path. Both lists
  paint from the service state Settings already holds, `Reload` re-reads the servers in place,
  and a removal asks once before it acts instead of leaving the card for Settings → Integrations.
- **Workspace files and folders answer a right-click.** A row in the Files panel opens a menu —
  *Open*, *Open in Explorer*, *Copy path* and, for a file, *Copy into a knowledge folder* — and
  the card's folder opens the same menu for the folder being listed. Every item calls what the
  panel's own controls call, the box is clamped inside the window instead of hanging off an edge,
  and only one is ever on screen.
- **A run that needs you reaches you when beeCode is not the window in front.** The main process
  watches session status itself and raises a system notification when a run finishes or stops for
  approval while the window is minimized, hidden or unfocused; a click brings it back. Nothing is
  raised while the user is looking at the app — the corner notice already says it there.
- **A scheduled run starts in the folder you choose.** The working-folder field is now a picker of
  the open workspace and the recent ones, and *Choose…* opens the native folder dialog for a
  folder that is not in that list yet (it can create one).

### Changed

- **The Gallery tab toggles.** The top-bar icon (and `Ctrl+Shift+G`), which only opened the tab,
  now closes it as well: while the gallery is on screen the button reads as pressed and the
  shortcut takes it away, landing back on Chat. The tab also carries a `✕` like a document tab,
  so it can be dismissed from the strip.
- **Dual-panel mode no longer offers a Chat tab.** The conversation already has the left column to
  itself, so the tab that would put it back in the right column is not drawn; turning the split
  off brings it back.

### Fixed

- The side panel's resize grip no longer sits on top of the column beside it: a grip is a 10px
  strip on the column boundary, so half of the neighbouring list's scrollbar answered the drag
  instead of the scroll. Each grip now lives inside the column it resizes.
- Both side columns collapsed at once left the collapsed rail's 240px track behind — a dead
  strip beside the workspace. The pair now has its own grid rule.
- **The workspace path sits under the session title.** `#workspace-btn` is a button inside the
  header's title column, and a button child is stretched across that column while centring what
  it holds — the folder row therefore floated into the middle of the header and its click target
  was the whole line. It is pinned to the start of the column instead, and the smoke probe now
  measures the offset so the row cannot drift back.
- **Open in Explorer opens something.** `beecode:reveal-path` resolved the path against the
  workspace string captured at startup, which is empty on a fresh launch and never followed a
  folder picked afterwards, so every path was refused as outside the workspace and the button did
  nothing. The handler now asks for the live root, and the same getter feeds the
  copy-into-workspace guard and the folder dialogs' default path.

- **The dependency alerts the build toolchain can clear in-range are cleared.** Dependabot
  flagged 22 advisories on `main`; all of them sit under `electron-builder` as development
  dependencies and none ship in the app (the packaged `app.asar` carries only `dist/`,
  `resources/` and `package.json`). `cross-spawn` 7.0.6 → 7.1.2, `minimatch` 11.0.9 →
  11.0.11 and `tar` 7.5.23 → 7.5.24 are patched to versions their parents already allowed,
  which removes the one critical and two high command-injection advisories on Windows.

- **The 17 alerts that remained are closed by lifting the vulnerable majors, not the builder.**
  `tar` 8.1.5, `@electron/asar` 4.3.4, `@electron/universal` 3.0.6 and `glob` 14.0.8 are pinned
  through `overrides`, which takes the lockfile from 11 vulnerable packages to none while
  `electron-builder` stays on the released 26.18.0. `electron-builder` 27.0.0-alpha.17 would
  have closed the same alerts upstream, but that release also makes update-manifest signing
  mandatory (`publisherName`, or opting out of update signature verification), which an
  unsigned build cannot satisfy — a release decision, not a dependency fix. The forced majors
  were checked against the code that actually calls them: `tar.create` / `tar.extract` (the
  only members `app-builder-lib` and `node-gyp` use), `asar.extractFile`,
  `universal.makeUniversalApp`, and the `glob.sync` that `rimraf` 2 calls. The release
  pipeline was then re-run end to end — `--dir` packaging, the NSIS installer, and
  `verify:installer` at 23/23 including booting the installed app.

## [0.2.0] - 2026-12-07

### Added

- **The skill gallery is fed by a published snapshot and can be browsed by category.** The
  card used to scrape the source sites' sitemaps, which meant a 20 200 row catalog had to be
  assembled before anything could be painted. It now reads
  `steelburn.github.io/ai-skill-gallery/v1`: a manifest naming every bucket with its byte
  size and TTL, a small `categories.json`, and one file per category, so "All" is one request
  and a category chip is one smaller one. Every bucket is cached on disk per scope, so a
  re-visit and a restart cost no request at all; `BEECODE_GALLERY_SNAPSHOT_URL` (or
  `gallery.origin` in the config) points the client at another copy.
- **A gallery download reports how far along it is.** The bucket is read as a stream and the
  bytes count against the size the manifest itself declares, so the bar is determinate
  instead of a spinner, and a skill install reports a step per `SKILL.md` it writes.
  `gallery.progress` carries the label, the byte counts and the fraction, throttled to a
  handful of updates a second so a fast download cannot flood the renderer.
- **The gallery opens from the top bar and its list scrolls and pages as you browse.** An
  icon left of the settings gear (and `Ctrl+Shift+G`) opens the tab; the list shows 60 rows
  at a time and asks for the next page as the sheet is scrolled, and the category chips
  above it — counts included, largest first — narrow the list instead of reloading it.

### Changed

- **The gallery no longer reads agenticskills.io or skills.sh.** Both sites are left alone
  while the app runs: the published snapshot is the only catalog, and the page scrapers are
  deleted rather than kept as a fallback, because a fallback would quietly reinstate the slow
  path the snapshot replaced. A browse row carries no recipe, so an entry's install command
  now comes from the snapshot's own `catalog.json` (23 MB), streamed with the progress bar
  the first time a recipe is needed and then cached against the snapshot id. A skill's
  `SKILL.md` is still resolved from `raw.githubusercontent.com`, which is where the content
  lives — but no page is turned into data any more.

### Fixed

- **The smoke's slate probe opens its own seeded slate instead of the first one listed.** A
  slate promoted from the workspace is listed for every session ahead of that session's
  drafts, so in a workspace that already held an app the probe asserted on the wrong slate
  and the check failed on data rather than on behaviour.
- **The smoke report shows the gallery's real category names.** The dom probe is a template
  literal handed to `executeJavaScript`, so a lone backslash in its regexes was eaten by the
  template: `/\s+/g` reached the renderer as `/s+/g` and turned every "s" in a category name
  into a space ("De ign & UI/UX", "DevOp  & Infra tructure"). The escapes are doubled now, so
  the evidence a release is judged by reads like the screen.

## [0.1.9] - 2026-12-04

### Added

- **A skill from the gallery installs through a wizard, and skills.sh is a second catalog.** A
  skill used to land on disk on one click, which hid what the agent would actually be given.
  Picking a skill now opens the same kind of sheet the MCP entries use. The review step names
  the catalog it came from, the author, the upstream repository, the folder it will be written
  to, and the head of the `SKILL.md` itself so the playbook can be read before it is trusted;
  the `npx skills add ...` line the site prints is shown as reference only, because beeCode
  copies the folder and never runs it. The install step carries the collection gate — how many
  files, which ones — and writes nothing until the user accepts it, and the verify step re-reads
  `skill.list`, flags a skill the scanner did not report and shows the written file back.
  skills.sh joins agenticskills.io as a source: its numbered sitemaps are parsed into
  `skill:skills.sh/<owner>/<repo>/<skill>` ids, its page supplies the description (ld+json) and
  the repository (from the printed install command), both catalogs load with `allSettled` so one
  outage leaves the other usable, and every entry records the catalog it came from so the card
  can filter and label them (200 agenticskills entries plus roughly 20 000 skills.sh ones live).
- **Browser tabs belong to a workspace, and the dock shows which workspaces hold them.** A tab
  took whatever folder was current when it was created and never recorded it, so every workspace
  shared one tab strip: a page opened for one project sat next to another project’s pages, and
  switching folders had to destroy the tabs to keep a tab’s cookie partition and its
  `<workspace>/Downloads` folder honest. A tab now carries its workspace from birth and the host
  keeps one set per workspace, attaching only the set on screen — so a switch detaches the
  leaving set instead of closing it, and its cookies, page state and files come back exactly as
  left. The dock lists the active set and adds one entry per parked workspace, named after its
  folder; clicking an entry switches to that workspace and brings the set back on screen.
  `browser/exec` carries the caller’s workspace, and a tab id from another set is refused
  rather than merely hidden, so one session cannot drive or snapshot another workspace’s page.
- **LLM configuration can come straight from an LLM access portal.** The endpoint, the
  key and the model list no longer have to be typed in when the org runs one: Settings →
  **LLM portal** takes an origin, an account e-mail and a password, and the service signs in
  (`POST /api/session`, password RSA-OAEP/SHA-256 encrypted whenever the portal publishes a
  login key), reads the issued key plus `/api/me/models`, and folds the result into one
  `openai-compatible` preset that becomes the default model on the first sync. The key and
  the password land in `secrets.json` — `config.json` keeps only origin, e-mail and the
  preset id — and a portal that is unreachable, or that rejects the password, keeps the last
  good preset instead of emptying the model picker. Two new methods, `portal.status` and
  `portal.sync`, plus a `portal` config block that existing configs are repaired with
  (`enabled: false`, so nothing talks to the network until the user asks).
- **A knowledge source can be a URL, a WebDAV folder or a git repository.** Knowledge was
  local folders only, which meant a shared handbook had to be copied by hand before the agent
  could read it. The knowledge panel now offers **add remote**: pick a kind, give the location
  (plus a branch for git, or a user/password for WebDAV) and beeCode mirrors it into its own
  cache under `knowledge-cache/`, then attaches the mirror like any other knowledge folder. The
  agent still only reads it, every write path stays refused, and the new ⟳ button re-mirrors on
  demand. A failed refresh keeps the previous snapshot and reports why in the row, a WebDAV
  password goes to `knowledge-secrets.json` instead of `config.json`, and a mirror refuses
  hand-made subfolders and copies because the next sync would erase them. The README's Files
  panel section now shows it in action — a mounted folder, a mirrored source and the form
  filled in (`docs/images/knowledge-sources.png`, captured by `npm run docs:screenshots`).
- **The MCP & Skills catalog is cached on disk, and the gallery paints as it loads.** Every cold
  look at the gallery re-read agenticskills.io and the skills.sh sitemaps — roughly 20 200
  entries — and showed nothing until the slowest one answered, so opening the tab meant staring
  at an empty card. The merged catalog, with the time each site was read, is now kept beside the
  config in `gallery-catalog.json` and read back on start, so the second visit and every visit
  after a restart paint at once and touch no network. A copy older than the TTL is served
  immediately while the refetch runs behind the request and the answer says so (`refreshing`)
  instead of blocking; a source that fails keeps its last good copy and reports the error on the
  next look; a corrupt or outdated cache file is ignored rather than fatal.

### Changed

- **The Skills & MCP gallery is a main-area tab.** The card lived at the bottom of Settings, so
  browsing twenty thousand skills meant scrolling a preferences panel and the catalogue was one
  mis-click away from the switch next to it. It now opens as a Gallery tab beside Chat, the
  browser and the documents: the strip gains the tab when Settings → Integrations points at it,
  the pane paints the card, and closing the pane leaves the tab for next time. The card itself
  gained a catalog filter and a per-row source badge, and one implementation serves both mount
  points — the settings card is now a pointer, not a second copy.
- **Opening a page splits the main area; turning the split off makes the page a tab.** A page the
  agent opened arrived in the browser dock whatever the layout was: without the split it took the
  whole main area, chat and all, or squeezed itself into a band above the conversation. The split
  is now on until the user says otherwise, so an arriving page gets a column beside the chat that
  produced it — and a page the agent opens while the user had folded the split away brings it back,
  because the conversation that asked for the page is still the point. Only an *arriving* page
  moves the layout: a tab the agent opens into a dock that is already up changes the page and
  leaves a single panel single. Switching the split off is answered with the tabbed layout
  instead: the page becomes the Browser tab and the chat is one tab away. The dock also leaves the
  layout entirely while the chat is the view on screen, which detaches the native view with it, so
  a page can no longer be painted over the transcript.
- **The session bar carries one folder control instead of two.** The working-directory chip
  under the session title and the folder icon in the controls both opened a workspace picker,
  so the bar said the same thing twice and the title gave up width to a path that was one
  click away anyway. The chip is gone: the folder icon's menu now holds what both halves had —
  the current workspace with "start here" as the way back from a per-session folder, the other
  workspaces, "Use another folder for this session…" and "Open another folder as workspace…" —
  and its tooltip names the folder that is actually in force. (`src/renderer/main.ts`,
  `src/renderer/index.html`, `src/renderer/styles.css`.)

- **A rendered document follows the app's colour scheme instead of carrying a theme switch
  of its own.** The light/dark button in the document header (and the `beecode.docTheme` key
  behind it) let a document sit dark inside a light window and the other way round, which
  meant the document palette was defined and maintained twice. The button,
  `DocTheme`/`toggleTheme`/`docThemeClass` and the stored key are gone: `styles.css` now keys
  the document palette off `[data-theme='light'] .doc-body`, the attribute `theme.ts` already
  sets, so documents lighten and darken with the app. (`src/renderer/docTabs.ts`,
  `src/renderer/mainArea.ts`, `src/renderer/styles.css`, `scripts/smoke.mjs`.)

- **Settings calls `agent.workingDir` the *agent working directory* and says what an empty
  field means.** The field read as a synonym for the workspace folder, and the Desktop-control
  summary printed the same value as `workspace: …` — two names for one folder, with no hint
  that an empty field follows the workspace root or that an explicit one outlives a workspace
  switch. It now carries that sentence under it.
- **The session's workspace is printed under its title.** The folder icon sat at the far right
  of the bar, away from the session it applies to, and answered "which folder?" only in its
  tooltip. It now sits on a second line under the session title with the folder path beside it
  (a long path loses its head — `…\vscode\beecode-desktop` — because the tail is what tells two
  project folders apart), so the workspace a session runs in is readable at a glance. The
  button itself is unchanged and still opens the switch-and-pick menu.
- **The gallery loads one catalog at a time and shows what each is doing.** `gallery.list` takes
  a `source`, so the card asks for agenticskills.io and skills.sh separately and fills rows in as
  each answers — the fast catalog is no longer held behind the slow one. The note above the rows
  reports how many entries arrived and the state of each catalog (`loading…`, `cached`,
  `N read`, `failed — …`), a `Refresh` button forces a re-read, and the card loads on mount
  instead of waiting for a click.

### Fixed

- **A menu opened over the settings sheet is no longer buried by it.** Each floating surface
  picked its own `z-index` (a menu at 60, a modal at 80), so the gear's modal outranked the
  menu and the topbar menu came out behind the dimming backdrop — invisible and unclickable
  while the dialog was open. The layers are now named rungs (`--z-modal`, `--z-popup`) with the
  popup on top: a menu hangs off the control the user just pressed, so it has to stay readable
  over whatever page or dialog happens to be behind it. The smoke run opens the settings dialog,
  opens the menu over it and asserts the menu wins the hit test at its own centre.

- **An open menu is no longer painted behind a native page.** The workspace menu hangs off the
  session bar, and the internal browser (or a slate preview) is a `WebContentsView`: the
  compositor paints it above the whole renderer, so the menu's lower half vanished behind the
  page and no `z-index` could lift it. The stage only stood aside when an overlay covered its
  *centre* — which a menu at the top edge never does. A popup now opts into a stage strip
  (`data-stage-strip`, set once in `mountPopup`) and `popupFreeBox` takes the band it covers
  off the rectangle reported to main, the same cure the floating side sheet already gets
  sideways: the page slides down under the menu, and grows back when the menu closes.
  (`src/renderer/nativeStage.ts`, `src/renderer/browserDock.ts`, `src/renderer/main.ts`.)

- **A pinned agent working directory is no longer lost on a workspace switch.** `workspace.set`
  scanned the folder it had just moved to, while startup scans `agent.workingDir` for skills,
  so with an explicit working directory the two disagreed until the next skill lookup. The
  switch now scans the folder the agent actually works in.

- **Switching the workspace folder now reaches the internal browser.** `workspace.set` and
  `workspace.forget` go straight to the service, so the main process never re-read its browser
  config: a tab opened after a switch still belonged to the folder the app started in — the
  download was refused as "blocked — no workspace", or a file landed in the folder the user had
  just left, and the cookie partition stayed on the old workspace. The switch now refreshes that
  config; the tabs belonging to the previous folder are no longer dropped but parked with their
  own workspace (see the tab-isolation entry above). A refused download also reports
  the real cause instead of always claiming there is no workspace.

## [0.1.8] - 2026-12-03

### Added

- **Installing a gallery MCP server is a wizard that ends in a handshake, not a click.** An
  install used to write the definition, restart the servers and answer "added" whether or not
  anything ever started: a server that wanted a token, or one whose page prints no JSON block,
  left a name in `config.json` and no way to tell what went wrong. Clicking install on an MCP
  entry now opens review → install → verify — the command line that will actually run, every
  env key the page left as `<YOUR_TOKEN>` with a field beside it, then a real connection whose
  answer decides the outcome. Success lists the tools the server announced; failure shows the
  child's own stderr and the next thing to try ("the command could not be started", "the
  definition names a credential that has no value yet", …). A page without an adoptable
  definition is no longer a dead end: paste its `{"mcpServers": {...}}` block and the wizard
  reads the name, the command and the placeholders, then verifies it like any other server.
  (`src/renderer/mcpWizard.ts`, `src/shared/mcpSetup.ts`, the new `mcp.add`, `mcp.verify`
  and `mcp.fromSnippet` calls; 8 new offline tests.)

- **A definition that did not start can be removed again.** `mcp.remove` drops one server from
  `config.json`, stops the child and rebuilds the tool registry, so the settings panel can delete
  a server instead of writing back a config snapshot it read before that server existed. The
  wizard's failure step offers "Remove it" as well. (`src/service/service.ts`,
  `src/renderer/panels.ts`; one service test.)

- **The gallery installs npx-shaped entries on our side.** The first cut could only install
  a skill whose `SKILL.md` sat at `<slug>/SKILL.md` in its repo, which is 2 of the 200 listed
  skills: the pages print `npx skills add <owner>/<repo>[@<name>]`, sometimes only a
  `/plugin marketplace add owner/repo` line, and always a `git clone --sparse` recipe whose
  `sparse-checkout set` and `cp -R <scratch>/<path>/. <dest>` steps name the folder the skill
  actually lives in. That folder now decides the raw URL, with a cached repo-tree walk when the
  page says nothing, and the ordered candidates are tried until one answers. A collection entry
  — the ones that "install as a plugin, so there is no single SKILL.md to download" — resolves to
  every member the page links and installs them all in one click, failing soft per file. Live:
  200/200 skills resolve, up from 2/200. The same reading lifts MCP definitions the pages print
  without JSON — `claude mcp add [--transport http] <name> <url>` and `npx -y <pkg>`, plus the
  `"servers"` wrapper VS Code and GitHub use — so 95 of 177 MCP pages install, up from 38. And
  an `npx` server now actually starts: `npm`, `npx`, `pnpm` and `yarn` are `.cmd` shims on
  Windows and `spawn` cannot launch one without a shell (`spawn npx ENOENT`), so stdio servers
  are started through `cmd /s /c` the way the shell tool already did.
  (`src/service/gallery.ts`, `src/service/executables.ts`, `src/service/mcp/client.ts`,
  `src/renderer/panels.ts`; 14 new offline tests over three new fixtures.)

- **Settings gains an MCP & Skills gallery backed by agenticskills.io.** Integrations could
  only ever be filled by hand — a server typed in field by field, a skill dropped as a file —
  while the catalog the community actually publishes (200 skills, 177 MCP servers) sat one
  static link away. The panel now has a Gallery card that loads that catalog on request,
  narrows it as you type, and installs an entry in place: a skill is fetched as the `SKILL.md`
  of the repository its page names and lands under `~/.beecode/skills`; an MCP server is added
  to `config.json` and started when its page carries a verified definition; anything without
  one degrades to the site link plus the command the site prints instead of writing half a
  config. The site publishes no API (`/api/*` answers `403 {"error":"forbidden"}`), so the
  catalog is read from `sitemap.xml` and a single entry is read from its own page only when it
  is opened or installed — cached for 30 minutes, served stale when the network is down, and
  never crawled in bulk. (`src/service/gallery.ts`, `src/shared/protocol.ts`,
  `src/renderer/panels.ts`; 13 offline tests over captured fixtures cover the sitemap, both
  page shapes, and the TTL/stale paths.)

- **A slate can be packaged into a deployable archive.** `slate.package` / `package_slate`
  writes `<cwd>/.beecode/exports/<slug>-v<n>.zip`: `app.json`, the entry file
  (`index.html` / `document.md` / `data.csv`), every version under `versions/`,
  `submissions.json` when the slate has submissions, and a `README.md` — one folder, so
  unpacking it into a static host produces a working copy. Nothing live travels (no
  approval, no granted origin, no `slate://` route); `origins` in the manifest is declared
  intent for whoever serves it.

- **Every archive ships `serve.mjs`, the host it needs to be deployable.** A zip full of
  files is not an app: `file://` cannot POST, so a packaged slate with a form used to lose
  the form the moment it left. The archive now carries a host — one file, Node 18+, no
  dependencies — that serves the folder it sits in (`node serve.mjs`, `127.0.0.1:8080` by
  default, `--port` / `--host`) and answers the same `POST <any path>/submit` the in-app
  host answers, validating with the same rules and keeping them in `submissions.db` beside
  `app.json` (idempotent on `submissionId`, numbering seeded from the
  packaged snapshot). It sends the manifest allowlist as a `Content-Security-Policy`, so a
  live slate keeps the origins it was authored against instead of silently gaining the
  network, refuses non-JSON bodies (415) and foreign origins (403) so a cross-site form
  cannot post, never serves the submission database over HTTP, and reaches nothing outside its
  own folder (`src/shared/slateServe.ts`, tested by unpacking an archive and posting to it). Version can be pinned, the store is never touched, and the
  Slates panel, the gallery card and the document tab all offer Package / Download through
  that one call. The writer is a dependency-free ZIP implementation
  (`src/shared/zip.ts`): CRC-32, deflate-or-store, UTF-8 names, central directory and EOCD.

- **A session can be forked, and the fork shows up as a thread of its parent.** A conversation
  that had gone one way could only be continued or abandoned, so asking "what if we had done
  it differently" meant rebuilding the context by hand. The fork button beside a session in the
  rail branches it: `session.fork` copies the parent's transcript and LLM messages into a
  new persisted session carrying `forkOf`, inherits its folder, mode, model, goal and to-do list,
  and takes a title derived from the parent — `(fork)`, then `(fork 2)`, `(fork 3)` for the
  next branches of the same session, while a fork of a fork replaces the marker instead of
  stacking it. Approvals do not come across, because a fork is a new grant. The rail threads
  the fork under the session it came from, one indent per generation, and a fork whose parent
  was deleted surfaces as a thread of its own rather than disappearing. Implemented in
  `src/service/session/SessionManager.ts` (`fork`) and `src/renderer/sessionGroups.ts`
  (`threadSessions`), covered by `sessionGroups.test.ts` and the service e2e test.

- **Downloading an update runs in the background, and the installer starts itself.** The
  Download button handed the release asset to the browser, which left the last step — finding
  the file and running it — to the user. The main process now streams the installer into
  `<userData>/updates` while the badge and Settings → General show the percentage, and when the
  file is complete it launches the installer and quits, so the installer is not fighting a
  running copy of beeCode. A finished download is kept and reused, a short one is deleted and
  offered again, and nothing is fetched or run until Download is clicked.

- **The main area can be split: the chat on the left, the page on the right.** A document or the
  internal browser used to take the whole workspace, so a page could not be read while the
  conversation that produced it was still on screen — and with both side columns tucked away the
  window had nothing to show but one view at a time. `Ctrl+Shift+S` (or the split button in the
  top bar) now puts the chat and the stage side by side, with a draggable grip between them. The
  workspace is one flex row — `.chat-col`, the grip, `.stage-col` — and unsplit `.stage-col` is
  `display: contents`, so the strip, the pane and the dock keep the order and the heights they had
  as children of the workspace itself and today's layout is untouched. The split engages only when
  the stage holds something: a document or browser view, or the dock, which now counts as stage
  content so an open browser can sit beside the chat instead of above it. On/off and the stage
  width persist (`beecode.split.on`, `beecode.split.width`), the stage is clamped to 300px and the
  chat to a 360px floor, and a window under 900px falls back to the stacked layout rather than
  squeezing two unreadable columns. In `src/renderer/split.ts`, covered by `split.test.ts`.

- **The right-hand panel slides out and pins.** The panel was a column or nothing, which cost the
  workspace 320px for the whole session once it had been opened. It is now pinned by default — the
  column it always was — and unpinning it turns it into a sheet that floats over the workspace and
  closes on a click anywhere outside it (the panel itself, its tab strip and the handle beside it
  excepted), so it can be checked and dismissed without moving the layout under the cursor. The pin
  lives in the panel's tab strip and is remembered (`beecode.panel.pinned`).

- **A screenshot can be kept, not just looked at.** The two screenshot tools attached the PNG to
  the conversation and nothing else: the model could look at a window or a page, and nobody ended
  up with a file. `desktop_screenshot` and `browser_screenshot` now take an optional `save`
  argument — a path ending in `.png` is used as the file, anything else is a folder and a
  timestamped name (`2026-05-12-153000-desktop-notepad.png`) is generated inside it. Without
  `save` the shot goes to `~/.beecode/screenshots/`, which is beeCode's own state and so needs no
  approval; an explicit target resolves against the session folder and goes through
  `PolicyEngine.evaluateFile`, so a save outside the allowed roots is refused with the policy's
  reason instead of being silently redirected, and a save inside the workspace asks for approval
  the way `fs_write` does. Both replies now name the file (`savedTo` in the `desktop_*` JSON, a
  `saved:` line appended to the `browser_*` text), so a later step can quote a path or re-read it
  instead of capturing the same pixels twice. Covered by `src/service/tools/shotFile.test.ts`.

- **Screenshots can be masked, not just taken.** A capture of a real window is full of things
  that must not travel — a customer name in a list, a token in a terminal, an address in a title
  bar. Both screenshot tools now take `redact`: a list of `{x, y, width, height}` boxes (`[x, y,
  w, h]` also works, and `redactRelative` reads the numbers as fractions of the image) which are
  painted solid — black unless `redactColor` says otherwise — **before** the PNG is attached to
  the conversation or written to disk. Masking only the saved file would still hand the model the
  pixels the user asked to hide, and if masking fails the image is dropped rather than passed on
  unmasked. Boxes are clipped to the image, and one that lands outside it entirely is reported
  back (`missed`) so the agent fixes its numbers instead of believing it masked something. For a
  shot already taken, `fs_redact_image` writes a masked copy (`<name>-redacted.png` beside the
  source by default) and never overwrites the original; both ends go through the filesystem
  policy and the new file is audited as a `file-write`. The work happens in `src/shared/png.ts`,
  a small PNG codec over `node:zlib` — 8-bit non-interlaced only, with 16-bit, interlaced and
  palette-less inputs refused by name — because the repo still ships zero runtime dependencies.
  Covered by `src/shared/png.test.ts` and `src/service/tools/redact.test.ts`.

### Changed

- **A gallery MCP install reports what the server did.** `gallery.install` now verifies the
  server it just added before returning, so the panel's note says how many tools answered — or
  why the server never started — instead of only naming it.

- **A gallery collection asks before it seeds a pack.** A collection entry — the pages that
  "install as a plugin, so there is no single SKILL.md to download" — installed every member it
  links on one click, and those packs are large: 43 skills for `marketing-skills`, 74 for
  `static-analysis`. Upstream links also go stale, so the same click could write a silent
  fraction of what the page advertises. Installing one now resolves the members, verifies each
  linked `SKILL.md` still answers, and answers with a `confirm` result instead of writing
  anything; the panel paints that question ("Design pack writes 3 skills (a, b, c) — nothing has
  been written yet") and only its own Install button repeats the call with `confirm: true`. A
  pack page keeps the gate even when most of its links are gone, and the prompt says so: live,
  `dotnet-ai` lists 5 members of which 1 still exists, `aws-skills` 4 of 5. A single skill is
  unaffected — one click, one file, no question.
  (`src/service/gallery.ts`, `src/service/service.ts`, `src/renderer/panels.ts`,
  `src/shared/protocol.ts`; 4 new offline tests plus a live stdio probe.)

- **New Session (+) asks where the session starts.** The button no longer creates a session
  outright: it opens a draft whose folder chip offers the workspace on screen (the default),
  a workspace opened earlier, or a folder for this session only. Skip the chip and just start
  typing and the session is created on the first prompt in the currently opened workspace, as
  before. Ctrl+N takes the same path, and a new session now honours the folder a draft pointed
  at instead of always using the workspace root. The agent mode and the model picked while the
  session is still a draft are carried into it instead of being ignored.

- **A live slate is no longer capped at 200 submissions.** `SLATE_SUBMIT_LIMITS.submissions`
  is now `0` — a default, not a ceiling — so the in-app sink accepts until it refuses, the
  same model the packaged archive already used (`--max`, default none). A slate that wants a
  bound declares `submit.limit`: the page gets a refusal naming it, never a prune, and the
  declared bound travels into `app.json` so a packaged copy enforces the same number without
  `--max`. `slateSubmitLabel` puts the bound on the approval card. The live sink is also read
  through a stat-keyed view now, so a bulk run costs one append per post instead of a full
  re-read of `submissions.jsonl` — the 200-row stop had been hiding that quadratic cost. The
  reference host (`scripts/slate-host/mini-app-host.mjs`) follows the same default.

- **A packaged archive collects in bulk: the fixed 200-row ceiling is gone.** It was a row count
  the host invented, and it refused real collection long before any real limit. An archive now
  keeps accepting until the storage itself refuses — a full disk or a broken filesystem answers
  `507` instead of the `500` that read like a bug, and nothing is stored when it does. `--max=N`
  is how an operator asks for a ceiling instead; with `--retention` the `429` says it is
  temporary ("accepts again as rows older than N day(s) age out") and carries `retry: true`.
  `received_at` gained an index so pruning by age stays cheap past ten thousand rows, and the
  row count is only consulted when a limit was asked for, so the default path never pays for a
  `count(*)` per submission. (`src/shared/slateServe.ts` — its test posts 250 submissions
  through a running host and asserts unbroken numbering, and `--max=3 --retention=30` refuses
  the fourth with `429`.)

- **A promoted slate is now an app of the workspace, not a copy in the tree.** Promotion
  used to write the current version to a path the caller passed — a snapshot that drifted
  from the slate as soon as the next version landed. `slate.promote` / `promote_slate` now
  *move* the slate folder from `.beecode/slates/<session>/<slug>` to
  `.beecode/apps/<slug>` (`meta.scope: 'workspace'`, plus `promotedAt` / `promotedFrom`),
  so every session opens the same slate, with its versions, history, live allowlist and
  form intact. An `<id>` resolves to the session's own draft first and to the app store
  second, `create_slate` steps around an id an app already holds, and promoting twice is a
  no-op. Each app carries `app.json` (`beecode.slate.app/v1`) — the manifest the gallery, a
  reader or another tool can understand without the store — rewritten on every version
  write (`src/service/slates.ts`, `src/shared/slateApp.ts`). The gallery, the Slates panel and
  the document tab list both scopes and badge the promoted ones; the Promote action is
  hidden for an app.

- **The archive's host sinks to SQLite instead of a log.** JSON lines were the right first
  sink — diffable, appendable, no dependency — and the wrong file to *deploy*: they constrain
  nothing, cannot answer "how many rows", and need the whole file read to dedupe a retry.
  `serve.mjs` now writes `submissions.db`, a SQLite file beside `app.json`, through the
  `node:sqlite` builtin: still nothing to install, but one file to copy and a schema that
  enforces what the host promised — `UNIQUE (slate_id, submission_id)` (a retry is answered,
  not counted twice), `UNIQUE (slate_id, n)` (numbering cannot repeat), `fields` as JSON.
  The `submissions.json` snapshot is imported on first start, so a packaged slate continues
  where the live one stopped. Node 22 keeps that builtin behind `--experimental-sqlite`, so
  the host restarts itself once with the flag rather than downgrading the sink; a Node before
  22.5 — or `--sink=jsonl` — appends JSON lines to `submissions.jsonl` instead, with the same
  validation and the same numbering. The database, the log and the seed are never served over
  HTTP. Reading the records needs no host at all: `select n, received_at, fields from
  submissions order by n;` (`src/shared/slateServe.ts`; the tests read the rows back through
  `DatabaseSync` and cover the JSON-lines fallback).

- **The split is even, keeps the chat history, and remembers the width you give it.** The split
  main area put the stage in a fixed 520px column and, in a document view, hid the transcript in
  the column beside it — so the left half was a chat without its history, and the right half was
  sized by a number instead of by the window. The default split is now even: the stage takes
  `calc(50% - 3.5px)` of the row, so both columns follow the window until the user decides
  otherwise, and only a width the user has dragged is stored (`beecode.split.width` absent means
  even, not 520px). Dragging the grip starts from the width on screen instead of from the stored
  number, so the first drag does not jump, and the remembered width is re-clamped whenever the row
  itself changes size — tucking or opening a side column fires no window resize, so a
  `ResizeObserver` on the row does it. A document view keeps the transcript now: the chat history,
  the input and the goals stay in the left column while the document is read on the right. Covered
  by `split.test.ts` and the smoke layout probe (`docSplit`, `evenSplit`, `dragWidened`,
  `dragRemembered`), which now measures the split with both side columns tucked away — the case the
  split exists for (`src/renderer/split.ts`, `src/renderer/styles.css`).

- **The side columns tuck themselves away instead of overflowing a small window.** Tucked columns
  were a thing the user did; a window that got narrow kept painting a navigation rail and a panel
  it had no room for, and the chat lost the argument. Each column now carries an `AUTO_TUCK`
  threshold (rail 1000px, panel 1160px of window width): below it the column tucks itself away,
  above it it comes back — and a column the *user* collapsed stays collapsed, because a column that
  auto-tucked is remembered as such. The old `@media (max-width: 1100px)` grid override that hid
  the rail behind the media query alone is gone, so there is one rule instead of two fighting ones.

- **A screenshot is a mutating tool now.** Both tools carried `mutating: false`: capturing is an
  observation. They also write a PNG, so plan mode — which refuses mutating tools before any
  approval prompt — was the one mode with a write nobody vetted: a plan-only turn could keep
  capturing into `~/.beecode/screenshots/`, the one destination the file policy lets through without
  a click. `desktop_screenshot` and `browser_screenshot` are now `mutating: true`, so plan mode
  refuses them like any other write. Act mode is unchanged: the click still follows the app's
  `screenshot` permission rule plus the policy verdict on the save path. `desktop_screenshot` stays in
  `SUBAGENT_TOOL_ALLOWLIST` (a subagent may look at a window), with a comment saying why a mutating
  tool is listed there.

### Fixed

- **A tool that is installed but off the app's PATH is found again.** Explorer hands every
  application the `PATH` it captured at logon, so `uv`/`uvx` installed afterwards — and with it
  every Python MCP server that starts with `uvx` — was invisible to a desktop session that a
  terminal had found it in minutes earlier. The persisted user `PATH` (`HKCU\Environment`) and
  the machine-wide one are now merged into the lookup and passed to the children, alongside uv's
  own shim folders (`~/.local/bin`, `~/.cargo/bin`, the WinGet links).
  (`src/service/executables.ts`; one offline test.)
- **A start that failed names the program it could not find.** `failed to start "uvx": spawn
  uvx ENOENT` reads like a bad argument; the wizard now says `uvx` could not be found, what
  installs it (`uv`, `astral.sh/uv`) and that the folder holding it is missing from the app
  PATH. (`src/shared/mcpSetup.ts`, `src/service/mcp/client.ts`; 3 offline tests.)

- **A gallery page's stand-in argument is caught before the install, not after it.** The git MCP
  page passes `--repository path/to/git/repo`: the server starts, prints that literal path and
  exits, and the definition stayed in the list as if it worked. The review step now lists every
  argument that is still a page stand-in (`path/to/…`, `<YOUR_DIR>`, `...`) with a field beside
  it and refuses to install while a certain one remains; the verify advice names a path that does
  not exist instead of blaming the command. A real folder that happens to be called `repo` only
  prompts. (`src/shared/mcpSetup.ts`; 2 new offline tests.)
- **The server a wizard just added is no longer an orphan card.** `mcp.add` writes the config
  behind the renderer, which then re-rendered from its old snapshot: the card said "not in
  config.json" and offered neither edit nor Remove. The wizard's refresh now re-reads
  `config.get` too, so it lands as an ordinary editable card.

- **Two installs in a row no longer double every MCP tool.** `McpManager.reload()` was
  re-entrant: with two installs back to back the second `stop()` dropped the first batch while
  its `initialize` was still in flight, so the server bound its catalogue twice — a 25-tool
  server reported `tools: 50` and the duplicates carried `_2` names, which the agent then saw
  as two different tools. Connects and reconnects now run one at a time.
  (`src/service/mcp/manager.ts`; one regression test over the real stdio fixture.)

- **The session bar drops words instead of overlapping them.** The mode and model fields kept
  their labels at `flex-shrink: 0` while the field around them was allowed to collapse to
  nothing, so a tight row shrank the *field* and let its content spill out: "how much it
  decides" ran into its own "Hands off" picker and "model" printed over the endpoint select
  beside it. The label is now the first thing to give way — it ellipsizes, then collapses to
  zero — and the selects shrink down to a still-clickable minimum, so a crowded bar loses a
  word rather than stacking two over each other. (`src/renderer/styles.css`; the smoke grew a
  `topbar` gate that narrows the bar to 640px and asserts every field keeps its label and its
  select inside its own box.)

- **The side panel no longer comes out behind the internal browser.** The page is a
  `WebContentsView`, painted above the renderer, so an unpinned panel slides *under* it; the
  dock does give the sheet's strip up (`stageFreeBox` + `floatingSheet`), but only from a
  rectangle it reports to main, and its watcher compared that report with the *surface*. The
  sheet neither moves nor resizes the surface, so collapsing the panel and clicking "Show the
  side panel" left the page at the width it had been given the frame before the sheet arrived
  — the panel slid out behind it and could not be clicked. The dock now compares the free box
  it actually reports, so the page narrows while the sheet slides and takes its width back when
  the sheet tucks away. (`src/renderer/browserDock.ts`; the smoke grew a
  `browser.sheetReveal` gate that tucks the panel, clicks the handle and asserts the painted
  rectangle stops at the sheet's edge — the older probes only ever saw a sheet that was already
  out, which is exactly why this slipped through.)

- **The archive host stops documenting its three gaps and closes them.** A packaged slate's
  `serve.mjs` now survives a second host, bounds what it keeps, can seal what it keeps, and
  starts without announcing `node:sqlite` as experimental. Writers: SQLite serialises two
  hosts inside `--busy-ms`, the insert re-reads `max(n)` instead of trusting the number it
  computed, and it is retried up to five times — a submission that still cannot be written is
  answered `503` with `Retry-After: 1` rather than a `500` that drops it. Retention:
  `--retention=DAYS` and `--keep=N` delete rows on open and after every accepted submission,
  followed by `VACUUM`, so a forgotten row does not linger in the file's free pages. Privacy:
  `--encrypt`, with the key from `--key-file` or `SLATE_SERVE_KEY`, seals `fields` with
  AES-256-GCM while ids, `n` and timestamps stay queryable, and `--export=file.json` is the
  way back out — the operator's read path, since the archive still never serves submissions
  over HTTP. Quiet start: the flags are decided *before* the `node:sqlite` import (the warning
  is printed on the way in, so filtering afterwards would be too late) and the host re-executes
  itself once with whatever is missing.

- **The way back to a tucked side panel stays clickable over the browser.** A native page
  is painted above the renderer, so it spanned the whole workspace and covered the collapsed
  column's edge handle (“Show the side panel”): the handle showed through only where the page
  happened not to reach, and a click on it drove the page instead of bringing the panel out.
  Native pages now keep out of the strip a visible edge handle sits in (`chromeStrips` /
  `chromeFreeBox` in `nativeStage.ts`) — the same rule that keeps them off a floating
  sheet. The strip is the handle itself, so nothing else gives up space.

- **A tucked side panel no longer keeps a strip of the browser for itself.** The page gave up
  the floating sheet's strip by testing the sheet's *resting* position, which is on screen even
  while the panel is tucked away — so as soon as the panel was unpinned, the browser sat in a
  narrowed box with 360px of empty workspace beside it, and nothing short of pinning the panel
  brought the width back. Whether the sheet covers anything is now decided by where it is
  *drawn* (a tucked sheet stands off the window edge, so it covers nothing), while the strip it
  claims is still read from where it comes to rest, so the page still reflows once instead of on
  every frame. Mid-slide the page stays trimmed until the sheet is fully out. Gated in smoke
  (`sheetTuckedOk`): unpinned and tucked with an open page, the reported rectangle must match the
  surface exactly — `reserved: 0` (`src/renderer/nativeStage.ts`).

- **The slide-out side panel is painted over the browser, not behind it.** Unpinning the right
  panel takes it out of the grid, so it slides *over* the workspace — but the internal browser and
  the slate live pages are `WebContentsView`s, which the compositor paints above the renderer. The
  sheet therefore went behind the browser page: nothing in the DOM could lift it (`z-index` does
  not apply to a native view). The page now gives the sheet's strip up instead: the rectangle
  reported to the host is the part of the pane the sheet leaves free, keeping the wider side and
  standing the page down when almost nothing would be left (under 200px, the zero rectangle that
  detaches the view). It is read from the sheet's resting place rather than the mid-slide
  transform, so the page reflows once as the sheet comes out instead of on every frame of the
  animation, and it widens back when the sheet tucks away. Gated in smoke
  (`sheetOverPageOk`): with the panel floating over an open page, the painted rectangle must not
  intersect the sheet and must still be at least 200px wide
  (`src/renderer/nativeStage.ts`, `src/renderer/browserDock.ts`).

- **The input cannot be pushed out of the window by the browser dock.** "Maximized" was a pixel
  height measured against the dock's *siblings*, which used to include the composer — now the
  composer lives at the foot of the chat column, so the reserve was measured against the wrong
  box, and a height measured in one view survived the switch to another (closing a tab, or a
  view switch, could leave the input 60px below the window edge, unreachable). The reserve is now
  taken from the workspace, re-applied whenever the view class changes, and — because only layout
  knows how tall the chat column's floor really is — the dock gives back exactly the pixels the
  composer spills out of the body. Every dock state is gated on it in smoke
  (`dockComposerOk`): the input must be inside the window and out of the dock's way in the
  normal, minimized, restored, maximized, tab-activated, tab-closed, un-maximized and closed
  states (`src/renderer/browserDock.ts`).

- **An unpinned side panel can be brought back.** Unpinning slid the panel out of its column
  and made it a sheet over the workspace, but the sheet was sized against the panel's own grid
  area — which float mode collapses to zero — so it came out as a 1px hairline at the right
  edge. The pin lives inside the panel, so once the sheet was away there was nothing left to
  click and the panel was gone for good. It is now positioned against the window instead of its
  grid track: 360px wide, hit-testable, and restored by either the topbar toggle or the edge
  handle. The smoke probe grew a check for a reachable sheet, since "wider than 0" let the
  hairline through (`src/renderer/styles.css`, `scripts/smoke.mjs`).

- **A slate tile keeps its buttons inside the card.** The gallery card was 260px wide while its
  action row — Open, the version picker, Diff, Remove, Promote — is wider than that, so the row
  spilled across the card border and "Open v3" broke onto two lines. Tiles are now 340px wide,
  the action rows wrap instead of overflowing, and their buttons and selects never break
  mid-label, so the promote form and the live Run row stay inside the card at any gallery
  width (`src/renderer/styles.css`).

- **The chat stops hugging the window edge when the columns are away.** The transcript, the composer
  and the drawer padded themselves from the window, so with both columns tucked away — or split —
  the terminal ran from one edge to the other. `.chat-col` is now an inline-size container named
  `chat` and the padding widens in `@container` steps at 1080px and 1460px of *chat column* width,
  which is the number that actually decides how much room the text has.

- **The composer no longer goes dead while the agent works.** Sending during a turn used to be
  impossible: `renderBusy` disabled the send button for the whole turn, so the only choices were
  to wait or press Stop. A message sent while a turn runs now **steers** it. `session.prompt`
  takes a `delivery` of `steer` / `queue` / `auto`, `SessionManager` buffers the text on the
  session and `AgentLoop` folds it in as a user message before the next completion, so the agent
  can change course mid-turn — Enter steers, Ctrl/Cmd+Enter queues the message behind the running
  turn. A steer that arrives after the turn's last step is re-queued as the next turn instead of
  being dropped, and the transcript tags the folded message `steered mid-turn`. Covered by
  `src/service/steering.test.ts`.

- **The switches in Settings → General show that they were clicked.** Every switch in that
  form is a chip whose checkbox is hidden, so the `on` class painted at build time was the whole
  visible state: a click changed nothing at all until Save rebuilt the section, which is why a
  card full of them read as broken. `toggle()` in `panels.ts` now flips the class (and the
  input's own state) on the click itself, and the input is visually hidden instead of
  `display: none`, so the keyboard can still reach it and a focus ring shows where it is. The
  form also grew a second **Save changes** bar at the bottom — the header holds the only Save
  button and scrolls out of view long before the cards end, so a switch flipped down there was
  dropped without a word when the dialog closed. Two rows in the Service card that no code ever
  read ("Start the service with the app" and an HTTP port) are gone; the card offers the action
  the supervisor does support, **Restart service**. The smoke `settings` probe now clicks a
  switch twice and fails if the chip, or the "unsaved" note, does not answer on the click.

- **Light mode is readable again wherever a surface floats over the page.** The workspace
  switcher kept a fixed dark card while the light palette turned its text dark, so the folder
  list came out dark on dark; a floating menu now takes `--bg-menu` / `--shadow-menu`, which the
  light block re-points to a white card and a softer shadow. Two nearby leaks went with it: the
  dark palette’s `--sheen*` elevation alphas were self-referential (`--sheen: var(--sheen)`),
  which made every one of them invalid at computed-value time — no hairlines, no badge fills — and
  the settings drawer’s input boxes were hard-coded dark in both schemes. The smoke `theme` probe
  now samples a menu in each scheme, so a surface that forgets the tokens fails the gate instead
  of showing up in a screenshot.

- **A light desktop no longer opens a dark window.** The `BrowserWindow` was created with a
  fixed `#0d1016` background, so a light machine flashed dark for the whole first paint — and
  the renderer could not fix it, because that frame is painted before the page exists. The host
  now keeps the colour-scheme choice in `window-theme.json` beside its other state, reads it
  back before the first window is created, paints that surface, and points
  `nativeTheme.themeSource` at it so the title bar and native dialogs agree with the page. The
  renderer mirrors every change — so the file is current even when the app was last closed in
  the other scheme — and the window is repainted the moment the toggle is used. The smoke
  `theme` probe now clicks through the schemes and records what the *host* paints, so a window
  background that ignores the scheme fails the gate instead of flashing on someone’s desktop.

- **The release notes in the update dialog end on a whole line.** A long GitHub body was cut at a
  flat 2,000 characters, so the notes stopped mid-word ("…probes every"); `releaseNotes` in
  `src/shared/update.ts` now takes the last line that reads as *finished* — terminal punctuation,
  past the halfway mark of the budget — then falls back to the last whole line, then the last whole
  word, and marks the cut with an ellipsis. A heading that loses its body to the cut goes with it.

- **`npx`-shaped MCP servers start on Windows again.** 0.1.8 taught the stdio transport to
  launch a `.cmd` shim through `cmd /s /c`, but the resolver that finds the shim still tried the
  bare command name first — and the node install root ships the *Unix* scripts `npx` and `npm`
  right next to `npx.cmd`. Since every regular file counts as executable on Windows,
  `findExecutable("npx")` returned that extensionless shell script, which `CreateProcess` cannot
  start, so installing an MCP server from the gallery died with `failed to start "npx": spawn
  ... ENOENT`. An extensionless candidate is no longer considered on Windows and an explicitly
  passed path without a `PATHEXT` suffix is rejected, so the `.cmd` shim is what gets resolved
  (and then wrapped). `npx`, `npm` and `node` under an nvm-for-Windows root all resolve to the
  runnable file. (`src/service/executables.ts`; 1 new offline test.)

## [0.1.7] - 2026-12-01

- **What's new after an install, and what is in the next release.** A dialog now shows the
  sections of `CHANGELOG.md` newer than the version this install last ran, announced once on the
  first launch after an install or update (a first install gets its own release alone); the update
  badge no longer downloads on click but opens the same dialog on the release that is waiting, with
  a **Download** button, and the update row in Settings → General gained a **View changes**
  button. **See complete changelog** expands either view to the whole log.
  `src/shared/changelog.ts` parses the file, `src/main/whatsNew.ts` ships it from the build and
  records the acknowledged version in `ui-state.json`, and `src/renderer/whatsNew.ts` keeps what
  the dialog says pure and testable.

- **The Files tab follows the disk.** A file an agent (or another editor) writes under a watched
  workspace root now appears without anyone touching the panel: `src/service/fsWatch.ts` batches a
  burst of changes into one `fs.changed` event, and `src/renderer/fsChange.ts` decides whether the
  folder on screen is affected at all and whether the new listing differs from what is painted. A
  formatter that rewrites a file on every save therefore neither flickers nor loses the scroll
  position.
- **Dropping onto the Files panel says where the file lands.** The panel copies into the folder it
  is showing (the window keeps its own drop-to-copy for the workspace root) and now says so in one
  line, instead of leaving the affordance invisible.
- **Open the workspace folder in Explorer.** A new `beecode:reveal-path` bridge call —
  `shell.openPath` for a folder, `showItemInFolder` for a file — refuses any path outside the
  workspace, and the Files header gained an **Open** button for the folder it is showing.
- **The model picker lists what the providers actually offer.** `models.catalog` probes every
  configured preset through the existing `models.list`, and the top-bar dropdown groups the answer
  per provider — the configured model first, then the endpoint's own list — encoding preset and
  model in a single option value. Picking one calls `session.setModel` with `modelName`, so a
  session can run a model that is not its preset's default; a provider whose list cannot be read
  still contributes its configured model and stays selectable.
- **Light and dark for the whole app.** The stylesheet's hard-coded colours became tokens
  (`--bg-sunken`, `--bg-hover`, `--sheen`, …) with both palettes defined once, in `:root` and
  `[data-theme='light']`, so the rail, the transcript, the panels and the modals switch together;
  a toggle in the top bar cycles system → light → dark and remembers the choice
  (`src/renderer/theme.ts`). The document panes keep their own scheme, so a light window can still
  show a dark document.
- **Hiding both side columns no longer empties the window.** Collapse the side panel, then the
  navigation column, and the chat area showed nothing: a collapsed column is `display: none`, so
  it stopped being a grid item and the remaining ones auto-placed one track to the left - the
  workspace landed in the zero-width rail track (`0px 1264px 0px` with the workspace measuring
  0 px wide). Each shell item is now pinned to its own track (`.app > .rail`, `.workspace`,
  `.panel` -> `grid-column: 1 | 2 | 3`), so a hidden column leaves its slot empty instead of
  shifting the others. The smoke probe walks that exact path - hide the side panel, hide the
  navigation column, come back through both edge handles - and asserts the workspace takes the
  whole window, plus the rail-only case (window minus the panel).

- **Every native page now obeys one overlay rule, and a new host cannot opt out.** The dock and
  the live slate pane each carried their own copy of "attach here, stand down when covered",
  which is how the two drifted apart in the first place. The applying half now lives in
  `src/main/nativeStage.ts` - `stageRect` keeps zeros, `stageCovered` reads a degenerate
  rectangle as a cover signal, `attachStage`/`detachStage` are idempotent and window-aware - and
  both hosts route through it. The dock's off-screen holder is documented as the one place that
  deliberately does not: it is a separate window, and nothing can be painted over it. Those two
  are the only `WebContentsView` constructions in the app (the PDF viewer and the print renderer
  are separate windows), so there was no third surface to fix; a guard test scans `src/main` for
  `new WebContentsView` and fails when such a file does not import the module, which was
  confirmed by adding a probe host and watching the suite exit 1.

- **A "Download document" button that opens a new window now downloads in the dock.** The
  window-open handler denied every popup, which is how job boards and portals serve
  attachments: the click reported success, no download event ever fired, and the save went
  silently nowhere. A popup is now allowed only inside the two seconds after a click or key
  press the host itself injected, it loads in the tab's own session so the existing download
  handler applies, it stays hidden, and it is destroyed as soon as it stops mattering - its
  download finished or was interrupted, 15 s idle if no download ever started, or 30 s with
  no byte progress, so a slow transfer keeps its window. Popups the page opens on its own are
  still refused. Clicking also arms the gesture before the dispatch now: the page's handler
  runs while the dispatch is still in flight, and the old after-only arming blocked real
  buttons at random. Probed in Electron against a 20 s transfer: the popup outlives the old
  15 s grace and the file completes, plain-page popups are reaped idle, scripted popups stay
  blocked.
- **The topbar no longer comes apart when the window is narrow.** The mode and model fields
  sat in a flex row with no shrink budget, so with a long endpoint name (“Custom endpoint
  (host)”) the labels were the first thing to give: “how much it decides” wrapped onto two
  lines and the cluster drifted over the cwd line. Labels stay on one line, the model picker
  is the only control that shrinks (96px floor, a long host clips instead), the session
  title is what truncates, and the bar puts the controls on their own row rather than
  overlapping. Measured 460–1200px: no wrap, no overlap.
- **Agent badges in the Subagents panel are pills again.** Grid items stretch by default, so
  a two-line agent row drew the kind badge (“internal”, “cli”) as a tall oval running
  into the label. The badge stays single-line and pinned to the top of its row.

- **The internal browser's page no longer lands on top of the plan panel or a dialog.** The
  page is a native `WebContentsView` painted above the renderer, positioned from the
  rectangle the dock reports — and the dock only reported when its *size* changed. A panel
  entering or leaving the chat column slides the dock without resizing it (the plan/goal
  slot, an approval, the terminal drawer), so the page stayed at the old rectangle, straight
  over the goals panel; and nothing ever moved it off an overlay, so the Settings dialog
  opened with the live page punched through it. The dock now watches its rectangle frame by
  frame, re-reports it on a pure move, and detaches the view while something covers its
  centre — a `.modal-backdrop` dialog — reattaching when that closes. One sampled point, so a
  corner chip never blanks the page. Boot smoke: the dock is pinned and pushed 120px with its
  size unchanged and the view must follow, the settings dialog must report a zero rectangle
  and give the view back when it closes; with the watcher disabled the run fails on the
  dialog check.

- **A live slate page no longer floats over its pane — or through a dialog.** The slate
  preview is the app's second native `WebContentsView`, and it was placed from a rectangle
  the renderer reported only when the pane *resized*: a panel opening above the pane moved the
  page without resizing it, and a dialog was covered by it. Both surfaces — the document
  Preview and the slate gallery — now report through the shared frame watcher the browser
  dock uses (`renderer/nativeStage.ts`): it samples the box every frame, reports a pure move,
  and reports a zero rectangle while something covers the box's centre. On the main side a
  zero rectangle now stands the view down instead of being clamped to a 1×1 page
  (`SlateLiveHost.setBounds`): the view leaves the window, the document stays loaded, and the
  next real rectangle puts it back where it was. The watcher is unit-tested (move without a
  resize, cover, no repeat traffic, stop) and the boot smoke drives the same three steps at
  the host — moved 120px at the same size, zeroed, restored — on both native surfaces.

## [0.1.6] - 2026-12-01

- **The internal browser stops announcing itself as Electron.** Electron appends
  `Electron/42.11.16` and `beecode/0.1.5` to its user agent, and those two tokens are exactly
  what Cloudflare, Google sign-in and most bot walls reject — so the dock now presents a
  stock Chrome UA. New `browser.userAgent` setting (`chrome` by default, `native` for
  Electron's own string), picked in Settings → Internal browser.
- **The agent can switch the user agent itself when a site insists.** New
  `browser_user_agent` tool with `chrome`, `chrome-mobile` and `native` presets: it sets the
  UA for one tab and re-navigates, goes through the same approval gate as any other
  mutating browser action, appears in the audit log as `browser-act`, and is gone when the
  tab closes. The re-navigation is deliberate: reload() is answered from cache and leaves
  the block page on screen (measured), so the tab is requested again. Presets only — the
  model never supplies raw UA text, and an unknown preset is refused at the host boundary
  instead of being recorded. Verified against WhatsApp Web: its "To use WhatsApp, update
  Chrome" wall is gone and the QR login renders. Note `chrome-mobile` is the wrong choice on
  a desktop dock — WhatsApp answers it with "go to web.whatsapp.com from a browser on your
  computer".
- **The smoke gate no longer disturbs the desktop.** `electron . --smoke` paints off screen
  (created at -32000/-32000, `showInactive()` instead of `show()`, no taskbar button) and
  skips the tray icon, so running the tests can no longer put a window over the user's
  editors or take their focus. `npm run smoke` is also time-boxed now (4 minutes) and kills
  the child *tree* with `taskkill /T /F` when it expires, instead of blocking forever and
  leaving an Electron process to be killed by hand.
- **Middle-click closes a document tab.** The main-area strip (Chat · Slates · documents ·
  Browser) now answers the same `config.browser.middleClickClosesTabs` switch as the browser
  dock: the middle button closes, `auxclick` so a middle-press that becomes a strip scroll
  does not, and the default is prevented so Windows' autoscroll stays out of it.
- **The topbar is drawn, not typed.** The workspace, column, terminal, browser and
  settings controls (plus both column reveal handles) now use inline stroke SVGs instead
  of Unicode glyphs, so they share one stroke weight and stay crisp at any zoom. The
  browser toggle loses the cryptic `www` label for a globe, the terminal glyph becomes a
  real `>_` prompt, and the JS-driven column chevron is now SVG too rather than a
  `textContent` swap. Icon buttons are re-boxed as centred 15px flex targets.

## [0.1.5] - 2026-11-30

- **OCR: the chain now finds tesseract, retries before escalating, and says when it was cut
  off.** Four fixes, each driven by a benchmark on real screenshots:
  - tier 1 was dead on any machine where tesseract was installed but not on `PATH` (the
    Windows installer never adds it), so every call fell through to the ~1 s Windows engine.
    The binary is now looked up in `TESSERACT_PATH`, the Program Files / LOCALAPPDATA install
    folders and via `where`/`which`, and the failure message names what was tried.
  - a tesseract pass with word confidence under 70 earns one refinement pass before the
    chain pays for a slower tier: `--psm 11` on a 2x copy, which took 7 px text from 8.4% to
    1.0% character error. Above ~600k pixels the 2x copy is skipped and the retry stays at
    native size — upscaling text that is already big costs 1.7 s and reads less.
  - the chain reports the *best* attempt instead of the last: confidence ≥ 55 wins outright,
    ≥ 40 beats an engine that reports no confidence, length only breaks the tie — so a pass
    with a reported 51% is no longer replaced by a worse one from a slower engine.
  - `ocr_screen` reads windows with `psm 11` (sparse text) by default; `ocr_image` keeps
    `psm 3` for whole pages.
  - the model tier no longer truncates silently: `api.llm.complete` returns
    `{ text, truncated, finishReason? }`, the output budget scales with the requested text
    (2 000-8 000 tokens instead of a flat 2 000), and a cut-off transcript is flagged in the
    tool result. Measured against deepseek-flash, a dense screen can spend the entire 2 000
    tokens on reasoning and return no text at all — that now reads as a budget problem instead
    of "the model saw no legible text".
- **`ocr_screen` captures and reads the screen in one step.** Reading a dialog used to
  take two tools and a file in between — screenshot, then OCR the PNG. `ocr_screen` does
  both: it captures a window (by permitted app id, by handle, or the window in the
  foreground when neither is given), writes the PNG into a temp directory, runs the same
  engine chain as `ocr_image` and deletes the file again. Nothing to manage, nothing left
  behind, and `engine: "local"` still refuses to spend tokens.
- **Plugins can capture the screen.** The contract grew `api.desktop.capture` and a
  `desktop:capture` permission. It is capture-only — a plugin can look at a window the
  policy permits, never click or type in it — and the call runs through the same
  `DesktopController` as `desktop_screenshot`, so the policy decision and the audit entry
  are the ones the agent itself would produce.
- **An OCR plugin, with the model as fallback.** `ocr_image` reads the text out of an
  image and works down a chain of engines: `tesseract` (word confidence included, so a
  weak pass is detectable), then the Windows OCR engine — `Windows.Media.Ocr`, already on
  Windows 10+, driven through a small PowerShell shim — and only then the configured
  model, which is handed the image directly. A tier that fails, or that returns too little
  text or too low a confidence, escalates instead of answering with half-read garbage;
  `engine: "local"` refuses to spend tokens and `engine: "llm"` skips the local tiers.
  Plugins can now reach the model at all: the contract grew `api.llm` and an `llm:invoke`
  permission. It is one-shot by design — a prompt and optional images in, text out, no
  streaming and no tool calls — and the service runs it on the calling session's preset.
- **A project skill can be made global.** A skill under `<workspace>/.beecode/skills` only
  existed in that workspace. The Skills panel now shows a *Make global* button on those
  rows: it copies the whole folder — scripts and references included — into
  `~/.beecode/skills`, so every workspace sees it, while the project copy stays where it
  is. An existing global skill of the same name is never clobbered silently (the call
  fails and the panel says why; the button hides once a global copy exists). Backed by a
  new `skill.promote` RPC and a `skill_promote` agent tool — mutating, so it goes through
  the approval gate like every other write.
- **Fixed: Open in the Slates tab did nothing.** The gallery that paints above the document
  area was handed the Settings callback set, while `openSlate`, `removeSlate` and
  `promoteSlate` are registered on the explorer set: the tiles rendered, the click handler
  ran, and no callback answered it. The gallery now receives both sets, so Open reads the
  slate (`slate.read`) and lands it in the main area as a tab.
- **A slate runs live as soon as it opens — as a setting.** `features.slateLiveByDefault`
  (Settings, **Open live pages automatically**, on unless switched off) starts the page with
  the origins the slate declared and keeps the Run bar and its origin editor out of the
  layout, so the whole tab is the page. Off restores the explicit grant. A page started this
  way is recorded per app run, so a repaint can neither restart it nor loop it; a failed run
  is not retried behind the user’s back — the tab-strip switch is still there for that. Only
  a slate starts itself: a workspace `.html` still asks for its Run, because opening a file
  is not a grant to run what the file contains.
- **The Files tab no longer carries its own little preview.** Clicking a file opens it where
  documents live — a tab in the main area — instead of clipping a few lines into the narrow
  panel and making the reader click again. `ExplorerState` drops `file` and `view`,
  `ExplorerCallbacks` drops `preview` and `close`, and the in-panel preview renderer is gone.
  Its header also carried the only *copy into knowledge* button, so that moved to the file
  row it copies — `K+`, “Copy into a knowledge folder”.
- **Workspace files follow the session you open.** `fs.list` and `fs.read` take the session
  the panel belongs to, and the service resolves the path against that session’s workspace
  before falling back to the configured root, so opening a session started elsewhere
  re-points the Files tab at the folders it can actually reach.
- **A dock tab closes on middle-click, and you can turn that off.** The tab strip treats
  button 1 the way a browser does: `mousedown` is swallowed — no Windows autoscroll cursor,
  no accidental pan while a middle-drag passes over the strip — and `auxclick` closes the
  tab under the pointer without disturbing the tab you are watching. It is a setting,
  **Middle-click closes a tab**, in the internal-browser card of Settings, on by default and
  normalized on load (`middleClickClosesTabs: false` is the only way off); the flag rides on
  `BrowserState`, so the strip decides locally instead of asking the main process first.
- **You can open the internal browser yourself, the way you open the Terminal.** A `www`
  button in the topbar — its `aria-pressed` follows the dock's real state, so it reads as a
  toggle — and `Shift+B` send the same `open` input the agent's `browser_open` uses. Nothing
  open yet: the dock appears on `homeUrl`; a tab already browsing: the dock is brought
  forward with that tab instead of collecting a second one you did not ask for. The page
  still lives in the main process, so opening it from the renderer needs no navigation API.
- **The agent can drive the browser while the dock is minimized or another tab is in front.**
  The blocker was a compositor surface: an unattached `WebContentsView` has none, so CDP
  mouse input never answered and `capturePage` failed with `Current display surface not
  available` — the reason these actions used to be refused with "needs the page on screen".
  `BrowserHost.withSurface()` now parks the view on an invisible holder window for the length
  of one surface-bound action (click, type, key, scroll, hover, screenshot) and returns it
  afterwards, so `syncView()` skips parked tabs and the dock's geometry is never touched. The
  holder is deliberately *shown* — measured on Windows, a hidden `BrowserWindow` has no
  display surface either — but transparent, frameless, unfocusable, off the taskbar, 8000 px
  off-screen and summoned with `showInactive()`, so it cannot steal focus or appear in front
  of anyone, even on a window manager that ignores opacity. `requireSurface()` and its errors
  are gone, the tool result now says the dock is hidden but every action still works, and the
  smoke gate proves it: with the dock collapsed a click hits its target, a scroll moves the
  page and `browser_screenshot` returns real PNG bytes.

## [0.1.4] - 2026-11-25

- **beeCode says when a newer installer has been published.** On start, every six hours,
  and on demand from **Check now** in the notice, the main process reads
  `releases/latest` from GitHub, compares the tag with the running version and, when it
  is newer, shows a clickable rail badge and a **Download x.y.z** button at the bottom of
  **Settings**. Nothing is downloaded or installed by the check — opening the release page
  is the whole action. A failed check is reported as *failed*, never as *up to date*,
  because a network blip must not withdraw an update the app already knows about.
- **Fixed: the live page attached to nothing — `ERR_FAILED (-2)`.** `serveSlateLive()`
  registered `slate://` on the default session, but `harden()` gives each live view its own
  in-memory partition and a `protocol.handle` from the `electron` module only ever
  registers on the default session. The partitioned page therefore had no handler for its
  own scheme and Chromium aborted the navigation before a line of the slate ran — which is
  why an interactive deck previewed blank in 0.1.3. The scheme is now registered on the
  session that will load it, in the one place that creates the partition.
- The smoke gate can no longer pass on that failure. `show()` publishes `visible: true`
  before it awaits `loadURL`, so a gate that waits only for `visible` was satisfied by the
  optimistic state while the `ERR_FAILED` arrived as a second state nobody read. It now
  waits for the load to settle and requires `loadError === ''`.

## [0.1.3] - 2026-11-25

- **A plain workspace `.html` file now gets the live page too, not just a slate.** The same
  Preview bar and the same sandbox are offered for any `.html`/`.htm` file whose page its own
  script builds: `fileDocLiveTarget` offers it, and the host runs it as
  `slate://live/file/<hash>/v1` — from the tab's *text*, so the page has an origin but no
  reachability to its folder, and the id is a hash of path and bytes, so an edited file is a
  different page. One deliberate difference: a file's grant lives only as long as the run, so
  the Run button is the grant and there is no consent switch to re-tick after a repaint.
  `docLiveHoldsLive` (was `slateDocHoldsLive`) takes the page down on a switch to Code, a close,
  or a different file. Because the page is served from memory, a file that loads a sibling
  `style.css`, `app.js` or an image looks unstyled there — the bar says so; the smoke run now
  asserts the bar, the Run button and the absence of a consent switch on an ordinary document.
- **A slate's document tab now runs the page instead of merely describing it.** The live slate
  host (`slate://live/…`, a sandboxed `WebContentsView`) was only reachable from the Slates
  tab, so a slate that builds its DOM in JavaScript was still unviewable from the tab it opened
  in. That tab's Preview now carries the same consent and Run/Stop switch the tile has
  (`docLiveBar` in `mainArea.ts`), sits the page exactly on the document body, and keeps the
  inert preview underneath — a host refusal prints its reason in the bar instead of leaving the
  pane blank. `slateDocLiveTarget` limits the bar to an html version of the session on screen
  shown as Preview, and `slateDocHoldsLive` takes the page down when that tab switches to Code,
  closes, or another version is opened. The rectangle is republished on every render and on
  `ResizeObserver`/`resize`, because a native view does not reflow with the DOM.
- **A self-contained slate can be live.** The host refused any slate with no origins and no
  form ("nothing it may do"), which made the interactive page that needs its scripts most the
  one kind that could never run. What a live page may reach is the CSP baked into its response,
  so an empty allowlist now means the code runs and every connection is refused.
- **An interactive html slate no longer previews as a blank pane** — a mini-app that builds
  its DOM in JavaScript mounts an empty container, and the document tab's rendered view is the
  app's own inert `htmlPreviewMarkup` (scripts, event handlers and scripting URLs stripped), so
  opening it showed nothing at all and looked like a broken file. `preview.ts` now reports what
  the sanitizer removed (`sanitizeHtmlReport`, `htmlPreviewNotice`) and the preview carries a
  `.preview-notice` banner that says the page is script-driven, points at
  **Allow scripts (live)** on the slate's tile in the Slates tab (Tier B) and suggests opening
  the file in a browser. Two fidelity fixes came with it: a document's `<title>` text and a
  `<!doctype …>` declaration no longer leak into the preview as visible text.
- **The three long-standing smoke failures are fixed, and none of them was an app bug** —
  which is why they survived next to a green typecheck. `dom.preview` reported
  `markdown: null` / `html: null`, `dom.mainArea.closed` reported `false` and the knowledge
  shelf reported `copyButton: false` / `copied: false`. The preview, main-area and knowledge
  probes share one cause: the smoke previews *whatever the working directory holds*, and
  this machine's workspace (`D:\Odyssey2-Workspace`) contains no Markdown or HTML, so there
  was nothing to open — the knowledge probe then had no previewed file to send into its
  shelf. The run now seeds `beecode-smoke-preview.md` / `.html` in the workspace root,
  prefers them by name and removes them at teardown. `mainArea.closed` separately waited for
  the whole tab strip to disappear, but a Slates (or Browser) tab legitimately keeps that
  strip on screen, so the check could never pass once the session held a slate; it now
  asserts the document tab itself closed and chat is showing, and requires that a close
  button existed first, so a missing button cannot pass as success. Result: `npm run smoke`
  exits 0 with `preview`, `knowledge` and `mainArea` green, and `AGENTS.md` records where the
  fixtures live.
- Permissions: apps are now added by **picking them from a list of installed
  applications** (Start Menu shortcuts, resolved to the program file) instead of typing an
  `.exe` name. Advanced users can still **browse for the executable** with a native
  program dialog; the raw id/name/file fields moved behind an "Advanced" disclosure and a
  duplicate app is refused with the reason. New rule: `bridge.listInstalledApps` /
  `bridge.pickExecutable` plus the matching `ipc.ts` handlers. Confirmed in the smoke run:
  the picker lists 131 Start Menu apps under a "Choose an app…" row. The earlier "the list
  never populates" report was the probe, not the app — it snapshotted the picker while the
  Start Menu scan was still running, so the loading placeholder counted as the one option
  and the check could not fail. It now waits for the scan (bounded) and asserts `settled`
  plus a real app count.
- The mode selector reads as a decision instead of prompt vocabulary: **Ask first · Plan
  only · Work on it · Hands off** (was ask / plan / act / autonomous), with a one-sentence
  hint per mode on hover and the same labels in the default-mode and schedule pickers.
  Labels live in `src/shared/modes.ts` and the topbar renders its options from there at
  boot — `index.html` no longer carries a second copy — so the topbar, the default-mode
  field and the schedule editor cannot drift apart; picking a mode also prints its
  one-line explanation in the status line. The wire ids are unchanged.

- **The permissions page and the approval prompt are written for a non-technical user.**
  The editor was named after the policy document it writes ("Permissible applications",
  "Denied executables", "Shell", "Workspace only", "Allow synthetic input",
  "auto-approve (skip prompt)") and each app rule listed the raw action ids — `launch`,
  `invoke`, `screenshot` — so the one screen that decides what beeCode may do on someone's
  computer assumed the reader knew the protocol. It now opens with what the page is for
  ("it starts with nothing allowed"), every card is titled for the decision ("Apps beeCode
  may use", "Programs that are never touched", "Terminal commands", "Files and folders",
  "Desktop control"), each toggle states its consequence in a line underneath, and the chips
  read "See the window" / "Use buttons and menus" with the id kept as a tooltip. The approval
  card has the same problem in its sharpest form: policy `reason` and the raw tool arguments
  were the first thing on it. It now asks **"May I go ahead?"**, says nothing happens until you
  answer, offers "Yes, just this once" / "Yes, and do not ask again this session" / "No, do not
  do this", and moves the reason and the JSON behind a "Why is it asking, and what exactly will
  it do?" disclosure. Copy and layout only — no policy default, gate or tool check changed.
  `smoke.mjs` asserts the new card titles instead of the old jargon.

- **Switching session now re-points the slate surfaces too (slates, panel).** `openSession`
  re-read `slate.list` but only repainted the main-area gallery, so with the **Slates panel**
  open the rows of the session you had just left stayed where they were: the panel was the one
  surface nothing re-rendered, and a new session looked as if it had inherited the old one's
  slates. The switch now drops the previous session's rows, slate error and live tiles before
  the new list arrives, repaints the gallery *and* the panel, and repaints the panel again when
  the read lands. A `slate.update` from another session no longer retires this session's live
  tile either: the session filter now runs before the clear.

- **A slate can be exported as a mini-app, and the contract is written down (slates, export).**
  Exporting a slate is not copying an app. Three layers, and only one travels: the document
  (`index.html`), a sidecar `slate.json` (`slate: { id, version, kind }`, the declared
  `origins`, the `submit` schema) and optionally the compiled validator; **not** the approval,
  the origin allowlist or the `submissions.jsonl` sink, which belong to the machine that made
  them. `docs/slates.md` now states the wire contract — `POST <base>/submit` with
  `{ submissionId, fields }`, `200 { ok, n }` / `400 { ok: false, errors }`, a replay for a
  repeated `submissionId`, and nothing beyond that — plus what a host must do (publish
  `slateLiveCsp(origins, { submit: true })` as a **response header**, validate with
  `validateSlateSubmission`, persist append-only with a ceiling that refuses) and must not do
  (submission as RPC, inherited trust, a public read endpoint). The page keeps
  `fetch('submit')` **relative**: that single rule is what lets one document run unchanged
  under `slate://live/<session>/<id>/v<N>/` and under `https://`.
- **Reference host: `scripts/slate-host/mini-app-host.mjs`.** A Node server that serves the
  bundle, publishes the slate CSP, validates with the app's *own* compiled validator and
  persists to **SQLite** via `node:sqlite` (a builtin — still no dependency) or to JSONL with
  `--sink=jsonl`, falling back to JSONL with a warning wherever `node:sqlite` is missing. It
  binds `127.0.0.1` only, requires `content-type: application/json` (a cross-site html form
  cannot send it), rejects a foreign `Origin`, and hides `GET /submissions` behind `--token`.
  `scripts/build.mjs` gained a fifth target emitting `dist/host/slateSubmit.mjs` and
  `dist/host/slateSandbox.mjs`, so a host re-implements neither the validator nor the CSP.
  There is still no export tool that assembles the bundle — the prototype is what a host, and
  whoever writes one by hand, is held to.

- **A live slate can post its own form back to the app (slates, submit sink).** A Tier B slate
  had exactly one way out — an origin on its allowlist — and no way back in that did not need a
  server. `POST slate://live/<session>/<id>/v<N>/submit` is now the second channel: the same
  origin the page was served from, one path deeper, so there is no port to open and no token to
  leak. The form is declared where the origins are — `version.submit`, normalised by
  `normaliseSlateSubmit` — and it is what the approval card prints ("may send form results back
  to the app"), what the host validates against, and what decides whether `connect-src` gains
  `'self'` at all: a slate that declares no form keeps `connect-src 'none'` and, with no
  origins either, is still not live. Accepted submissions are appended to
  `<slate folder>/submissions.jsonl` (one JSON object per line, capped at 200 per slate — a
  refusal, never a prune), addressed by a page-side `submissionId` so a retry is one row, and
  read back with the read-only `slate_submissions` tool. The answer to the page is `{ ok, n }`
  or `{ ok: false, errors }`: one endpoint, one payload shape, and deliberately not an RPC — a
  page that could name a method would be a client for every tool in the service. `form-action`
  stays `'none'`, so the form posts with `fetch` from its submit handler; the payload is
  validated against the schema of the version it came from and the host answers only for the
  version it is hosting, so `update_slate` cannot move the ground under a rendered page.
- **Pinned the one vulnerable build dependency (minimatch, GHSA-g3hv-75wg-m249).**
  `electron-builder` 26.18.0 — the latest — still asks `app-builder-lib` for `minimatch ^10.2.5`,
  and every `10.x` sits inside the advisory's range (`>= 7.0.0, < 11.0.1`), so an `overrides`
  entry in `package.json` now replaces any `minimatch` in that range with `^11.0.1`. It covers the
  nested `@electron/universal` copy (`9.0.9`) too. The `3.x`/`5.x` copies that `glob`, `filelist`
  and `@electron/asar` need are left alone on purpose: those majors export a *callable* function,
  while `11` returns an object, so lifting them would break `require('minimatch')(path, pattern)`.
  Build-time only: nothing it touches ships in the app — a `--dir` packaging with the new tree
  produced an `app.asar` differing from the released one by exactly the 65-byte `overrides` block
  inside the packed `package.json`, and by nothing else.

## [0.1.2] - 2026-11-24

- **A slate version can record what it was built from, and be refreshed (slates, recipes).**
  `SlateVersion.recipe` holds `{ tool, args, at }` per source — **references only**, never a
  payload, so a slate's own 2 MB/version cap stays honest and nothing is duplicated beside the
  file (`src/shared/slateRecipe.ts`). The recipe lives on the version, not the slate, because v3
  may be built from different data than v2; `create_slate` and `update_slate` accept one, and
  `SlateStore.recordRecipe` attaches it only to the version that was just written — a recipe can
  never be added to a version that has since become history. A recipe that replays a write
  (`shell`, `fs_write`, …) is refused outright: a recipe records sources, not actions. The new
  `refresh_slate` tool writes nothing and fetches nothing — it re-authorises every recorded step
  against the current policy (reads) and the slate's origin allowlist (network steps), then hands
  the list back so the agent rebuilds the document and appends a version with the same recipe;
  one denial refuses the whole refresh rather than rebuilding from half the sources. A malformed
  recipe never turns a successful write into a reported failure — the document is the artefact,
  provenance is the annotation, and the result says when it was not recorded.

- **A live slate now runs — in a sandbox of its own (slates, Tier B part 2).**
  `src/main/slate/host.ts` owns one `WebContentsView` on a per-slate *in-memory* partition
  (`slate-live:<id>`) with `sandbox: true`, `contextIsolation` and **no preload**, so the page
  has no bridge, no filesystem reach and no cookies that outlive the run. The document is served
  from memory over `slate://live/<session>/<id>/v<N>` — main fetches it through `slate.read`,
  never from disk — and the slate's allowlist is delivered as a `content-security-policy`
  **response header** rather than a meta tag the document could rewrite. Every permission
  request, download, popup, webview, redirect and navigation other than the exact hosted URL is
  denied, and the `slate://` handler 404s any other address instead of serving it. The gallery
  tile gained the consent checkbox, the origins box and Run/Stop, talking to the host over
  `beecode:slate-live`; the host answers on `beecode:slate-live-state` so the UI shows what
  attached rather than what was clicked. A slate without consent, or one that could not be read,
  is refused with a message instead of a blank rectangle, and the view is hidden the moment the
  gallery pane stops being the view on screen. Electron smoke: the run attaches a seeded live
  slate on the `slate` scheme under its own allowlist, detaches it, and refuses a slate that has
  no consent.

- **A slate can carry a consented origin allowlist (slates, Tier B part 1).** A live
  slate is a network-capable document, so the permission now exists before the host that uses
  it: `src/shared/slateSandbox.ts` validates an origin (http(s) only, no wildcard, no path, no
  credentials, at most 8 entries), normalises it to scheme + host + port and builds the page CSP
  from exactly that list, with `connect-src 'none'` when it is empty. The allowlist lives in
  `meta.json` next to the versions, is refused at creation for a `markdown` / `csv` slate (there
  is no script to run), and is printed on the create approval card — the only place an agent can
  ask for it. Changing it afterwards is the user's own switch, `slate.live`, which turns
  execution on or off without rewriting the list and writes an audit entry (`slate-live`) for
  both edges. Nothing renders a live slate yet: part 2 is the sandboxed `WebContentsView`.
  Tests: `src/shared/slateSandbox.test.ts`, `src/service/slates.test.ts` (allowlist storage,
  the `markdown` refusal, the wildcard refusal, both `setLive` edges, clearing the list).

- **A bundled Python runtime — with venv and pip — and one executable resolver for the whole
  app.** beeCode no longer reports "Python is not installed": `scripts/fetch-python.mjs`
  vendors a full CPython build into `resources/python` (42 MB, pip 25 + `venv` + `ensurepip`,
  `python3`/`py`/`pip`/`pip3` shims), electron-builder copies it to `<app>/resources/python`
  outside the asar, and `src/service/python.ts` puts it in front of `PATH` for every child
  process — the shell tool, subagent CLI runs and the workspace terminal — with `PYTHONUTF8=1`,
  `PYTHONNOUSERSITE=1` and a `Python available to your shell: …` line in the system prompt so
  the agent plans around the runtime instead of asserting it is missing. The payload is the full
  Windows layout, not the embeddable zip: embeddable has no `ensurepip`, so `python -m venv`
  failed outright and its `._pth` hid pip installs — a *venv in the workspace* is now the
  documented way to add packages, and the prompt says so. `python`, `python3`, `py`, `pip`
  and `pip3` are allowed by default in shell policy, and `evaluateShell` judges an
  absolute-path invocation by its file name, so `"…\resources\python\python.exe" -m venv
  .venv` matches while an absolute `curl.exe` still trips the block list. Lookup moved into
  `src/service/executables.ts`: `PATH` plus the conventional per-platform install roots
  (per-user `Programs`, npm/scoop/choco shims, Homebrew, `/usr/local/bin`, pyenv/asdf) and
  PATHEXT expansion for a bare command name. The shell tool, the CLI-agent probe
  (`probeCommand`) and `DesktopController.resolveExecutable` — previously Windows-only,
  `;`-split and blind to `.exe` suffixes — all delegate to it.
  Tests: `src/service/executables.test.ts`, `src/service/python.test.ts` (incl. building a
  venv and running its pip), `src/service/policy.test.ts`.

### Added

- **Slates, phase 3 — the pipeline.** A long fenced `html` / `svg` block in an assistant
  message is no longer pasted into the transcript: at 40+ lines it becomes a slate and the
  message keeps a card where the block was. `src/shared/slateFence.ts` decides (a fenced
  `html` sample inside another code block is ignored), the title comes from `<title>`, else
  the first `h1` / `h2`, and an `svg` fragment is wrapped in the minimal page that renders
  it. The model history keeps the full text, so a follow-up turn can still refer to what it
  wrote, and a refused slate — a cap, a bad title — leaves the block inline instead of
  losing it. While the block is still streaming the gallery shows a live tile fed by
  `slate.delta`; `applyLiveSlates` rewrites that tile's body and label in place, so the pane
  is never remounted under the reader. `slate.diff` compares two versions with an LCS line
  diff (hunks with line numbers on both sides) and the gallery's Diff button renders it
  below the list. Tests: `slateFence.test.ts`, `slatePromote.test.ts`, `slateDiff.test.ts`,
  `slateLive.test.ts`.
- **Slates — a document the agent writes into its own tab instead of the transcript.**
  `create_slate` and `update_slate` write append-only versions (`001-<id>.md`, `002-…`) plus a
  `meta.json` pointer under `<cwd>/.beecode/slates/<session>/`, and the transcript keeps one
  line per slate (`Sales Q3 · v2 of 3 · Open`) rather than the document body. The new
  `SLATE_TAB` gallery lists the session's slates with their version history, and the Slates
  panel keeps the same list beside the chat; opening a version is an ordinary document tab,
  so the existing markdown and sandboxed-HTML viewers render it. Creating a slate raises one
  approval card, later versions raise none, both stay refused in plan mode, and the slate
  folder itself is exempt from `filesystem.writable` — `promote_slate` is what writes into the
  real tree, and that one goes through `evaluateFile` like any other file write. Slate ids are
  path-guarded (no separators, no `..`, no absolute paths), so nothing the model names can
  escape its folder. Tests: `src/service/slates.test.ts`, `src/service/tools/slates.test.ts`,
  `src/renderer/slateRef.test.ts`, plus a slate probe in the Electron smoke check.
  The caps and the promote action from phase 2 landed on top: the store enforces its three
  hard limits (`SLATE_LIMITS` in `src/shared/protocol.ts` — 2 MiB per version, 50 versions
  per slate, 100 slates per session) as refusals rather than pruning, `slate.remove` with a
  `version` drops a single version as the escape hatch, and the gallery and the panel each
  gained a **Promote…** form that writes one version into the workspace tree through the
  same file policy a tool write passes.
  The document tab closed phase 2: a slate version opens in an ordinary tab, so markdown,,  HTML and CSV keep the app's real viewers, and the tab head gained the two actions a,  document needs — **Copy** (async clipboard, with an `execCommand` fallback) and,  **Download…** (a native save dialog, suggested name `<slug>-v<N>.<ext>` from,  `slateDoc.ts`) — while the Rendered/Source toggle reads **Preview / Code** for a,  slate. There is no `slateView.ts`: the version file keeps its extension, so,  `mountFileView` renders it and only the actions are slate-specific.,  `src/renderer/slateDoc.test.ts` covers the path decoding, and the Electron smoke,  check asserts a plain workspace document shows none of these actions.

- **Knowledge folders — shared, read-only shelves a workspace can read.** A workspace may
  now reference one or more knowledge folders beside its root (Files panel → **Knowledge
  (read-only)**: add, rename, detach). The agent reads them without approval and is refused
  every write, with a reason and a system-prompt note so it stops rather than retries; the
  check lives in `PolicyEngine` and runs before the workspace grant, so a shelf inside the
  workspace is still write-denied while one outside it does not open the rest of the drive.
  `knowledge.mkdir` creates subfolders and `knowledge.copy` copies a workspace file in
  (missing parents created, no silent clobber, audited as a write) — the only two writes,
  and both user-driven service RPCs rather than agent tools. The `app://beecode/file`
  viewer accepts the knowledge roots too, so pictures and PDFs preview out of a shelf.
  Workspace changes now also arrive as a `workspace.state` service event, so the panes
  (and a second window) repaint themselves, and the copy button shows up for the shelf
  that is already selected instead of only after clicking its radio.

### Fixed

- **An upgraded install kept denying the Python it ships.** The runtime prefixes were added to
  `defaultPolicy()`, but the effective policy is the stored `~/.beecode/policy.json`, and it is
  only migrated when `POLICY_DOCUMENT_VERSION` says it is stale — so every existing user kept the
  old eight-prefix shell list and still got "Python is installed, but I could not execute it".
  Version 4 adds a shell migration that unions exactly the runtimes this build grants
  (`python`, `python3`, `py`, `pip`, `pip3`, from the single `DEFAULT_SHELL_RUNTIMES` export) into
  the stored list and writes the document back, so the file stops claiming to be v3 instead of
  being re-migrated on every start. A union, not a re-seed: a prefix the user removed on purpose
  stays removed.
- **Quoted arguments in `shell_run`.** Node's argv quoting turned `dir "C:\Program Files"` into
  `dir \"C:\Program Files\"`, which `cmd /s /c` rejects with "filename, directory name, or volume
  label syntax is incorrect". The command line is now wrapped in exactly one pair of quotes and
  passed with `windowsVerbatimArguments`, which is the form `/s` documents.

## [0.1.1] - 2026-11-23

### Added

- **The Files panel previews documents, pictures, tables and logs.** `fs.read` could only
  hand back text, so a `.pdf`, a `.docx`, an `.xlsx`, a `.pptx` or a `.png` showed nothing
  but "Binary file — no text preview". The service now unpacks Word, Excel and PowerPoint
  (a ZIP of XML, read with the same reader a skill archive uses) and returns markup; the
  renderer gained one viewer per kind: a table for CSV/TSV, a colour-coded log with a level
  filter and a search, an `<img>` for pictures, Chromium's own PDF viewer in a frame, and
  the converted Office markup. The explorer peek and the document tab share that viewer, so
  a file looks the same in both. Pictures and PDFs are served over a new
  `app://beecode/file` route confined to the workspace root — the renderer still has no
  general file read.

- **The file tools can also delete, move and create directories.** The toolset was read/
  write only: `fs_write` created missing parent folders as a side effect, and nothing could
  remove a stale file, rename one or make an empty directory. `fs_mkdir`, `fs_delete` and
  `fs_move` close that gap. All three are checked by the filesystem policy like a write,
  confirmed outside `autonomous` mode and audited as `dir-create`, `file-delete` and
  `file-move`. `fs_delete` refuses the workspace root itself and needs an explicit
  `recursive: true` before it removes a directory; `fs_move` refuses an existing
  destination and creates the destination's missing parents. A move is checked twice — the
  source counts as a write, because after the move it is gone from its old path.

- **Every tool can be switched off, not just gated.** All 44 registered tools used to be
  offered to the model unconditionally: the policy and `agent.autoApproveTools` decided
  whether a call needed a click, never whether the tool existed. **Settings → Tools** now lists
  the whole catalogue grouped by subsystem, with a filter box, a switch per tool and an
  *N of M tools are on* count, and writes `config.tools.disabled`. A switched-off tool keeps
  its row — the panel has to show it as off — but it is filtered out of the schemas the model
  receives and `execute` refuses it in-band (`{ "error": "tool \"x\" is switched off" }`)
  without ever reaching the handler, so nothing gets at it through the router or a subagent
  either. `config.set` rebuilds the registry when the list changes, and an unknown name is kept
  rather than dropped: it may be a plugin or MCP tool that is merely not installed yet.
- **Both side columns size and hide on their own — and come back.** The rail and the side
  panel each have a drag grip on their inner edge — double-click restores the shipped
  width, arrow keys work while the grip has focus — and each collapses from a chevron in
  the topbar that names its target and points the way the column will go (`«` / `»`).
  A collapsed column leaves a handle on the window edge it vacated, so the way back is
  always on screen: the topbar toggle itself slides away with the column, which is what
  made a collapsed panel look permanent. The handle does not cover the topbar's other
  controls. Widths and collapsed flags are window preferences in localStorage, so they
  survive a restart, and the conversation column never drops below 360px however far a
  drag pushes.
- **Scheduled runs, from chat or from the settings dialog.** beeCode could only start a run when
  you typed something. **Settings → Scheduled runs** lists every schedule with its next and last
  run, and *Run now* · *Pause* · *Edit* · *Delete* are one click each; the new `schedule`
  tool does the same from chat (`list`, `add`, `update`, `remove`, `run`, `pause`,
  `resume`), so "every weekday at 8:15 summarise my inbox" is one sentence. Timing is
  written as a compact rule — `once:2025-04-01 09:00`, `every:30m`, `daily:09:00`,
  `weekly:mon,thu@17:30`, with `weekdays` accepted and intervals clamped to 5 minutes to 7
  days. `daily`/`weekly` resolve on the **local** wall clock, because that is what "09:00"
  means to a user, while `every` is anchored on the last run: a restart neither drifts nor
  replays a backlog, and a run missed by more than an hour while the app was closed is
  recorded as missed instead of firing late. Each fire starts a **fresh** session named
  after the schedule, so a background run never interleaves with the chat you are having
  and its transcript stays readable afterwards; `once` disables itself once it has fired.
  Schedules are persisted in `scheduler.json` next to the other stores and every write is
  re-broadcast as a `scheduler.changed` event (`scheduler.list` / `save` / `remove` /
  `run`), so the tab, the tool and the service timer never disagree
  (`src/shared/schedule.ts`, `src/service/scheduler/store.ts`,
  `src/service/scheduler/runner.ts`, `src/service/tools/scheduler.ts`,
  `src/renderer/panels.ts`).
- **Model is a dropdown fed by the endpoint.** Picking a model meant typing an id from
  memory into a free-text field. **Settings → Model** is now an input backed by the models
  the endpoint advertises (`{Base URL}/models`, Ollama's `/api/tags`, Azure's
  `?api-version`): it re-reads them when the **Base URL**, the provider or a key changes
  (debounced, so one probe per edit) and on demand, and still accepts an id the endpoint does
  not list. The list comes from a new `models.list` RPC, which resolves the key the same
  either/or way the chat path does — the key typed but not yet saved, then the one in
  `secrets.json`, then the env var — and reports an unreachable endpoint as a note instead of
  an error (`src/service/llm/models.ts`, `src/renderer/panels.ts`, `src/shared/protocol.ts`).
- **The API-key env var is optional, and now says so.** A key could always come from
  `secrets.json` instead, but the field read as required. It is now **API key env var
  (optional)** with a blank placeholder, and the key status line spells out the order: a
  stored key wins over the env var and over `API_KEY` in `.env.llm`
  (`src/renderer/panels.ts`, `src/service/service.ts`) — `hasKey` now resolves through that
  same either/or order, so a key exported as the provider's default env var counts too.
- **Rendered Markdown and HTML in the Files preview.** The preview was plain text, so a
  `README.md` or a generated HTML report read as markup. The Files panel now has a
  **Rendered / Source** switch: Markdown goes through the transcript renderer (headings,
  lists, tables), HTML through a sanitiser that drops scripting blocks, `on*` handlers,
  `javascript:` URLs and `expression()` styles while keeping inline CSS, tables, images and
  links — so a report looks like a report without the app trusting it. The rendered file is
  mounted in its own shadow root with layout containment, so a stylesheet inside it cannot
  restyle the app chrome and a `position: fixed` page cannot paint over it. Plain text keeps
  its source view and gets no switch (`src/renderer/preview.ts`, `src/renderer/explorer.ts`).
- **Documents and the browser open as main-area tabs.** A rendered file was pinned to the
  narrow Files panel, so a Markdown document or a generated HTML report could only be read
  in a column a few hundred pixels wide. Every file now has **Open in the main area as a
  tab** (`⤢` on the preview header): the main area gains a tab strip — **Chat**, one tab per
  open document, **Browser** — and the chat transcript yields to a document pane showing the
  file name, path, size, a **Rendered / Source** toggle and a close button, while the
  composer stays at the bottom. Re-opening a file reuses its tab and remembers the view the
  user picked; a rendered HTML document is still mounted in its own shadow root, so the
  file's stylesheet cannot restyle the app. A **Light / Dark** switch recolours rendered
  content only (CSS custom properties, which cross the shadow boundary): it is remembered
  across restarts and leaves the app chrome dark. The browser dock doubles as the
  **Browser** tab — selecting it maximises the dock over the main area, deselecting restores
  the previous dock mode, and because the page is bounded by the dock rectangle it never
  covers the composer (`src/renderer/docTabs.ts`, `src/renderer/mainArea.ts`,
  `src/renderer/browserDock.ts`, `src/renderer/explorer.ts`, `src/renderer/styles.css`).
- **Workspace terminal.** A new **Terminal** drawer runs shell commands from the app,
  confined to the workspace: the working directory can never leave the root (`cd ..` at the
  root is refused, so is an absolute path outside it, and switching workspace re-confines
  the session), output is capped at 4000 lines / 400 KB, and **Stop** kills the process
  tree. The main process owns the shell and streams scrollback to the renderer over IPC;
  the terminal is not an RPC method, so no agent can reach it
  (`src/main/terminal.ts`, `src/shared/terminal.ts`, `src/renderer/terminal.ts`).
- **Install a skill by dropping it on the Skills card.** Adding a skill meant creating
  `~/.beecode/skills/<name>/SKILL.md` by hand and restarting. The Skills card is now a drop
  target: drop a `SKILL.md` (written to `~/.beecode/skills/<name>/SKILL.md`) or a `.zip` —
  every folder in the archive that carries a `SKILL.md` is installed with the scripts and
  references beside it — or pick a file with **Choose file…**. The service does the writing
  and answers with the re-scanned list, so the card updates without a restart. Unpacking is
  dependency-free (the ZIP central directory plus `node:zlib`), and entries that would escape
  the skills folder, archives over 5 MB and corrupt files are refused with a message instead
  of a half-installed skill (`src/service/skills/zip.ts`, `src/service/skills/install.ts`,
  `src/renderer/panels.ts`).
- **Install a skill from a URL.** The Skills card now takes an `https://` link as well as
  a dropped file: **Install from URL** next to the drop zone downloads a `SKILL.md` or a
  skill `.zip` and installs it through the same path, so the layout under
  `~/.beecode/skills` is identical either way. The service fetches it (20 s timeout, 5 MB
  cap, redirects followed by hand so every hop is re-checked and a downgrade is refused,
  `http://` only for a loopback host so a skill in a local checkout can be tried), rejects
  a payload that is neither a ZIP nor text, and reports the HTTP status it got
  (`src/service/skills/download.ts`, `src/service/skills/install.ts`).
- **One-click step-limit bump.** Running out of steps was a dead end: the note told you to
  raise `agent.maxSteps` "in settings" and stopped there. It now carries the fix — a **Raise
  step limit to N** button (24 → 48, capped at 400) that saves the higher limit through the
  same `config.set` path the Settings panel uses, then confirms the new value in place. A
  transcript entry can now declare its own actions (`TranscriptAction`), so the service
  states which action applies and with which numbers while the renderer owns the wording —
  an old entry can never resurrect a button for a limit that already moved
  (`src/service/session/AgentLoop.ts`, `src/renderer/main.ts`, `src/shared/protocol.ts`).
- **`pi` agent.** The CLI-agent catalogue now includes `pi` (`pi -p <prompt>`), so
  Settings → external agents offers it as soon as it is on PATH.

- **Settings can configure the whole app.** The panel only ever exposed models and
  the workspace folder, so advice such as "raise `agent.maxSteps` in Settings" pointed at a
  field no screen rendered — the agent stopped after 24 steps with nowhere to change it.
  Five cards now cover the rest of `config.json`: **Agent** (default mode, **max steps**,
  working directory), **Service** (auto-start, HTTP port), **Desktop control** (enabled,
  driver), **Internal browser** (enabled, cookie/session persistence, page scripts, cursor,
  max tabs, home page) and **Subagents** (enabled, max concurrent runs). Values are edited
  in a draft and only written on **Save**, like the existing cards
  (`src/renderer/panels.ts`).
- **Concurrent sessions.** Every session already had its own run queue in the service, but
  the renderer dropped events for anything that was not the visible session — a second
  session's answer simply never appeared. Events from every session are now recorded: the
  session list shows a `running` badge (and a count of new results) per session, and
  switching to it shows the finished transcript. Tool results, status flips and drafts stay
  per session, so two runs can be in flight without either losing output
  (`src/renderer/main.ts`, `src/renderer/styles.css`).
- **Workspace explorer.** A new **Files** panel tab browses the workspace from the app: a
  breadcrumb and parent row, folders first with sizes, and a text preview for files — no
  more leaving beeCode to look at the tree. The listing comes from two new RPCs,
  `fs.list` and `fs.read`, which are confined to the workspace and agent working
  directory, cap a listing at 500 entries and a preview at 256 KB, and report binary files
  instead of dumping them (`src/service/service.ts`, `src/renderer/explorer.ts`).
- **Workspace switcher and history.** A `⌂` button in the topbar opens the recent
  workspaces (most recent first, current one marked) and switches to one with a click, or
  opens another folder through the picker. The list is the service's own MRU
  (`workspace.state.recent`), so it reflects every folder the app has been pointed at
  (`src/renderer/main.ts`).
- **Per-workspace browser session.** The internal browser used one global cookie jar, so a
  tab opened in project A kept its login for project B. The persistent partition name is now
  derived from the workspace root (`persist:beecode-browser-<hash>`), and switching
  workspaces closes the open tabs instead of carrying them across
  (`src/main/browser/session.ts`, `src/main/browser/host.ts`).
- **The goal panel can be minimised.** A toggle on the goal line folds the plan down to a
  one-line summary (`n/m steps`) and the choice is remembered per window, so a long plan no
  longer pushes the transcript off-screen (`src/renderer/plan.ts`).
- **A right-click menu on dock tabs.** With several browser tabs open, the only way back to one
  of them was to close the rest one by one. Right-clicking a tab now offers **Close tab** /
  **Close other tabs** / **Close all tabs**, with “Close other tabs” greyed out on the last tab
  and worded for a single remaining neighbour. It is a native menu, not a DOM dropdown: the page
  is a `WebContentsView` painted over the window, so anything drawn in the strip would be hidden
  behind the page it acts on (`src/main/browser/tabMenu.ts`, `src/main/browser/host.ts`).
- **Delete a skill from the Skills card.** Removing a playbook meant finding and deleting
  `~/.beecode/skills/<name>/` in a file manager and restarting. Every skill row now has a
  *Delete* button that arms on the first press and deletes on the second (four seconds, then
  it disarms), so a misclick costs nothing. `skill.remove` deletes the folder that holds the
  `SKILL.md` — the scripts and references beside it go too — or the `.md` alone for a skill
  that sits flat in a root, and only ever inside a scan root: a record pointing elsewhere, an
  unknown name or a path outside the roots is refused with an error instead of guessed at.
  The listing comes back re-scanned, so the row is gone as soon as the call returns.
- **Install a plugin in one step.** The Plugins card is a drop zone: drop a plugin folder or a
  `.zip` of one, or use *Choose folder…* / *Choose .zip…*. `plugin.install` copies it under the
  first configured plugin root by its manifest `id`, strips the single wrapper folder a `.zip`
  is usually packed in, switches `plugins.allowExternal` on when it was off (nothing would load
  otherwise), reloads the host and returns the fresh plugin list — no hand-copying and no
  second Reload. A refused item in a multi-file drop (no `plugin.json`, malformed manifest, an
  entry point the plugin does not ship, an id that cannot name a folder) is reported back by
  path with its reason while the rest still install, and re-installing an `id` replaces its
  folder so a stale file from the previous version cannot linger.
- **Attach files to a prompt.** The composer has an *Attach* button that opens a multi-select
  file dialog; the files become chips with a ✕ and travel with the prompt as `attachments`.
  The model gets their absolute paths in an explicit "read these files" instruction, while the
  transcript keeps the text the user typed plus the chips. A prompt made only of attachments
  still sends, and a failed send puts the chips back.
- **Drop files onto the window to copy them into the workspace.** A drop on the chat composer
  attaches the files; a drop anywhere else copies them into the workspace folder the Files
  panel is showing (clamped to the workspace root when they came from outside it), refreshes
  the tree and reports what landed. A name that already exists becomes `name (2).ext` instead
  of overwriting, a folder is copied recursively, and a path that cannot be copied is named
  without aborting the rest of the drop.
- **The browser can download — into the workspace, and only there.** `will-download` used to
  be cancelled outright, so a page the agent opened could hand nobody a file. Downloads now
  land in `<workspace>/Downloads` (`src/main/browser/downloads.ts`): the folder is created on
  demand, the page's filename is stripped of directory parts and Windows-reserved characters,
  a taken name becomes `name (1).ext` instead of overwriting, and a download with no workspace
  open is still refused. The dock shows a `↓ file` chip with the saved path as its tooltip, and
  `browser_state` carries the last download so the agent can point at what it fetched.
- **The session rail rolls up per workspace.** Sessions were one flat list even though each
  one belongs to the folder it was opened in, so last week's project crowded the work in
  front of you. The rail now groups them under a header per workspace — folder name, session
  count, and badges for sessions that are still running or have unread output — with the open
  workspace first and expanded and the others collapsed. A group is a button, its collapsed
  state is remembered, and a session opened before this change keeps a stable workspace even
  when its working directory is moved (`src/renderer/sessionGroups.ts`).

### Fixed

- **The internal browser hid tabs past the first few.** The tabs shrank instead of the strip
  scrolling — `.browser-tab` had no shrink floor, so with several tabs open every name
  collapsed to a sliver next to its ✕ — and the strip was rebuilt from `BrowserState` on
  every navigation, title change and cursor toggle, which threw away its scroll position and
  yanked it back to the first tab. Tabs now keep a readable width, the strip scrolls and
  remembers where the user scrolled it, the active tab is scrolled into view when the agent
  opens or switches one, the mouse wheel scrolls the strip sideways, and a `3/8` counter says
  how many tabs exist and which one is on screen — so a crowded strip never looks like it
  holds only the tabs that fit (`src/renderer/browserDock.ts`, `src/renderer/browserTabs.ts`,
  `src/renderer/styles.css`).

- **The main-area tab strip jumped back to the first tab on every document open.** The strip
  is rebuilt whenever the tab set changes, which discarded its scroll position — with many
  documents open, the tab the user just opened sat past the right edge. It keeps its scroll,
  brings the active tab into view and takes the mouse wheel
  (`src/renderer/mainArea.ts`).

- **Driving the browser no longer forces the browser dock on screen.** Every agent action
  used to set the dock visible, so a navigate, a keystroke or a DOM snapshot yanked the
  user's layout back to the page mid-task, and an agent-driven tab switch took keyboard focus
  away from the composer. Only `browser_open` reveals the dock now; navigate, type, key,
  back/forward, reload and DOM snapshots keep working on a hidden page, while click, hover,
  scroll and screenshots fail fast with an explanation instead of hanging, because a detached
  view is not painted and silently drops synthetic input (`src/main/browser/host.ts`,
  `src/renderer/browserDock.ts`, `src/service/tools/browser.ts`).

- **The Workspace Files view and the skill drop-zone were refused by the main process.**
  Both are renderer features that call RPCs the renderer allow-list never learned about, so
  the panel died on `renderer may not call "fs.list"` (and the drag-and-drop skill install
  would have failed the same way on `skill.install`). `fs.list`, `fs.read` and
  `skill.install` are now in `RENDERER_METHODS`, and a static test walks the renderer for
  every `api.invoke` and fails when a method is missing from that list
  (`src/shared/bridge.ts`, `src/renderer/allowlist.test.ts`).
- **Every panel started empty because boot was refused one RPC.** The same allow-list gap,
  one layer up: the boot load runs the twelve startup calls in a `Promise.all`, and
  `scheduler.list` was never added to `RENDERER_METHODS`, so the whole load rejected on
  `renderer may not call "scheduler.list"`. Nothing was assigned — no config, no skills, no
  plugins, no sessions — and Settings, Plugins, Skills and Subagents painted their headings
  with zero rows while the composer still worked, which reads as a rendering bug rather than
  a failed load. `scheduler.list`, `scheduler.save`, `scheduler.remove` and `scheduler.run`
  are allowed now, so the Scheduler panel works and the startup load completes; the smoke run
  proves it (7 badges, 4 skill delete controls, `scripts/smoke.mjs`).
  The renderer now marks `document.body.dataset.ready` once that load lands — the smoke probes
  wait for it instead of racing a fan-out that includes CLI agent detection — and the first tab
  click retries a load that failed, so a slow boot self-heals instead of leaving empty cards on
  screen. The Settings probe, empty for as long as it has existed, now reads 12 cards.
- **The Subagents tab listed agents it could not delegate to.** The "Available agents"
  card rendered the whole catalogue — every built-in preset, whether or not the CLI was on
  PATH and whether or not it was ticked in Settings — so the panel advertised nine agents
  that would fail the moment one was used. It now lists only agents that are both
  installed and enabled (`usableAgents`, `src/renderer/panels.ts`), with an empty state
  pointing at Settings → External agents (CLI) instead of a blank card. Ticking an agent
  also no longer drops the internal beeCode runner from that card: `agents.detect`/
  `agents.save` return the CLI catalogue only, so the renderer merges the internal entry
  back in (`withInternalAgent`, `src/renderer/main.ts`).

- **Ticking an external agent silently rewrote its label and args.** The seeded CLI agents
  disagreed with the `AGENT_PRESETS` catalogue (`claude` labelled `Claude CLI` vs
  `Claude Code`, `codex` seeded with `['exec', '--full-auto']` vs `['exec']`), and saving
  the External agents card rebuilds an entry from the catalogue — so the first tick renamed
  the row and left codex subagents spawning without `--full-auto`. `defaultConfig()` now
  seeds exactly what the catalogue says, and a test pins the two together
  (`src/shared/defaults.ts`, `src/service/subagents/presets.test.ts`).

- **A new session forgot the mode you were using.** "New session" and an app restart always
  came back as the configured `agent.defaultMode` — usually `ask` — so a long `autonomous`
  stretch started over in the wrong mode every time; the mode only ever travelled on an
  explicit `session.setMode`. The renderer now remembers the last mode (validated against
  `ask|plan|act|autonomous`) and sends it with `session.create`, and every rendered session
  teaches it again, so reopening an old session counts too (`src/renderer/main.ts`).
- **The prompt could be pushed out of view by the internal browser.** Maximising the dock
  forced its minimum height, and dock and transcript are flex siblings, so the composer ended
  up behind the native `WebContentsView` overlay with no way to scroll to it. The dock now
  yields to the column (`flex: 0 1 auto`, `max-height: calc(100% - 176px)`, smaller minimum)
  and the column clips instead of spilling, so the prompt line always keeps its space
  (`src/renderer/styles.css`, `src/renderer/browserDock.ts`). The Electron smoke now measures
  the composer against the dock in every dock state — present, inside the window and never
  overlapping it — so this cannot come back quietly (`src/main/main.ts`, `scripts/smoke.mjs`).
- **The external-agent enable toggle did nothing.** The Settings card was filled from
  `agents.list` — the registered agent *types*, which carry no CLI entries — so there was
  nothing to tick before **Detect agents** was pressed, and a tick made after a detect looked
  like it had reverted. The card now comes from the cached `agents.detect` catalogue (no spawn
  on load) and is refreshed when the Settings tab is opened again (`src/renderer/main.ts`).
- **The Workspace Files view went stale.** A failed `fs.list` kept the previous listing in
  state, so the panel painted a directory that was no longer there and the error could never
  be left; a successful listing invalidated nothing either, so re-opening the tab showed the
  old tree. A failure now resets the state to the error itself, and the tab re-reads its
  directory — the remembered one, not always the root — when it is opened
  (`src/renderer/main.ts`).
- **A truncated installer shipped as a working build.** The 0.1.0 installer had been cut
  off mid-write (67 MB instead of 111 MB), so running it died with "NSIS Error" and
  installed nothing, while every existing check still passed because each one only looked
  at `release/win-unpacked`. `npm run verify:installer` now runs the NSIS installer
  silently, compares the installed `app.asar` against `release/win-unpacked`, and boots the
  INSTALLED `beeCode.exe` in `--smoke` mode (scratch `--user-data-dir`, GUI-hostile
  environment variables such as `ELECTRON_RUN_AS_NODE` stripped, which turns Electron into
  plain Node and makes the exe exit instantly). An installer that cannot execute now fails
  the check instead of shipping (`scripts/verify-installer.mjs`).
- **Plugin tools were never offered to the model.** The plugin host built its tool
  catalogue but nothing handed it to the agent, so `pdf_generate`, `pdf_open` and
  `excel_export` were loaded and green in their own tests yet absent from the tool list —
  a "research this and generate a PDF" request finished with no PDF and no error.
  `buildToolRegistry` now takes the plugin definitions the same way it takes MCP servers,
  and every registry rebuild asks the host for its current set (core tool names only are
  treated as reserved, so the rebuild is idempotent). Covered by a service-level test that
  asserts `pdf_generate` is in `tools.list` and survives a rebuild
  (`src/service/tools/index.ts`, `src/service/service.ts`).
- **`pdf_generate` with `open: true` never showed the PDF.** `pdf/open` requires
  `pdf:view`, which the PDF generator manifest did not declare, so the host refused the
  call and the rejection was swallowed — the file was written, the viewer never opened.
  The permission is declared now, and a viewer that still refuses is reported in the tool
  result instead of disappearing. A new invariant test scans every bundled plugin and fails
  when a tool reaches for a host method or file API its manifest does not declare
  (`src/plugins/builtin/pdfGenerator.ts`).
- **Saving external agents.** The Settings card no longer rebuilds the whole panel on
  every checkbox click (the command box lost its caret and the list jumped), saves are
  serialised and reconciled against the latest click instead of an echoed snapshot — a
  rapid second click can no longer revert the first — an unticked custom command is
  kept in `config.json` as `enabled: false` instead of being deleted, and a save reuses
  cached PATH probes rather than re-spawning every configured CLI; only an explicit
  **Detect agents** forces a fresh probe (`src/service/subagents/runner.ts`,
  `src/renderer/panels.ts`).

- **The smoke check raced the first paint.** It clicked the Settings and Plugins tabs
  after a fixed 600 ms and read the panel, so a slower boot reported an empty settings panel
  (0 cards) and no plugin badges even though both rendered a moment later — the check was
  flaky, not the UI. The probe now polls for the cards and badges it asserts on, and reads
  the working directory from its labelled field instead of "the last input on the page"
  (`src/main/main.ts`).
- **The prompt you just sent is echoed in the transcript.** `AgentLoop` appended the user
  message to the session but never emitted `session.entry` for it, so the transcript stayed
  empty until the first assistant chunk arrived — pressing Enter, picking an option on a
  question and clicking a quickstart example all looked like they did nothing. The user entry
  is now broadcast like every other entry, attachments included, so the message appears the
  moment it is sent.

### Changed

- **The right column keeps the session, not the app.** The side panel had grown to eight
  tabs — Permissions, Subagents, Activity, Files, MCP & skills, Settings, Scheduler and
  Terminal — which mixed two lifetimes in one 360px column. The strip now holds only the
  three that describe the session you are looking at; everything app-wide moved out:
  Settings, Tools, Permissions, MCP & skills and Scheduled runs are sections of one dialog behind
  the gear in the topbar (`Ctrl+,`), and the terminal became a drawer across the bottom of
  the chat column (``Ctrl+` ``), where a shell actually has the width. The three remaining
  tabs wrap instead of being squeezed into a single row, and `Esc` closes whichever of
  dialog or drawer is on top. The smoke run now gates the tab strip itself, so a surface creeping
  back into it fails the check.
  Each surface is captured into `docs/images/` by `npm run docs:screenshots`, which now
  also records the card and line counts it saw while each was open.
- **The chat composer gives its space back to the conversation.** *Attach* and *Send* are now
  icon buttons floating inside the input box — a paperclip on the left, an arrow (plus a stop
  square while a turn runs) on the right — instead of a labelled button row under it, and the
  hint line only takes room when it has something to say. Both keep an `aria-label` and a
  tooltip, so the icons stay labelable for assistive tech and on hover.
- **The application icon is the new beeCode mark.** `resources/icon.png` is a 512×512 PNG
  rendered from the final 2048px artwork (not the hand-made 256px export), so the window,
  the tray and the NSIS installer all take their icon from that one file.
  `scripts/make-icon.mjs`, which draws a placeholder, now refuses to overwrite an existing
  icon unless it is run with `--force`.
- **The version comes from `package.json`.** `service.health` and the MCP client handshake
  each carried a hardcoded `0.1.0`, so the packaged app would have gone on announcing 0.1.0
  after the bump. Both now resolve the nearest `package.json` through `src/service/version.ts`
  (it walks up from the bundle, so `dist/`, `dist-test/` and `app.asar` all land on the same
  file) and health reports the version the service was started with.

## [0.1.0] - 2026-11-19

### Added
- **Plugins.** A third extension point beside MCP servers and skills: an in-process
  CommonJS module that contributes tools, loaded from `~/.beecode/plugins/<id>/` with no
  build step. Every capability is declared in the manifest — `files:read`, `files:write`,
  `pdf:view`, `pdf:render` — and re-checked on each call, file access runs through the same
  policy engine as the built-in file tools, and host calls are audited as action `plugin`.
  `pdf_generate` runs that policy before it writes (`pdf/render` needs `files:write` on top
  of `pdf:render`), and an entry point outside the plugin's own directory is refused.
  Bad manifests, a throwing `activate` or a failing handler degrade to an error on the
  plugin or a failed tool result, never a crashed service. Managed from the new
  **Plugins** card in the **MCP & skills** panel (or `plugin.list` / `plugin.setEnabled` /
  `plugin.reload`). Three starters ship with it:
  - **PDF viewer** (`pdf_open`) — shows a PDF in an internal viewer window, reused per
    file, optionally at a page.
  - **PDF generator** (`pdf_generate`) — Markdown or HTML to PDF through Chromium
    `printToPDF`, with paper size, landscape, background printing and margins.
  - **Excel export** (`excel_export`) — rows (arrays or objects) or a CSV/TSV string to a
    real `.xlsx`: OOXML written by hand, frozen bold header, column widths, zero
    dependencies; a `.csv` target falls back to delimited text.
- **Internal browser.** The agent can browse the web in a window it drives itself, with a
  visible AI cursor it moves to each target before acting. Each tab is a sandboxed
  `WebContentsView` in a dedicated in-memory session — permission requests, downloads,
  popups and non-web schemes are refused at the host — while policy and audit stay in the
  service and input is dispatched over CDP rather than scripted into the page
  (`src/main/browser/*`, `src/service/browser/controller.ts`,
  `src/service/tools/browser.ts`, `src/renderer/browserDock.ts`). Ten `browser_*` tools:
  open, snapshot, click, type, key, scroll, wait, tabs, screenshot, close. The dock
  reserves the rectangle and reports it on layout changes, so the attached view follows
  the window, and its title bar carries minimize / maximize / close — collapsing reports
  a zero rectangle, which is how the view knows to detach.
- **MCP servers.** `mcpServers` in `config.json` connects external Model Context Protocol
  servers over stdio or streamable HTTP (`initialize` → `tools/list` → `tools/call`) and
  projects their tools into the catalogue as `mcp__<server>__<tool>`
  (`src/service/mcp/client.ts`, `src/service/mcp/manager.ts`). A tool is mutating — and so
  gated by the approval card — unless the server marks it `readOnlyHint`. A server that
  fails to start is reported as `error` and skipped; `mcp.reload` reconnects and rebuilds
  the registries. MCP tools stay out of the internal-subagent allowlist.
- **Skills.** `SKILL.md` playbooks in `~/.beecode/skills` or `<cwd>/.beecode/skills`
  (plus `skills.dirs`) are discovered by `SkillStore`, listed in the system prompt by name
  and description, and loaded on demand through the read-only `skill` tool
  (`src/service/skills/store.ts`, `src/service/tools/skills.ts`). Front matter is a small
  `key: value` subset; the name is slugified and doubles as the tool argument.
- **New RPC methods** `mcp.list`, `mcp.reload`, `skill.list`, `skill.reload` and
  `skill.read`, plus `mcpServers`/`skills` normalisation in `src/shared/defaults.ts`.
  The five are on the renderer allow-list (`RENDERER_METHODS`), and an **MCP & skills**
  sidebar panel lists every server with its state and contributed tools and every
  discovered skill with its source, with a **Reconnect** button behind `mcp.reload` +
  `skill.reload` (`renderIntegrations` in `src/renderer/panels.ts`). `npm run smoke`
  asserts that panel renders in a real Electron window.
- **Editing MCP servers from that panel.** Each server card is a live editor — name,
  transport, command or URL, arguments, `KEY=VALUE` env, plus *Save*, *Enable*/*Disable* and
  *Remove* — and *Add disabled* creates an entry that is not spawned until it is enabled
  (`renderIntegrations` in `src/renderer/panels.ts`). Changes go through `config.set`, which
  now reconnects and rebuilds the tool registries itself when the server map changed, so an
  edit takes effect in the same call and the panel reads the result back with `mcp.list`
  instead of reconnecting twice. Entries pass the same normalizer as startup, a server that
  fails to start is reported as `error` rather than failing the save, and the e2e service
  test adds, connects and removes a server over the RPC surface.
  See [docs/mcp-and-skills.md](docs/mcp-and-skills.md).
- **A working directory per session, picked from the header.** Sessions no longer share one
  fixed root. `session.setCwd` (`RpcRequests` in `src/shared/protocol.ts`, implemented on
  `SessionManager` and dispatched by the service) moves the session's `cwd` *and* its policy
  workspace root, rejects a path that is not an existing directory with an ordinary JSON-RPC
  error, and emits a session snapshot so the header and the session list agree at once. The cwd in
  the header is now a clickable folder chip (`#session-cwd`): it opens the native directory picker
  — `pickDirectory` gained `title`/`defaultPath` and the dialog runs with `createDirectory`, so a
  folder can be made without leaving the picker — and the directory a session was pointed at
  becomes the default for the next new session.
- **Markdown rendering proper.** `renderMarkdown` in `src/renderer/dom.ts` is a block parser now
  instead of a line-by-line subset: ATX headings, arbitrarily nested ordered and unordered lists,
  GFM tables with per-column alignment, blockquotes, horizontal rules, fenced code carrying a
  `data-lang` label, and inline code, links (`https` and `mailto` only), bold, italic and
  strikethrough. All input is escaped before any formatting is applied and code spans are parked
  behind placeholders, so a message cannot inject markup and a span is never formatted twice.
  Fence handling is chunk-safe, so a code block that is still streaming does not corrupt the text
  around it.
- **Charts from a fenced block.** A `` ```chart `` fence carrying a JSON spec — `bar`, `line`
  or `pie`, an optional `title` and `unit`, and `labels` with either a `values` shorthand or named
  `series` — renders to inline SVG through the new `src/renderer/chart.ts`: axes, grid, ticks, a
  legend and a `<title>` tooltip on every datum. The builder returns a string and touches no DOM,
  so it is unit-testable, and a malformed spec degrades to a readable error card instead of a
  blank message.
- The system prompt (`src/service/llm/prompts.ts`) documents both capabilities, so the model
  knows which Markdown constructs and which chart spec it may emit.

### Fixed
- **The desktop-observation layer can prove what it did, so "ok" means the window changed.**
  Every window now has one identity — `handle`, `processId`, `title`, `exe`, `className` plus
  `isForeground`, `isVisible`, `isMinimized`, `isCloaked`, `isOffscreen` and `virtualDesktop` —
  and every result carries it, so the handle `desktop_launch`/`desktop_focus` return is the
  handle `desktop_ui_tree`, `desktop_screenshot`, `desktop_type`, `desktop_hotkey`,
  `desktop_invoke` and `desktop_list_windows` address. An app-name target binds to the handle it
  resolved to and keeps addressing that handle; it is no longer re-resolved by title on every
  call, and a dead binding fails loudly instead of being replaced by a different window.
- **`desktop_launch` reports the window, not the spawner.** It re-enumerates for a bounded time
  and says whether a window was created or the document went to a running instance (Win11
  Notepad's single-instance tab handoff). Packaged apps, whose window belongs to a process the
  launcher activated (`calc.exe` → `CalculatorApp.exe`), are matched by a new window whose owning
  process started with the launch — accepted only when exactly one process qualifies, otherwise
  the launch fails and names the candidates rather than guessing.
- **`desktop_screenshot` captures the window itself.** `PrintWindow(PW_RENDERFULLCONTENT)`
  replaces the screen-region `BitBlt` that returned whatever happened to be on top at the
  window's coordinates (during the reported failure: the beeCode chat window, at the target's
  width and height). A cloaked, minimised, hidden, zero-area or off-desktop window is an error
  naming the cause, and the `handle` argument is now required — the whole-screen path is gone,
  so a capture can no longer be silently substituted.
- **Text is read back, so a mutation is verifiable.** The driver reads a document's text with
  `TextPattern.DocumentRange.GetText` (`ValuePattern` when that is what the element answers) and
  normalises CR/CRLF to LF; `desktop_type` and `desktop_hotkey` return `lengthBefore`,
  `lengthAfter`, `delta` and the element's text, so a caller can diff what it typed against what
  the window holds. Typing also stopped corrupting its own input: send-keys text is escaped
  before newline mapping (a `\n` no longer types the literal `{ENTER}`), it is sent in chunks
  with a settle, and a short delivery is an error instead of an `ok`.
- **`desktop_ui_tree` is deterministic.** Subtrees are force-expanded, a UIA timeout is reported
  as an error instead of a silently root-only tree, implausible bounds (negative sentinels read
  before layout) are rejected, `isOffscreen` is included, and the walk is re-read once after
  activation settles. Two calls on an idle window return the same node set, and Notepad yields
  its editor and status bar.
- **Mutations prove their target before sending anything.** `desktop_type`, `desktop_hotkey` and
  `desktop_invoke` check that the handle is still a live window matching the request and, for
  keyboard input, that it is foreground — before any keystroke. A closed handle fails with zero
  keystrokes delivered and no fallback to whatever currently has focus.
- `desktop_list_windows` builds its filtered and unfiltered results from a single enumeration, so
  the filtered set is always a subset of the unfiltered one at the same instant.
- **`ask_user` actually asks.** The question a tool returns lived in its result metadata, and
  the metadata was dropped at the protocol boundary: the turn ended correctly and the composer
  re-enabled, but nothing was ever shown — a silent dead end. `tool.result` now carries an
  optional `meta` that `AgentLoop` forwards, and the renderer shows the question as a card
  above the composer whose options are buttons (one click sends the reply) while a typed
  answer still works and a hint line says the turn is blocked on the user.
  `src/service/askUser.test.ts` asserts the question and its options reach the event stream.
- `todo_write` no longer stores an unrecognised status verbatim: an invalid value falls back to
  `pending` instead of entering the session state as-is and rendering as an unknown class.
- `fs_read`'s `maxBytes` schema default is now the value the handler enforces (262144), so the
  model is told the real truncation limit.

### Changed
- **Electron 42.11.16, and Node >= 22.12 with it.** Dependabot bumped Electron from
  40.10.2 to 42.11.16; its install chain (`@electron/get` 5, `@electron-internal/extract-zip`,
  `undici`) requires Node >= 22.12, so `engines` now declares `>=22.12` and a `.nvmrc` pins
  22.12.0. A clean `npm install` on Node 20 fails.
- **Policy scoping follows the session, not the process.** `PolicyEngine.evaluateFile` takes
  `extraRoots` per call rather than consulting a single global root, and the file and shell tools
  pass the session's own `workspaceRoots`. A session pointed outside the configured workspace
  stays confined to that folder, and the broader grant never leaks into another session.
- `scripts/smoke.mjs` now sends a sample assistant message through the real sandboxed renderer and
  asserts that headings, list items, table rows and the chart element all came out, so the
  Markdown and chart path is covered by the Electron smoke and not just by unit tests.
- `docs/service-protocol.md` documents the `session.setCwd` request, its response and its error
  cases; `docs/architecture.md` describes the Markdown/chart pipeline and the DOM-free chart
  builder.
- **Caller-visible changes in the desktop tools.** `desktop_screenshot` now returns an error
  instead of a screen grab when the window cannot be captured; `desktop_launch` returns
  `spawnerProcessId` (labelled as the launcher) separately from `window`, plus
  `windowCreated`/`tabAdded`; `desktop_type` and `desktop_hotkey` return a read-back;
  `desktop_ui_tree` reports `nodeCount`, `truncated` and whether the walk expanded anything.

### Verified
- `tsc --noEmit` clean; the new `markdown.test.ts` and `chart.test.ts` suites pass; the policy
  suite covers the extra-root grant and an out-of-root escape; the service end-to-end suite
  accepts a valid `setCwd` and rejects a missing folder; build plus Electron smoke are green.

Run live as well: `npm run verify:driver` against Calculator (enumeration, packaged-app
launch, identity round-trip, 90-node UIA tree, invoke, click, window capture) and the gated
Notepad regression (`BEECODE_LIVE_DESKTOP=1`) — launch, type the three-line haiku, read it back,
assert it matches, and capture that window — both pass. 87 desktop/skill/MCP/service tests pass
with no failures.

### Documentation
- **The Windows driver has its own page.** `docs/windows-driver.md` documents the process
  model (one short-lived `powershell.exe` per action, no resident helper), why scripts are
  delivered as a temp `.ps1` with `-File` instead of `-EncodedCommand`, the three injection
  surfaces and how each is closed, how packaged (UWP) apps keep their own identity, the
  ordered guard in front of `desktop_click`, and the limits the driver does not overcome
  (UIPI, DPI virtualisation, no automated coverage of the real driver). `architecture.md`
  linked the driver page and had its `-EncodedCommand` claim corrected, and
  `desktop-permissions.md` + `README.md` now point at it.

- **README diagrams and screenshots.** The architecture, permission and internal-browser flows
  are mermaid diagrams instead of ASCII art, and `docs/images/` holds two screenshots taken from
  a real run (`npm run docs:screenshots` → `scripts/capture.mjs` → the capture mode in
  `src/main/docsCapture.ts`). The capture refuses to write a blank image: it records pixel
  statistics per file, proves the AI cursor changes the page pixels, and checks that the browser
  surface really landed inside the dock rectangle (`regionMatch`), all in
  `docs/images/capture-report.json`.
