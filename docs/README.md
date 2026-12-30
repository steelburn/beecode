# beeCode documentation

Each subsystem has one page, written for the person who is about to change it: what it
does, where the code lives, and which rule it must keep. The [main
README](../README.md) is the tour; these pages are the detail.

## Start here

| Page | What it covers |
| --- | --- |
| [architecture.md](./architecture.md) | the three processes, the agentic loop, desktop control, subagents, forks |
| [service-protocol.md](./service-protocol.md) | every JSON-RPC method and event, over stdio and HTTP + SSE |

## Capability and permission

| Page | What it covers |
| --- | --- |
| [desktop-permissions.md](./desktop-permissions.md) | what "permitted" means, per tool and per window |
| [windows-driver.md](./windows-driver.md) | the Windows driver: UI Automation tree, input, screenshots, the cua-driver card in Settings |
| [browser.md](./browser.md) | the internal browser: tabs, session policy, the agent's handle on the DOM |
| [browser-external-signin.md](./browser-external-signin.md) | sign in with Chrome or Edge when a provider refuses the embedded browser |
| [computer-use-review.md](./computer-use-review.md) | how beeCode compares with trycua/cua and DeskDive |
| [design-review-hyperframes.md](./design-review-hyperframes.md) | how beeCode compares with Hyperframes |

## What the agent produces

| Page | What it covers |
| --- | --- |
| [slates.md](./slates.md) | generated mini-apps: versions, submissions, live reload, promotion |
| [notestore.md](./notestore.md) | the knowledge store the agent may read and never write |
| [media.md](./media.md) | speech, image generation and transcription providers |
| [media-playback.md](./media-playback.md) | the bundled media toolchain and playback |
| [voice-mode.md](./voice-mode.md) | talking to the agent: the Voices button, the Voice Gallery page, spoken replies |

## Extending it

| Page | What it covers |
| --- | --- |
| [mcp-and-skills.md](./mcp-and-skills.md) | MCP servers, skills and the gallery |
| [plugins.md](./plugins.md) | plugin folders, their manifest and lifecycle |
| [help.md](./help.md) | the help catalogue: one set of topics, two surfaces |

## Running it

| Page | What it covers |
| --- | --- |
| [housekeeping.md](./housekeeping.md) | the app's own review pass over its transcripts |
| [parallel-work.md](./parallel-work.md) | subagents and scheduled work |
| [theming.md](./theming.md) | colour schemes and the theme file |
| [startup-performance.md](./startup-performance.md) | the startup budget and how it is measured |

## Conventions

* **Line endings.** `docs/`, `src/` and `CHANGELOG.md` are CRLF. An edit that inserts bare
  LF shows the whole file up in `git diff`; one `replace(/(?<!\r)\n/g, '\r\n')` pass over the
  file puts it back, and `git diff --stat` then shows only the lines you meant to change.
* **A behaviour change updates its page.** The page is part of the change, not a follow-up.
* **Reasons, not just facts.** A rule stated without the incident that produced it gets
  "cleaned up" by the next person. Say why.
* **Screenshots** live in `docs/images/` and are regenerated with
  `npm run docs:screenshots`, at the 1x content size pinned in `src/main/docsCapture.ts`.
  Keep only the images
  the change affects.
