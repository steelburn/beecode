# Computer-use review: trycua/cua and DeskDive vs. beeCode

A review of two open-source computer-use projects and what beeCode should take from
them — either as a drop-in integration or as patterns to copy into our own desktop
layer.

Sources reviewed (README + agent-facing docs only; no code audit):

- <https://github.com/trycua/cua> — `README.md`, `libs/cua-driver/README.md`,
  `libs/cua-driver/docs/mcp-protocol-and-skills.md`
- <https://github.com/lymvista/DeskDive> — `README.md`, `skills/deskdive/SKILL.md`

## 1. The two projects

### trycua/cua — MIT, Rust core, ~36k stars

Not one product but an ecosystem, and the parts differ a lot in relevance to us:

| Component | What it is | Relevance to beeCode |
| --- | --- | --- |
| **Cua Driver** | Background computer-use driver. Speaks **MCP over stdio**; drives native apps on macOS, Windows and Linux. Background delivery lets the agent work *without moving the pointer or taking focus* "when the app and platform support it" (see their platform-support matrix). Permission modes: `standard`, `bounded` (only tools/resources in a reviewed capability manifest), `unrestricted` (needs `--dangerously-bypass-approvals`). | **High** — it is the cross-platform answer to our Windows-only driver, and it is MCP, which we already consume. |
| **cua-perception** | Optional, explicitly installed extension that adds visual perception/grounding. Upstream marks it *frozen: no new work*. The default driver is MIT and ships no model artifacts. | Medium — validates a "vision fallback" idea, but not a dependency to take. |
| **Cua SDK + `cua` CLI** | One API across local runtimes, images and sandboxes; Python (`cua`), TypeScript (`@trycua/cua`), Rust (`cua-sdk`); embedded or via a shared `cua daemon`. | Low/medium — a clean model of "driver process + client SDK", which is roughly our service/transport split. |
| **Lume / Cua Spaces** | macOS/Linux VMs and "Spaces" on computers you own (`cua-spacesd`). | Medium (later) — an isolation target for autonomous sessions. |
| **Cua Bench, CUA-S1** | Benchmark harness and a model. | Medium — the *harness* idea is worth copying (see §5, P2-4). |
| **Computer History** (macOS preview) | Session record / inspect / replay / delete. | **High** — we have audit logs but no replayable recording of what the agent saw. |

### lymvista/DeskDive — MIT OR Apache-2.0, Rust, ~2.9k stars, ~17 MB single binary

An OpenAI-Skydive-style *agent* (voice + screen, any model, local-first) rather than a
driver, but it exposes its desktop layer over MCP and its safety design is the most
interesting part for us.

- **Surface:** single binary, `deskdive doctor --json` for readiness, `deskdive mcp`
  printing a non-destructive stdio MCP config (as easy as 1M-context MCP wrappers,
  newline-delimited JSON-RPC).
- **MCP tools:** `desktop_observe`, `desktop_act`, `overlay_annotate`, `session_status`,
  `session_resume`, `session_stop` — i.e. a *session* abstraction, not one tool per
  action. Observations carry a revision/hash so a stale frame cannot be acted on.
- **Model routing:** fast/reason profiles in TOML, Gemini Live / DeepSeek / Ollama /
  gateways; fully offline path with local Whisper.
- **Safety model (the good part):**
  - *deadband* — a human moving the mouse/keyboard mid-run pauses the agent;
  - **double-Esc kill switch**, plus a clickable `Stop` on the desktop overlay;
  - a local **`Confirm action?`** gate for destructive actions, rendered on a desktop
    HUD the user has to physically click;
  - the HUD is **excluded from capture**, so the agent never sees its own prompt.
- **Distribution:** ships an agent `SKILL.md` that installs the binary and wires the MCP
  config without touching existing provider settings — the pattern our `mcp_add` tool
  and help topics already follow.

## 2. Where beeCode stands today

Facts from this repo, for the comparison:

