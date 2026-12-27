# Service protocol

The background agent service speaks **JSON-RPC 2.0**. Two transports carry the same
methods and payloads.

* **stdio** — newline-delimited JSON on stdin/stdout, one message per line. Used by the
  Electron main process. Service events arrive as notifications:
  `{"jsonrpc":"2.0","method":"event","params":{ "type": "...", "payload": {...} }}`.
  Logs go to stderr and `~/.beecode/logs/service.log`, never to stdout.
* **HTTP + SSE** — `POST /rpc` (one request per body), `GET /events` (SSE stream),
  `GET /health` (unauthenticated liveness). Bound to `127.0.0.1`; every `/rpc` and
  `/events` call needs `Authorization: Bearer <token>`; requests carrying an `Origin`
  header are refused (no browser cross-origin use).

## Starting it headless

```bash
npm run build
npm run service:http -- --port=4870 --workspace=C:\work\demo
# stdout: {"type":"beecode-service-ready","port":4870,"token":"…"}
```

`BEECODE_SERVICE_TOKEN` pins the token; otherwise one is generated per process.
`BEECODE_HOME` relocates config/policy/audit (`~/.beecode` by default).

## Calling it

```bash
curl -s -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"session.create","params":{"title":"demo","mode":"act"}}' \
  http://127.0.0.1:4870/rpc
# → {"jsonrpc":"2.0","id":1,"result":{"id":"s_m3x…","mode":"act", …}}

curl -s -N -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4870/events
# → data: {"type":"assistant.delta","payload":{"sessionId":"s_m3x…","entryId":"e…","text":"Sure"}}
```

## Methods

