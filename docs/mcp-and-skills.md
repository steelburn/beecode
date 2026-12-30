# MCP servers and skills

Two extension points sit beside the built-in tool catalogue:

| | What it adds | Where it comes from |
| --- | --- | --- |
| **MCP servers** | third-party tools (filesystem, browser, database, issue trackers…) | `mcpServers` in `~/.beecode/config.json` |
| **Skills** | reusable instruction playbooks the model loads on demand | `SKILL.md` files on disk |

Both are optional: with no MCP server configured and no skill installed, the service
behaves exactly as before.

## MCP servers

beeCode is an MCP **client**. Each configured server is spawned (or dialled) at service
start, handshakes with `initialize`, and publishes its tools through `tools/list`. Those
tools are registered next to the built-in ones under a namespaced name:

```
mcp__<server>__<tool>          # e.g. mcp__filesystem__read_file
```

### Configuration

```json
{
  "mcpServers": {
    "filesystem": {
      "enabled": true,
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "D:\\work"],
      "env": { "LOG_LEVEL": "warn" },
      "timeoutMs": 30000
    },
    "issue-tracker": {
      "enabled": true,
      "transport": "http",
      "url": "http://127.0.0.1:8080/mcp",
      "headers": { "authorization": "Bearer …" },
      "timeoutMs": 30000
    }
  }
}
```

| Field | Effect |
| --- | --- |
| `enabled` | `false` keeps the entry in the file but never starts it |
| `transport` | `stdio` (default) spawns `command` + `args`; `http` speaks streamable HTTP to `url` |
| `env` | extra environment variables for the stdio child, merged over `process.env` |
| `headers` | extra HTTP headers; the client adds `content-type`, `accept` and `mcp-session-id` itself |
| `timeoutMs` | per-request budget, default 30000 |

`normalizeMcpServers` (in `src/shared/defaults.ts`) drops entries that could never work —
an `http` server without a `url`, a `stdio` server without a `command` — so a typo cannot
stop the service from starting.

### Permissions

An MCP tool is **mutating unless the server marks it `annotations.readOnlyHint: true`**, so
every other MCP call goes through the same approval card as `fs_write` or `desktop_click`.
To auto-approve a specific tool, list its registered name in `agent.autoApproveTools`:

```json
{ "agent": { "autoApproveTools": ["mcp__filesystem__read_file"] } }
```

MCP tools are **not** in the internal-subagent allowlist (`SUBAGENT_TOOL_ALLOWLIST`), so a
nested session never reaches a third-party server; only the top-level agent does. External
CLI agents are unaffected — they bring their own tool stack.

### Failure and reload

* A server that fails to start is reported as `error` (with the message) and skipped. One
  broken server never blocks the others or the service.
* The handshake and `tools/list` run once, at start. Call `mcp.reload` after editing the
  config; it tears every connection down, reconnects, and rebuilds both tool registries.
  Saving a changed `mcpServers` map through `config.set` — which is what the panel editor
  does — performs that same reconnect and registry rebuild before it answers, so a saved
  edit is live immediately and no caller has to remember a second call.
* A standard `notifications/tools/list_changed` notification is logged; it does not yet
  trigger an automatic reload.

## Skills

A skill is a directory with a `SKILL.md` file — a playbook the model loads only when the
task matches. Discovery roots, in override order (later wins):

```
~/.beecode/skills/<name>/SKILL.md        source: user
<cwd>/.beecode/skills/<name>/SKILL.md    source: project
<skills.dirs entries>                    source: project
```

A flat `<root>/<name>.md` works too. The file is front matter plus markdown:

```markdown
---
name: release-notes
description: Turn a changelog into release notes grouped by area.
---

# Release notes

1. Read `CHANGELOG.md` …
```

`name` and `description` are parsed from the front matter (a `key: value` subset — no YAML
parser is involved). Without front matter the first `# heading` becomes the name and the
first paragraph the description; the name is slugified either way (`Release Notes` →
`release-notes`) because it doubles as a tool argument.

