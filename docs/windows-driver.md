# The Windows driver

`WindowsDriver` is the layer that actually touches the user's desktop: it enumerates
windows, walks the UI Automation tree, moves the pointer, types, presses chords and takes
screenshots. This page is about **how that driver is built and why** — the process model,
the script delivery, the injection surface, the guards in front of a click and the limits it
does not pretend to overcome.

The *permission* side of the same feature (who may drive what, the approvals, the audit
trail) lives in [desktop-permissions.md](desktop-permissions.md). Read that page first if
the question is "should this be allowed"; read this one if the question is "how does it
work".

## Where it sits

```
desktop_* tool  →  DesktopController  →  DesktopDriver  →  WindowsDriver  →  runPowerShell
                   (policy + audit)      (Windows |          (scripts)         (child process)
                                          cua-driver | mock)
```

| File | Responsibility |
| --- | --- |
| `src/service/tools/desktop.ts` | The 13 tool definitions the model calls, arg parsing, result shaping |
| `src/service/desktop/controller.ts` | Target resolution, policy decision, audit, driver call |
| `src/service/desktop/windowsDriver.ts` | Every Windows-specific script (windows, UIA, pointer, keys, screenshots, launch) |
| `src/service/desktop/cuaDriver.ts` | The same interface over an external `cua-driver` MCP server, so one driver serves all three platforms |
| `src/service/desktop/cuaRuntime.ts` | Detects that binary and runs upstream's installer / uninstaller for install, update, reinstall and remove |
| `src/service/desktop/powershell.ts` | The shared P/Invoke prelude and `runPowerShell` |
| `src/service/desktop/mockDriver.ts` | Deterministic driver used off Windows and in tests |
| `src/service/desktop/types.ts` | `DesktopDriver`, `WindowInfo`, `UiNode`, `ElementSelector`, `clampSize` |

The service picks the implementation once (`Service.deviceDriver()`) and nothing above the
interface knows which one is in use — that is what lets it run on a machine that is not
Windows:

| `desktop.driver` | On Windows | Off Windows |
| --- | --- | --- |
| `windows` (default) | `WindowsDriver` | `CuaDriver` if `cua-driver` is on `PATH`, else `MockDriver` |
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
`[BeeNative]::ChildPid` (the same one the Windows driver makes), cached, and substituted
before the policy sees the window: a Calculator window reports `CalculatorApp.exe`, matches a
`calculator` rule, and is found by `listWindows({exe: ['CalculatorApp.exe']})` — the exe
filter has to observe the frame hosts for exactly that reason, since the app list itself
names only the host.

## One process per action

There is no resident helper process and no native addon. Each action spawns
`powershell.exe`, hands it a self-contained script, and reads the result back as JSON. The
P/Invoke surface is compiled inside that script with `Add-Type`, so every script carries
exactly the API surface it needs.

The trade-offs are deliberate:

* **Nothing to orphan.** If the service is killed mid-action, Windows reaps the child; there
  is no daemon holding a desktop handle that a restart has to clean up.
* **The script always matches the code.** No compiled helper can go stale against the
  TypeScript that generated it, and there is no separate binary to version, sign or ship.
* **A bad script cannot take the service down.** A crash is a non-zero exit and a stderr
  string, not a segfault in the service.
* **The cost is cold start.** Every action pays a PowerShell launch (and `Add-Type`
  compilation) — hundreds of milliseconds, growing with the prelude. That is acceptable
  because desktop actions are human-paced: an agent that clicks roughly as fast as a person
  is already fast. It would not be acceptable for a per-keystroke API, and the driver is not
  used as one.

## How a script reaches PowerShell

`runPowerShell(script, { timeoutMs, signal })` writes the script to a temp `.ps1` file named
with a `randomUUID`, spawns it, and deletes it in a `finally`:

```js
'powershell.exe',
['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
{ windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
```

Every flag earns its place:

| Flag | Why |
| --- | --- |
| `-NoProfile` | A user profile (aliases, `$ErrorActionPreference`, `Set-StrictMode`) must not change driver behaviour |
| `-NonInteractive` | A script that prompts must fail instead of hanging until the timeout |
| `-STA` | UI Automation is COM and needs a single-threaded apartment; without it client calls fail |
| `-ExecutionPolicy Bypass` | The temp script is unsigned and lives in `%TEMP%` |
| `-File` | See below |

