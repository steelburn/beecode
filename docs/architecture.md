# beeCode architecture

## Process model

Three processes, one direction of trust:

```
renderer (sandboxed)  →  main (Node, full API)  →  service (child process, no window)
```

### 1. Renderer — the UI

* Loaded from the custom `app://beecode/` scheme so it has a real origin and the strict
  CSP in `index.html` (`default-src 'self'`, no `connect-src`) actually applies.
* `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`. No filesystem, no
  network, no IPC primitives.
* Plain TypeScript + CSS. DOM built with `h()`; model output is escaped before it becomes
  markup (`renderMarkdown` in `src/renderer/dom.ts`: headings, nested lists, GFM tables,
  blockquotes, labelled code fences, safe links).
* The transcript is **tail-following, not always-scrolling**: `followingTail` tracks whether
  the reader is at the bottom (24 px slack), a rebuild restores the previous `scrollTop`, and
  output that lands while they are up in the history raises a floating **New messages** pill
  instead of yanking the viewport. Sending a prompt re-arms following.
* Transcript entries are **pinned to their natural height** (`.transcript > * { flex: 0 0 auto }`).
  The column is a flex container, and a clipping entry such as `.tool-card` has an automatic
  minimum size of 0, so without the pin a conversation taller than the viewport squeezed its
  cards down to a couple of pixels instead of scrolling. `scripts/smoke.mjs` appends 12 real
  cards to an overflowing transcript and fails when any of them loses height
  (`colStress.cardsSqueezed === 0`).
* A tool result that wrote media shows it **in its own card** instead of only naming the file:
  `src/renderer/toolMedia.ts` turns a `media_image` / `media_video` / `media_speak` result into
  a figure or player, and `src/renderer/toolCard.ts` builds the card around it, opened when it
  carries a preview. The card builder is DOM driven only through a fake `document`, so
  `toolCard.test.ts` and `toolMedia.test.ts` run the real path from plain node.