| Method | Params | Result |
| --- | --- | --- |
| `app.hello` | `{ clientVersion }` | `{ protocol, health }` |
| `service.health` | `{}` | `ServiceHealth` |
| `service.shutdown` | `{}` | `{ stopping: true }` |
| `session.list` | `{}` | `SessionSummary[]` |
| `session.create` | `{ title?, cwd?, mode?, model?, parentSessionId? }` | `SessionSnapshot` |
| `session.fork` | `{ sessionId }` | `SessionSnapshot` |
| `session.get` | `{ sessionId }` | `SessionSnapshot` |
| `session.delete` | `{ sessionId }` | `{ deleted: true }` |
| `session.prompt` | `{ sessionId, text, attachments?, delivery? }` | `{ accepted: boolean, steered: boolean }` |
| `session.abort` | `{ sessionId }` | `{ aborted: boolean }` |
| `session.setMode` | `{ sessionId, mode }` | `SessionSummary` |
| `session.setModel` | `{ sessionId, model }` | `SessionSummary` |
| `session.setCwd` | `{ sessionId, cwd }` | `SessionSummary` |
| `approval.respond` | `{ approvalId, decision }` | `{ ok: boolean }` |
| `policy.get` / `policy.set` | `{}` / `{ policy }` | `PolicyDocument` |
| `config.get` / `config.set` | `{}` / `{ config }` | `BeeCodeConfig` |
| `workspace.state` | `{}` | `WorkspaceState` |
| `workspace.set` | `{ path }` | `WorkspaceState` |
| `workspace.forget` | `{ path }` | `WorkspaceState` |
| `knowledge.add` | `{ path, label? }` | `WorkspaceState` |
| `knowledge.addSource` | `{ kind, url, label?, ref?, username?, password?, auth? }` | `WorkspaceState` — mirrors a `url` / `webdav` / `git` / `sharepoint` location, then attaches the mirror |
| `knowledge.sync` | `{ path? }` | `WorkspaceState` — re-mirrors one source, or all of them |
| `knowledge.remove` | `{ path }` | `WorkspaceState` |
| `knowledge.rename` | `{ path, label }` | `WorkspaceState` |
| `knowledge.mkdir` | `{ path, name }` | `{ path }` |
| `knowledge.copy` | `{ from, to, overwrite? }` | `{ path }` |
| `wallet.list` | `{}` | `{ entries: WalletEntryView[] }` — ids, labels, kinds and the *names* of secret fields; secrets never leave the service |
| `wallet.save` | `{ entry: WalletEntryInput }` | `{ entry: WalletEntryView }` — an empty secret keeps the stored one |
| `wallet.remove` | `{ id }` | `{ removed: boolean }` |
| `wallet.test` | `{ id }` | `WalletTestResult` — resolves the entry the way a mirror would and says what answered |
| `sharepoint.signInStart` | `{ tenantId?, clientId? }` | `MicrosoftSignInPrompt` — start the assisted Microsoft 365 sign-in as the given app registration (falls back to the service default); the OAuth device code stays in the service |
| `sharepoint.signInPoll` | `{ flowId }` | `SharePointSignInPoll` — `pending` / `slow_down` while the user signs in, `done` with the wallet entry it filed |
| `login.list` | `{}` | `LoginProviderInfo[]` — every sign-in this build ships, with `signedIn`, `account` and the preset defaults it implies |
| `login.start` | `{ provider }` | `LoginPrompt` — a `flowId` and the page to open; a device sign-in also carries `userCode`, a PKCE one `needsCode` |
| `login.poll` | `{ flowId }` | `LoginPollResult` — `pending` while the browser step is open, `done` once a credential is stored |
| `login.complete` | `{ flowId, code }` | `LoginPollResult` — finishes a PKCE sign-in with the code, or the whole callback URL, the user pasted |
| `login.cancel` | `{ flowId }` | `{ cancelled: boolean }` |
| `login.signOut` | `{ provider }` | `{ signedIn: boolean }` |
| `audit.list` | `{ limit? }` | `AuditEntry[]` |
| `agents.list` | `{}` | `AgentInfo[]` |
| `subagent.list` | `{}` | `SubagentRunInfo[]` |
| `subagent.cancel` | `{ runId }` | `{ cancelled: boolean }` |
| `tools.list` | `{}` | `ToolInfo[]` — every registered tool with `enabled: false` for a name in `config.tools.disabled` |
| `mcp.list` | `{}` | `{ servers: McpServerStatus[] }` |
| `mcp.reload` | `{}` | `{ servers: McpServerStatus[] }` |
| `skill.list` / `skill.reload` | `{ cwd? }` | `{ skills: SkillInfo[] }` |
| `skill.read` | `{ name, cwd? }` | `{ skill: SkillInfo, content }` |
| `skill.remove` | `{ name, cwd? }` | `{ removed: string, skills: SkillInfo[] }` — deletes the skill folder and rescans |
| `skill.author` | `SkillAuthorInput & { cwd? }` | `SkillAuthorResult` — writes a new skill folder from the author form |
| `skill.install` | `{ source, cwd?, overwrite? }` | `SkillInstallResult` — installs a skill the user picked (folder or zip) |
| `skill.promote` | `{ name, cwd?, overwrite? }` | `SkillPromoteResult` — copies a workspace skill into the user's own skills folder |
| `session.touch` | `{ sessionId }` | `{ openedAt: string }` — bumps the "last opened" stamp without touching the transcript |
| `goal.set` | `{ sessionId, text }` | `SessionSnapshot` — the one-line goal shown at the top of the session |
| `goal.clear` | `{ sessionId }` | `SessionSnapshot` |
| `todo.list` | `{ sessionId }` | `{ todos: TodoItem[] }` — the agent's own to-do list |
| `workspace.browseRoots` | `{}` | `{ roots: string[] }` — the roots the folder picker offers |
| `fs.list` | `{ path?, sessionId? }` | `FsListing` — one directory, resolved against the session's cwd |
| `models.catalog` | `{}` | `ModelCatalog` — models per provider, including the ones a signed-in account adds |
| `portal.status` | `{}` | `LlmPortalStatus` — the LLM access portal described in the README |
| `portal.sync` | `{ email?, origin?, password? }` | `LlmPortalStatus` |
| `agents.detect` | `{ probe? }` | `{ agents: AgentInfo[] }` — installed CLI agents; `probe` runs each one to see if it answers |
| `agents.save` | `{ agents: CliAgentEntry[] }` | `{ agents: AgentInfo[] }` — persists the CLI agent list |
| `mcp.add` | `{ name, server: McpServerConfig }` | `McpAddResult` |
| `mcp.verify` | `{ name }` | `McpVerifyResult` — connects once and reports what the server offers |
| `mcp.remove` | `{ name }` | `McpRemoveResult` |
| `mcp.fromSnippet` | `{ snippet, name? }` | `McpSnippetResult` — turns a pasted `mcpServers` JSON block into one or more server entries |
| `plugin.list`, `plugin.reload` | `{}` | `{ plugins: PluginInfo[] }` — reload rescans the folders on disk |
| `plugin.setEnabled` | `{ id, enabled }` | `{ plugins: PluginInfo[] }` |
| `plugin.install` | `{ paths: string[] }` | `PluginInstallResult` |
| `gallery.list` | `{ query?, kind?, source?, refresh?, category?, offset?, limit? }` | `GalleryListResult` — one page of the skills/slates gallery |
| `gallery.detail` | `{ id }` | `GalleryDetail` |
| `gallery.install` | `{ id, cwd?, confirm? }` | `GalleryInstallResult` |
| `scheduler.list` | `{}` | `{ schedules: Schedule[] }` |
| `scheduler.save` | `ScheduleInput` | `{ schedule: Schedule; schedules: Schedule[] }` |
| `scheduler.remove` | `{ id }` | `{ schedules: Schedule[] }` |
| `scheduler.run` | `{ id }` | `{ sessionId: string }` — fires the schedule now and returns the session it opened |
| `housekeeping.get` | `{}` | `HousekeepingState` |
| `housekeeping.run` | `{ local?: boolean }` | `HousekeepingState` — rescans the transcripts for findings |
| `housekeeping.apply` | `{ id }` | `{ applied: boolean; report: HousekeepingReport; reason?: string }` |
| `housekeeping.dismiss` | `{ id }` | `{ dismissed: boolean; report: HousekeepingReport }` |
| `housekeeping.undismiss` | `{ id }` | `HousekeepingState` |
| `housekeeping.archive` | `{ ids?: string[] }` | `HousekeepingArchiveResult & { report: HousekeepingReport }` |
| `housekeeping.restore` | `{ sessionId }` | `{ restored: boolean }` |
| `memory.list` | `{ cwd? }` | `MemoryListing` |
| `memory.reveal` | `{ cwd? }` | `{ folder: string }` — opens the memory folder in the OS file manager |
| `memory.acceptProposal` | `{ id, cwd? }` | `{ key, scope, path }` — writes a proposed memory entry into the store |
| `memory.discardProposal` | `{ id, cwd? }` | `{ removed: boolean }` |
| `slate.submit` | `{ sessionId, id, version, submissionId, payload, cwd? }` | `{ ok: true; submission: SlateSubmission; total: number }` or `{ ok: false; errors: SlateSubmitError[] }` |
| `slate.submissions` | `{ id, sessionId?, cwd? }` | `{ submissions: SlateSubmission[] }` |
| `slate.diff` | `{ id, version, other?, cwd?, sessionId? }` | `{ diff: string }` |
| `slate.live` | `{ id, enabled, origins?, cwd?, sessionId? }` | `{ slate: SlateSummary }` — toggles live reload for a slate |
| `slate.read` | `{ id, version?, cwd?, sessionId? }` | `Slate` |
| `slate.remove` | `{ id, version?, cwd?, sessionId? }` | `{ slates: SlateSummary[]; removedSlate?: boolean; removedVersion?: number }` |
| `slate.promote` | `{ id, version?, cwd?, sessionId? }` | `{ slate: SlateSummary; appPath: string; version: number }` — turns a slate into a packaged app |
| `slate.package` | `{ id, version?, cwd?, sessionId? }` | `{ slate: SlateSummary; appPath: string }` |
| `media.voice` | `{}` | `MediaVoiceState` |
| `media.voiceGallery` | `{}` | `MediaVoiceGallery` |
| `media.voicePreview` | `{ voice }` | `MediaVoicePreviewResult` |
| `media.transcribe` | `{ dataBase64, mime, filename?, language? }` | `MediaTranscribeResult` |
| `media.speak` | `{ text, format?, voice? }` | `MediaSpeakResult` |
| `media.library` | `{}` | `MediaLibraryState` |
| `media.remove` | `{ path }` | `{ removed: boolean; reason?: string }` |
| `media.toolchain` | `{}` | `{ components: MediaToolchainState[] }` |
| `media.toolchain.install` | `{ id, voice? }` | `MediaToolchainInstallResult` |
| `media.toolchain.remove` | `{ id }` | `{ removed: boolean }` |
| `desktop.cua` | `{}` | `CuaDriverStatus` — the external `cua-driver` behind the `cua` desktop driver |
| `desktop.cua.run` | `{ operation: CuaDriverOperation }` | `CuaDriverOperationResult` |