**Why a file and not `-EncodedCommand`.** Base64 of UTF-16 inflates a script by ~2.67×, and
Windows caps a process command line at 32767 characters. Once the P/Invoke preludes and the
body are added up, the encoded form exceeds that and `spawn` fails with `ENAMETOOLONG` —
after the *prelude grew*, not before, so this was a real break and not a hypothetical. The
temp file is written with a **UTF-8 BOM**, because Windows PowerShell 5.1 otherwise decodes
it as ANSI and mangles non-ASCII window titles and typed text.

The child runs on **Windows PowerShell 5.1**, not `pwsh`: `UIAutomationClient`,
`System.Windows.Forms` and `System.Drawing` are present there without any module install,
which is the whole point of not requiring a PowerShell 7 setup step.

Output contract:

* The script's last line is JSON; `parseJsonOutput` trims to it and parses.
* A script may `throw` — that becomes a non-zero exit and `PowerShellError(message, stderr)`,
  so the model sees the reason rather than an empty result. Where a failure is *expected to
  be handled* (`desktop_set_value` falling back is one) the script returns
  `{ ok: false, detail }` instead and the tool reports it normally.
* `timeoutMs` defaults to 20s and is raised per call for UIA-heavy work (45s for the
  UI-tree walk, invoke and set-value paths, and 30s for screenshots). The timeout kills the
  child and rejects with a message that says so; the abort signal likewise cancels a
  session.

## Injection: three separate surfaces

User text reaches PowerShell, so each way it can arrive is closed independently.

1. **The script body.** `psLiteral` wraps a value in single quotes and doubles any `'`
   inside it, so the classic `''; Remove-Item …` cannot terminate the literal. Handles are
   not quoted but validated as integers by `handle()` first.
2. **`SendKeys` text.** SendKeys gives `+ ^ % ~ ( ) { } [ ]` special meaning, so
   `escapeSendKeys` escapes them inside `{ }`.
3. **Key chords.** `assertSafeKeyChord` accepts only `^`, `%`, `+` modifiers followed by a
   whitelisted key name, refuses anything over 64 characters or outside printable ASCII, and
   refuses an empty chord. A chord is never passed through `escapeSendKeys` — it *is*
   syntax, and it is validated as such.

Coordinates are rounded and checked with `Number.isFinite` before they are interpolated.

## Identity: why a packaged app is not `ApplicationFrameHost`

Policy is decided per **process image**, so the driver has to report the real application,
not the window's owner. For Win32 apps those are the same thing. For a packaged (UWP) app
they are not: the visible top-level frame belongs to `ApplicationFrameHost.exe`, and the app
lives in a child process behind it. Trusting the frame's owner would collapse every packaged
app into one identity — granting Calculator would grant Settings.

`GetWindowThreadProcessId` on the frame gives the host; when the image is
`ApplicationFrameHost.exe` the driver enumerates the frame's child windows, takes the first
one owned by a different process, and uses **that** process for both the reported executable
and the automation root. The same rule applies in reverse to pointer input: the pixel under
the cursor is resolved to its top-level ancestor with `GetAncestor(GA_ROOT)`, never by
comparing PIDs — see the click guard below.

## The click guard

`desktop_click` is the one action that can hit anything on screen, so it is the one that
verifies the most. Each condition is a separate refusal with its own message, because the
model's next move depends on which one failed:

1. **The handle is still valid** (`IsWindow`) — a stale handle after the app closed must not
   resolve to a reused HWND.
2. **The point is inside the window frame** — an agent that computes a coordinate from a
   screenshot of a window that has since moved would otherwise click whatever now occupies
   that pixel.
3. **The window is brought to the foreground** — `AttachThreadInput` on the foreground
   thread, `BringWindowToTop`, `SetForegroundWindow`, detach — then a 200 ms settle, because
   `SetForegroundWindow` may be refused.
4. **Foreground is verified, not assumed.** If `GetForegroundWindow()` is not the target,
   the click is refused rather than delivered to another application.
5. **A minimized or hidden window is refused** rather than clicked through: a minimized
   frame can still report as foreground while the pixel belongs to whatever is on top.
6. **The virtual desktop is checked.** A window on another virtual desktop is not visible
   even though `IsWindowVisible` says it is, so the driver asks the shell
   (`IsWindowOnCurrentVirtualDesktop`) and refuses.
7. **The pixel owner is verified.** `WindowFromPoint` → `GetAncestor(GA_ROOT)` must be the
   target window; a covered window fails here instead of receiving a click meant for it.

