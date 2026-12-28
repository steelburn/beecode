# Plan: replace the PowerShell desktop driver with a Rust helper

Goal: the fastest Windows desktop actions, with no PowerShell in the driver.
The `DesktopDriver` interface, permissions and tool behaviour stay the same.

## Where things stand (HEAD `ae6f4c7`)

Nothing below is committed.

- **Outline and tray messages:** `src/main/desktopOutline.ts`, `desktopPresence.ts` (and test),
  `src/service/tools/desktopActivity.ts`, plus edits to `main.ts`, `service.ts`, `tools/`,
  `protocol.ts`. Window and tray code has no automated test.
- **cua fixes:** `cuaDriver.ts` and its test (brings the window forward, types text sent as
  hotkeys), and a stale-handle message in `windowsDriver.ts`.
- **Rust spike:** `native/desktop-helper/` (no dependencies, hand-written Win32 bindings),
  ignored build output in `.gitignore`. It builds, and answers `list` and `foreground`.
  It is not connected to the app. Read `handle_command` for what it covers.

Baseline for listing windows: new PowerShell process 1000-1160 ms; resident compiled C#
process 42-52 ms. These are not Rust numbers. No click has been timed by stage.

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