MCP servers and skills attach to that catalogue rather than replacing anything:
`tools.list` includes the `mcp__<server>__<tool>` entries once a server is connected, and
the `skill` tool is always registered. See [mcp-and-skills.md](./mcp-and-skills.md).

A tool is not offered to the model unless the user left it on. `config.tools.disabled` names
the switched-off ones — the same list **Settings → Tools** writes:

```json
{ "tools": { "disabled": ["shell_run", "desktop_click"] } }
```

A switched-off tool stays in `tools.list` (the panel has to be able to show it as off), but it
is filtered out of the schemas sent to the LLM, and an `execute` for it never reaches the
handler — the result is `{ "error": "tool \"shell_run\" is switched off …", "disabled": true }`.
Internal subagents inherit the switches, and their catalogue is the read-only allowlist widened
by whatever their parent granted (`SUBAGENT_CAPABILITIES` — `browser` today), so a child never
sees a tool the parent could not hand over. `subagent.list` entries carry the grant, and the
unknown-tool error lists only the enabled names. This is the availability axis, not the approval
axis: `agent.autoApproveTools` and the policy decide whether a call needs a click, never whether
the tool exists. A name that matches no registered tool is kept rather than dropped — it may be a
plugin or MCP tool that is merely not installed right now.

`decision` is `allow`, `allow-session` (auto-approve this tool for the rest of the
session) or `deny`. Errors use standard JSON-RPC codes: `-32700` parse, `-32600` invalid
request, `-32601` unknown method, `-32603` internal, `-32001` unauthorized.