Only then are the `SendInput` events posted. `SendInput` (not `PostMessage`) is used because
a posted click leaves the system's input state untouched and is ignored by applications that
check it; the real input queue also means the click is subject to the same rules as a human
click. Screenshot pixels and window rectangles are in screen space, which is the space
`SendInput` uses.

The same foreground guard sits in front of `desktop_type` and `desktop_hotkey`, which
activate the window first: typing into whatever happens to have focus is exactly the failure
this whole feature is supposed to avoid.

### The pointer is seen to arrive

The move before a click is not a teleport. `BeeMouse.Glide` reads where the pointer is
(`GetCursorPos`), walks it to the target in eased steps — slow at both ends, so it reads as a
hand rather than a sweep — and only then do the 150 ms settle, the `Down` and the `Up` follow.
A click that jumps leaves the click itself as the only evidence of intent, and by the time a
person registers it, it has already landed.

The travel time grows with the distance (0.9 ms per pixel) and stops at 520 ms, so a
neighbouring control is reached in a blink and a crossing of the screen is still watchable.
The last step is placed exactly on the target, and the script's own arrival check — the
pointer must now be within a pixel of `$x,$y` — is what makes the move trustworthy. That one
pixel is what the OS itself costs: `SendInput` normalises an absolute target into 0..65535 and
Windows rounds it back to a pixel, so a strict equality check failed every move on some
display layouts. A pointer further away than that is one another process moved, which is still
a refusal. `desktop.pointerGlide` in `config.json` (Settings → Desktop control turns the
pointer glide off) drops the budget to 0 and restores the instant jump for callers that must
not be slowed.

### The AI marker: a window, because the pointer cannot be restyled

The pointer that arrives is the real OS cursor, and Windows offers no way to give it a
different shape or colour for the agent. So "the agent is about to act here" is drawn by
`src/main/desktopMarker.ts`: a 148 DIP window, transparent, frameless, skipped on the taskbar,
`setIgnoreMouseEvents(true)` and shown with `showInactive()`, so it never takes focus and never
swallows the click it announces. It goes up on the target just before the travel starts and
hides again once the travel plus a short hold has passed.

The service cannot create windows, so this crosses the process line as the `desktop/marker`
host request (`HostRequests` in `src/shared/browser.ts`): the driver asks, main draws, and a
host that cannot draw is not an error — a marker is a courtesy, not part of the click. One
window is reused for every click, and it is placed with `screen.screenToDipPoint`, because
click coordinates are virtual-desktop pixels while window bounds are DIP: on a 1.5x display a
naive placement lands exactly a third of the way to the target.

What the window draws lives in `src/main/desktopMarkerPage.ts`: the ring in the kind's
accent, and inside it one glyph per action kind — the default arrow to travel, the same arrow
in another colour to click, that arrow again with a dotted trail behind it to drag, an I-beam
to type, a mouse to scroll, a keycap to press a key.
Every glyph is a cursor you already know; only the colour changes — because a red ring and a
purple ring are the same ring in one glance, which is all the marker gets, and a shape you have
never seen before explains nothing. The one exception is the trail on the drag arrow: press,
travel, release is a gesture an arrow shape alone cannot say. The six are the browser cursor's
six (`src/main/browser/agentScript.ts`), so a shape means one thing on both sides of the
browser dock, and a test compares the two sets. The kind travels with the marker
(`DesktopMarkerKind` in `src/shared/browser.ts`): the driver passes `'click'` with the click and
the invoke it announces, `'drag'` with the drag, `'type'` with a value being set or text being
typed, `'key'` with a hotkey, and a kind the page has never heard of falls back to the click
arrow instead of drawing nothing.

The actions that target a *control* rather than a coordinate raise the marker as well.
`desktop_invoke` and `desktop_set_value` resolve the selector to the element and mark the centre
of its bounding rectangle; `desktop_type` and `desktop_hotkey` mark where a keystroke lands — the
focused element when it lies inside the window, else the control that answers for the window's
text, else the window itself. That point is resolved by a script of its own, because the marker
has to arrive before the action and the acting script cannot report a point until it is already
running; and it is allowed to fail, since a missing marker beats a failed action. The frame it
tests the focused element against comes from UIA's own root, never from
`[BeeObserve]::Describe`: PowerShell is DPI-unaware, so `GetWindowRect` answers in scaled units
while UIA answers real pixels — the first version checked a physical point against a frame
two-thirds of its real size, missed the focused text box and marked the window's scaled centre.

