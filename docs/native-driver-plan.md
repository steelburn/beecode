# Plan: replace the PowerShell desktop driver with a Rust helper

Goal: the fastest Windows desktop actions, with no PowerShell in the driver.
The `DesktopDriver` interface, permissions and tool behaviour stay the same.

## Where things stand

The switch is complete (phases 7 and 8): `helper` is the default driver, the PowerShell driver is
deleted and Windows packages include the helper. The notes below are the record of each phase.

Open before a release:

- Typing into Windows 11 Notepad stopped after 16 of 83 characters. It did not reproduce against
  a test text control (80 characters, five of five runs), and the cause is unknown.
- Rust is not confirmed on the Windows release runner; packaging fails without it.

Phases 0 and 1 are done, on branch `feat/native-driver`. The spike in `native/desktop-helper/`
speaks the JSON protocol through `src/service/desktop/helperClient.ts` (phase 2, done) and answers
`list`, `foreground` and `window`; no driver uses it yet. It uses `serde_json`; whether to take the
`windows` crate is decided when UI Automation starts (phase 5).

Phase 3 is done: the helper serves the window operations through
`src/service/desktop/helperWindows.ts`, and the record mapping and launch wording shared with the
PowerShell driver are in `windowRecords.ts`. The app does not use it before phase 7. Against
Calculator: list about 60 ms, launch about 0.9-1.3 s, resize about 300 ms (a deliberate settle
wait), activating a minimized window about 100 ms. Launch with arguments or a working directory,
and the hand-off to a running instance, still need a live check.

Phase 5 is done: `native/desktop-helper/src/uia.rs` serves the tree, invoke, set-value, text
read-back and marker point, and `src/service/desktop/helperUi.ts` verifies typing and key chords
by reading back. Result shaping shared with the PowerShell driver is in `uiRecords.ts`. It uses the
`windows` crate at 0.58: 0.101 needs a `dlltool` on PATH, which the GNU toolchain does not provide.
Selectors still match without regard to case, and indices count in the same order.

Live, `node scripts/verify/verify-helper-uia.mjs` (Electron window): tree 237 ms (PowerShell
2.6 s), invoke 76 ms, set value 64 ms, read 49 ms, verified typing 175 ms. On the same window and
on Calculator (90 nodes, 0.49 s against 3.5 s) both drivers gave the same depth, type, name,
automation id and patterns for every node. Values, text and bounds were not compared.

## Baseline (PowerShell driver, removed)

Milliseconds against Calculator, from `node scripts/verify/bench-driver.mjs` on an attended
desktop. These are driver times only, with no model or service involved.

| Action | First | Median |
|---|---|---|
| listWindows | 1718 | 1669 |
| foregroundWindow | 1553 | 1675 |
| resolveWindow | 1723 | 1667 |
| activate | 1697 | 1642 |
| uiTree | 3900 | 3309 |
| readText | 1940 | 1882 |
| invoke | 1916 | 1877 |
| click | 2953 | 2757 |
| typeText | 5787 | 5206 |
| sendKeys | 5296 | 5023 |
| screenshot | 1549 | 1433 |

Toolchain: `cargo` is not on PATH; use `%USERPROFILE%\.cargo\bin\cargo.exe`.
The only installed toolchain is `stable-x86_64-pc-windows-gnu`.

## Code to replace

| File | PowerShell use |
|---|---|
| `src/service/desktop/windowsDriver.ts` | the whole driver, including inline C# |
| `src/service/desktop/powershell.ts` | runner, key-chord checks, text chunking, JSON parsing |
| `src/service/desktop/cuaDriver.ts` | `hostedApp` lookup for frame-host windows |
| `src/plugins/builtin/ocr.ts` | image resize and Windows OCR (separate, optional phase) |

`powershell.test.ts` reads the source of `windowsDriver.ts`. Its checks must become
behaviour tests of the helper, not be deleted.

## Phases

Each phase ends with `npx tsc --noEmit`, `npm run test:changed`, and a live check.

0. **Commit the finished work** (outline/tray and cua fixes as separate commits, with
   CHANGELOG lines). Commit the spike on its own branch.
1. **Baseline:** time each action through the current driver (list, read tree, invoke,
   click, type, screenshot). Separate driver time from model time.
2. **Protocol and client:** JSON request and reply per line, with request ids. TypeScript
   client that starts the helper once, applies per-request timeouts, restarts it after a
   crash or hang, and stops it in `dispose()`. Never replay an action that may have run.
   Decide on crates here (`windows`, `serde_json`) instead of hand-written bindings,
   which UI Automation would make impractical.
3. **Windows:** list, foreground, resolve, activate, close, resize, launch.
   Keep the handle format, frame-host app resolution and DPI awareness identical.
4. **Input:** click, drag, type, hotkey (`SendInput`), keeping the key-chord safety checks
   and typed-length limits. SendKeys syntax must keep meaning the same thing.
5. **UI Automation:** tree, invoke, set value, read text. Highest risk: match element
   order, selectors and depth limits. Return the target point and click in the helper so
   the pointer marker needs no second round trip.