### How the agent uses it

1. `SkillStore` scans the roots and renders a `## Skills`
   section into the system prompt (name, source, description — never the body).
2. When a skill matches, the model calls the read-only `skill` tool with `name` (and
   optionally `input` for task context) and gets the markdown instructions back.
3. `skill` without a name lists what is installed.

The scan is not once-per-session. `ensure()` refreshes when the working directory changes
**or** when a cheap fingerprint of the roots moves — each root directory plus the entry
names, mtimes and kinds inside it, one level deeper for skill folders. Dropping a new
`SKILL.md` into `~/.beecode/skills/` while the app is running is therefore visible on the
next turn, and a deleted skill disappears the same way.

Skills are capped at `skills.maxBytes` each (default 64 KiB) so one file cannot flood the
context window. `skills.enabled: false` turns the whole feature off — no scan, no prompt
section, and the tool reports that nothing is installed.

```json
{ "skills": { "enabled": true, "dirs": ["docs/playbooks"], "maxBytes": 65536 } }
```

### A skill is a package, not a paragraph

A gallery skill whose instructions say "run `scripts/thumbnail.py`" is useless if only the
`SKILL.md` arrived: the model reads the step, tries the script and finds nothing. The
installer treats a skill as a package and says so when it is incomplete.

- `src/service/skills/package.ts` reads every `scripts/…`, `assets/…` and `references/…` path a
  `SKILL.md` points at, plus the package manifests it names (`requirements.txt`, `package.json`,
  …), and compares them with what the archive actually carried.
- Missing files are reported twice: in the install result (`SkillInstallOutcome.warnings`) and
  again when the model loads the skill — the `skill` tool opens its reply with
  `WARNING — this skill package is incomplete: …` so the model does not follow a step it cannot
  run. `SkillInfo.missing` carries the same list through `skill.list` and `skill.reload`.
- Every install writes `.beecode-skill.json` beside the `SKILL.md`: `source` (the URL it came
  from, or the name of the dropped file), `installedAt` and `missing`. The provenance of the
  instructions is then visible on disk; it is not a `.md` file, so it is never scanned as a
  skill. `SkillInfo.installedFrom` / `installedAt` surface it to the UI.

A markdown-only skill with no package dependencies still installs silently — the warning is
about files the instructions need, not about the shape of the folder.

### Reviewing a skill

`skill_review` takes either `name` (an installed skill) or `content` (a draft `SKILL.md`,
front matter optional) and returns two things: deterministic findings, and the playbook text
itself so the judgement stays with the model. The findings are the checks a reviewer should
never have to remember:

| Code | Level | What it means |
| --- | --- | --- |
| `name` | error | the name is not a lowercase slug (letters, digits, hyphens) — it becomes a folder on disk |
| `description-empty` / `description-thin` / `description-long` | error / warn / warn | the description is the only thing a session sees before loading, and it carries no signal |
| `description-repeats-name` | warn | the description is just the name in other words |
| `body-empty` / `body-thin` / `body-long` | error / warn / warn | the playbook says nothing, too little, or so much that it crowds the prompt |
| `body-no-steps` | hint | no ordered steps — a playbook is a procedure |
| `missing-file` | error | the skill references a package file that is not shipped |
| `unknown-tool` | warn | a backticked `snake_case` token is not in the live tool catalogue |

The review is read-only on purpose: it never writes, promotes or "fixes" a skill. Correcting
is a separate, visible step (`skill_create` / `skill_promote`).

### Turning a flow into a skill

When a task turns out to be a sequence of steps the session has already walked, the prompt
tells the agent to offer to capture it: draft the playbook, `skill_review` the draft, put the
result in front of the user, and call `skill_create` only once they agree. A nested subagent
may run `skill_review` — it is in `SUBAGENT_TOOL_ALLOWLIST` — but cannot create or promote a
skill, so capture stays with the session the user is talking to.

## In the app