* Charts are dependency-free: a ```chart fence carrying a small JSON spec (bar/line/pie,
  labels, one or more series) is drawn as inline SVG by `src/renderer/chart.ts`. The spec
  parser and the SVG builder are DOM-free, so `chart.test.ts` runs them in plain node.
* Diagrams and pictures follow the same rule. A `mermaid` fence (flowchart or sequence
  diagram) is laid out and drawn as inline, token-themed SVG by `src/renderer/diagram.ts`; an
  `svg` or `png`/`jpg`/`gif`/`webp` fence becomes an `<img>` with a `data:` URL
  (`src/renderer/media.ts`) — an inert document, so an untrusted drawing is never markup in
  the page. Both modules are DOM-free and unit tested from node; an unparseable block is a
  card that names the supported syntax instead of a wall of source.
* Its entire capability surface is `window.beeCode` (`src/shared/bridge.ts`): a typed RPC
  proxy, four config/policy helpers, a directory picker, an `https`-only link opener and
  event subscriptions, and two panel APIs (the browser view and the workspace terminal).

### 2. Main — the host

* `src/main/main.ts` owns the window, the tray (close-to-tray; the agent keeps running),
  the `Ctrl+Alt+B` global toggle and the `--smoke` self-check.
* `src/main/ipc.ts` is an explicit channel allow-list. Every renderer RPC is checked
  against `RENDERER_METHODS` before it can reach the service.
* `src/main/serviceSupervisor.ts` spawns `dist/service.js` with
  `ELECTRON_RUN_AS_NODE=1`, speaks newline-delimited JSON-RPC over its stdio, forwards
  every service event to the window and restarts the child with exponential backoff (max
  5 attempts) if it dies. A crash in the agent cannot freeze the UI.
* `src/main/walletKey.ts` unwraps the Safe Wallet key through `safeStorage` (DPAPI /
  Keychain / libsecret) and hands it to the service as `BEECODE_WALLET_KEY`, so the sealed
  file is useless to anything that reads the disk without the logged-in user.

### 3. Service — the agent runtime

`src/service/service.ts` wires the long-lived objects and exposes them as methods:

```
config ⇄ disk (~/.beecode/config.json)      policy ⇄ disk (~/.beecode/policy.json)
AuditLog (append-only JSONL)                 MemoryStore (per-workspace notes)
DesktopController → PolicyEngine → driver    SubagentRunner → internal / CLI agents
SessionManager → AgentLoop → LLM client
SafeWallet ⇄ disk (~/.beecode/wallet.json)  RemoteAuth → headers / Graph token
```

Alongside those, `service.ts` owns the subsystems that outlive a single turn. Each one
answers its own RPC namespace and has its own page:

| Subsystem | Lives in | Namespace | Page |
| --- | --- | --- | --- |
| Notestore (knowledge shelves) | `src/service/notestore/` | `notestore.*`, `knowledge.*` | [notestore.md](./notestore.md) |
| Slates (generated mini-apps) | `src/service/slates.ts` | `slate.*` | [slates.md](./slates.md) |
| Housekeeping (transcript upkeep) | `src/service/housekeeping/` | `housekeeping.*` | [housekeeping.md](./housekeeping.md) |
| Scheduler (saved prompts) | `src/service/scheduler/` | `scheduler.*` | [parallel-work.md](./parallel-work.md) |
| Media (image, speech, transcription) | `src/service/media/` | `media.*` | [media.md](./media.md), [media-playback.md](./media-playback.md) |
| Gallery (published skills and slates) | `src/service/gallery.ts` | `gallery.*` | [mcp-and-skills.md](./mcp-and-skills.md) |
| MCP servers and skills | `src/service/mcp/`, `src/service/skills/` | `mcp.*`, `skill.*` | [mcp-and-skills.md](./mcp-and-skills.md) |
| Plugins | `src/service/plugins/` | `plugin.*` | [plugins.md](./plugins.md) |
| Browser dock | `src/service/browser/` + `src/main/browser/` | `browser.*` | [browser.md](./browser.md) |

`wallet.ts`, `secrets.ts` and `providerLogin.ts` hold credentials; nothing else in the
service writes them. `fsWatch.ts` and `configWatch.ts` are the two watchers that turn a disk
change into a `fs.changed` / `workspace.state` event.

Two transports consume the same `handle(method, params)`:

* **stdio** (`transports/stdio.ts`) — used by Electron; events are `method: "event"`
  notifications on stdout. Logs never go to stdout on this transport.
* **HTTP + SSE** (`transports/http.ts`) — `POST /rpc`, `GET /events`, `GET /health`;
  bound to `127.0.0.1`, bearer token, cross-origin requests refused.

## Startup budget

A launch is held to a budget: the window has to be usable about two seconds after it
paints, and everything the user cannot see yet is deferred behind the first usable frame.
What may be awaited before the ready gate, what is deferred and how the UI learns it
landed, and how to measure a launch: [./startup-performance.md](./startup-performance.md).

## The agentic loop

`AgentLoop.run(session, text)`:

1. Build the system prompt (mode rules, the `agent.verbosity` answer style, permissible
   apps, workspace, subagent list, workspace memory) and stream a completion through
   `streamChat`.
2. Normalise provider chunks → text deltas (streamed to the UI), reasoning, tool calls.
3. No tool calls → finish the turn.
4. For each tool call: **permission gate** → execute → append result.
5. Repeat until no tool calls or `agent.maxSteps` (default 24).

### A provider that goes quiet

`streamChat` puts a silence budget on every attempt — `FIRST_TOKEN_MS` (60 s) until the
first chunk and `IDLE_MS` (30 s) between any two chunks after it, both in
`src/service/llm/client.ts` next to `STREAM_ATTEMPTS` and overridable per request
(`LlmRequest.firstTokenMs` / `idleMs`) so tests can drive a stalled provider in
milliseconds. The wait is abandoned by beeCode itself, not left to the transport, and the
attempt's `AbortController` is aborted so the socket really closes.

- silence **before** the first token throws `StreamSilenceError` and is retried like any
  other dropped stream (up to `STREAM_ATTEMPTS`, 500 ms × attempt backoff);
- silence **after** a chunk is thrown straight to the loop — a retry would duplicate text
  or tool calls — with the partial answer kept and a message saying how long it stalled;
- a caller cancel ends the wait at once and still arrives as an `AbortError`, so "the user
  pressed Cancel" and "the provider stopped answering" are never confused.

The gate, in `executeTool`, is the security-critical part:

| Check | Result |
| --- | --- |
| unknown tool | `{ error, available }` — the model gets the catalogue back |
| `mode === 'plan'` and tool mutating | refused before any approval prompt |
| `preview()` says approval needed, not auto-approved, and `mode === 'autonomous'` | refused to the model — no card, audited as `autonomous-refusal` |
| `preview()` says approval needed and not auto-approved | `approval.request` → wait for the user |
| user denies | `{ error, denied: true }` |
| otherwise | execute; thrown errors become `{ error }` |

Auto-approval comes from two places only: "allow for session" (per tool, per session), or
`agent.autoApproveTools` in config. The policy is a third, narrower one expressed by the
tool's own `preview()`: the desktop `autoApprove` flag on an app rule, the `shell.autoRun`
tier, and `media.autoRunLocal` for a media capability on its local preset. A mode is not one of
them: the gate decides the same in every mode, and `autonomous` differs only in that nobody
can answer a card, so a call that would raise one is refused instead of running.

A tool may return `meta.images` (screenshots) — the loop turns those into an image message
so vision models can read the screen, and `meta.awaitingUser` to end the turn (`ask_user`).

Every model request names the caller. `clientIdentifier()` (`src/service/llm/identity.ts`) is
`beecode/<version>`, sent as the `User-Agent` from the `post()` choke point, the model-listing
probe and the media client — and as Copilot's `Editor-Version`, which wants the same shape.
Without it a provider sees only the Node runtime the fetch ran on and cannot tell beeCode, or
which build of it, apart in its logs and rate-limit reports. Anthropic's own headers survive the
merge.

### Transcripts strict endpoints accept

Strict OpenAI-compatible gateways (DeepSeek behind litellm, Azure OpenAI) validate the whole
history and reject the *entire* request for one defect in it. These rules are enforced here:

| Rule | What breaks | Repair |
| --- | --- | --- |
| every assistant `tool_calls` message is followed by exactly one `tool` message per call id | an image pushed before its own tool result splits the group ("An assistant message with 'tool_calls' must be followed by tool messages") | images are collected per turn and appended **after** every reply; `repairToolHistory` fixes a history already in that shape |
| a turn cannot end with an unresolved tool call | cancelling or a throwing tool left a call unanswered | an error result is appended for every call, on abort too |
| a history that ends on a tool result must replay `reasoning_content` | DeepSeek's thinking mode 400s ("The reasoning_content in the thinking mode must be passed back"); an absent or `null` field is rejected, an **empty string** is accepted | `streamChat` retries with `reasoning: ''` on tool-call messages that carry none |

These last two are repairs, not assumptions — a gateway that needs neither never sees them.
A text-only model rejecting a screenshot is repaired the same way: the image is dropped and
the model is told, so a session started on a non-vision model does not die at the first
`desktop_screenshot`. Each repair is applied at most once per request, and the repairs
compose (image rejection followed by a reasoning rejection retries twice).

## Desktop control

```
tool  →  DesktopController  →  PolicyEngine  →  AuditLog
                    ↓
                 DesktopDriver  (helper | cua | mock)
