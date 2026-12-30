# Plan: generative UI — an OpenUI-style DSL for beecode

Goal: the model emits a small component DSL and beecode paints it, so a reply can carry
interactive output (a chooser, a reviewable diff, a plan to approve) instead of prose.

In-tree and OpenUI-*inspired*, not vendored: the grammar and the component registry live in
`src/shared/`, the paint side lives in `src/renderer/`, and no runtime dependency is added.

## Status

**Phases 1-6 are implemented.**

- Phase 0 did not run as written: there is no network in this workspace, so nothing about
  the OpenUI packages is verified. The grammar was *ported*, not vendored — `uiLang.ts` is
  a dependency-free lexer and recursive-descent parser written from the shape described
  above, which is all the later phases assumed anyway.
- `src/shared/uiLang.ts` parses the DSL — assignments, named and positional arguments,
  references by name, comments, multi-line arrays — and answers `{ ok: false, error }` with
  a line number instead of throwing.
- `src/shared/uiRegistry.ts` declares the components once: `Stack`, `Callout`, `Table`,
  `List`, `KeyValue`, `Tabs`, and the two that collect input — `Choice` (pick one) and `Ask`
  (one line of text). The markup, `uiPrompt()` and a widget's form all come from that
  declaration: a `UiFormSpec` says which prop names the field, its type and whether it is
  required. `Tabs` paints as native `<details>` panels, so a transcript widget keeps no
  state of its own and needs no script.
- `src/shared/uiCompile.ts` compiles a tree to escaped markup with its stylesheet inlined
  (every selector prefixed `ui-`) and never emits a `<script>` *from the tree*. A tree that
  collects input also returns the `submit` schema its markup implies — one field per form
  component, the field name checked against the submit sink's own rule and a duplicate
  refused, so the schema can never promise a field the page does not render. `uiDocument`
  wraps the same markup in a full page for a promoted slate and emits
  `<script src="ui-runtime.js" defer>` — the bundled runtime that collects the form and posts
  `{ submissionId, fields }` to the page's own `.../submit` path — only when there is a form
  to submit, so a display-only page carries no script tag at all.
- The `ui` fence is dispatched in `renderMarkdown` beside `renderChart`, and painted only
  when the fence has closed. While it is still streaming — and when it does not compile — the
  transcript keeps its `<pre>` and adds the reason underneath, never a blank. A fence that does
  not compile is also handed back to the model in the same turn: the reply is kept, the entry is
  annotated, and the compiler error returns as a user message — capped at `MAX_UI_RETRIES` (2)
  per message, after which a stubborn model ships its source. A widget that collects
  input is refused there outright: the transcript can paint it but cannot post anything back,
  so `renderUiFence` says where it can run instead of painting a dead form.
- A long `ui` fence promotes through `fenceToDocument`, which compiles it and keeps the
  slate kind `html`; a `ui` fence that declares a form promotes at *any* length, because it
  has no life in the transcript at all. The document carries the `submit` schema and `live`
  when there is a form, and `SlateStore.create` records both — refusing `live` for a
  script-less kind, or when the page has neither a form nor an origin to reach. The
  `create_slate` tool sets `live` from the same rule, and `slate_submissions` reads the sink
  back into the conversation.
- Phase 6 is done: the submit runtime is a built IIFE asset (`src/runtime/uiSubmitRuntime.ts`
  → `dist/ui-runtime.js`, 1.5 kB) that the live host serves from the page's own origin
  (`script-src 'self'`) and the archive ships as `ui-runtime.js`. Nothing is inlined into the
  markup the model wrote any more.

## The wedge

Static drawing is already covered: a `chart` fence (JSON spec to SVG) and a `mermaid` fence
(diagram to SVG) are dispatched in `renderMarkdown`. A third fence that draws a nicer card
earns nothing.

What pays for a component registry is **interactive** output:

- a table with selection that reports what was picked;
- a "pick one of these" chooser;
- a plan or diff to approve or reject;
- a form whose submission reaches the session.

If the first shipped widget is another pretty card, this plan should stop at phase 2.

## Decisions taken

| Decision | Choice | Why |
|---|---|---|
| Extension mechanism | in-tree, not skill / MCP / plugin | none of the three can add a renderer; slates already own the sandboxed-document path |
| Grammar location | `src/shared/` | the service must parse the same tree the renderer paints |
| Render fn shape | pure string functions, no DOM, no React | the compile path also runs in the service, and in a browserless archive |
| Delivery | a `ui` fence in `renderMarkdown` | ephemeral, per-message, no persistence |
| Persistence | compile to an existing `html` slate | no fourth `SLATE_KINDS` entry; the archive stays a plain page |
| Prompt cost | a prompt stanza, later a skill | do not tax every request by default |

Note on precedent: `chart.ts` and `diagram.ts` are **renderer-side** only (`src/renderer/`), so
the service cannot compile a chart fence. The modules to imitate are `slateFence.ts`,
`slateApp.ts` and `slateServe.ts` — pure, shared, node-tested. Putting the registry in
`src/shared/` is what makes phase 4 possible at all.