![The MCP & skills section of the settings dialog](images/settings-mcp-skills.png)

The **Safe Wallet** used to be a card at the bottom of this section; it now has a section of
its own, **Settings → Safe Wallet**, which is shown only while Developer mode is on.

The service exposes both lists over RPC, so the renderer shows them in the **MCP & skills**
section of the settings dialog: every configured server with its connection state, its
identity and the
tools it contributes (flagged *needs approval* or *read-only*), plus every discovered skill
with its source (`user` or `project`). **Reconnect** calls `mcp.reload` + `skill.reload` and
re-renders. Nothing in the panel is cached locally, so it always mirrors what the agent loop
can actually use.

Server definitions are editable there too. *Add disabled* appends an entry with
`enabled: false` — nothing is spawned until you press *Enable* — and *Save* writes the whole
server map back through `config.set`: name, transport, command or URL, space-separated
arguments and `KEY=VALUE` env lines. Renaming a server replaces its entry, so the old
connection goes with the old key; *Remove* deletes the entry and the tools it contributed.

The same card also takes a pasted block: *Add from JSON* reads a `{"mcpServers": {...}}` snippet
(a `{"servers": {...}}` map, a bare name → definition map, or a single `{"command": ...}` object
lifted out of a README all work), and adds **every** server it names with `enabled: false`, with
its command, arguments, `env`, `url` and `headers`. Names are slugged and de-duplicated, and a
collision with a server you already have gets a `-2`, `-3` suffix instead of overwriting it. The
text around the JSON — fenced code, the "add this to your config" line — is ignored; if no entry
carries a `command` or a `url`, the card says so and adds nothing.

Nothing is applied optimistically. The panel re-reads `mcp.list` after saving and renders
whatever state the service reached, so a server that fails to start shows `error` with its
message instead of vanishing — and a server that cannot start never fails the save.

Skills stay file-based: they are discovered from disk and listed here. Every row carries a
*Delete* button — press it twice (it arms for four seconds, so a single misclick does
nothing) and `skill.remove` deletes the skill and re-scans. The folder that holds the
`SKILL.md` goes, so the scripts and references next to it go too; the `.md` file alone is
removed only for a skill that sits flat in a root. Nothing outside a scan root is ever
deleted: a record pointing elsewhere, or a name that is already gone, is refused instead of
guessed at.

The drop zone installs more than a drop. *Choose file…* takes a `SKILL.md` or a skill `.zip`,
and the box beside it takes a link **or** an install line: `npx skills add owner/repo@slug` is
what gallery pages print, so it is read the way it is printed. `parseSkillInstallCommand` (in
`src/shared/skillCommand.ts`) pulls the repo, the skill (`@slug` or `--skill slug`) and the
folder of a `…/tree/<branch>/<path>` link out of the line — any runner (`npx`, `bunx`,
`pnpm dlx`) and a copied `$` or backtick prompt marker aside — and `skill.install` walks the
same `SKILL.md` candidates the gallery resolver orders for that repo, installing the first one
that answers and recording that URL as the skill's provenance. Text that is not such a line is
still treated as an `https://` link to a `SKILL.md` or a `.zip`, so nothing about the URL
install changed.

A skill in `<workspace>/.beecode/skills` is local to that workspace. Its row carries a
*Make global* button that copies the whole folder — scripts and references included — into
`~/.beecode/skills` through `skill.promote`, so every workspace sees it. Copying is the safe
direction: the project copy stays where it is. Nothing is overwritten by accident either —
an existing global skill of the same name makes the call fail unless `overwrite` is set, and
the button is not rendered at all once a global copy exists. The agent can do the same with
the `skill_promote` tool, which is mutating and therefore asks for approval first.