- **Desktop tools (13):** `desktop_list_apps`, `desktop_list_windows`, `desktop_launch`,
  `desktop_focus`, `desktop_close`, `desktop_ui_tree`, `desktop_invoke`,
  `desktop_click`, `desktop_resize`, `desktop_set_value`, `desktop_type`,
  `desktop_hotkey`, `desktop_screenshot`.
- **Driver seam:** `DesktopDriver` (`src/service/desktop/types.ts`) —
  `listWindows`, `foregroundWindow`, `resolveWindow`, `activate`, `close`, … — with
  `WindowsDriver` (PowerShell per action, UI Automation first, click guard,
  per-window screenshots) and `MockDriver`.
- **Platform gate:** the driver is chosen in `src/service/desktop/controller.ts` as
  `options.driver === 'mock' || process.platform !== 'win32' ? new MockDriver() : new
  WindowsDriver()`. **On macOS/Linux beeCode can only pretend to drive a desktop.**
- **Permissions:** `docs/desktop-permissions.md` — deny by default, double evaluation,
  approval previews, redaction, audit; `autoApproveTools` in the agent config can
  pre-approve named tools.
- **MCP client:** `src/service/mcp/{client,manager}.ts` — external servers surface as
  `mcp__<server>__<tool>`; anything not carrying `annotations.readOnlyHint` goes through
  the approval gate, read-only tools skip it (`src/service/mcp/client.ts:130`).
- **Browser:** CDP-driven with an **AI cursor overlay** on web pages and an annotation
  flow — i.e. the overlay machinery exists, it just stops at the browser boundary.

## 3. Integration routes

### Route A — register them as MCP servers (hours, no code)

Both projects are MCP servers, and we already have a first-class MCP client, a tool to
add servers from chat, and a gallery. Users can therefore get cross-platform desktop
control *today* by adding one of:

```json
{
  "mcpServers": {
    "cua-driver":  { "command": "cua-driver", "args": ["mcp"] },
    "deskdive":    { "command": "deskdive", "args": ["mcp"] }
  }
}
```

They then appear as `mcp__cua-driver__*` / `mcp__deskdive__*` next to our
`desktop_*` tools.

What this costs us, honestly:

1. **Their tools bypass our policy interior.** Approval happens at the MCP gate, not in
   `PolicyEngine`. Per-app allow rules, redaction policy and `docs/desktop-permissions.md`
   guarantees do not apply — a single `autoApproveTools` entry makes a whole external
   desktop server promptless.
2. **A server's own `readOnlyHint` is trusted.** `desktop_observe` and friends are
   plausibly marked read-only, so observation would skip the gate. That is acceptable;
   the risk is a server that marks something like `desktop_act` read-only.
3. **Two input paths on Windows.** Their injector and our `WindowsDriver` both exist;
   the user's "which app is the agent driving" story gets muddier.
4. **Version/quality drift** — the driver is not a dependency we pin or test.

So: fine as an *opt-in experiment*, not as the shipped answer.

### Route B — a `DesktopDriver` adapter over Cua Driver (the real integration)

Implement `DesktopDriver` on top of `cua-driver mcp` (stdio session per host) and select
it for non-Windows platforms. This is the single highest-value item in this review:

- **macOS + Linux desktop control** without writing an injector per OS, keeping *our*
  policy, approval previews, redaction and audit as the outer ring.
- The adapter is small because the seams already align: `listWindows` /
  `foregroundWindow` / `resolveWindow` / `activate` / `close` / UI tree / invoke /
  click / type / screenshot map one-to-one onto Cua Driver's observation + action
  surface.
- Desktop state stays addressable by our handle contract; the adapter owns the
  translation to Cua Driver's ids and refuses to re-resolve a stale handle.

Open questions to settle before building: what background delivery actually buys on
Windows (do we want it for `desktop_type` to stop stealing focus?), how Cua Driver's
permission modes compose with ours (`bounded` + a generated capability manifest could
be driven straight from our policy document), and whether the daemon model fits the
service lifetime.

### Route C — copy the patterns, depend on nothing

Independent of A and B, DeskDive's safety design and Cua Driver's permission model are
directly liftable into our own layer. See the backlog below.

