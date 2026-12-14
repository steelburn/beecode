# Help: one catalogue, two surfaces

The beeCode manual is written **once** and read two ways:

| Surface | Who reads it | How it is reached |
| --- | --- | --- |
| **Help tab** | the person in front of the app | the `?` in the topbar, `Ctrl+Shift+H`, or the tab strip once it is open |
| **Help MCP server** | any MCP client — beeCode's own agent included | `node dist/help-mcp.js`, over stdio |

Both render `src/shared/helpTopics.ts`. A topic added there appears in the tab, in
`help_topics`, in `help_search` and as a resource — with no second place to edit. No other
module in the app carries help prose.

## The catalogue

```ts
export interface HelpTopic {
  id: string;              // slug: the tab's selection, help_read's argument, the resource URI
  title: string;
  category: HelpCategory;  // 'Getting started' | 'Working with beeCode' | 'Extending beeCode' | 'Reference'
  summary: string;         // one sentence, shown in the list and in every search hit
  keywords: string[];      // words a search should match on beyond the title and the body
  body: string;            // Markdown
}
```

Bodies are Markdown, rendered by `renderMarkdown` (`src/renderer/dom.ts`) in the tab and
returned verbatim by the MCP server. Keep to headings, lists, tables, fenced code and
blockquotes — that is what the renderer understands — and keep every claim checkable
against the code: the *Keyboard shortcuts* topic is a claim about `src/renderer/main.ts`.

`src/shared/helpSearch.ts` owns the search rules for both surfaces:

- a query is split into lowercase words; **every** word must appear in a topic (title,
  keywords, summary or body), so a second word narrows instead of widening;
- a title match scores 12, a keyword 6, the summary 4, and each body occurrence 1 (capped
  at 5) — a topic *about* the word outranks one that merely uses it;
- ties keep catalogue order, which is roughly "start here first";
- an empty query returns nothing, not everything;
- a hit carries the first body line that matched, trimmed to 160 characters.

## The Help tab

`src/renderer/helpPanel.ts` builds the card: the topic list on the left (grouped by
category, filtered as you type), the article on the right. Selecting a topic and typing a
search are local state in the card closure, so a repaint from the service cannot lose the
reader's place; the article keeps showing the last topic opened while a search filters the
list.

Unlike the Settings dialog it is a **main-area tab**, a singleton beside the gallery:

- `HELP_TAB` (`src/renderer/docTabs.ts`) is the tab id; `mainArea.ts` paints the card when
  it is active and gives it a close button like the gallery's;
- `src/renderer/helpTab.ts` remembers — in `beecode.help.open` / `beecode.help.return` —
  whether the tab exists and whether it was the tab on screen, so it survives a restart;
- the `?` button (`#open-help`) and `Ctrl+Shift+H` are a **toggle**: pressed again while
  the help is on screen they take the tab away, exactly as the tab's own Close does;
- `src/renderer/styles/35-help.css` is the styling, imported from `styles.css`.

## The MCP server

`src/helpmcp/server.ts`, bundled to `dist/help-mcp.js` (esbuild, CJS, Node builtins only) —
it is spawned as its own process and must start immediately.

```
node dist/help-mcp.js [--transport=stdio]   # also: --help, --version
```

`npm run help:mcp` runs the built bundle. The transport is newline-delimited JSON: one
JSON-RPC message per line in, one per line out, and **nothing else on stdout** — a stray
`console.log` would corrupt the session, so diagnostics go to stderr.

### Tools

| Tool | Arguments | Result |
| --- | --- | --- |
| `help_topics` | `category?` | JSON array of `{ id, title, category, summary }` |
| `help_search` | `query`, `limit?` (default 10) | JSON array of `{ id, title, category, summary, snippet }` |
| `help_read` | `id` | JSON `{ id, title, category, summary, body }` |

All three are annotated `readOnlyHint`, `idempotentHint`, `destructiveHint: false`,
`openWorldHint: false`: help changes nothing and reaches nothing.

An unknown tool is a JSON-RPC error (`-32602`); a *bad argument* is a tool error
(`isError: true` in the result) so the agent can read the message and retry. "No topic
matches" is an answer, not an error.

### Resources

Every topic is also an MCP resource at `beecode-help://<id>` (`mimeType: text/markdown`),
listed by `resources/list` and readable with `resources/read`. An unknown URI answers
`-32002`.

### Protocol

`initialize` echoes the client's `protocolVersion` when it is one the server knows
(`2024-11-05`, `2025-03-26`, `2025-06-18`) and otherwise answers `2024-11-05`; it reports
`serverInfo.version` from `package.json`. Notifications are never answered — including an
unknown method sent without an id, which is silent by spec. A malformed line is `-32700`,
an unknown method with an id is `-32601`.

### Registering it

In beeCode — `~/.beecode/config.json`:

```json
{
  "mcpServers": {
    "help": {
      "enabled": true,
      "transport": "stdio",
      "command": "node",
      "args": ["D:/path/to/beecode/dist/help-mcp.js"]
    }
  }
}
```

The agent then sees `mcp__help__help_topics`, `mcp__help__help_search` and
`mcp__help__help_read`. Any other MCP client takes the same command.

## Code map

| File | Role |
| --- | --- |
| `src/shared/helpTopics.ts` | the catalogue: categories, topics, `findHelpTopic` |
| `src/shared/helpSearch.ts` | tokenising, ranking, the snippet, the tab's filter rule |
| `src/helpmcp/server.ts` | the MCP server: `handleMessage`, `respondToLine`, `runStdio`, the CLI |
| `src/renderer/helpPanel.ts` | the Help card: list, search box, article |
| `src/renderer/helpTab.ts` | the persisted open/return flags |
| `src/renderer/docTabs.ts` | `HELP_TAB` — the tab id |
| `src/renderer/mainArea.ts` | paints the card when the tab is active; the tab button and its ✕ |
| `src/renderer/main.ts` | the topbar `?`, `Ctrl+Shift+H`, restoring the tab at launch |
| `src/renderer/styles/35-help.css` | the styling |

## Tests

| Suite | What it pins |
| --- | --- |
| `src/shared/helpSearch.test.ts` | catalogue integrity (unique ids, known categories, no empty body), the ranking rules, the snippet |
| `src/helpmcp/server.test.ts` | the handshake, the three tools, the resource URIs, notifications staying silent, the stdio framing — plus a drift guard: the tools the server advertises must be the ones the `help-mcp` topic documents |
| `src/renderer/helpTab.test.ts` | the persisted flags, including a window with storage disabled |

`npm run smoke` also drives the real Electron window: it opens the Help tab from the topbar,
asserts the topic list and an article render, searches, and closes the tab again.