Every row also carries an *Edit* button. It reads the playbook with `skill.read` and mounts the
editor in the row itself — a one-line summary field, the markdown beneath it, *Save skill* and
*Cancel* — so the text being changed never leaves the page it belongs to. Saving calls
`skill.author`, which writes the markdown back to the file the last scan found: a project skill
is edited in the project, a user skill in `~/.beecode/skills`, and no path crosses the wire. An
empty playbook or one over the size cap is refused with nothing written, and a folder whose
playbook the scan only found through its `README.md` gains a `SKILL.md` beside it rather than
having the README rewritten. The rescan on save means the next turn already loads the new text.

### The install wizard

Picking an entry opens a three-step wizard in `src/renderer/skillWizard.ts`: **1 Review**, **2
Install**, **3 Verify**.

Verify reports the skills the install *wrote*, not the shelf. `gallery.install` answers with the
re-scan and with the folders it wrote (`installed`), and `freshlyInstalled()` folds the first down
to the second — matching a skill by its folder (`dirname(SKILL.md)`) or by front-matter `name`, so
an entry whose `name:` differs from its folder still counts. A folder the scan has not listed yet
is named ("Written but not scanned yet: …") instead of passing as a shelf dump. When an entry drags
a collection along, the headline splits the count — `1 chosen + 2 bundled` — and every bundled row
carries "Bundled — came with the entry you picked."; a plugin whose members *are* the install
reports them all as bundled.

**Install another** opens a picker of its own, headed *Install another skill*, so the panel never
reads as the entry just verified; `pick()` renames the header back to *Install <entry>*. The
picker offers skills only and never the installed entry, and keeps the search that found the entry
— when that search matches nothing else it asks the gallery again with `query: ''` and says
"Nothing else matched the search — showing the rest of the gallery."

`src/renderer/skillWizard.flow.test.ts` mounts the wizard against a stubbed DOM and drives install
→ Verify → Install another, so the header, the widener and the two `gallery.list` calls stay
covered.

### Installing from the chat

Nothing here needs a settings form. The composer's wrench button (`#composer-ext`, tooltip
*Add an MCP server or create a skill*) opens a menu with the three ways in: the **Gallery**
tab, *Install an MCP server*, and *Create a skill*. The first opens the form-driven gallery;
the other two only seed the composer, because the agent already has the tools:

| Tool | What it does |
| --- | --- |
| `mcp_add` | Takes a pasted `{"mcpServers": {...}}` block, a command line, or a `url`, saves exactly that definition through `mcp.add`, then connects and reports the tools the server answered with. A failure comes back with the advice to act on and the last stderr lines, never a bare "added". |
| `skill_create` | Writes `~/.beecode/skills/<slug>/SKILL.md` with the front matter the scanner reads, then rescans, so the skill is loadable in the same turn and in every other workspace. |
| `skill_install` | Installs a skill from a `url` (a raw `SKILL.md` or a `.zip`) or from an install `command` line (`npx skills add owner/repo --skill slug`) through the same `installSkills()` the wizard uses, so the download, the zip checks and the recorded provenance are identical. The model only has to name the URL — it never writes the file itself. The reply lists the folders written and the skill names the rescan found. |

All three are `mutating`, so the usual approval prompt applies in `ask` / `plan`. The two
writers refuse a
name that is already taken unless `overwrite` is passed — `mcp_add` on an explicit `name`,
`skill_create` on an existing global skill. `mcp_add` derives the name from the package or
the host when none is given, and picks a free one instead of colliding. Env values that are
still placeholders are listed back (`unresolvedEnv`), because only the user can fill those.

The tools go through the same functions as the gallery wizard (`mcp.fromSnippet`, `mcp.add`,
`mcp.verify`, `installSkills`) — `addMcpServer()` / `verifyMcpServer()` in
`src/service/service.ts` — so a chat install cannot drift from a form-driven one.

The skill wizard has the same hand-off in the other direction: when `gallery.install` answers
`kind: 'manual'` — no `SKILL.md` could be resolved, usually because the entry does not carry the
folder and the GitHub listing was rate-limited — the footer swaps *Install* for **Fix with AI**.
That button prefills the composer (`skillAiPrompt()` in `src/renderer/skillWizard.ts`) with the
skill, the repository, the source page, the site recipe and the failure reason, and asks for the
file to be found and installed with `skill_install`. Nothing is sent: the user still presses
Enter, so the model call only happens when they ask for it.