```

* `DesktopController` resolves the target window (`{ app }` → running window by exe,
  preferring the foreground one; or an exact `handle`), asks the policy about *this action
  on this process image*, audits the outcome and only then calls the driver.
* `HelperDriver` (Windows) sends JSON lines to a resident Rust helper: User32 for windows,
  UI Automation for controls, `SendInput` for input and `PrintWindow` for screenshots. The driver
  has its own page: [windows-driver.md](windows-driver.md).
* `MockDriver` implements the same interface in memory with a seeded window, so the whole
  pipeline — policy, controller, tools, tests — runs on any machine and in CI.

## Subagents

`SubagentRunner` tracks runs, caps concurrency (`subagents.maxConcurrent`), streams output
and audits each spawn.

* `internal` → `SessionManager.runNested` creates a child session (`depth + 1`, read-only
  tool subset from `SUBAGENT_TOOL_ALLOWLIST`) and returns its final assistant message.
  The child session stays visible in the UI. The parent can widen that subset for the run:
  `subagent_delegate`'s `capabilities` array — validated against `SUBAGENT_CAPABILITIES`,
  never trusted as a free-form tool list — adds the whole group each capability carries
  (`browser` → the `browser_*` tools) and nothing else. `buildToolRegistry` resolves the
  catalogue from the grant, the service caches one nested registry per capability set,
  and `SubagentRunInfo.capabilities` records what was granted.
* CLI agents → `CliAgentAdapter` spawns `command + configured args + prompt` in the
  workspace, caps output, honours abort, 15-minute default timeout.

Depth > 2 is refused, and a subagent's toolset contains no delegating tools.

## Forking a session

`session.fork` branches a conversation instead of continuing it. `SessionManager.fork` copies
the parent's transcript, LLM messages, usage, goal and to-do list into a new session, which is
an ordinary one afterwards — listed, persisted, runnable. Approvals do not come across: a fork
is a new grant, so the tools it may use are asked for again.

The link is `forkOf` on `SessionSummary`, left deliberately separate from `parentSessionId`:
that one is the *subagent* link, whose child sessions are in-memory only and never persisted.
A fork is persisted, so its `forkOf` is what the rail threads it by — `threadSessions` in
`src/renderer/sessionGroups.ts` walks parents first and indents one level per generation, and
a fork whose parent was deleted starts a thread of its own. Titles are derived, not inherited:
`<parent> (fork)`, then `<parent> (fork 2)` when that one is taken, and a fork of a fork
replaces the marker rather than stacking it.

In the renderer the fork button on a rail row — a branch glyph built by `svgIcon` in
`src/renderer/dom.ts` — invokes `session.fork` (allow-listed in `src/shared/bridge.ts`) and
opens the returned snapshot, so you land in the branch instead of the session you clicked from.

A rail row also carries the glyphs that say what is in it without opening it: the
running spinner, the unread dot and a **slate badge** — the slate glyph with the count
`session.list` reported — so "which chat made that page" is answered while scanning the
rail. `markSessionSlates()` in `src/renderer/main.ts` repaints the one row when a slate
is created or deleted, so the marker stays in step with the gallery without a refetch.

Beside it sits the **browser badge** — the same pill, one glyph over: a window with the count
of dock tabs that session opened. The tabs live in the main process, so `session.list` cannot
answer for them the way it answers for slates; `BrowserTabInfo.sessionId` (filled by
`BrowserHost.tabInfo()` from the tab `createTab()` recorded) is what the renderer reads
instead, through `sessionTabCounts()` in `src/renderer/sessionMarks.ts`, and it counts the
sets parked in other workspaces too — a tab belongs to its session whether or not its
workspace is on screen. A page the user opened by hand carries no session id and marks no row.
`markSessionBrowsers()` compares the counts before repainting the rail, so the per-navigation
state pushes cost nothing unless a session actually gained or lost a tab.

## Files preview and the workspace terminal

Two renderer surfaces reach outside the sandbox in a narrow, explicit way.

**The Files panel** (`src/renderer/explorer.ts`) reads the workspace through the service
(`fs.list`, `fs.readFile`) one folder and one file at a time. Markdown and HTML open
rendered; the preview header carries a Rendered / Source toggle for the files that can do
both. The HTML path is sanitised in the renderer (`src/renderer/preview.ts`) rather than
trusted: scripting elements, inline handlers, `javascript:` / `vbscript:` / non-image
`data:` URLs, CSS `expression()` and `url()` and the document wrapper are stripped, while
styles, tables, images and links survive. `preview.test.ts` covers the classification and
the sanitiser.

**File viewers** (`src/renderer/fileView.ts`) decide how one file is shown, so the preview
peek and the document tab can never drift apart. Markdown and HTML open rendered and keep
the Rendered / Source toggle; a `.csv` / `.tsv` is parsed into a table with a sticky header
and right-aligned numbers (`src/renderer/csv.ts`); a `.log` is shown line by line with a
level accent, a level filter carrying per-level counts and a search that highlights its
matches (`src/renderer/logView.ts`); a picture is loaded as an `<img>` and a `.pdf` is
handed to Chromium's own viewer in an `<iframe>`. Word, Excel and PowerPoint files are ZIP
archives of XML: the service converts them to markup (`src/service/preview/office.ts`, over
the same `readZip` a skill archive uses) and the renderer sanitises the result before it
reaches the DOM, so layout, fonts and embedded objects are dropped while headings, tables,
sheets and slides survive.

Pictures and PDFs need the file itself rather than its text, so the renderer points at
`app://beecode/file?path=…` — a route the main process serves (`serveWorkspaceFile`, on by
`plugins: true` for the PDF viewer). It is confined to the workspace root and to the
extensions a viewer asks for, so the renderer still has no general file read.

