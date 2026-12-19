# Plugins

A plugin adds tools to the agent and nothing else. It cannot touch the desktop, the
filesystem or Chromium on its own: every call it makes goes through a permission the
manifest declares, so installing a plugin is a decision the user can actually read.

Three extension points sit beside the built-in tool catalogue:

| | What it adds | Written as | Trust boundary |
| --- | --- | --- | --- |
| **MCP servers** | third-party tools over JSON-RPC | any language, separate process | process + host config |
| **Skills** | instruction playbooks the model loads on demand | `SKILL.md` | prompt only, no code |
| **Plugins** | native tools with file/host access | CommonJS module, no build step | in-process, permission-gated |

A plugin is the right choice when a tool needs to *do* something — read a file, print a
PDF, write a workbook — and the work is small enough not to deserve its own process.

## Starter plugins

Four plugins are bundled with the build (`src/plugins/builtin`) and active by default:

| Plugin | Tool | What it does | Permissions |
| --- | --- | --- | --- |
| `pdf-viewer` | `pdf_open` | Opens a PDF in the internal viewer window (reused per file), optionally at a page. Read-only, never prompts for approval. | `files:read`, `pdf:view` |
| `pdf-generator` | `pdf_generate` | Renders Markdown or an HTML document to a PDF through Chromium `printToPDF`. A3/A4/A5/Letter/Legal/Tabloid, landscape, background printing, margins. | `files:read`, `files:write`, `pdf:render` |
| `table-export` | `excel_export` | Writes rows (arrays or objects) or a CSV/TSV string to a real `.xlsx` — OOXML, frozen bold header, column widths, no dependency. A `.csv` path falls back to delimited text. | `files:write` |
| `ocr` | `ocr_image`, `ocr_screen` | Reads the text out of an image — screenshot, photo, scanned page — and off the screen: `ocr_screen` captures a window and reads it in one step, so there is no PNG to manage. `tesseract` first (looked up on `PATH`, in the install folders and via `TESSERACT_PATH`), a 2x refinement pass when its first attempt is weak, then the Windows OCR engine, and only when those come up short the vision model; `engine: "local"` never calls the model, `engine: "llm"` skips the local tiers. | `files:read`, `llm:invoke`, `desktop:capture` |

They exist to be read as much as used: each one is ~150 lines and shows the whole
contract (manifest, `activate`, schema, permission use, in-band errors).

## Configuration

`plugins` lives in `~/.beecode/config.json`:

```json
{
  "plugins": {
    "enabled": true,
    "allowExternal": true,
    "dirs": [],
    "disabled": ["pdf-generator"]
  }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch. Off registers no plugin tools at all. |
| `allowExternal` | `true` | Load user plugins from `dirs`. Off keeps only the bundled starters. |
| `dirs` | `[]` | Plugin roots; relative paths resolve against the working directory. Empty means `~/.beecode/plugins` (`BEECODE_HOME` is honoured). |
| `disabled` | `[]` | Plugin ids that are loaded but left inactive. |

The same switches are exposed in the UI: the **Plugins** card in the settings dialog's
**MCP & skills** section lists every plugin
with its source (`builtin` / `user`), permissions, contributed tools and load error, and
toggles it on or off. Toggling writes `disabled` to `config.json`, so the panel and the
file never disagree.

## Writing a plugin

A user plugin is a folder — no build step, no `npm install`:

```
~/.beecode/plugins/md-stats/
├─ plugin.json
└─ plugin.js
```

`plugin.json` is the manifest; `main` names the entry point (default `plugin.js`):

```json
{
  "id": "md-stats",
  "name": "Markdown stats",
  "version": "1.0.0",
  "description": "Counts lines, words and headings in a Markdown file.",
  "author": "you",
  "api": 1,
  "main": "plugin.js",
  "permissions": ["files:read"]
}
```

`plugin.js` is CommonJS and exports `activate(api)`:

```js
module.exports = {
  activate(api) {
    api.registerTool({
      name: 'md_stats',
      description: 'Summarise a Markdown file: lines, words, headings.',
      mutating: false,                    // mutating tools go through the approval gate
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: 'File to inspect.' } },
        required: ['path'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const text = await api.fs.readText(ctx, String(args.path));
        const lines = text.split(/\r?\n/);
        return { content: `${lines.length} lines` };
      },
    });
  },
};
```

A ready-to-copy version is in `resources/sample-plugin/`, and installing it is one step in
the app: open the **Skills & plugins** card and either drop the plugin folder (or a `.zip`
of it) on the **Plugins** drop zone, or press **Choose folder…** / **Choose .zip…** and pick
it. `plugin.install` copies the plugin into the first configured plugin root
(`~/.beecode/plugins` by default) under its manifest `id`, switches `plugins.allowExternal`
on when it was off — otherwise nothing would load — and reloads the host, so the tools are
there without a restart.

A drop may carry several folders and archives. One that is refused (no `plugin.json`,
malformed manifest, an id that cannot name a folder, an entry point the plugin does not
ship) is reported back by path with its reason and the rest still install, so a bad item in
a multi-file drop does not cost the good ones. Installing the same `id` again replaces the
folder, which keeps a stale file from a previous version from lingering in it.

From a shell it is still just a copy, followed by **Reload** in the Plugins card (or the
`plugin.reload` RPC):

```powershell
Copy-Item -Recurse resources\sample-plugin "$env:USERPROFILE\.beecode\plugins\md-stats"
```

### The `api` object

| Member | Purpose |
| --- | --- |
| `api.manifest` | The normalized, read-only manifest. |
| `api.registerTool(tool)` | Adds a tool. Duplicate names inside one plugin throw; a name already in the core catalogue is dropped with a warning instead of shadowing it. |
| `api.fs.resolve(ctx, path)` | Absolute path, resolved against the session cwd. |
| `api.fs.assertWrite(ctx, path)` | Runs the write policy **without** writing: call it before you create a directory or hand a path to a host method, so a denied path touches nothing. |
| `api.fs.readText` / `readBuffer` | Read a file — needs `files:read`. |
| `api.fs.writeText` / `writeBuffer` | Write a file — needs `files:write`. A `.pptx` / `.docx` / `.xlsx` / `.pdf` written here is stamped with the user as author as it lands, and a leaked library author comes back as a warning on the tool result. |
| `api.host.call(method, params)` | Call an Electron host method — each method needs its own permission. |
| `api.log.info` / `warn` / `error` | Messages prefixed with the plugin id. |

`ctx` is the tool context handed to every handler (`cwd`, `mode`, `workspaceRoots`,
`signal`, session ids). Pass it to `api.fs` and `api.host` — never build your own.

### Document provenance

A plugin that writes a `.pptx`, `.docx`, `.xlsx` or `.pdf` does not have to think about
metadata: `api.fs.writeBuffer` and `api.host.call('pdf/render', …)` stamp the file as it lands
— `dc:creator` and `cp:lastModifiedBy` become the signed-in user (Microsoft account display
name, else the configured `documentAuthor`, else the OS account name), `dc:title` is taken
from the document's own first heading when absent, and `app.xml` is refreshed instead of
shipping the library's stale copy. The stamp is idempotent, so writing a file twice costs one
rewrite. If a known vendor fingerprint (`python-pptx`, `python-docx`, `openpyxl`,
`Steve Canny`, `Microsoft Macintosh PowerPoint`) survives the write, the tool result carries a
warning naming the file — the model is told, instead of a clean `{ "ok": true }` being handed
back.

### Tool names

`^[a-zA-Z0-9_-]{1,64}$`, and the `mcp__` prefix is reserved. Prefer a distinct prefix
(`md_`, `acme_`) so a plugin never collides with a core tool or a future starter.

### Permissions

| Permission | Gates |
| --- | --- |
| `files:read` | `api.fs.readText` / `readBuffer` |
| `files:write` | `api.fs.writeText` / `writeBuffer` / `assertWrite`, and `api.host.call('pdf/render', …)` |
| `pdf:view` | `api.host.call('pdf/open', …)` |
| `pdf:render` | `api.host.call('pdf/render', …)` — the write also needs `files:write` |
| `llm:invoke` | `api.llm.complete` — see [The model](#the-model) |
| `desktop:capture` | `api.desktop.capture` — see [The screen](#the-screen) |

Anything not in this list is dropped at load time, so a typo in `permissions` narrows
access rather than widening it. Calling a gated function without the permission throws —
which the host turns into a failed tool result for the model, not a crash.

File access is not a bypass of the desktop policy: `api.fs` runs the same
`PolicyEngine.evaluateFile` check as the built-in `read_file` / `write_file` tools, so a
workspace-only policy applies to plugins too. Host calls are audited with action
`plugin`; every plugin tool call is audited under its own name.

A host method that writes is not a way around that: `pdf/render` demands `files:write`
on top of `pdf:render`, and `pdf_generate` calls `api.fs.assertWrite` before it creates
the target directory, so a denied path is refused before anything reaches the disk.

### The model

| Member | Notes |
| --- | --- |
| `api.llm.available` | False when no model is configured, or the manifest does not declare `llm:invoke`. Check it before offering a model-backed tool. |
| `api.llm.model` | The model id the host would call, for meta and logs. |
| `api.llm.complete(request, ctx)` | `{ system?, prompt, images?: [{ mime, data }], maxTokens?, temperature? }` in, `{ text, truncated, finishReason? }` out. `truncated` means the model stopped at `maxTokens` and `text` is only a prefix — a transcript that lost its tail should say so rather than look complete. |

`api.llm` is small on purpose. It runs on the preset the calling session uses (the tool
context carries the session id) and returns plain text: no streaming, no tool calls, no
conversation history — a plugin cannot take over the agent loop, it can only ask the model
about its own input. `images` are base64 payloads without the `data:` prefix, and the model
has to support vision; that call fails in band when it does not, so a plugin must degrade
instead of assuming it worked. The `ocr` starter uses exactly that: local OCR first, the
model only when nothing readable came out, and `engine: "local"` to refuse the model
outright.

### The screen

`api.desktop` is capture-only: a plugin can look at a window the policy already permits,
but it cannot click, type or close anything. `capture` goes through the same
`DesktopController` as `desktop_screenshot`, so `evaluateDesktop('screenshot', …)`, the
audit entry and the driver are the ones the agent uses — a plugin gets no quieter path to a
window. With neither `app` nor `handle` the service captures the window in the foreground,
and refuses with a message when there is none rather than picking one.

The `ocr` starter pairs the two halves of the screenshot workflow: `ocr_screen` captures a
window, writes the PNG into a temp directory, runs the OCR chain on it and removes it again,
so "read what is on that window" is one tool call and no file to clean up.

### The OCR chain

Both tools run the same tiers, and each one is where it is because of measurements on real
screenshots:

1. `tesseract` — resolved beyond `PATH`: `TESSERACT_PATH`, then the Program Files /
   LOCALAPPDATA install folders, then `where`/`which`. The Windows installer does not touch
   `PATH`, and a silently dead tier 1 costs 2-3x the latency *and* accuracy.
2. tesseract again, with `--psm 11`, when the first pass reported word confidence under 70.
   `psm 11` ("sparse text") keeps the regions `psm 3`'s page segmentation drops — measured,
   it recovers 426 → 585 characters on a chat-window screenshot. On an image small enough for
   it to pay off — up to 600k pixels, which stands in for "text rendered small" — the retry
   runs on a 2x copy, the cheapest accuracy win tesseract has: 7 px text went from 8.4% to
   1.0% character error. Above that the copy is skipped (on a 1200x760 screenshot it cost
   1.7 s more and read *less*) and the retry stays at native size. `ocr_screen` asks for
   `psm 11` on the first pass as well — a window is sparse text, a scanned page is not.
3. `Windows.Media.Ocr` — nothing to install, the best recall on a real UI, about a second a
   call.
4. the configured model — the only tier that reads 11 px dense text correctly, and the only
   one that costs tokens.

Escalation stops at the first *trustworthy* result (enough text, confidence ≥ 55), and the
chain reports the **best** attempt rather than the last: confidence ≥ 55 wins outright, ≥ 40
still beats an engine that reports no confidence at all, and length only breaks the tie —
text too thin to be a reading cannot win on confidence alone. A model answer cut off by
`maxTokens` comes back flagged (`truncated`), and the tool output says so instead of passing
a half screen off as a whole one; a model that spends the whole budget thinking and writes
nothing is reported as a budget problem, not as a blank screenshot.

### Host methods

| Method | Params | Result |
| --- | --- | --- |
| `pdf/open` | `{ path, page?, title? }` | `{ ok, path, title?, error? }` — shows the PDF in the viewer window. |
| `pdf/render` | `{ path, html, pageSize?, landscape?, background?, marginsMm?, title? }` | `{ ok, path, bytes?, error? }` — writes the PDF, stamped with the user as author; `title` becomes the PDF title and `path` must be absolute. |

## Lifecycle and failure handling

Loading happens once, at service start, before the tool registry is built:

1. **Discover** — bundled definitions first, then each `<dir>/<id>/` that has a
   `plugin.json`.
2. **Validate** — id (lowercased, `^[a-z0-9][a-z0-9-]{1,39}$`, 2-40 kebab-case
   chars), version (`0.0.0` when absent), entry point. The entry point must resolve
   **inside** the plugin directory; the check compares path segments, so a sibling such
   as `md-stats-evil` cannot stand in for `md-stats`. A bad manifest shows up as a
   plugin with an `error` and no tools; it never blocks startup.
3. **Activate** — `activate(api)` runs only for enabled plugins. A throwing `activate`
   is caught and recorded the same way.
4. **Reload** — `plugin.reload` (config change, UI button) deactivates everything —
   `deactivate()` is called if the plugin exported one — and repeats the sequence.

At call time a handler that throws yields
`Plugin "<id>" failed in <tool>: <message>` with `failed: true`. The agent loop keeps
running, so a broken plugin costs one tool call, not the session.

## RPC surface

| Method | Params | Result |
| --- | --- | --- |
| `plugin.list` | — | `{ plugins: PluginInfo[] }` |
| `plugin.setEnabled` | `{ id, enabled }` | `{ plugins: PluginInfo[] }` |
| `plugin.reload` | — | `{ plugins: PluginInfo[] }` |
| `plugin.install` | `{ paths: string[] }` | `{ installed: string[], skipped: { path, reason }[], allowExternal, plugins: PluginInfo[] }` — copies a plugin folder or `.zip` in and reloads |

`PluginInfo` carries `id`, `name`, `version`, `description`, `author`, `source`
(`builtin` / `user`), `path`, `enabled`, `permissions`, `tools` and `error`.