The working directory is **per session**. `session.create` accepts a `cwd`, and
`session.setCwd` moves an existing session to another folder (the folder must exist —
anything else is a JSON-RPC error, so a typo cannot silently strand a session). From the next
tool call on, that session's file and shell tools resolve relative paths against the new
directory, and the directory counts as an allowed root for those calls only: the policy's
`filesystem.workspaceOnly` / `allowedRoots` rules still apply, so a session pointed at a
folder outside the configured workspace still cannot write anywhere else. The UI exposes it as
the folder button in the session bar.

`session.prompt` is asynchronous: it returns `accepted: true` and the turn's progress
arrives on the event stream. `delivery` decides what a prompt sent while a turn is already
running does: `steer` (and `auto`, the default) folds it into that turn at the next step boundary
and answers `steered: true`; `queue` waits and starts a turn of its own. A steer that arrives
after the turn's last step is re-queued instead of dropped, and the folded message shows up in
the transcript as a `user` entry tagged `steering: true`.

### Provider sign-in — a subscription instead of an API key

A model preset can name a provider sign-in instead of carrying a key. The name goes in the
preset (`"login": "anthropic"`); the credential never does — it stays inside the service.

Two shapes are in use. GitHub Copilot is an RFC 8628 device flow: `login.start` returns a
code, the user types it on github.com/login/device, and `login.poll` collects the GitHub
token — which the service exchanges for the short-lived Copilot session token the API
actually takes, minting a new one whenever it comes due. Claude and OpenRouter are PKCE:
`login.start` returns an authorize URL whose `code_challenge` matches the verifier that is
later sent to the token endpoint. Their redirect URI is `http://127.0.0.1:<port>/callback`
and the service listens on that port while the flow is open, so the browser's callback ends
the flow by itself: the listener matches the callback to its flow by the `state` it echoes
(OpenRouter echoes none, so the single stateless flow waiting takes it), runs the same key
exchange `login.complete` runs, and answers with a small "signed in" page. A callback whose
`state` matches no flow — or whose flow has expired — gets a 400 page and never reaches the
token endpoint; a provider `error=` in the query ends the flow with that reason. `login.poll`
reports `done` or `failed` for a short while after the flow settles, so a poll already in
flight does not read "no longer active". `LoginPrompt.auto` marks a flow whose port the
service holds, and the paste box stays for a browser on another machine: a port that cannot
be bound degrades to exactly the old behaviour (`needsCode`, no `auto`).