**The terminal** (`src/main/terminal.ts` + `src/renderer/terminal.ts`) is a command runner
that lives in the main process and is exposed as IPC channels (`beecode:terminal-*`), not as
a renderer RPC method — the agent cannot reach it and nothing is added to
`RENDERER_METHODS`. Each command is a one-shot shell invocation (`cmd.exe /d /s /c` on
Windows, `/bin/sh -c` elsewhere) with a working directory pinned inside the workspace root;
`cd` is interpreted by the runner and cannot climb above that root. Confinement is about
where a command *starts*: the child still runs with the user's own rights, like any
terminal. Output is pushed back over `beecode:terminal-update` and capped at 4000 lines /
400 KB; Stop kills the process tree and Clear empties the scrollback. When the configured
workspace root changes, the runner re-confines (`setRoot`) and drops the old scrollback.

### Knowledge folders

`config.workspace.knowledge` lists extra roots — shared shelves the workspace may read.
The Files panel shows them under **Knowledge (read-only)** with add / detach, a radio that
picks the copy target and a "new subfolder" field; the preview header carries a `K+` action
that copies the open workspace file onto the selected shelf.

The read-only promise is enforced in one place: `PolicyEngine.evaluateFile` tests the
knowledge roots **before** the workspace grant, so a read is allowed and every write is
denied with an explicit reason — including when the shelf is a subfolder of the workspace,
where the narrower grant has to win. The two user-driven writes (`knowledge.mkdir`,
`knowledge.copy`) run as service RPCs rather than agent tools, so no tool call can reach
them. The `app://beecode/file` viewer accepts the same roots as the workspace, so pictures
and PDFs preview out of a shelf as well.