The same two lists are reachable without opening Settings: the **Gallery** tab in the main area
mounts the skills & MCP catalog card, and its **Installed** pane shows what the catalog has
actually put on this machine — every server with its transport, tool count and connection state,
every skill with its source and the folder it lives in. The pane paints from the same service
state as the settings section, so it is never a stale copy; *Reload* re-reads the servers in
place, and *Remove* arms on the first click and acts on the second. `npm run smoke` drives it: it
switches to `Installed`, asserts both groups and the rows they list, then switches back to
`Browse`.

`npm run smoke` asserts the panel renders in a real Electron window (headings present, no
renderer errors), alongside the markdown/chart check.

## RPC surface

| Method | Params | Result |
| --- | --- | --- |
| `mcp.list` | `{}` | `{ servers: McpServerStatus[] }` — state, identity, exposed tools |
| `mcp.reload` | `{}` | `{ servers: McpServerStatus[] }` — reconnect from the current config |
| `skill.list` | `{ cwd? }` | `{ skills: SkillInfo[] }` |
| `skill.reload` | `{ cwd? }` | `{ skills: SkillInfo[] }` — forgets the cache and rescans |
| `skill.read` | `{ name, cwd? }` | `{ skill: SkillInfo, content }` — the raw playbook |
| `skill.author` | `{ name, body, description?, cwd? }` | `{ skill, content, created, skills }` — rewrites an installed playbook where it lives and rescans; a new name is created in `~/.beecode/skills` |
| `skill.remove` | `{ name, cwd? }` | `{ removed: string, skills: SkillInfo[] }` — deletes the skill folder and rescans |
| `skill.promote` | `{ name, cwd?, overwrite? }` | `{ name, path, skills: SkillInfo[] }` — copies a project skill into `~/.beecode/skills` and rescans |

## Code map

| File | Role |
| --- | --- |
| `src/service/mcp/client.ts` | JSON-RPC client: stdio framing, streamable HTTP, SSE parsing |
| `src/service/mcp/manager.ts` | connection lifecycle, statuses, tool → `ToolDefinition` projection |
| `src/service/skills/store.ts` | root discovery, front-matter parsing, prompt rendering |
| `src/service/skills/package.ts` | referenced-file check, the missing-scripts warning and the `.beecode-skill.json` provenance sidecar |
| `src/service/skills/review.ts` | `reviewSkill` — the deterministic half of a review: findings plus the playbook text |
| `src/service/tools/skills.ts` | the `skill` and `skill_review` tools |
| `src/shared/defaults.ts` | `normalizeMcpServers`, `normalizeSkills`, default config |
| `src/shared/protocol.ts` | config + RPC types |
| `src/shared/bridge.ts` | `RENDERER_METHODS` — the renderer may call the RPC methods above |
| `src/renderer/panels.ts` | `renderIntegrations` — the MCP & skills section, the server editor and the inline skill editor |
| `src/renderer/main.ts` | passes the config into the panel and re-reads `mcp.list` after a save |
| `src/renderer/skillWizard.ts` | the install wizard: the three steps, `freshlyInstalled()` / `splitInstalled()` narrowing and the picker behind *Install another* |

| `src/service/skills/store.ts` | discovery roots, the root fingerprint and the rescan on change; `create()` writes an authored skill, `author()` rewrites an installed one where it lives |
| `src/service/tools/mcpAdd.ts` | the `mcp_add` tool: paste → save → connect → report |

beeCode also *serves* one MCP server of its own: `dist/help-mcp.js` answers
`help_topics`, `help_search` and `help_read` from the same catalogue the in-app Help tab
renders. It is a plain stdio process with no Electron in it, so it can be registered
here or in any other client — see [help.md](help.md).
