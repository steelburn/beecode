# The Windows driver

`HelperDriver` is the layer that actually touches the user's desktop: it enumerates
windows, walks the UI Automation tree, moves the pointer, types, presses chords and takes
screenshots. This page is about **how that driver is built and why** — the process model,
the protocol, the guards in front of a click and the limits it
does not pretend to overcome.

The *permission* side of the same feature (who may drive what, the approvals, the audit
trail) lives in [desktop-permissions.md](desktop-permissions.md). Read that page first if
the question is "should this be allowed"; read this one if the question is "how does it
work".

## Where it sits

```
desktop_* tool  →  DesktopController  →  DesktopDriver  →  HelperDriver  →  beecode-desktop-helper.exe
                   (policy + audit)      (Windows |          (scripts)         (child process)
                                          cua-driver | mock)
```

| File | Responsibility |
| --- | --- |
| `src/service/tools/desktop.ts` | The 13 tool definitions the model calls, arg parsing, result shaping |
| `src/service/desktop/controller.ts` | Target resolution, policy decision, audit, driver call |
| `src/service/desktop/helperDriver.ts` | The driver: window, input and UI Automation parts, plus the pointer marker |
| `native/desktop-helper/` | The Rust helper that makes the Win32 and UI Automation calls |
| `src/service/desktop/cuaDriver.ts` | The same interface over an external `cua-driver` MCP server, so one driver serves all three platforms |
| `src/service/desktop/cuaRuntime.ts` | Detects that binary and runs upstream's installer / uninstaller for install, update, reinstall and remove |
| `src/service/desktop/helperClient.ts` | Keeps the helper process running and speaks its protocol |
| `src/service/desktop/mockDriver.ts` | Deterministic driver used off Windows and in tests |
| `src/service/desktop/types.ts` | `DesktopDriver`, `WindowInfo`, `UiNode`, `ElementSelector`, `clampSize` |
| `src/renderer/cuaDriverCard.ts` | The Settings → Desktop card: status line, the four buttons, the streaming output |

The service picks the implementation once (`Service.deviceDriver()`) and nothing above the
interface knows which one is in use — that is what lets it run on a machine that is not
Windows:

| `desktop.driver` | On Windows | Off Windows |
| --- | --- | --- |
| `helper` (default) | `HelperDriver` | `CuaDriver` if `cua-driver` is on `PATH`, else `MockDriver` |
| `cua` | `CuaDriver` | `CuaDriver` |
| `mock` | `MockDriver` | `MockDriver` |

## Managing the cua-driver binary

Nobody has to fetch it by hand. **Settings → Desktop → Cua driver** shows whether this
machine has one — and which version, and where — and carries the buttons:

| Button | What it runs |
| --- | --- |
| **Use the CUA driver** | Installs `cua-driver` when it is missing, then saves `desktop.driver`
| | as `cua`. One click; the driver is swapped inside the live controller, so no restart — and
| | the `desktop_*` tools that are already registered follow it (see below). |
| **Install** / **Update** | `https://cua.ai/driver/install.ps1` (Windows) or `install.sh`. Upstream
| | keeps versions side by side and retargets one link, so the script is idempotent and
| | running it again *is* the upgrade. |
| **Reinstall** | The same script again, for an install that broke. |
| **Remove** | `uninstall.ps1` / `uninstall.sh` with `CUA_DRIVER_RS_UNINSTALL_FORCE=1`, so nothing
| | waits for a prompt nobody is there to answer. |

Runs are non-interactive (`CUA_DRIVER_NO_CONNECT`, `CUA_DRIVER_NO_TEST`), stream their output
into the card and re-read the machine afterwards: an installer that exits 0 without leaving a
binary, or an uninstaller that exits 0 with the binary still there, is reported as a failure
rather than a success. The same surface is on the protocol as `desktop.cua` and
`desktop.cua.run` with a `desktop.cua.progress` event, both allowlisted in `shared/bridge.ts`.