A shelf may also be the **local mirror of a remote source**. `knowledge.addSource` takes a
`url`, a `webdav` collection or a `git` clone URL, mirrors it into
`<beeCodeHome>/knowledge-cache/<sha1(kind|url|ref)>` and then stores it as an ordinary
knowledge entry carrying `source`, `syncedAt` and `fileCount`. Keeping the remote work inside
`src/service/knowledgeMirror.ts` is deliberate: the mirror is a filesystem folder before the
policy engine, the explorer, the file tools or the prompt block ever see it, so nothing else
had to learn about the network. Two consequences are enforced there rather than in the UI —
content is staged and swapped in only when complete (a failed refresh keeps the last good
snapshot, `syncError` says why) and `knowledge.mkdir` / `knowledge.copy` refuse a path inside
a mirror, since the next sync replaces the whole folder. WebDAV passwords live in
`knowledge-secrets.json` keyed by the mirror path, never in `config.json`.

Newer sources point at a **Safe Wallet** entry (`source.auth`) instead: `remoteAuth.ts`
turns it into headers, query parameters and a Graph token, so a mirror never holds a secret
itself and a token obtained at run time is cached on the entry with its expiry. The extra
`sharepoint` kind walks a Microsoft 365 library through Graph `/drives`, with sharing links
resolved via `/shares/u!<base64url>`, and honours the same 64 MB / 4000-file mirror caps.

### Main-area tabs

The main area is one column with two occupants that exclude each other, plus a header.

```
tab strip   Chat · <doc> · <doc> · Browser          [☀ Light]
────────────────────────────────────────────────────────────
view-chat     transcript
view-doc      document pane   (name · path · size · Rendered/Source · ×)
view-browser  (document pane hidden; the dock grows to fill the column)
────────────────────────────────────────────────────────────
browser dock  chrome + WebContentsView bounds
composer      always visible
```

* `docTabs.ts` is a pure model — open / close / activate / view / theme — with no DOM, so
  the transition rules are unit-tested directly. Opening a file that is already open
  activates its tab instead of duplicating it and keeps the remembered Rendered/Source view.