## Where it plugs in

| Seam | Location | Use |
|---|---|---|
| Fence dispatch | `src/renderer/dom.ts:216`, branches `:241`-`:257` | add a `ui` branch next to `renderChart` |
| Transcript repaint | `src/renderer/main.ts:3863` `appendDelta`, `:3879` `body.innerHTML = renderMarkdown(accumulated)` | the reason widgets must be stateless (phase 3) |
| Live tile patch | `src/renderer/main.ts:2769` `slate.delta` handler | the existing progressive-render channel to reuse |
| Fence scanning | `src/shared/slateFence.ts` (`FenceBlock.info`, `fenceToDocument`) | shared by `AgentLoop.ts:576` and `slatePromote.ts:22` — where promotion hooks in |
| Slate kinds | `src/service/slates.ts:36` `SLATE_KINDS` | stays `markdown | html | csv` |
| Archive | `src/shared/slateApp.ts` (`SLATE_APP_SCHEMA`, `slateAppManifest`, `slateArchivePlan`) | unchanged if the entry is compiled HTML |
| Serve CSP | `src/shared/slateServe.ts` | `script-src 'none'` for a static slate; a bundled runtime needs `script-src 'self'` — the live host grants it to a form-bearing page only |
| Prompt | `src/service/llm/prompts.ts:148`-`:160` | the fence-language stanza lives here |
| Build | `scripts/build.mjs` | six esbuild targets in one `Promise.all`, then `copyAssets()` |

## Phase 0 — measure the upstream (blocking)

No network in the workspace, so nothing about the OpenUI packages is verified here. Answer
these before writing a grammar:

- Is there a parser package with **no** React dependency, and what are its own deps?
- Minified size of parser and runtime, and what a six-component `library.toPrompt()` costs in
  tokens on a realistic request.
- Is the grammar stable enough to implement from the spec rather than depend on the package?
- What does the DSL look like in its streaming, half-written state?

Outcome: either `vendor the parser` (if it is small and dependency-free) or `port the grammar`
(it is a compact assignment-based syntax, so this is realistic). Everything downstream assumes
only that the parse is dependency-free.

## Phase 1 — grammar and registry in `src/shared/`

- `src/shared/uiLang.ts` — parse a `ui` fence body to a tree, and return a typed error rather
  than throwing. Node-testable, like `chart.test.ts`.
- `src/shared/uiRegistry.ts` — components declared once: name, prop schema, `toPrompt()` text,
  and a render fn returning an HTML string. The prompt text and the renderer derived from one
  declaration is the whole point of the registry.
- `src/shared/uiCompile.ts` — tree to markup string, plus the `<style>` block the components
  need (inlined, because a served slate has no app stylesheet).
- v1 components: `Table`, `List`, `KeyValue`, `Callout`, `Tabs` — display-only, escaping on
  every value, no event handling.
- Tests: parse errors, unknown component, missing props, hostile strings (the compiler must
  escape, never trust), and a snapshot of the emitted markup.

## Phase 2 — the `ui` fence

- `src/renderer/dom.ts`: a `ui` branch beside `renderChart`. A parse failure renders the
  existing `<pre class="md-pre">` code block plus a one-line error — never a blank.
- `src/renderer/uiFence.ts`: thin wrapper over `uiCompile`, so the renderer imports shared
  code only.
- `src/service/llm/prompts.ts`: a stanza beside the chart and mermaid ones — what the fence is
  for, the component list from `toPrompt()`, and "never claim a component you did not emit".
- Gate the stanza behind the existing verbosity surface (`src/renderer/chatVerbosity.ts`) if
  the token cost from phase 0 is material.
- Tests: `markdown.test.ts`-style — a `ui` fence produces components, not code; an unknown
  component degrades to a code block; escaping holds.

## Phase 3 — streaming

`appendDelta` repaints the whole body from the accumulated text on every chunk (`main.ts:3879`),
then re-runs `decorateCopyables`. Any widget with state inside the body is destroyed and rebuilt
per chunk, so:

- Render a `ui` fence **only when the fence closes.** Until then it stays the `<pre>` it already
  is. `slateFence.ts` already implements close detection.
- Widgets in the transcript are **stateless by contract**: no open/closed state, no selection
  kept across chunks, no focus. Anything that must remember something is phase 5.
- Do not attempt keyed block diffing in `appendDelta` for this. It is a bigger change that
  belongs in its own plan.
- Live check: a real streaming turn with a 20-row table; the table must appear once, complete.

## Phase 4 — persistence, by compiling to `html`

A long `ui` fence should be promotable like a long `html` block, not left in the transcript.

- Add `'ui'` to `FenceBlock.info` and to `isSlateFenceInfo`, so `promotableFences` picks it up
  for both `AgentLoop.ts:576` and `slatePromote.ts:22`.