Credentials live in `~/.beecode/llm-logins.json` (0600, one entry per sign-in; for Copilot
the GitHub token is kept as the refresh token). No token crosses to the renderer and none
lands in `config.json`, so signing out or switching accounts never edits a preset. Each
flow uses the client id its provider publishes for its own CLI and behaves the way that
client behaves: what a subscription allows is between the user and the provider.

A sign-in is a credential like any other where the rest of the service is concerned:
`resolveApiKey` returns its token, so a signed-in preset can list models without a key.
`models.list` refreshes the login first — Copilot's session token is minted from the GitHub
one and both expire — and then probes with the header that provider wants, so Settings → Models
and the setup wizard can show the ids the endpoint reports next to the text input that accepts
an id it does not.

### Forking a session

`session.fork` **branches** a conversation instead of continuing it. The result is an
ordinary top-level session — listed by `session.list`, persisted, runnable — that starts from
a deep copy of the parent's transcript, `messages`, `usage`, goal and to-do list; folder,
workspace, mode and model come across too. **Approvals do not**: a fork is a fresh grant, so
every prompt the parent answered is asked again.

```json
{"jsonrpc":"2.0","id":3,"method":"session.fork","params":{"sessionId":"s_m3x…"}}
```

The fork reports `forkOf` (the parent's id) on its `SessionSummary` and `SessionSnapshot`;
the parent itself is untouched — same transcript, same `entryId`s, same `updatedAt`. Titles
are derived rather than copied: `<parent> (fork)`, then `<parent> (fork 2)` when another
branch of that parent already holds `(fork)`, then `(fork 3)`, and so on. Forking a fork
replaces the marker instead of stacking it — generation is carried by `forkOf`, never by a
second ` (fork)` in the title.

`forkOf` is deliberately **separate from `parentSessionId`**: the latter is the subagent link,
whose child sessions live in memory only, while a fork is an ordinary persisted session.
Deleting a parent does not delete its forks — they become thread roots.

### Slate counts on the session list

Each `session.list` row carries `slates`: the number of slates that session can open —
its own drafts plus the workspace's promoted apps — so the session rail can mark a row
without asking per row. It is a folder count (`SlateStore.count()` in
`src/service/slates.ts`), not a metadata parse, so a rail of forty sessions stays a
handful of directory reads; a session whose folders cannot be read answers `0` rather
than failing the whole list. The field is a marker only — the slates themselves still
arrive with `slate.list` once the session is selected.

### Knowledge folders

A workspace may reference one or more **knowledge folders** — shared shelves the agent may
read but never write. They are attached with `knowledge.add` (and from the Files panel) and
show up in `WorkspaceState.knowledge`; nothing else about the workspace changes, so a folder
outside the workspace root becomes browsable and readable without widening the workspace
grant.

The policy engine tests the knowledge roots first: an `fs.read`-class action inside one is
allowed without approval, and every write is **denied** with a reason — even when the folder
sits inside the workspace, the narrower grant wins. The only writes are the two the user
drives:

- `knowledge.mkdir` — `{ path, name }` creates one subfolder (a single path segment, no
  separators) inside a knowledge folder and returns its path.
- `knowledge.copy` — `{ from, to, overwrite? }` copies a workspace file into a knowledge
  folder, creating missing parents. A source that is already inside a knowledge folder is
  refused, and so is clobbering an existing file unless `overwrite: true`. The copy is
  audited as a `file-write`.

Neither is reachable as an agent tool: they are service RPCs, so the agent cannot route a
write around the denial. The agent is told the roots exist in its system prompt
(`KNOWLEDGE FOLDERS (read-only)`), so a denial is not mistaken for a permission bug and
retried from another angle.

### Remote knowledge sources

A knowledge entry may also be the **local mirror of a remote location**. `knowledge.addSource`
takes a `kind` of `url`, `webdav`, `git` or `sharepoint` plus its `url`, downloads it once,
and then attaches the result exactly like a local folder — so policy roots, the explorer, the
search index all keep working on plain files.

- Mirrors live under `<beeCodeHome>/knowledge-cache/<sha1(kind|url|ref)>`, never in the user's
  own directory layout. The key is derived from the source, so renaming a source in the UI does
  not re-download it.
- The entry records `source`, `syncedAt`, `fileCount` and, after a failure, `syncError`. A
  failed sync is **not** an error result: it is recorded on the entry and the previous snapshot
  stays readable, because a snapshot that silently disappears is worse than a stale one.
- Content is built in a staging folder and swapped in only when complete, so an offline server
  or a bad ref can never truncate the copy the agent is reading.
- A `webdav` password never reaches `config.json`: it is stored in `knowledge-secrets.json`
  keyed by the mirror path, and only the presence of `source.username` is echoed back.
- `knowledge.mkdir` and `knowledge.copy` refuse a path inside a mirror — it is replaced on the
  next sync, so anything written there would vanish without a trace.
- `knowledge.remove` deletes the mirror (a copy beeCode made), and only when the path sits under
  the knowledge cache root.
- Caps: 64 MB and 4000 files per mirror, a 30 s request timeout, WebDAV walks one level per
  `PROPFIND` request and refuses hrefs that resolve outside the collection root.

`git` needs the `git` executable on `PATH`; the clone is shallow and `.git` is dropped
afterwards. A **private** repository signs in with the Safe Wallet entry named by
`source.auth`:

- A `basic` entry becomes a `GIT_ASKPASS` helper, so git runs the HTTP negotiation itself and
  the pair never reaches the command line. The helper is a script in a temp folder that prints
  environment variables — no secret is written to disk — and the folder is removed when the
  clone ends.
- An `apikey`, `jwt` or `twoStep` entry becomes `http.extraHeader`: the entry's headers sent
  verbatim, which is the only option for a key in a custom header.
- Both travel as `GIT_CONFIG_*` environment variables rather than `-c` arguments, so the
  credential is not visible in the process list. The system credential helper is cleared for
  the clone (`credential.helper=`): Git Credential Manager is on by default on Windows,
  answers before any higher-precedence helper, and would hand git a stale credential for the
  same host.
- Only `https://` remotes can be signed this way. An `ssh://` or `git@host:` remote with a
  wallet entry is **refused with an explanation** instead of cloning anonymously, and so is an
  entry that produced nothing a clone can send (an API key that lives in the query string).
- A wallet entry may instead be an **`ssh` key pair**. That is the only credential an `ssh://`
  or `git@host:` remote can use: the private key is written to a temp file (mode 600, created with
  that mode, deleted when the clone returns) and `GIT_SSH_COMMAND` pins `-i` to it with
  `IdentitiesOnly=yes` and `PreferredAuthentications=publickey`, so ssh-agent keys cannot answer
  in its place. Without a stored passphrase `BatchMode=yes` makes any prompt fail at once; with one,
  `SSH_ASKPASS` answers the passphrase prompt and refuses a host key it has never seen, so a clone
  never trusts a new host on its own.
- Credentials are scrubbed from the failure message, so `Authentication failed` no longer
  echoes the token into the UI.
- Without `source.auth`, `GIT_TERMINAL_PROMPT=0` keeps a private repository from blocking on a
  credential prompt, and ambient credentials (ssh-agent, a configured helper) apply as before.

`url` sources mirror a single page or file — HTML is stored as Markdown with a `Source:` line
naming the origin.

Every one of these calls returns the new `WorkspaceState`, and the service also pushes it as
a `workspace.state` event, so a panel — or a second window — repaints without asking.

### The Safe Wallet (`wallet.*`)

Remote credentials live in one encrypted file, `~/.beecode/wallet.json`. Each entry is
AES-256-GCM sealed with a key the host unwraps through Electron's `safeStorage` and passes to
the service as `BEECODE_WALLET_KEY`; without a key the service refuses to write the file
rather than park secrets in the clear.

- `wallet.list` returns `WalletEntryView[]` — id, label, kind, the non-secret `settings`, and
  the *names* of the fields holding a secret. A secret is never sent to the renderer.
- `wallet.save` takes a `WalletEntryInput`. A secret field left empty keeps the value already
  stored, so re-labelling cannot wipe a password; changing any secret drops the cached session.
- `wallet.remove` deletes the entry; a source still naming it falls back to anonymous.
- `wallet.test` resolves the entry the way a mirror would and reports what answered.
- `sharepoint.signInStart` + `sharepoint.signInPoll` are the assisted Microsoft 365 sign-in:
    the OAuth device code flow, run so that a SharePoint library needs no hand-filled wallet entry
    and the user never meets a tenant id, a client id or a scope. `clientId` is the one technical
    value the caller may pass: the Application (client) ID from the SharePoint form, because
    Microsoft refuses Graph scopes for the built-in public client (`AADSTS65002`). It must be a
    36-character id — anything else is rejected before a request is sent — and it is written into
    the wallet entry the sign-in files, so the next source can prefill it. `start` returns the short code
    to show and the page to type it on; polling resolves to `pending` (keep going) or `slow_down`
    (back off — Microsoft asked for it), and `done` creates the `sharepoint` entry in `graph` mode
    the mirror already reads, returning it with its id. The access and refresh tokens are written
    to the secrets file and are never returned to the caller. A flow is polled, not awaited: the
    user is in another window while it completes, and an unused code expires (15 minutes by
    default), after which `poll` answers `error` and the sign-in has to be started again.
    An `error` result carries an optional `adminConsentUrl` when the tenant demands an
    administrator's consent — the page an admin opens once to approve beeCode for the whole
    organisation. Its `error` text names the AADSTS case in words a non-technical user can act
    on: administrator consent, a conditional access block on device code sign-in, or an
    application that is not permitted to request the permissions at all (nothing a user can
    fix). Trace and correlation ids are stripped; unknown codes keep Microsoft's wording with
    the AADSTS number.

`src/service/remoteAuth.ts` resolves an entry into HTTP headers, query parameters and — for
Graph — a bearer token. Kinds: `basic`, `apikey` (header or `query:<name>`), `jwt` (refresh
token renewal, JWT `exp` respected), `twoStep` (a sign-in POST whose token or cookie is
reused) and `sharepoint` (client credentials, delegated token, sharing link or a pasted
`FedAuth`/`rtFa` cookie pair). A token obtained at run time is cached on the entry with its
expiry, so the next sync does not sign in again.

### Authenticated remote sources

A source that needs credentials names a wallet entry in `auth` (`KnowledgeRemoteSource.auth`,
set through `knowledge.addSource`); the mirror is handed the resolved headers and never the
secret. The legacy `username` / `password` pair still works for `webdav` and is still parked
in `knowledge-secrets.json`.

`sharepoint` sources walk a Microsoft 365 document library through Graph `/drives`, so the
`url` may be either a library URL or a sharing link — the latter is resolved through
`/shares/u!<base64url(token)>/driveItem`. Files are fetched by content, and the walk stops at
the same 64 MB / 4000-file caps as the other kinds.

## Events (`GET /events`, or `method: "event"` on stdio)

| Event | Payload |
| --- | --- |
| `service.health` | `ServiceHealth` (also the ready signal) |
| `workspace.state` | `WorkspaceState` — the root, recents or knowledge folders changed |
| `session.snapshot` | `SessionSnapshot` |
| `session.entry` | `{ sessionId, entry: TranscriptEntry }` |
| `session.status` | `{ sessionId, status }` |
| `assistant.delta` | `{ sessionId, entryId, text }` |
| `tool.call` | `{ sessionId, call: { id, name, args } }` |
| `tool.result` | `{ sessionId, callId, name, result, failed }` |
| `approval.request` | `ApprovalRequest` |
| `approval.resolved` | `{ sessionId, approvalId, decision }` |
| `subagent.update` | `SubagentRunInfo` |
| `desktop.activity` | `AuditEntry` |
| `desktop.cua.progress` | `CuaDriverProgress` — an install or probe of the external `cua-driver` |
| `fs.changed` | `FsChange` — a file under a known root changed on disk |
| `session.goal` | `{ sessionId, goal }` |
| `session.todos` | `{ sessionId, todos }` |
| `slate.update` | `{ sessionId, slate, removed?, entryId? }` |
| `slate.delta` | `{ id, version, sessionId? }` — a slate version changed while live reload is on |
| `scheduler.changed` | `{ schedules }` |
| `housekeeping.changed` | `HousekeepingState` |
| `mcp.changed` | `{ servers }` |
| `agents.changed` | `{ agents: AgentInfo[] }` |
| `gallery.progress` | `GalleryProgress` |
| `media.toolchain.progress` | `MediaToolchainProgress` — a first-run toolchain install ([media-playback.md](./media-playback.md)) |
| `log` | `{ level, message, at }` |
| `error` | `{ sessionId?, message }` |

## Driving a permissioned action from a script

```bash
# 1. ask the agent to do something that needs approval
curl -s … -d '{"jsonrpc":"2.0","id":2,"method":"session.prompt",
  "params":{"sessionId":"s_m3x…","text":"Type hello into Notepad"}}'

# 2. the event stream emits approval.request — answer it
curl -s … -d '{"jsonrpc":"2.0","id":3,"method":"approval.respond",
  "params":{"approvalId":"a_p81…","decision":"allow"}}'
```

A request that never gets an answer keeps the session in `awaiting-approval`; aborting the
session resolves it as a denial.

## Notes

* The service holds sessions in memory (bounded to 50, idle ones evicted first). Durable
  state is the audit log, the policy/config files and workspace memory notes.
* Model keys are read from the environment of the **service** process (`ANTHROPIC_API_KEY`,
  `OPENAI_API_KEY` or the preset's `apiKeyEnv`).
* `PROTOCOL_VERSION` in `src/shared/protocol.ts` is bumped on breaking changes.