* `mainArea.ts` owns the strip and the document pane. Rendered **Markdown** goes through
  the transcript renderer; rendered **HTML** goes through the same sanitiser as the Files
  peek and is mounted in a **shadow root**, which is what keeps a report's `body {}` rule
  from restyling the app.
* The **Light/Dark** toggle sets custom properties on the document pane. Custom properties
  inherit through a shadow boundary, so the preview inside the shadow root follows without
  any script injected into the file, and the app chrome (which does not read those
  properties) stays dark. The choice lives in `localStorage`.
* The **Browser** tab is not a second view: it asks the existing dock for
  `setMode('maximized')` and restores the previous mode when the tab is left. Because the
  `WebContentsView` is placed inside the dock's reported rectangle, the page cannot cover
  the composer — and hiding the dock hides the page. Hiding it does not stop the agent:
  `BrowserHost.withSurface()` (`src/main/browser/surface.ts`) moves the view onto an
  invisible holder window for one surface-bound action and returns it, because a view that
  is attached to nothing has no compositor surface at all and CDP input would hang. The
  action only runs once the parked view has really produced a frame
  (`BrowserHost.waitForFrame()`), so a capture cannot race the reparent. A capture viz still
  refuses for want of a frame (`UnknownVizError`) is repeated after the next frame
  (`BrowserHost.capturePage()`).
* A popup over a native page cannot win on `z-index`: a `WebContentsView` paints above the
  whole document. `searchSelect.ts` therefore takes a `variant: 'palette'` — a centred panel over
  a scrim, which covers the middle of the stage so the page behind it detaches for as long as the
  palette is open (the model picker). A picker that has to stay a dropdown is clamped instead:
  `stageBand()` (`nativeStage.ts`) returns the part of the window the page leaves free, and the
  panel opens into it.

## MCP servers and skills

Tools come from three places: the built-in catalogue (`desktop_*`, `fs_*`, `shell_*`,
`todo_*`, `memory_*`, `agent_delegate`), external **MCP servers**, and the `skill` tool
that loads markdown playbooks from disk.

`McpManager` connects every enabled server during `init()` — before the registries are
built, because a registry cannot grow tools afterwards — and projects each published tool
into the catalogue as `mcp__<server>__<tool>`. An MCP tool is mutating unless the server
sets `annotations.readOnlyHint: true`, so it lands behind the same approval gate as the
built-in mutating tools. MCP names are deliberately absent from
`SUBAGENT_TOOL_ALLOWLIST`: a nested internal session never reaches a third-party server.
`mcp.reload` reconnects and rebuilds both registries.

`SkillStore` scans `~/.beecode/skills`, `<cwd>/.beecode/skills` and any configured
`skills.dirs` once per working directory, and renders only names and descriptions into the
system prompt. The body arrives through the read-only `skill` tool when the model asks for
it, which keeps every installed playbook out of the context window until it is needed.

Details and configuration: [mcp-and-skills.md](./mcp-and-skills.md).

## Configuration, first-run setup and developer mode

`~/.beecode/config.json` is the one place user preferences live. Two surfaces write it: the
**First Run Wizard** (`src/renderer/onboardingWizard.ts`) and the **Settings** dialog
(`src/renderer/panels.ts`). Both edit a draft and both go through `normalizeConfig` on the
way in, so a config written by an older version cannot leave a field missing or out of range.
A third, read-only path exists for the `desktop` block: `src/service/configWatch.ts` watches
the file and the service rebuilds its desktop controller when `desktop` differs from the one
in force, so a `desktop.driver` set by hand (or by another tool) applies without a restart.
Nothing else in the document is taken from the file — the next save writes this copy back.

* **Reply verbosity** — `agent.verbosity` on a five-point scale (1 terse … 5 verbose, default
  3). `src/shared/verbosity.ts` owns the scale, its labels and its prompt wording, so the
  wizard slider, the Settings → Agents slider and the system prompt cannot drift apart. The
  choice reaches the model as a single `ANSWER STYLE:` line in `buildSystemPrompt` — without
  that line the slider would be a setting that changes nothing.