- `fenceToDocument` compiles the DSL to markup and returns `{ kind: 'html', content }`. **The
  slate kind does not change** — no fourth `SLATE_KINDS` entry, `slateEntryName` still answers
  `index.html`, and `slateAppManifest` / `slateArchivePlan` / `serve.mjs` need no edit.
- The compiled page carries its own inline styles and no script, so it stays inert, drops onto
  any static host, and keeps `script-src 'none'`.
- If the source is worth keeping, store it as version meta **alongside** the compiled HTML —
  never as the entry. Recompiling writes a new version, never rewrites the reviewed bytes.

## Phase 5 — interaction (implemented)

The transcript cannot hold state, and a static slate is served `form-action 'none'`
(`slateServe.ts`), so interactive widgets need the live path:

- Display-only components may compile into a static slate.
- A component that collects input compiles only into a **live** slate (`meta.live`), which
  already has declared origins, consent UI and the submit sink.
- The registry schema must therefore be richer than a props list: each component declares its
  form contribution, and the compiler returns `{ html, submit? }`, so `SlateSubmitSchema` rides
  into `app.json` exactly as it does for a hand-written form.
- The compiler must never emit a `<script>` into an inert slate.
- Fallback if phase 5 is dropped: keep `ui` display-only and route interaction through the
  existing tool/slate path.

As implemented: `Choice` and `Ask` declare a `UiFormSpec`; `uiCompile` returns
`{ ok, html, submit? }`; `uiDocument` emits `<script src="ui-runtime.js" defer>` and returns `submit`
only for a page that has a form; `promotableFences` lifts a form fence at any length;
`fenceToDocument` returns `{ kind: 'html', content, submit, live }`; `SlateStore.create`
takes `live` and stores the schema per version; the `create_slate` tool derives `live` from
the form, `slate_submissions` reads the results; `renderUiFence` refuses a form widget in the
transcript. No `<script>` reaches an inert slate: a display-only widget still compiles to
markup alone.

## Phase 6 — bundle the runtime into the archive (implemented)

Only if someone needs to regenerate outside beecode. Precedent exists: `SLATE_SERVE_SCRIPT` is
a dependency-free `.mjs` string constant written out and spawned for real by
`slateServe.test.ts`.

- A seventh esbuild target, `format: 'iife'`, minified, no DOM at import time; inline it via a
  `text` loader from a generated file, not a template literal (machine output contains
  backticks). Note `build.mjs` runs all targets in one `Promise.all`, so this needs a two-pass
  build and `--watch` propagation.
- Pin `runtime.version` in `app.json`; refuse to recompile source newer than the bundled
  runtime.
- Keep validation frozen: a runtime bump must not loosen the `submit` schema of a form already
  collecting data.

**As implemented.** `src/runtime/uiSubmitRuntime.ts` is the runtime as ordinary TypeScript;
`scripts/ui-runtime.mjs` builds it as the seventh esbuild target (`iife`, browser platform,
minified) in a first pass and exposes its text as `ui-runtime:text` — a virtual module the
second pass resolves, from the built file for the app and from source for the tests, so both
embed identical bytes. The live host serves `slate://live/<session>/<id>/ui-runtime.js` only
for a GET of the hosted slate's own version and only when that version declared a form
(`slateRuntimeAllowed` in `src/main/slate/liveRuntime.ts`); everything else is a 404, and every
live slate without a form keeps an inline-only `script-src`. A version is stamped
`runtime: UI_RUNTIME_VERSION` when it is written with a form, the stamp rides into
`app.json` as `runtime: { version, file }`, and a build refuses to package a version stamped by
a newer runtime. The archive plan ships `ui-runtime.js` beside the page, which the packaged
host already serves from its own folder.

## Rules to hold

- The registry is one declaration; prompt text and rendering never drift.
- Compile in `src/shared/`, paint in `src/renderer/`; no DOM in the compiler.
- Escape every model-supplied value; a parse error degrades to a code block, never a blank.
- Entry = compiled HTML, `script-src 'none'` for static slates, no script in an inert slate.
- Transcript widgets are stateless; state lives in a live slate.
- No new runtime dependency, and no React in the compile path.

## Open items

- Is the DSL exposed to the model always, or only on a surface where a widget is expected?
- Does a `ui` fence belong in the transcript at all, or only in a tab, given the repaint model?
- What is the actual token cost of a realistic component library (phase 0)?
- Do the first components earn their keep — i.e. is any of them more than a prettier card?

## Done when

- A `ui` fence in a reply paints real components, and survives streaming to a closed fence.
- The registry is one file, and its `toPrompt()` text is what the prompt actually carries.
- A long `ui` fence promotes to an `html` slate that opens, exports and serves unchanged.
- A `ui` fence that asks the reader promotes at any length into a **live** slate, and the
  answer arrives as a submission instead of staying in the page.
- A packaged form slate carries `ui-runtime.js` beside its page and serves it from the same
  origin, so the answer still arrives off a static host.
- `npm run check` passes and no runtime dependency was added.