The marker is not dropped on the target, it *travels* to it. `DesktopMarker.show` walks the
window from where it was left — or from the real pointer, on its first journey — to the target
on the pointer glide's own curve and budget: smoothstep, 0.9 ms a pixel, at least 160 ms and at
most the budget the driver hands over (`travelMs`, the same 520 `desktop.pointerGlide` uses).
On the way it draws the move arrow; only once it has landed does it swap to the glyph of the
action about to happen. That is the half the pointer glide cannot show by itself: the OS cursor
belongs to the user and Windows gives no way to restyle it, so the marker is the agent's own
cursor, and a cursor that appears on the spot explains no more than the click does. A journey
shorter than 8 DIP snaps instead — a click that follows its own last position should not crawl
for 160 ms.

`scripts/probes/probe-desktop-marker.mjs` measures what a screenshot could not show: the
crossing to the target — it starts on the point the probe hands it, is seen in more than one box,
never backs away from the target, lands on it, and only then displays the action's glyph — plus
being centred on the point at the display's scale factor, always on top, not focusable, the same
window id on a second click, invisible again when its time is up — and, per kind, which glyph the
page
actually displays (computed `display`, read back over the page, so a CSS rule that never
matched fails the probe) and that each glyph's box lands inside the 148 DIP window — one
painted outside it would be a marker nobody sees.

`scripts/probes/probe-desktop-marker-actions.mjs` covers the element- and keyboard-targeted
half. Against a WinForms form it records the marker callback and asks of each action that a mark
appeared, carrying that action's own glyph, on the control it acted on — the arrow on the button
invoked, the I-beam on the text box filled and on the one focused when typing starts, the keycap
in the window — and that a selector matching nothing leaves no mark and still fails the way it
always did.

`desktop.pointerMarker: false` (Settings → Desktop) turns the marker off and leaves the glide
in place; older configs are backfilled to `true`, since a marker is the half of a click that
says where it is going.

## Drag: one press, a travel, one release

`desktop_click` cannot draw a line. Every click is its own press and release at one point, so
an agent walking a path by clicking leaves a row of dots — which is exactly what Paint
rendered when it was asked to draw one. `desktop_drag` is the missing gesture: `BeeMouse.Drag`
presses at the first point, holds, crosses to the second in steps no wider than 6 px, and
releases there — all inside one C# call, because the button has to stay down while the
pointer travels and it cannot stay down across two PowerShell invocations.

The timing is the trick. The press is held 60 ms before the first move (an app that sees the
press and the first move in one message turn discards the stroke), each move is paced 6 ms
apart so the target's message pump keeps up, and the release waits 60 ms after the last move.
A 300 px stroke is 50 moves, roughly half a second. The pointer also glides to the press
point first, is checked to have arrived within one pixel — the same tolerance the click has,
for the same reason — and only then does the button go down: a stroke that starts wherever
the pointer happened to sit is not the stroke the agent asked for.

Both ends go through the click guard, built by `pointerGuardPs` and shared with
`desktop_click` so a second pointer gesture cannot end up guarded more loosely than the
first: each end must be inside the frame and must resolve to the target window's own pixels
by `WindowFromPoint`, the window must be foreground, visible and on the current virtual
desktop. So a drag that starts inside the window and ends over another application is
refused before anything goes down, instead of drawing into whatever is underneath.

The marker is raised at the press point and stays for the travel plus a hold, so the ring
and its arrow mark where the stroke is drawn from.

## Controls: UI Automation, not pixel hunting

`desktop_ui_tree` walks the window's automation tree and returns `UiNode`s:

| Field | Notes |
| --- | --- |
| `index` | Position in *this* snapshot — the handle for later element-targeted actions |
| `name`, `controlType`, `automationId` | Stable-ish attributes for selection |
| `enabled`, `patterns` | `patterns` lists the automation patterns the element supports |
| `value` | Current `ValuePattern`/text value where one exists |
| `bounds` | Screen rectangle, for coordinate clicks when no pattern fits |

The walk is bounded — `uiTree(handle, maxDepth, maxNodes)` clamps both to at least 1 and
stops as soon as `maxNodes` is reached — because a large app can produce tens of thousands
of nodes and a flat list of them is useless to a model with a context window.

Element-targeted actions take an `ElementSelector` (`index`, `name`, `automationId`,
`controlType`, in order of preference) and resolve it to a node by re-walking the tree in
the same script that then acts, so selection and action cannot drift apart. The resolution
is a snapshot: an `index` is only meaningful for the tree it came from, and a UI that
rebuilds itself invalidates it.