* **Blanket permission grants** — the wizard's *permissions* page offers the same two switches
  Settings → Permissions paints: `filesystem.autoRunWorkspace` (every write the file policy
  already allows runs without an approval card) and `shell.autoRunInterpreter` (the interpreter
  rule is dropped for every form at once). Both ship off. The page reads them live off the
  policy through `deps.autoRun()` and commits them through `deps.saveAutoRun()`, which the app
  answers with the same `savePolicy` call the panel uses — so a grant made during setup is
  recorded in the audit trail and the undo row exactly as if it had been flipped in Settings.
  Both surfaces paint the wording from `src/shared/permissionGrants.ts`, so a switch cannot be
  renamed in one place and left stale in the other; `src/renderer/onboardingPermissions.test.ts`
  pins each surface to those constants and to its own policy field. The wizard's last page
  repeats both answers back.
* **Developer mode** — `features.developerMode` (default off). The main window keeps
  `devTools` enabled and `beecode:devtools-open` (`src/main/ipc.ts`) toggles detached
  DevTools on the focused window, because a sandboxed renderer with no way to open the
  Console leaves nothing to debug with. The **General** section's developer card reveals the
  **Open DevTools (Console)** button, and the switch also arms `Ctrl+Shift+I`; with it off
  the shortcut does nothing, so the tools stay shut for a user who never asked for them.

Media generation (speech to text, text to speech, images and video) is registered the same
way: each `media_*` tool exists only while its capability's own switch is on and its preset
resolves — there is no master switch above them. Details: [media.md](./media.md).

## Storage

| Path | Contents |
| --- | --- |
| `~/.beecode/config.json` | models, modes, desktop/subagent settings (no keys) — written by `config.set` |
| `~/.beecode/policy.json` | the permission policy |
| `~/.beecode/audit.jsonl` | append-only, hash-chained audit trail (rotates at 2 MB to `audit-YYYYMMDD.jsonl`, keeps 14) |
| `~/.beecode/memory/<sha1(cwd)>.json` | workspace notes written by the agent |
| `~/.beecode/logs/service.log` | service log (JSONL) |

Set `BEECODE_HOME` to relocate all of it (the tests do this).

`config.set` is the only write path for model or workspace changes, and it runs
`normalizeConfig` first: the sandboxed renderer's payload is untrusted, and an empty model
list, a duplicate preset id or a dangling `defaultModelId` would otherwise leave the agent
loop with no usable model. The normalised config becomes the live one immediately — model
selection for the next session, `agent.workingDir` (falling back to `workspace.root`) as the
filesystem policy root — so no service restart is needed.

## Inside the user's workspace

The session works in the user's own folder, so the app claims exactly one directory there
for its own state — and the agent's throwaway output goes there rather than beside the
user's source:

| Path | Contents |
| --- | --- |
| `<cwd>/.beecode/tmp/` | **scratch** — every script the agent wrote to get something done, plus logs, screenshots, downloads, extracted archives; safe to delete at any time |
| `<cwd>/.beecode/slates/` | page drafts, per session ([slates.md](slates.md)) |
| `<cwd>/.beecode/apps/` | promoted slates — the workspace's apps |
| `<cwd>/.beecode/exports/` | app exports |
| `<cwd>/.beecode/skills/` | workspace skills ([mcp-and-skills.md](mcp-and-skills.md)) |
| `<cwd>/.beecode/memory/notes/` | in-repo notes, when `memory.inRepo` is set ([notestore.md](notestore.md)) |
| `<cwd>/.beecode/.gitignore` | `*` — so none of the above reaches the user's next commit |

`ensureScratchDir` (`src/service/scratch.ts`) creates the scratch folder and that ignore
rule for the working directory a turn is about to run in, and the system prompt's `SCRATCH
FILES` block names the folder so the model writes there instead of the workspace root. A
`.gitignore` the user wrote is never replaced — their rules win, even when that leaves the
folder visible to git. Nothing in `.beecode/` is a deliverable: a file the user asked for is
written where they asked for it.

## Failure behaviour

* Service crash → supervisor restarts it; the UI shows `restarting` and reconnects.
* Tool failure → in-band `{ error }`; the model decides what to do next.
* Policy denial → structured error with the reason; the model is instructed not to work
  around it and to use `ask_user` instead.
* LLM transport error → 3 attempts with backoff on 429/5xx; then a transcript error entry
  and `status: error` (never a silent hang).
* Window close → window hides to tray; the service keeps running.