The card itself is `cuaDriverCard(cb)` in `src/renderer/cuaDriverCard.ts`, mounted by
`src/renderer/panels.ts` as `{ ...cb, cuaDriverCurrent, cuaDriverUse }`: `cuaDriver`
(`desktop.cua`) and `cuaDriverRun` (`desktop.cua.run`) come from the Settings callbacks object
that `main.ts` builds, while `cuaDriverCurrent` (the draft's `desktop.driver`) and
`cuaDriverUse` (save the draft with the driver set to `cua`) are added at the mount, because
the panel is the one holding the draft. The card is rebuilt on every Settings repaint, so its
`desktop.cua.progress` handler is released by a `MutationObserver` when the card leaves the
document rather than by a paint hook. Every member of `CuaDriverCallbacks` is `optional`: one
that is not passed leaves a button that does nothing and an error nowhere, so check the mount
when the card looks dead.

The driver is swapped *inside* the controller rather than by building a new one. The tool
registry captures the controller object when it is built, so a fresh controller left every
registered `desktop_*` tool calling the previous driver: Settings reported `cua` while the
tools still drove Windows. `DesktopController.useDriver` replaces the driver in place, drops
the window handles the old one produced and disposes it — the CUA adapter holds an MCP
connection to a spawned `cua-driver`, which has to be released before that binary is replaced
or removed.

A `desktop` block written straight into `~/.beecode/config.json` — a hand edit, or another
tool rewriting the file — is adopted the same way instead of waiting for the next start: the
service watches the file (`src/service/configWatch.ts`) and rebuilds the controller when the
block differs from the one in force. Only that block is taken from the file, since the rest of
the document may be stale against the running service; a key the edit leaves out (`"driver"`
alone, say) keeps its current value. The app's own save path, `config.set`, is unchanged and
still wins.

The card is honest about the one case it cannot fix: a machine with neither PowerShell nor
`bash` + `curl` gets the upstream one-liner to paste, instead of a run that would fail.

## The cua-driver adapter

[trycua/cua](https://github.com/trycua/cua) ships `cua-driver`, an MCP server that moves the
pointer, types, reads the screen and takes screenshots on macOS, Linux and Windows.
`src/service/desktop/cuaDriver.ts` spawns it over stdio and maps its tools onto the same
`DesktopDriver` interface, so the tools, the controller, the desktop policy and the audit
record are unchanged: a `desktop_invoke` still goes through the same approval, and the driver
still never decides whether an action is allowed.

Two consequences are worth knowing. The adapter is a *foreign* process on the user's
machine, so it is only used when it is installed and asked for — it is never downloaded. And
because it is a real MCP server, the same `cua-driver` can also be wired into the
**MCP & skills** section as a server; that path is not the desktop driver, so its tools
(`mcp__cua-driver__*`) sit outside the `desktop_*` policy and are pinned against
auto-approval — see [computer-use-review.md](computer-use-review.md).

### The surface it speaks

Only what `cua-driver` 0.84 publishes. The installer ships 0.84.1, whose four tools are
`apps`, `computer`, `browser` and `recording`; the adapter uses the first two and nothing
else. `apps {}` lists the apps that own visible windows, frontmost first, and selects one
(`apps {select: pid}`); `computer {}` then observes that app — the windows it owns, a
numbered view of the frontmost one and a screenshot. `computer {actions: [...]}` executes a
batch against the view just handed out, so every action costs one observe first and carries
the single-use view id the driver returns in `_meta`. That id, like the screenshot, is not
text, which is why `McpCallResult` keeps the raw content `blocks` alongside the flattened
`text`.

Three habits of the driver shape the code around it:

- the `Windows: {...}` table is printed on the **first** observe of a selection and omitted on
  every later view of the same app, so the adapter keeps that table per app — without it a
  handle could not be resolved to a title and bounds once a second view arrives;
- an app that cannot be captured (a service window, say) answers `preview unavailable`
  instead of a view, so `foregroundWindow()` walks past it to the next app and `listWindows()`
  skips it rather than failing the whole list;
- the surface has no focus, resize or launch-with-arguments call, no function keys and no
  chords beyond `ctrl+a`/`s`/`z`/`f`; those raise `CuaCapabilityError` naming what the driver
  does offer, and `close` presses the window's own Close button, falling back to a dialog's
  Cancel button and then to Escape so a modal can still be dismissed.

Input is the part of the surface that takes the most translation:

- the client runs `cua-driver mcp --foreground`. Without the flag the driver accepts a batch
  and reports it applied while moving nothing — background delivery is a different mode, not
  a faster one.
- a batch is 0.84's shapes: `{insert: "text"}` types at the caret, `{key: "enter"}` and
  `{shortcut: "save"}` are plain strings (a nested map is rejected as `invalid type: map`),
  and an empty `insert` is skipped here because the driver answers it with "empty insertion"
  and no view to continue from.
- `{click: {point}}` is counted in view pixels from the window's own top-left corner, so a
  screen point is translated to the window origin and one outside the window is refused with
  the rectangle it missed rather than being sent to click something else.
- two refusals earn exactly one retry with the fresh view the refusal hands back: a stale
  view, and a window that shifted under the driver ("pixels changed").

A window owned by `ApplicationFrameHost.exe` is a packaged (UWP) app — Calculator, Settings,
Store apps — and the host's image matches none of their policy rules. The frame's child
process belongs to the real app, so that hop is read once per window through
the helper's `childPid` request (the same lookup `HelperDriver` relies on), cached, and substituted
before the policy sees the window: a Calculator window reports `CalculatorApp.exe`, matches a
`calculator` rule, and is found by `listWindows({exe: ['CalculatorApp.exe']})` — the exe
filter has to observe the frame hosts for exactly that reason, since the app list itself
names only the host.

## One resident helper

`beecode-desktop-helper.exe` is a small Rust program that the service starts on the first
desktop action and keeps running. Each request is one JSON line on its stdin and each reply one
JSON line on its stdout. User text travels only as JSON values, so it is never part of a command
line or a script.

`helperClient.ts` restarts the helper after a crash, a hang or an unreadable reply, and never
resends a request that may already have run. The binary is looked for in
`BEECODE_DESKTOP_HELPER`, then the installed app's resources, then
`native/desktop-helper/target/release` (`npm run helper:build`).

It replaced a driver that launched PowerShell for every action; `desktop.driver: "windows"` in a
saved config is read as `"helper"`. Measurements are in
[native-driver-plan.md](native-driver-plan.md).

## Guards in front of input

* The target window must be in the foreground, otherwise nothing is sent.
* A click or drag point must lie inside the window frame and the pixel must belong to that
  window. A covered window is raised once, then refused.
* Typing stops if the window loses focus partway.
* A key chord that cannot be parsed sends nothing.
* A cloaked window (another virtual desktop, or a suspended app) is refused.

## Identity

Store apps are hosted by `ApplicationFrameHost.exe`. The helper reports the process of the
app's child window instead, so permission rules match the real app. The cua adapter asks the
helper for the same thing.

## Screenshots

`PrintWindow` captures one window, covered or not. Cloaked, minimized, hidden, off-screen and
all-black results are refused by name. An app that stops drawing while covered (Chromium does)
can yield a blank white image that is reported as success.

## Limits

* Apps running as administrator do not accept input from a normal process.
* A window that appears more than 2 seconds after its launcher exits can be misreported.
* The helper is unsigned, so antivirus software may flag it.

## Working on it

Change the Rust code in `native/desktop-helper/src`, run `cargo test` there and
`npm run helper:build`. The live checks `scripts/verify/verify-helper-*.mjs` drive the real
desktop and are not part of `npm run check`.