## 4. Gap analysis

| Capability | Cua Driver | DeskDive | beeCode today | Verdict |
| --- | --- | --- | --- | --- |
| Cross-OS desktop driver | ✅ macOS/Windows/Linux | ✅ Linux/macOS/Windows | ❌ Windows only (`MockDriver` elsewhere) | **Gap — P0** |
| Focus-safe ("background") delivery | ✅ where supported | – | ❌ `activate()` forces `SetForegroundWindow` | Gap — P1 |
| Policy interior for desktop | ✅ `bounded` capability manifest | safety gate | ✅ deny-by-default + previews | **We lead** |
| Per-app policy + redaction | – | – | ✅ | **We lead** |
| Human-takeover detection | – | ✅ deadband pause | ❌ | Gap — P0 |
| Kill switch | approvals flag | ✅ double-Esc + overlay Stop | ❌ (cancel is in-app only) | Gap — P0 |
| On-screen confirmation | – | ✅ `Confirm action?` HUD, HUD excluded from capture | ❌ (approval lives in our UI, another window away) | Gap — P1 |
| Desktop annotation overlay | – | ✅ `overlay_annotate` | ⚠️ browser only (`browserAnnotation.ts`) | Gap — P1 |
| Session record / replay | ✅ Computer History | session resume/status/stop | ⚠️ audit + screenshots, no replay | Gap — P2 |
| Vision fallback when UIA has no node | frozen perception ext. | ✅ model-grounded | ❌ UIA/coordinate only | Gap — P2 |
| Diagnostics | doctor/readiness | ✅ `doctor --json` | ⚠️ `manual:check` / smoke | Gap — P3 |
| Sandbox/VM isolation for autonomy | ✅ Lume / Spaces | – | ❌ | Gap — P3 |
| Eval harness for desktop reliability | ✅ Cua Bench | benchmarks in README | ⚠️ `notepad.live.test.ts` only | Gap — P3 |

## 5. Prioritized backlog

### P0 — safety and reach

1. **Kill switch + human-takeover pause.** Global emergency hotkey (double-Esc, tested
   against the focus-stealing path) and an idle-input check before every mutating
   action: if real input arrived within the deadband window, pause and require resume.
   Touchpoints: `src/service/desktop/controller.ts` (gate before dispatch),
   `src/service/desktop/powershell.ts` (input-idle query alongside the existing script
   delivery), host-side global shortcut registration.
2. **Non-Windows driver.** Either Route B (Cua Driver adapter) or a native macOS/Linux
   driver behind the same `DesktopDriver` interface; also make the mock fallback an
   explicit, visible "no desktop control on this platform" state rather than a silent
   mock.

### P1 — the desktop answer to our browser overlay

3. **On-screen HUD for approvals and "what the agent is about to do".** Reuse the AI
   cursor overlay from the browser layer on the desktop: draw the target rectangle for
   a click, keep the HUD out of `desktop_screenshot`, and let a destructive-action
   approval be confirmed on the desktop with a physical click. This closes the
   attention gap where the user must switch to our window to say yes.
4. **Tighten the MCP desktop path.** Allowlist which servers may have `readOnlyHint`
   honoured, warn when a server's tool names look like desktop control, and make
   `autoApproveTools` refuse entries from `mcp__*` desktop-class servers unless
   explicitly acknowledged. This is what makes Route A safe to recommend.
5. **Background delivery where the platform allows it.** Stop forcing foreground for
   `desktop_set_value`/`desktop_invoke` paths that UIA can do off-screen, and measure
   how much `activate()` can be dropped before `desktop_type`/`desktop_hotkey` stop
   working.

### P2 — leverage

6. **Session recording and replay** (`Computer History` idea, our shape): per-session
   timeline of observations (screenshot + UIA snapshot + revision) and actions, with a
   replay view in the renderer and retention/deletion — the deterministic cousin of our
   audit log, and the thing that makes desktop failures debuggable.
7. **Vision fallback grounding.** When `desktop_ui_tree` yields no addressable node for
   a target, fall back to an annotated screenshot + a model's pick, returning a
   coordinate plus the box it came from so the approval preview stays honest.