Preferring patterns over coordinates is why `desktop_invoke` and `desktop_set_value` exist
at all: `InvokePattern` and `ValuePattern` act on a control without needing it to be
visible, focused or unobstructed, and without a pointer position that could be wrong. Where
no pattern exists, the driver falls back to the element's `bounds`.

Every UIA read waits for the tree before giving up: a WinUI/XAML window answers with its root
only after it has been laid out, so `Wait-AutomationRoot` retries for 2.5 s — `ui_tree`, `find`,
`invoke`, `set_value` and `read_text` alike. When the wait runs out the error names the state
the window is actually in (`the window is minimized`, `the window is hidden`, or `the window
reports no controls yet (still being laid out, or closing)`) and says which tool resolves it,
because a message that lists all three possibilities tells a model nothing it can act on.

## Screenshots

`desktop_screenshot` renders the window frame (or the virtual screen when no handle is
given) with `System.Drawing.Bitmap` + `CopyFromScreen`, encodes PNG and returns it to the
model as an image. The tool layer clamps the dimensions with `clampSize` before the image is
attached, so a 4K window does not become a 4K payload. A frame with no visible area is refused rather
than captured as a zero-size bitmap.

Screenshots are also how the multi-modal path degrades: a model that rejects images gets
the screenshot dropped with an explanatory note instead of a failed session (see
[architecture.md](architecture.md)).

## Launching

`desktop_launch` starts a process with `Start-Process -PassThru`, keeps the PID, and returns
the resolved executable path alongside it — the path the policy matches against, so what is
reported is what was started rather than what was typed.

## Failure modes

Messages are part of the design: they tell the model whether to retry, re-list windows or
give up.

| Situation | What comes back |
| --- | --- |
| Handle no longer an open window | `window handle 1234 is no longer valid: that window is gone. Call desktop_list_windows to find its current handle` |
| Coordinate outside the frame | `point x,y is outside the window frame` |
| Another app took the foreground | `the window is not foreground, refusing to click another application` |
| Window minimized/hidden | `the window is minimized or hidden, refusing to click whatever is on screen instead` |
| Window has no automation tree | names the state — `no UI Automation tree for window handle 1234: the window is minimized\|hidden\|reports no controls yet (still being laid out, or closing)` — and points at `desktop_focus` / `desktop_list_windows`, after waiting 2.5 s for the tree |
| Window on another virtual desktop | refused with the virtual-desktop reason |
| Pixel belongs to a different window | refused — the frame is covered |
| Script threw | `PowerShellError` carrying the message line only; the position record and CategoryInfo block stay in `stderr` |
| Script ran too long | `PowerShell timed out after <n>ms`, child killed |
| Bad key chord | `Unsupported key chord: "…"` |
| Driver used off Windows | `assertPlatform` throws instead of silently no-op-ing |

## Limits it does not paper over

* **Windows only.** Off Windows the controller quietly uses `MockDriver`; the real driver's
  methods assert the platform rather than degrade.
* **Integrity levels.** UIPI blocks input and automation into a higher-integrity process: a
  non-elevated service cannot drive an elevated application's window. UAC prompts and the
  secure desktop are out of reach by design.
* **No DPI-awareness declaration.** The driver never calls `SetProcessDpiAwareness`/
  `SetProcessDpiAwarenessContext`, so coordinates come from the DPI-virtualised view of the
  PowerShell process. Single-scale setups are the supported case; mixed-DPI multi-monitor
  arrangements are unverified, and `bounds`-based clicks are where a mismatch would surface
  first.
* **One interactive session.** A disconnected RDP session or a locked workstation has no
  usable desktop for the driver to act on.
* **No automated coverage of the real driver.** The test suite runs against `MockDriver` and
  the controller's policy logic; `npm run verify:driver` and `npm run smoke` are what touch a
  real desktop. Changing a script is therefore verified by typecheck plus that manual run,
  not by an assertion — a coverage gap to keep in mind before refactoring the scripts.

## Working on it

```
npm run typecheck        # catches script-shape mistakes only in the TS around them
npm run verify:driver    # drives a real desktop and reports what worked
npm run smoke            # Electron end-to-end, includes a desktop round trip
```

When changing a script, the safest increments are: (1) run the new PowerShell by hand, (2)
put it behind the existing `assertPlatform` + handle validation, (3) keep the JSON-out
contract so `parseJsonOutput` and the tool layer need no change, (4) make every new refusal
its own message.
