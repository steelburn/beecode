# beeCode

[![CI](https://github.com/steelburn/beecode/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/steelburn/beecode/actions/workflows/ci.yml)
[![MIT license](https://img.shields.io/github/license/steelburn/beecode)](LICENSE)
[![Latest version](https://img.shields.io/github/package-json/v/steelburn/beecode)](CHANGELOG.md)
![Electron](https://img.shields.io/badge/Electron-45.8.2-47848f)
![Node](https://img.shields.io/badge/Node-%E2%89%A5%2024.24-5fa04e)
![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-8a8a8a)

An agentic desktop application. beeCode watches and drives real applications on your
desktop — but only the ones you permit — and delegates work to subagents when a task is
better split up.

It is built on the architecture of [ado-code](https://github.com/steelburn/ado-code) (the Azure DevOps assistant for
VS Code): the same tool-calling loop, the same `{ "error": ... }` tool-result convention,
the same "ask / plan / act / autonomous" modes and the same adapter approach to external
agents. What is new is the host: instead of a VS Code extension it is an Electron desktop
app wrapped around a **background agent service** and a **permissioned desktop-control
layer**.

```mermaid
flowchart LR
  subgraph renderer["Electron renderer — sandboxed"]
    chat["chat · approvals · panels"]
    dock["browser dock<br/>(chrome only)"]
  end
  preload["preload<br/>typed RPC proxy"]
  main["main process<br/>window · tray · WebContentsView · desktop driver"]
  service["background service<br/>SessionManager → AgentLoop → tools"]
  llm["LLM API"]
  driver["Windows driver<br/>UI Automation + CDP"]

  chat --> preload
  dock --> preload
  preload <-->|"contextBridge IPC"| main
  main <-->|"JSON-RPC over stdio"| service
  service --> llm
  service -.->|"browser/exec — reverse RPC"| main
  main --> driver
```

![beeCode driving the internal browser, the AI cursor resting on the primary action](docs/images/app-window.png)

The arrow is not one-way. The internal browser’s page lives in the main process, so
when the agent drives it the service sends `browser/exec` *back* over the same stdio
pipe and main answers. Policy and audit stay in the service; the sandboxed
`WebContentsView` and the AI cursor stay on the host side.

## Contents

**Run it:** [Quick start](#quick-start) · [Headless use](#headless-use) ·
[Scripts](#scripts) · [Project layout](#project-layout) ·
[Status and limits](#status-and-limits)

**Use it:** [Help](#help) · [Settings](#settings) · [What it can do](#what-it-can-do) ·
[The permission model](#the-permission-model-deny-by-default) ·
[The internal browser](#the-internal-browser) · [The Files panel](#the-files-panel) ·
[The side columns](#the-side-columns) ·
[The workspace terminal](#the-workspace-terminal) ·
[Bundled Python and executable lookup](#bundled-python-and-executable-lookup) ·
[Modes](#modes) · [Sessions and forks](#sessions-and-forks) · [Subagents](#subagents)

**Go deeper:** [Documentation](#documentation) — every subsystem has its own page under
[`docs/`](docs/README.md).

**Contribute:** [Contributing](#contributing) · [License](#license)

## Quick start

Requires Node.js >= 24.24.0 (pinned in `.nvmrc`): that is the Node Electron 45 embeds, which is
what the app's main process and bundled service actually run on, so the dev toolchain is
pinned to the same version instead of trailing it.

```bash
npm install          # Electron is the only binary dependency
npm run build
npm start            # builds, then opens the app
```

beeCode ships **no model presets**: the first run opens a setup wizard that either signs
you in to the LLM portal or asks for a provider and its key. Nothing is configured for you,
and nothing can answer until that step is done.

The last three pages of that wizard look like this — what it may do, how the app should
look, and what it recorded:

![The permissions page: four modes with Ask first preselected](docs/images/setup-permissions.png)

![The appearance page: the colour schemes as a grid, each applied the moment it is pressed](docs/images/setup-appearance.png)

![The ready page: the workspace, model, starting mode, reply verbosity and colour scheme setup recorded](docs/images/setup-ready.png)

Prefer to configure it yourself? A key in the environment works too — keys are read from the
service's environment and never written to disk:

```bash
set ANTHROPIC_API_KEY=sk-...      # or OPENAI_API_KEY
```

Local models need no key: **Settings → Models → provider `Ollama (this machine)`**, or any
`openai-compatible` endpoint in `~/.beecode/config.json`.

## Help

The whole manual lives in the app: the `?` in the topbar (or `Ctrl+Shift+H`) opens the
**Help** tab, where the topics are searchable and grouped by category. The same catalogue
is served to agents by a **Help MCP server** — register `dist/help-mcp.js` in any MCP
client (or in beeCode's own `mcpServers`) and they can call `help_search` / `help_read`
instead of guessing. See [docs/help.md](docs/help.md).

## Extending it

Three extension points sit beside the built-in tools:

- **Plugins** — bundled starters plus any folder you drop into `~/.beecode/plugins/`: a
  `plugin.json` manifest and a CommonJS module, no build step. A plugin adds tools and
  reaches the outside world only through the permissions its manifest declares. Four ship
  with the app — a PDF viewer (`pdf_open`), a Markdown/HTML → PDF generator
  (`pdf_generate`), an Excel exporter (`excel_export`) and an OCR reader (`ocr_image`, plus
  `ocr_screen` for reading a window without a screenshot file),
  which reads an image with local OCR and falls back to the vision model when the local
  pass comes up short — and every plugin can be
  enabled or disabled in the **Plugins** card of the **MCP & skills** section of Settings.
- **MCP servers** — point `mcpServers` in `~/.beecode/config.json` at any Model Context
  Protocol server (stdio or streamable HTTP); its tools appear as `mcp__<server>__<tool>`
  and go through the approval card unless the server marks them read-only. Servers can also
  be added, edited, enabled and removed in that same section.
- **Skills** — drop a `SKILL.md` playbook into `~/.beecode/skills/<name>/` (or
  `.beecode/skills/` in the workspace). The agent sees its name and description, and loads
  the instructions with the `skill` tool only when the task matches. A skill installed
  while the app is running is picked up on the next turn — the store fingerprints its
  roots and rescans when one changes, so no restart is needed.

See [docs/plugins.md](docs/plugins.md) for the plugin contract, permissions and host
methods, and [docs/mcp-and-skills.md](docs/mcp-and-skills.md) for the MCP and skill config
shape.

## Settings

**Settings** — the gear in the topbar, or `Ctrl+,` — is where the endpoint, the model and
the working directory are chosen, no file editing required. It is one dialog with a section
per subject down its left side, in the order the app is set up: **General** and
**Appearance** for the app itself, **Models**, **Agents**, **Tools** and **Permissions**
for who answers and what it may do, **Desktop** and **Workspace** for what it may touch,
**Voice** and **Media** for how it speaks and plays, **MCP & skills** and
**Scheduled runs** for extending and automating it, and **About** last — plus
**Safe Wallet**, which appears only while Developer mode is on and sits just above About.

Nothing in that list has to be hunted for. The search box above it matches every section at
once — `theme`, `model`, `api key`, `browser`, `font size` — and swaps the section list for the
hits; ↑ and ↓ move through them, Enter opens the hit's section and flashes the row it names,
and Esc empties the box before the dialog closes.

![The search box with "browser" typed in: the four settings that mention it, in place of the section list](docs/images/settings-search.png)

![The settings dialog on its General section: run setup again, the background service, and developer mode](docs/images/settings-dialog.png)

![The Models section: a card per model — its name strip, then provider and Base URL above the model, its sign-in and its API key](docs/images/settings-models.png)

| Control | Effect |
| --- | --- |
| Provider · Base URL · Model · Sign in · API key · API key env var · Context window | one card per model you add; the **Model** row spans the card and pairs the model name with the dropdown of what the endpoint advertises; **Base URL** is what points beeCode at a custom gateway (DeepSeek, OpenRouter, vLLM, Ollama, LM Studio) |
| **API key** (write-only) | paste the key to store it in `~/.beecode/secrets.json`; a blank field keeps the stored key, and the card shows whether one is set |
| `default` radio | the model a new session starts with |
| Add model / Remove | more models; removing the last one is allowed — the app then reads *No model — run setup* and stops before it sends a prompt |
| Agent working directory | where new sessions start; empty follows the workspace folder, and an explicit folder becomes a second permitted root that survives a switch |
| **LLM portal** (origin · e-mail · password) | sign in to an LLM access portal and let it supply the endpoint, the key and the model list — see [The LLM access portal](#the-llm-access-portal) |

Saving goes through `config.set`, so the service — not the renderer — decides what is
acceptable: ids are trimmed and de-duplicated, a trailing slash is stripped from the Base
URL, a dangling `defaultModelId` is repointed at the first model, a blank working
directory falls back to the default, and an empty model list is accepted — that is what a
fresh install ships, so the app asks for setup instead of refusing the config. The
working directory is pushed into the policy engine as the filesystem root and created if it
does not exist. Existing sessions keep the directory they were created with.

### Themes

The theme button in the rail cycles **System**, **Light**, **Dark** and then every palette in
the catalogue. The three modes paint the schemes in `src/renderer/styles/01-tokens.css`; a
palette is a named set of *overrides* on top of one of them — it names the kind it paints
over and only the tokens it changes, so the ones it leaves out keep the shipped value for its
kind. Fifteen ship with the app — **Midnight**, **Ember**, **Sepia** and **Liquid Glass**, plus
eleven from the AetherOS set (**Obsidian Terminal** through **Dawn**) — and a JSON file
dropped into `~/.beecode/themes/` joins them on the next launch, with no rebuild and no
change to a component stylesheet. The window behind the page follows the palette as well,
so a light palette on a dark desktop does not flash. A palette may also name its typography —
a `fonts` block writing `--display`, `--sans` and `--mono` — which is how Synthwave gets Space
Grotesk over DM Sans and Sepia Newsreader over IBM Plex Mono; the fourteen families ship with
the app, so the type is right offline. See [docs/theming.md](docs/theming.md) for the file
format and the token contract.

### Updates

beeCode checks the latest GitHub release at start and every six hours (its `latest.json` file,
or the GitHub API if that cannot be read); a newer
published version shows as a clickable badge at the foot of the rail and as a **Download
x.y.z** button at the bottom of this dialog. Clicking the badge opens the release notes of
the version that is waiting instead of downloading at once, and **See complete changelog**
widens that to the whole log. The version this build is running is always on view: the
window title carries it and a chip sits beside the beeCode name at the head of the rail. On
the first launch after an install or an update the same
dialog appears by itself with the sections newer than the version this install last ran (a
first install gets its own release alone) — once per version, since the acknowledged version
is kept in `ui-state.json` rather than in `config.json`. **Check now** repeats the check on
demand.

Downloading is the app's own job, not the browser's. **Download** streams the asset this
platform installs from — the `.exe` on Windows, the `.AppImage` on Linux — into
`<userData>/updates` in the background: the rest of the app stays usable and the badge and
this row count the percentage up while it runs. On Windows the installer is then started and
the app quits, since an installer cannot replace the copy of itself that is still running. On
Linux the AppImage *is* the app, so the download is staged in the running one's folder,
renamed over it — the one write that cannot leave half a binary behind — and started in its
place; a folder that refuses that write leaves the running AppImage untouched and says where
the download is. An installer that already landed is not fetched twice, a download that stops
short is discarded and offered again, and the check itself stays read-only: no telemetry, and
nothing is installed without that click. What is started is only what the release published:
the sha256 from `latest.json` (or the GitHub API's own `digest`) is checked before the file is
called ready and again before it is run or renamed over the running AppImage, and a release
that published no digest at all cannot be installed by the app — the release page opens
instead. If GitHub cannot be reached the notice says so (and
keeps any update it already found) rather than claiming you are up to date. A platform the
release publishes nothing for — macOS, so far — gets the release page in the browser instead,
since there is no asset to fetch.

### The LLM access portal

Instead of pasting a key, beeCode can read its whole model configuration from an **LLM access
portal** — the self-service front end of a LiteLLM proxy, `https://enter.ne1.dev` by default.
Settings → **LLM portal**: origin, account e-mail, password, **Connect**.

The service signs in (`POST /api/session`, with the password RSA-OAEP/SHA-256 encrypted
whenever the portal publishes a login key), then reads the key (`GET /api/me/key`), the
endpoint and the models the account may use (`GET /api/me/models`). What comes back is
folded into a single preset (`id: portal`, `provider: openai-compatible`) that becomes the
default model on the first sync — a later sync leaves an explicit model pick alone. The
issued key is written to `~/.beecode/secrets.json`, the portal password to the same file
under `__llm-portal-password`, and `config.json` keeps only this:

```json
"portal": {
  "enabled": true,
  "origin": "https://enter.ne1.dev",
  "email": "you@example.com",
  "presetId": "portal"
}
```

The sync is best-effort. A portal that is down, or a password that stopped working, keeps the
preset and the key of the last successful sync: the app still starts on a working model and
Settings shows what failed instead of an empty model list. Turning the portal off never
deletes the preset it delivered, so disabling it cannot break a working setup.

The API reference is `https://enter.ne1.dev/api/docs-json`. `enter.ne.dev` (without the
`1`) does not resolve — the origin beeCode defaults to, and the one the portal actually
answers on, is `enter.ne1.dev`.

### Where the key lives

`~/.beecode/config.json` is shareable user state, so a key is never written there. Three
ways to provide one, highest precedence first:

1. **Settings › API key** — write-only. The service moves it to `~/.beecode/secrets.json`
   (mode 0600) and `config.get` returns only a `hasKey` flag, never the value.
2. **`API_KEY=` in `.env.llm`** — read from the working directory or `~/.beecode/.env.llm`
   and published as `$BEECODE_LLM_API_KEY`.
3. **The env var named in "API key env var"** — e.g. `OPENAI_API_KEY`.

A key issued by an [LLM access portal](#the-llm-access-portal) is stored the same way as (1):
under the preset id in `secrets.json`, written by the service, never read back into config.

A preset can also run on a **provider sign-in** instead of a key: **Settings › Sign in**
offers Claude (Pro or Max), OpenRouter and GitHub Copilot. The token is held by the service
in `~/.beecode/llm-logins.json` (mode 0600) and the preset only records *which* sign-in it
uses (`"login": "anthropic"`), so `config.json` stays shareable. Copilot signs in with a
code typed on github.com/login/device; Claude and OpenRouter show a code on the callback
page that you paste back.

`apiKeyEnv` must be a variable *name*. A key pasted into that field is refused on save (and
dropped when an older config is loaded), because it would both land in `config.json` and
resolve to nothing. A missing key is reported before the request goes out —
`Missing API key for "<preset>"` — rather than surfacing as a bare 401 from the endpoint.
A loopback Base URL (Ollama, LM Studio) may still run keyless.

## What it can do

| Capability | Tools |
| --- | --- |
| See the desktop | `desktop_list_windows`, `desktop_ui_tree`, `desktop_screenshot` |
| Start and focus apps | `desktop_list_apps`, `desktop_launch`, `desktop_focus`, `desktop_close` |
| Drive a UI | `desktop_invoke`, `desktop_set_value`, `desktop_type`, `desktop_hotkey`, `desktop_drag`, `desktop_resize` |
| Work with files | `fs_list`, `fs_read`, `fs_write`, `fs_edit`, `fs_search`, `fs_mkdir`, `fs_delete`, `fs_move`, `fs_redact_image` |
| Run allow-listed commands | `shell_run` |
| Browse the web (sandboxed, AI cursor) | `browser_open`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_key`, `browser_scroll`, `browser_wait`, `browser_tabs`, `browser_screenshot`, `browser_user_agent`, `browser_clear`, `browser_close` |
| Capture a playbook | `skill`, `skill_review`, `skill_create`, `skill_promote` |
| Build a mini-app | `create_slate`, `update_slate`, `refresh_slate`, `slate_submissions`, `promote_slate`, `package_slate` |
| Make media | `media_image`, `media_video`, `media_speak`, `media_transcribe` |
| Connect an MCP server | `mcp_add` |
| Delegate | `subagent_delegate`, `agents_list`, `subagent_list`, `subagent_cancel` |
| Remember | `todo_write` / `todo_read`, `goal_write` / `goal_read`, `memory_write`, `memory_read`, `memory_search`, `memory_list`, `memory_delete`, `memory_link`, `ask_user` |

A screenshot can be kept. `desktop_screenshot` (a permitted window) and `browser_screenshot`
(the internal browser) both attach the PNG to the conversation and write it to disk: pass `save`
with a file (`shot.png`) or a folder and the shot lands there, otherwise it goes to
`~/.beecode/screenshots/` under a timestamped name. The reply names the file, so the agent can
quote a path instead of capturing the same thing twice. A `save` outside the policy's allowed
roots is refused — the capture itself still succeeds and the refusal is reported next to it.
Both tools also take `redact`, a list of boxes painted solid over the image **before** it is
attached or saved, so private rows in a table or a token in a terminal never reach the model or
the file; `fs_redact_image` does the same to a PNG that is already on disk, writing a
`-redacted.png` copy beside it and leaving the original alone. Both screenshot tools are
`mutating`, because a capture writes a file: plan mode refuses them instead of filling the
screenshots folder while it only plans.

Attachments reach the composer three ways: the attach button, a file dropped on it, and a
paste. A file copied in Explorer still knows where it lives, so it is attached where it
already is; a picture copied from a screen or a browser is only bytes, and the renderer has
no file system to put them on, so the main process writes them to a scratch file under the
temporary directory first and the result is imported like any other attachment.

### Switching tools off

The **Tools** section lists every registered tool — grouped by subsystem, with its description
and a switch — so the whole catalogue stays visible without every tool being offered to the
model. A tool you switch off keeps its row (so you can see it is off and turn it back on) but
is filtered out of the schemas the model receives, and calling it by name returns
`tool "<name>" is switched off` instead of running. The switches are `config.tools.disabled`
in `~/.beecode/config.json`, they apply to subagents too, and they are independent of the
approval axis: `agent.autoApproveTools` and the policy decide whether a call needs a click,
never whether the tool exists. Each group reads as a collapsible card that starts closed,
with **Expand all** / **Collapse all** beside the filter, and a group holding a switched-off
tool wears an amber pill with the count — so a filter that hides rows cannot hide a tool
that is off.

Every one of those is gated. See [docs/desktop-permissions.md](docs/desktop-permissions.md)
for the policy, and [docs/windows-driver.md](docs/windows-driver.md) for how the driver
executes an action on Windows.

## The permission model (deny by default)

```mermaid
sequenceDiagram
  autonumber
  participant A as Agent loop (service)
  participant P as Policy · policy.json
  participant U as Approval card (renderer)
  participant H as Host (main process)
  participant L as Audit log

  A->>P: desktop_click (notepad, "Save")
  alt app or action not permitted
    P-->>A: error — the action is not allowed
  else permitted but not auto-approved
    P-->>A: needs approval
    A->>U: approval card
    U-->>A: approved
    A->>H: perform the action
    H-->>A: result
  else auto-approved
    A->>H: perform the action
    H-->>A: result
  end
  A->>L: append (action, args, outcome)
```

The agent can only touch applications listed in the policy, and only the actions ticked
for each one. This is enforced in the service — **not** in the prompt — so a clever prompt
cannot widen it:

```jsonc
{
  "id": "notepad",
  "name": "Notepad",
  "exe": ["notepad.exe"],
  "actions": ["launch", "focus", "read", "invoke", "type", "key", "screenshot", "close"],
  "autoApprove": true          // skip the confirmation prompt (still audited)
}
```

* `cmd.exe`, `powershell.exe`, `regedit.exe`, … are on a permanent deny list.
* Actions on an app rule without the action fail with a policy error the model can read.
* Mutating actions raise an **approval card** in the UI unless the app/action is
  auto-approved or the session is `autonomous`.
* Every allowed, denied, approved and failed action is appended to
  `~/.beecode/audit.jsonl` and mirrored in the **Activity** panel.

Edit the policy in the app (Settings → Permissions) or at `~/.beecode/policy.json`.

## The internal browser

![The browser surface alone: the AI cursor ring, its target label and the page it drove](docs/images/ai-cursor.png)

```mermaid
sequenceDiagram
  autonumber
  participant M as Model
  participant T as browser_* tool
  participant C as BrowserController (service)
  participant P as BrowserPolicy
  participant H as BrowserHost (main)
  participant V as sandboxed WebContentsView
  participant Cur as AI cursor (isolated world)

  M->>T: browser_click (tabId, ref)
  T->>C: run the action
  C->>P: evaluateBrowser(tab.url, "click")
  P-->>C: allow
  C->>H: browser/exec (reverse JSON-RPC)
  H->>Cur: move the cursor to the target first
  H->>V: CDP Input.dispatchMouseEvent
  V-->>H: page reacted
  H-->>C: snapshot after the action
  C-->>M: condensed text + element list
```

The agent can browse the web in a window it drives itself, with a cursor you can watch
work. It is deliberately a *separate* surface from the desktop driver: nothing here
reaches your OS, your files or another app. You can open the dock yourself — the `www`
button in the topbar, or `Shift+B` — and then it behaves like a small browser: each tab in
the strip closes from its cross or from a **middle-click** on it (turn that off with
**Middle-click closes a tab** in Settings), and a collapsed dock still lets the agent act.

- The page is a sandboxed `WebContentsView` (`sandbox: true`, no Node,
  `contextIsolation`) in a dedicated, in-memory session. Every permission request, popup
  and non-web scheme is refused by the host before the page sees it. The one thing a page
  may hand you is a download, and it goes into `<workspace>/Downloads` — never anywhere
  else, and nowhere at all when no workspace folder is open.
- Input is dispatched through the DevTools protocol (`Input.dispatchMouseEvent` /
  `insertText` / `dispatchKeyEvent`), not scripted into the page, so a site cannot
  observe or fake what the agent clicked.
- The AI cursor is drawn in the page’s isolated world: it glides to the target, rings
  it and ripples on click, so you can follow along.
- Minimize, maximize and close live in the dock’s title bar. Minimizing collapses it to
  the tab strip and reports no rectangle, so the page view detaches instead of floating
  over the chat; maximizing fills the column above the composer; closing tears the tabs
  down rather than only hiding them. Acting on a minimized — or background-tab — page no
  longer yanks the dock forward: the view is parked on an invisible holder window for the
  length of one action and put back afterwards, so a click, a scroll or a screenshot lands on
  the real page while the chat stays exactly as you left it.
- Every call is audited under the `browser` action, and `browser_open` and friends are
  gated like any other capability.

It ships enabled and permissive because the sandbox — not a host list — is the boundary.
Tighten it in the policy document (`policy.json`):

```json
{
  "browser": {
    "enabled": true,          // false: every browser_* tool refuses
    "allowAnyHost": false,    // false: only allowedHosts are reachable
    "allowedHosts": ["github.com", "*.mozilla.org"],
    "deniedHosts": ["*.bank.example"],   // beats a wildcard
    "allowInput": false,      // read-only browsing
    "requireApproval": true   // ask before each navigation
  }
}
```

`file:`, `javascript:` and `data:` URLs are refused regardless of the lists, and
`about:blank` is always allowed so the agent can start from an empty tab. Host matching
is label-aware: `*.github.com` covers the apex and its subdomains, but not
`evil-github.com`.

Tab count, home page and session persistence live in `config.json` under `browser`
(`maxTabs`, `homeUrl`, `persistSession`, `showCursor`, `allowScripts`,
`middleClickClosesTabs`).

## The Files panel

The **Files** tab reads the workspace one folder at a time (the renderer never touches the
filesystem — `fs.list` / `fs.readFile` go through the service). Markdown and HTML open
**rendered**, everything else opens as source, and the Rendered / Source toggle in the
preview header flips a file that can do both; plain text has no toggle, because rendered
plain text is the same text.

A preview is arbitrary workspace content, so the HTML is sanitised instead of trusted
(`src/renderer/preview.ts`): scripting elements, inline handlers, `javascript:` /
`vbscript:` / non-image `data:` URLs, CSS `expression()` and `url(`, and the document
wrapper are dropped, while styles, tables, images and links survive. Markdown is rendered
by the same code the chat transcript uses.

Files dragged from the desktop onto the panel are copied into the open folder. The drop
note breathes while a drag is over the window and the rows the drop just created fade in,
so a copy that leaves the tree otherwise unchanged is still visible.

Under the file tree sits the **Knowledge** section: folders the agent may read but never
write. A source is either a local folder or a remote one — **add remote** takes a **URL**
(one page or file, HTML reduced to Markdown), a **WebDAV** folder (walked recursively, with
an optional user/password), a **git repository** (shallow clone, optional branch) or a
**SharePoint** library (walked through Graph, sharing links included). An authenticated
remote names an entry in the **Safe Wallet** instead of carrying its own secret — Basic,
API key, JWT, two-step sign-in or the SharePoint/Graph variants. A remote is mirrored into
`knowledge-cache/` under the beeCode home and then attached like any local folder, so the
file tools, the search and the policy roots only ever see plain files;
⟳ re-mirrors on demand and a failed fetch keeps the last good snapshot. Each row is badged
with its origin and file count.

![The knowledge section: a mounted folder, a mirrored URL source and the add-remote form filled in for a WebDAV folder](docs/images/knowledge-sources.png)

## The side columns

The rail and the side panel are yours to size: drag the grip on the inner edge of either
one, double-click it to return to the shipped width, or use the arrow keys while it has
focus. The navigation column folds from the `✕` at the head of the rail, and the same
button returns as `☰` in the topbar's left slot while the column is collapsed — it always
says what the click will do. The side panel folds from its own pin: unpin it, then click
outside it.

A collapsed panel leaves a handle on the window edge it vacated. That handle is the point:
it is the one control that stays where you are looking when the column you were using
disappears. Click it and the panel floats back; pin it to restore the grid column. Both
columns remember their width across restarts.

![The side panel collapsed, with the edge handle that brings it back](docs/images/panel-collapsed.png)

The pin says which of the two it is without waiting for the tooltip: upright with a solid
head and muted while the panel owns its column, tilted with a hollow head and amber while it
floats over the chat.

![The pin while the panel owns its column: upright, solid-headed, muted](docs/images/panel-pinned.png)
![The pin while the panel floats over the chat: tilted, hollow-headed, amber](docs/images/panel-unpinned.png)

## The workspace terminal

The **Terminal** tab — the `>_` button in the topbar, or ``Ctrl+` `` — runs
commands confined to the workspace: one at a time, always started with its working
directory inside the workspace root.

![The terminal panel with a command and its output in the scrollback](docs/images/terminal-panel.png)

* The shell lives in the main process (`src/main/terminal.ts`); the renderer only draws the
  scrollback and sends a line, so it stays a sandboxed page with no `require`.
* Confinement is about *where a command starts*. `cd` is interpreted by the runner and
  cannot climb above the root (an absolute path outside it is refused, as is `..`), but the
  command itself runs with your account's rights — exactly like a normal shell.
* Output is pushed back over IPC (`beecode:terminal-update`), because a command keeps
  producing lines after the invoke has answered. The scrollback is capped at 4000 lines /
  400 KB.
* **Stop** kills the process tree (`taskkill /T /F` on Windows), **Clear** drops the
  scrollback and keeps the working directory, and `↑` / `↓` walk the last 50 commands.
* Nothing here is an agent tool: the terminal is IPC-only, not a renderer RPC method, so the
  agent can ask for a shell command but cannot reach this surface.

When the configured workspace root changes, the runner re-confines itself to the new root
and drops the old scrollback.

## Bundled Python and executable lookup

beeCode ships its own Python, so "Python is not installed" is no longer something it has to
say. `scripts/fetch-python.mjs` vendors a full CPython build into `resources/python`,
`electron-builder.yml` copies it to `<app>/resources/python` — outside the asar, because an
interpreter cannot be started from inside an archive — and `src/service/python.ts` puts it in
front of the `PATH` of every child process. `python`, `python3`, `py`, `pip` and `pip3`
therefore work in `shell_run`, in subagent CLI runs and in the workspace terminal.

The payload is a *full* distribution, not python.org's embeddable zip. Embeddable ships no
`ensurepip`, so `python -m venv` failed outright and its `._pth` file hid anything pip had
installed; the full layout carries `Lib\venv`, `Lib\ensurepip` (with its wheel, so a venv
bootstraps pip offline) and `Lib\site-packages\pip`. Two details keep that honest:
`PYTHONNOUSERSITE=1` for children, so the machine's per-user site-packages cannot shadow the
bundled `pip` (a stale `pip 24.0` did exactly that), and `python`/`pip` on the default shell
allow-list, so the runtime the app just installed never has to be whitelisted by hand.

The payload follows the host: `fetch-python.mjs` fetches python.org's NuGet package on Windows
and python-build-standalone's `install_only_stripped` tarball on Linux (glibc x86_64, layout
`bin/python3` + `lib/`), so running it on Linux never drops a `python.exe` into the build.

* `pythonRuntime()` prefers the bundled interpreter and falls back to an OS install
  (`BEECODE_PYTHON_HOME` overrides the bundled location). `pythonSummary()` puts the result
  in the system prompt, so the agent plans around a missing runtime instead of guessing.
* Executable lookup is one shared implementation, `src/service/executables.ts`: `PATH` first,
  then the conventional install roots per platform (Program Files, per-user `Programs`,
  npm/scoop/choco shims on Windows; Homebrew, `/usr/local/bin`, `~/.local/bin`, pyenv/asdf
  elsewhere), with PATHEXT suffixes tried for a bare name. The shell tool, the CLI-agent
  probe and the desktop driver's app rules all use it, so a tool that is installed but
  missing from the truncated `PATH` a GUI session inherits is still found. `evaluateShell`
  judges a command that names its executable by absolute path by that file *name*, so
  `"…\resources\python\python.exe" -m venv .venv` matches the same allow prefix — while an
  absolute `curl.exe` still trips the block list.

## Modes

| Mode | Behaviour |
| --- | --- |
| `ask` | read-only inspection; every mutation asks first |
| `plan` | no side effects at all — mutating tools are refused before approval |
| `act` | supervised execution; policy decides what needs a prompt |
| `autonomous` | no prompts, still fully bounded by the policy |

## Sessions and forks

Every conversation is a **session** in the rail: a folder, a mode, a model, an optional goal
and a to-do list, plus its transcript. Sessions are persisted per id under
`~/.beecode/sessions/`, so they survive a restart; the 50 most recently used stay live in
memory and older ones are reloaded from disk on demand. `BEECODE_HOME` moves that folder
elsewhere.

The `＋` at the head of the rail starts a session in the current workspace. Hold it (or
right-click it) and beeCode lists every workspace it knows instead: pick one and it
switches to that workspace and starts the session there.

The transcript is locked to the newest entry: output scrolls into view as it arrives, and
opening a conversation — or starting a new one — arms the lock again. Scroll up to read
something earlier and the lock comes off: the column stays where you are and a **Jump to
the latest message** pill floats over the transcript, turning into **New messages** once
output lands meanwhile. Clicking it — or sending a prompt — glides back to the bottom and
locks the column to the latest entry again.

The fork button on a session row — a branch glyph, one node fanning out to two — **forks** it: a
new session that starts from a copy of the parent's transcript, goal and to-dos, with folder,
mode and model inherited, while the parent carries on with its own copy. Approvals are *not*
inherited: a fork asks again before it touches anything, because a fork is a new grant rather
than an extension of the old one.

A fork appears **as a thread under its parent** in the rail, indented one level per
generation, and opens straight away so you continue from the context you already built.
Nesting wins over recency — the newest fork still renders under its parent instead of
jumping to the top. Titles say where they came from: `alpha`, then `alpha (fork)`,
`alpha (fork 2)`, `alpha (fork 3)` for further branches of that same session. Forking a fork
keeps the same marker and simply nests one level deeper; the indent, not the title, shows the
generation. Delete a parent and its forks become threads of their own.

## Subagents

`subagent_delegate` hands a self-contained task to:

* **internal** — a nested beeCode session with a read-only toolset (files + windows +
  screenshots), useful for parallel research or verification. The parent can widen that
  toolset for one run with `capabilities` — `browser` hands over the sandboxed internal
  browser — and nothing beyond the grant becomes reachable.
* **CLI agents** — `codex`, `claude`, `gemini`, `aider`… spawned in the workspace when the
  binary is on `PATH`. Each is a config entry, not a class.

Runs are capped by `subagents.maxConcurrent`, streamed into the **Subagents** panel and
cancellable. Delegation depth is limited to 2 and a subagent cannot delegate further.

## Headless use

The same service runs without Electron, over loopback HTTP + SSE with a bearer token:

```bash
npm run service:http                     # prints { type, port, token } on stdout
curl -H "Authorization: Bearer <token>" \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools.list","params":{}}' \
     http://127.0.0.1:4870/rpc
```

See [docs/service-protocol.md](docs/service-protocol.md).

## Project layout

```
src/
  main/      Electron main process: window, tray, IPC surface, service supervisor
  preload/   contextBridge API (the renderer's only capability)
  renderer/  the UI — plain TypeScript + CSS, no framework
  service/   the background agent service (never imported by the UI)
    llm/         provider-agnostic streaming client + system prompts
    session/     agent loop, session manager, approval handshake
    tools/       tool catalogue (desktop, files, shell, control, subagents)
    desktop/     driver interface, Windows native-helper driver, cua-driver adapter, mock driver, controller
    subagents/   runner + CLI adapters
    transports/  stdio JSON-RPC and loopback HTTP/SSE
  plugins/   plugin contract, host (discovery + permissions) and bundled starters
  shared/    protocol types, policy/config shapes, defaults, preload bridge contract
```

## Scripts

| Script | What it does |
| --- | --- |
| `npm run build` | esbuild bundles main / preload / service / renderer into `dist/` |
| `npm run typecheck` | `tsc --noEmit` (strict) |
| `npm run watch` | the same build as `npm run build`, rebuilt on every save |
| `npm run styles` | checks the renderer CSS against the conventions in [docs/theming.md](./docs/theming.md) |
| `npm test` | policy, desktop-controller and end-to-end service tests |
| `npm run test:changed` | a faster subset (service, policy, controller) while iterating |
| `npm run smoke` | boots the real app in `--smoke` mode and asserts the UI reached the service |
| `npm run check` | typecheck + styles + test + build + smoke |
| `npm run start` | builds and launches the app |
| `npm run service` | the background service alone, JSON-RPC over stdio |
| `npm run service:http` | the same service over loopback HTTP + SSE |
| `npm run help:mcp` | the help catalogue as an MCP server ([docs/help.md](./docs/help.md)) |
| `npm run manual:check` | the flows only the real app can prove: it launches Electron against a scratch home and walks the wizard, step-limit and queue cases |
| `npm run dist` | NSIS installer in `release/` via electron-builder (on Linux: `npx electron-builder --linux` — AppImage, `.deb` and `.tar.gz`) |
| `npm run helper:build` | builds the Windows desktop helper (needs [Rust](https://rustup.rs); also runs before `npm run dist` and `npm run package`) |
| `npm run python:fetch` | vendors the bundled Python runtime into `resources/python` for the host platform (also runs before `npm run dist` / `npm run package`, as the `prepackage` / `predist` hooks) |
| `npm run media:fetch` | vendors the bundled media toolchain (whisper.cpp) into `resources/media` for the host platform |
| `npm run docs:screenshots` | boots the app, drives the internal browser, opens the settings dialog, the terminal panel and the setup wizard's last pages, and regenerates `docs/images/*.png` |
| `npm run verify:driver` | drives the real Windows driver against Calculator — UI Automation, coordinate clicks, resize (`scripts/verify/verify-helper-driver.mjs`) |
| `npm run verify:llm` | round-trips the `.env.llm` endpoint through the agent loop (`scripts/verify/verify-llm.mjs`) |
| `npm run verify:installer` | boots the service out of the packaged `app.asar` and checks the shipped tools, driver and Settings panel (`scripts/verify/verify-installer.mjs`) |
| `node scripts/verify/verify-llm.mjs` | round-trips the `.env.llm` endpoint through the agent loop |
| `node scripts/verify/verify-installer.mjs` | boots the service out of the packaged `app.asar` and checks the shipped tools, driver and Settings panel |

## Status and limits

* Each package is built on its own host: Windows gets the NSIS installer, Linux an AppImage
  plus a `.deb` and a `.tar.gz` (`npx electron-builder --linux`, built in WSL). **Every
  release from 0.3.6 ships both** — `beeCode.Setup.<version>.exe` and
  `beeCode-<version>.AppImage` — where earlier releases carried the installer alone — and
  from 0.4.0 the `.deb` and the `.tar.gz` built on the same host are attached beside it. The
  AppImage is the portable default, the `.deb` covers Debian/Ubuntu and the tarball every
  other distribution, for desktops where FUSE is unavailable. The vendored payload follows
  the host as well — a Linux package carries `python3` and `whisper-cli`, never the Windows
  binaries — so build it on Linux rather than cross-packaging from Windows.
* beeCode's own desktop driver is **Windows-only** (User32 + UI Automation through
  a native helper). [`cua-driver`](https://github.com/trycua/cua) covers the other platforms, and
  **Settings → Desktop → Cua driver** manages it: *Use the CUA driver* installs it when it is
  missing, switches the driver to `cua` and takes effect at once — no restart — while the
  same card updates, reinstalls or removes it and prints what the installer says. The
  `desktop_*` tools then go through it under the same policy and approvals, driven through
  the four tools 0.84 publishes (`apps`, `computer`, `browser`, `recording`) and started with
  `mcp --foreground` so typing and clicks actually reach the app. A `desktop`
  block edited straight into `config.json` is picked up without a restart too. With neither
  driver the service falls back to the mock one, so the app still runs and is testable.
* UI Automation is not available for every app (Electron/Chromium apps expose a reduced
  tree) — use `desktop_screenshot` with a vision model in that case.
* The 50 most recently used sessions stay live in memory; each transcript is also persisted
  under `~/.beecode/sessions/`, alongside the durable records that are the audit log, the
  workspace memory notes and `~/.beecode/config.json`.
* Voice mode is off by default: the microphone, the spoken replies and conversation mode
  appear only once speech to text and text to speech are each switched on in
  **Settings → Media** with a preset that names a model, or the local toolchain
  ([docs/voice-mode.md](docs/voice-mode.md)). A clip is uploaded when you stop speaking,
  every spoken sentence is its own provider call, and there is no barge-in — talking over a
  reply waits instead of interrupting it.

## Documentation

Every subsystem has a page of its own under [`docs/`](docs/README.md). The ones to start
with:

| Page | What it covers |
| --- | --- |
| [architecture.md](./docs/architecture.md) | the process model, the agentic loop, desktop control, subagents and session forks |
| [service-protocol.md](./docs/service-protocol.md) | the JSON-RPC surface over stdio and HTTP + SSE: every method and every event |
| [desktop-permissions.md](./docs/desktop-permissions.md) | what "permitted" means, per tool and per window |
| [windows-driver.md](./docs/windows-driver.md) | the Windows driver: UI Automation tree, input, screenshots |
| [browser.md](./docs/browser.md) | the internal browser: tabs, policy, the agent's handle on the DOM |
| [slates.md](./docs/slates.md) | generated mini-apps: versions, submissions, live reload, promotion |
| [notestore.md](./docs/notestore.md) | the knowledge store the agent may read and never write |
| [housekeeping.md](./docs/housekeeping.md) | the app's own review pass over its transcripts |
| [mcp-and-skills.md](./docs/mcp-and-skills.md) | MCP servers, skills and the gallery |
| [plugins.md](./docs/plugins.md) | plugin folders, their manifest and lifecycle |
| [media.md](./docs/media.md) | speech, image generation and transcription providers |
| [media-playback.md](./docs/media-playback.md) | the bundled media toolchain and playback |
| [voice-mode.md](./docs/voice-mode.md) | talking to the agent |
| [theming.md](./docs/theming.md) | colour schemes and the theme file |
| [parallel-work.md](./docs/parallel-work.md) | subagents and scheduled work |
| [help.md](./docs/help.md) | the help catalogue: one set of topics, two surfaces |
| [startup-performance.md](./docs/startup-performance.md) | the startup budget and how it is measured |
| [computer-use-review.md](./docs/computer-use-review.md) | how beeCode compares with trycua/cua and DeskDive |
| [design-review-hyperframes.md](./docs/design-review-hyperframes.md) | how beeCode compares with Hyperframes |

## Contributing

`AGENTS.md` is the short version of the house rules; this is the longer one.

1. **Typecheck every edit** — `npm run typecheck` takes seconds.
2. **Run the tests you touched** — `npm run test:changed` while iterating, `npm test`
   before you commit. A change to the permission model or the desktop controller needs the
   full run.
3. **Keep the line endings** — `src/**`, `docs/` and `CHANGELOG.md` are CRLF. A patch that
   inserts bare LF makes the whole file show up in `git diff`.
4. **Write down what changed, and why** — a changelog entry is a bold sentence naming the
   change followed by the reason it was made. The same rule applies to a design note in
   `docs/`.
5. **A behaviour change updates its page** — if you change what a subsystem does, the page
   that describes it is part of the change, not a follow-up.

Open a pull request against `main`. The [CI workflow](.github/workflows/ci.yml) runs
`typecheck`, `styles` and `test` on Node 24 for every push and pull request.

## License

MIT — see [LICENSE](LICENSE).