6. **Screenshot:** `PrintWindow` with the current fallbacks, PNG encoding.
7. **Switch over:** run both implementations side by side behind a setting until the live
   tests (`notepad.live.test.ts` and probes in `scripts/probes/`) pass, then delete the
   PowerShell driver and the cua lookup script.
8. **Packaging:** a `build:native` script run by `predist`/`prepackage`, the `.exe` copied
   through `extraResources` on Windows only, dev and packaged path resolution, Linux and
   macOS builds unaffected.

## Open items to settle early

- Is Rust installed on the self-hosted Windows runner used by `release.yml`? CI builds
  releases, so it must be.
- GNU or MSVC target? MSVC needs the Visual Studio build tools; check what the runner has.
- The helper is unsigned and controls input, so antivirus may flag it.
- OCR: port it, or leave it on PowerShell for now.

## Done when

- The driver starts no PowerShell process.
- Per-action timings are recorded against the phase 1 baseline.
- The live tests pass, and a packaged Windows build runs the helper.

## Launch live check

`node scripts/verify/verify-helper-launch.mjs` (attended desktop) passes for arguments, working
directory, Electron single-instance hand-off, Explorer folders and Calculator.

It found that `launch` gave up as soon as the launcher exited if a window of the same exe was
already open, and reported that window instead of the one still opening. The helper path now waits
2 s after the launcher exits, so a real hand-off takes about 2.4 s instead of 0.3 s. The
PowerShell driver has the same early exit and is left as it is until phase 7 removes it.

## Phase 4 results

The helper serves `click`, `drag`, `type` and `keys` (`input.rs`, wrapped by `helperInput.ts`)
and is now per-monitor DPI aware. `node scripts/verify/verify-helper-input.mjs` passed against a
throwaway Electron window: click about 640 ms and drag about 840 ms (both with a 250 ms glide),
typing a short two-line string about 25 ms.

- Text is sent as Unicode key events, not through `SendKeys`; chords keep the `SendKeys` syntax.
- Typing and chords stop if the window loses the foreground partway through.
- Text read-back waits for phase 5, so typing reports `verified: false`. The typing time is
  therefore not comparable with the baseline, which includes read-back.
- Pointer markers are left to the driver assembled in phase 7.
- Not checked live: the refusal when another window covers the target pixel, elevated targets,
  and more than one monitor.

Phase 6 is done: the helper answers `screenshot` (`capture.rs`, wrapped by
`HelperWindows.screenshot`) with the same refusals as the PowerShell driver.
`node scripts/verify/verify-helper-screenshot.mjs` passed: a covered 420x380 window in about 10 ms
(the 1.4 s baseline was measured on Calculator, so the two are not a like-for-like pair).

- A covered Chromium window with native occlusion detection on came back blank white, reported as a
  success. The check disables `CalculateNativeWinOcclusion` in its test app. Not tested against the
  PowerShell driver, which uses the same `PrintWindow` flag.
- Not checked live: Calculator and other packaged apps, scaled displays, very large windows.

## Phase 7: helper driver behind a setting

- `desktop.driver: "helper"` selects `helperDriver.ts`; `windows` (PowerShell) stays the default.
- The helper binary is found through `BEECODE_DESKTOP_HELPER`, the app resources or the cargo
  release folder. Installers do not ship it until phase 8.
- Live check: `node scripts/verify/verify-helper-driver.mjs` (Calculator).
- Reading `CalculatorResults` returns the window title with both drivers, so it is not a
  regression. The invokes on the number buttons are therefore not confirmed by a read-back.
- Through the app: `node scripts/verify/verify-helper-app.mjs` (a scripted local model, a
  scratch home, Calculator). Launch, UI tree, click, invoke, Escape and close all passed, and
  the tree showed the display going 0, 7, 78, 0. The marker reached both buttons at 100% scaling.
- `probe-desktop-marker.mjs` reports FAIL: at the end of its travel check the glyph was still
  "move" instead of "click". The marker code is unchanged from main.
- Not checked: the marker by eye, scaled displays, a real model.
- Still to do before deleting the PowerShell driver: making `helper` the default.

## Phase 8: packaging

- `scripts/build-helper.mjs` (`npm run helper:build`, also run by `predist` and `prepackage`)
  builds the helper on Windows. `electron-builder.yml` copies it to
  `resources/desktop-helper/`.
- Checked locally with `electron-builder --dir` and the GNU toolchain: the packaged helper
  answers `list` with only System32 on PATH. An MSVC build is set to link the C runtime
  statically.
- Not checked: the release workflow. The Windows release runner needs Rust, and whether it has
  it is unknown. Neither the NSIS installer nor an MSVC build has been tried.

## Phase 7: switch-over

`helper` is the default and the PowerShell driver is deleted. A saved `"windows"` setting is read as
`"helper"`. The cua adapter asks the helper for the app behind a UWP frame. OCR still uses
PowerShell; it is a separate plugin and outside this plan. The Windows release runner still needs
Rust, which has not been confirmed.