8. **Bounded mode from the policy document.** Generate a reviewed capability manifest
   per session (allowed apps × actions) and use it both to gate our tools and to
   configure an external driver's `bounded` mode.

### P3 — infrastructure

9. **`doctor --json`-style desktop readiness probe** folded into `manual:check`:
   permissions, injection rights, screen recording consent, DPI/scale sanity, driver
   version, UIA availability.
10. **A desktop eval harness** (mock-driven, deterministic) covering the action set
    against fixture UIA trees, with a small live suite — the closest thing to Cua Bench
    that fits our `scripts/test.mjs` tiers.
11. **Sandboxed autonomous sessions** (Lume/Spaces-style VM or a second desktop
    session) for the "run it overnight" case.

## 6. Licensing and risk notes

- Cua Driver core and the default driver are **MIT** (36k-star repo, active). Lume and
  the sandbox pieces should be checked separately per package before use.
- DeskDive is **MIT OR Apache-2.0**; the GitHub API reports Apache-2.0, the README
  documents the dual license (`LICENSE-MIT`, `LICENSE-APACHE`).
- Neither is a dependency we would vendor; both are MCP binaries a user installs. Our
  own `mcp_add` gallery entry + help topic is the right delivery vehicle, with the
  wording that desktop control through them is **not** covered by our policy guarantees
  until §5.4 lands.
- Never enable `unrestricted`/`--dangerously-bypass-approvals`. We do not ship a mode
  that disables our approval gate, and we should not document one for them.

## 7. Recommendation

1. Ship **Route A** behind a gallery/help entry, with the P1-4 hardening, so users on
   macOS/Linux get working desktop control now.
2. Build **Route B** as the strategic item: it is the cheapest credible path to
   cross-platform `desktop_*` tools that stay inside our permission model.
3. Copy the **safety** ideas (P0-1, P1-3) regardless — they are small, local, and they
   are what makes an agentic desktop trustworthy rather than merely capable.

## 8. What shipped

**Route A — the drop-in, hardened.** `src/shared/mcpDesktop.ts` recognises a desktop-driving
MCP server from its tool vocabulary (`click`, `type_text`, `screenshot`, window tools), a
`desktop_*`-style family prefix, or a server named after a known driver, and answers the three
questions the rest of the code asks: is its `readOnlyHint` honoured, may it be auto-approved,
what does the panel say. `McpManager` flags such a server; `ToolDefinition.neverAutoApprove`
closes both the `agent.autoApproveTools` path and the "always allow" prompt option;
`trustReadOnlyHint: true` on that server is the opt-out; the server card under **MCP & skills**
carries the notice.

**Gallery and help.** `src/service/galleryCurated.ts` serves two locally authored entries
(`mcp:cua-driver`, `mcp:deskdive`) with `source: 'beecode'` in front of the snapshot, with paging
across the join and a fallback that still shows them when the snapshot is unreachable;
`gallery.list` accepts `source: 'beecode'`. The `computer-use` help topic ("Driving the desktop")
documents all three routes and where the approval gate sits.

**Route B — the prototype.** `src/service/desktop/cuaDriver.ts` implements `DesktopDriver` over
`cua-driver mcp` through the existing `McpClient`, using the published 28-tool manifest
(aliases for older spellings), structured payloads rather than parsing the driver's prose,
`capabilities.activate: false` so `desktop_focus` is refused, and explicit refusals for
`launch`/`close`. `desktop.driver: 'cua'` selects it; `deviceDriver()` falls back to the platform
gate when it is neither configured nor installed, and the Windows driver stays the default.

**Tests.** `src/shared/mcpDesktop.test.ts`, `src/service/desktop/cuaDriver.test.ts` (against a
fake MCP client), `src/service/galleryCurated.test.ts`.

**Still open from §5:** the double-Esc kill switch, the human-takeover pause, approvals in the
desktop HUD instead of the window, session record/replay, vision fallback grounding, a
`doctor --json`-style readiness probe and the desktop eval harness.
