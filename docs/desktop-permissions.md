# Desktop permissions

beeCode can drive a real desktop, so the permission model is the product feature — not a
setting buried in a menu. **Deny by default** is the only mode.

This page covers *who* may drive what and how that is enforced. How the driver actually
executes an action — the process model, the script delivery, the guards in front of a
click — is in [windows-driver.md](windows-driver.md).

## Where the policy lives

`~/.beecode/policy.json`, editable in the app's **Settings → Permissions** section
(changes are written straight through to the running service — the same `PolicyEngine`
instance enforces them immediately). `~/.beecode/policy.json` is created from
`defaultPolicy()` on first run.

## Shape

```jsonc
{
  "version": 1,
  "defaultDecision": "deny",
  "allowedApps": [
    {
      "id": "notepad",                       // how tools address the app
      "name": "Notepad",                     // shown in the UI and the system prompt
      "exe": ["notepad.exe"],                // process image names, case-insensitive
      "windowTitlePattern": "Notepad",       // optional extra guard (regex)
      "actions": ["launch", "focus", "read", "invoke", "type", "key", "screenshot", "close"],
      "allowedPaths": ["C:\\Windows"],       // optional: only launch from these roots
      "autoApprove": true                    // skip the approval prompt (still audited)
    }
  ],
  "deniedExe": ["cmd.exe", "powershell.exe", "regedit.exe"],
  "shell": {
    "enabled": true,
    "autoRun": ["git status", "git diff", "dir"],        // run without a card
    "needsApproval": ["npm install", "git push"],        // always raise one
    "trustedAutoRun": ["npx prettier"],                  // the deliberate exception, hand-written
    "trustedInline": ["python -c"],                      // code on the line the user trusts
    "autoRunInterpreter": false,                          // true = drop the interpreter rule (warned)
    "blocked": ["rm -rf", "format ", "shutdown"]         // refused outright
  },
  "media": {
    "autoRunLocal": ["asr", "tts"]                       // capabilities whose LOCAL preset runs without a card
  },
  "filesystem": {
    "workspaceOnly": true,
    "allowedRoots": [],
    "writable": true,
    "autoRun": [".beecode/tmp/**", ".beecode/slates/**", "docs/**"],
    "autoRunWorkspace": false                            // true = every allowed write needs no card (warned)
  }
}
```

`media.autoRunLocal` is the media twin of `shell.autoRun`: a capability listed there may run
unattended while its preset is `local` (whisper.cpp, Piper/Kokoro), because a local run bills
nothing. A capability pointed at a hosted provider still asks, whatever the list says. Editable
in **Settings → Permissions → Media**.

## Actions

| Action | Tool | What it does |
| --- | --- | --- |
| `launch` | `desktop_launch` | start the executable (absolute path, must match the rule) |
| `focus` | `desktop_focus` | restore and foreground the window |
| `read` | `desktop_ui_tree` | walk the UI Automation tree |
| `invoke` | `desktop_invoke`, `desktop_set_value` | click / set value on a control |
| `click` | `desktop_click` | pointer click at a screen point, guarded by a `WindowFromPoint` hit-test |
| `drag` | `desktop_drag` | press, travel, release — one stroke, guarded at both ends |
| `type` | `desktop_type` | send text to the focused control |
| `resize` | `desktop_resize` | resize the window frame (clamped to 200x120 … 6000x4000) |
| `key` | `desktop_hotkey` | send a SendKeys chord (`^s`, `%{F4}`) |
| `screenshot` | `desktop_screenshot` | capture the window (or the screen) as PNG |
| `close` | `desktop_close` | post `WM_CLOSE` |

Anything not listed for that app is denied, e.g. the default `explorer.exe` rule is
read-only: it can be focused and screenshotted but never typed into or clicked.

## Evaluation order

`PolicyEngine.evaluateDesktop(action, { appId, exe, title })`:

1. no allowed apps → **deny**
2. `exe` on `deniedExe` → **deny** (this beats any app rule)
3. no matching rule (by id, then exe, then window-title pattern) → **deny**
4. `exe` does not belong to the matched rule → **deny**
5. window title does not match `windowTitlePattern` → **deny**
6. action missing from `actions` → **deny**
7. otherwise **allow**, with `requiresApproval = rule.autoApprove !== true`

The denial text is returned to the model verbatim, e.g.
`action "type" is not permitted for "explorer" (allowed: launch, focus, read, screenshot)`.
The system prompt tells the model not to route around a denial and to use `ask_user`.

Window-title patterns are compiled once per policy, when it loads, not per action: a
`policy.json` whose pattern does not compile still loads, with one warning, and denies every
action naming the pattern instead of throwing inside the gate. Settings refuses to save a rule
whose pattern does not compile, leaving the stored policy alone.

## Double checks

The policy is consulted twice on purpose:

* **Before** the action — the tool's `preview()` runs the same rules to decide whether to
  show an approval card and to write its summary.
* **At execution** — `DesktopController` re-evaluates against the *live* process image and
  window title, which `preview()` cannot know. A model that guesses an `app` id still
  cannot reach a process whose image does not match.

## Launch resolution

`desktop_launch` resolves the executable from `allowedPaths` (if set), `PATH`,
`%SystemRoot%`, `System32`, both `Program Files` roots and `WindowsApps`, then requires:

* an absolute path,
* a basename matching the app rule's `exe` list,
* the path to be inside `allowedPaths` when that is configured,
* the basename not being on `deniedExe`.

`Start-Process` is invoked with a quoted argument list — no shell interpolation.

## Hosted (UWP) app identity

Packaged apps (Calculator, Settings, Photos) do not own their window: the visible frame
belongs to `ApplicationFrameHost.exe` while the real app runs in a child process. Trusting
the frame's owner would make one rule for a packaged app apply to every other packaged app
— Settings included — so identity is resolved through the frame:

1. `GetWindowThreadProcessId` on the top-level frame gives the frame host.
2. When that process is `ApplicationFrameHost.exe`, the driver enumerates the frame's
   child windows and takes the first whose process differs from the host: the hosted app.
3. The reported executable and the UI Automation root come from that child, falling back
   to the frame only when no child resolves.

`deniedExe` and per-application rules therefore match `CalculatorApp.exe`, not
`ApplicationFrameHost.exe`, and `evaluateDesktop` rejects any process whose image does not
match the rule it was found through. If identity cannot be resolved the window keeps the
frame host's image name, which no application rule matches, so the action is denied rather
than silently widened.

## Synthetic input

Clicks are posted with `SendInput` as three separate events — move, button down, button up —
with a short pause between them. XAML apps (Calculator, Settings, Store apps) discard a
click that arrives in the same input tick as the pointer move, so the driver never
coalesces the three.

Delivery is not the same as effect. A locked session, an RDP session without input
redirection, or a session attached to another window station accepts the events and drops
them silently — no error comes back. A click therefore counts as *delivered* only when the
cursor actually arrives at the requested pixel and the target was already foreground, and
those checks prove the input was posted, not that the app reacted. The agent is told to
confirm the effect (re-read the UI Automation tree, or take a screenshot) rather than
assume success.

That is why `desktop_invoke` and `desktop_set_value` are preferred over coordinate clicks
wherever the target exposes a UI Automation pattern: they act on the control rather than on
screen pixels, so they keep working when synthetic pointer input is being discarded.
Coordinate clicks remain for the gaps — custom-drawn surfaces, canvas apps, anything with
no UIA pattern to invoke.

## Click guard

A coordinate click is only posted when the pixel provably belongs to the permitted window.
Four checks run first, and every one of them fails closed:

1. **Inside the frame.** The point must lie within the target `GetWindowRect`; a point
   outside it is a driver bug rather than a user request.
2. **Foreground.** After `ForceForeground`, `GetForegroundWindow` must be the target. If a
   background process cannot take the foreground (Windows focus lock), the click is refused
   instead of being posted into whatever application is active.
3. **Same top-level window.** `WindowFromPoint` answers with the window that owns the pixel,
   and its top-level ancestor (`GetAncestor(…, GA_ROOT)`) must be the target’s. Identity is
   the window tree, never the process id: a packaged app’s frame belongs to
   `ApplicationFrameHost.exe` while the control under the cursor belongs to the app itself,
   so a PID comparison would refuse every UWP target forever. If the pixel belongs to a
   window above the target, the driver raises the target once (`SWP_NOACTIVATE`, no move or
   resize) and retries; if it still belongs elsewhere, the click is refused.
4. **Current virtual desktop.** `IVirtualDesktopManager::IsWindowOnCurrentVirtualDesktop`
   must be true. `SendInput` goes to the desktop the user is looking at, so a window on
   another virtual desktop would have its click delivered to whatever occupies that pixel
   here — the driver never switches desktops on the user’s behalf.

A refusal surfaces as an ordinary `{ "error": … }` tool result whose message names the real
reason, so the agent learns that the window is outside its frame, behind another window,
minimised, hidden or on another desktop — instead of believing a click landed.

These checks run inside the resident native helper; see [windows-driver.md](./windows-driver.md).

## Window resize

`desktop_resize` moves and resizes an existing top-level window with `SetWindowPos`. It
never launches anything, so the window must be present in the enumerated list first, and
the request is clamped to 200x120 at the small end and 6000x4000 at the large end.
The result reports the size that was asked for *and* the frame that was applied: DPI
scaling and per-app minimum sizes mean the two differ, so callers read the returned frame
instead of assuming the request took effect verbatim. Resizing requires the `resize`
action to be allowed for that app, exactly like `click` and `invoke`.

## Shell

`shell_run` is a two-tier gate. A prefix in `autoRun` runs without a card, one in
`needsApproval` always raises one, and a command matching neither is refused. Blocked
substrings outrank both tiers (`git status && rm -rf /` fails on the substring). Programs that
reach outside the agent (`curl`, `gh`, `ssh`, …) are moved out of `autoRun` when the policy
loads, so editing `policy.json` cannot widen the tier into a network client.

An interpreter (`node`, `npm`, `python`, `cmd`, `bash`, …) is read by what the line asks it to
run, not by its program name: `interpreterInvocation` asks whether the prefix **pins the code to
a file**. One that does — `node scripts/build.mjs`, `npm run build`, `npm test`,
`python tools/report.py`, or a version probe such as `node --version` — joins `autoRun` without
being listed, which is what lets an unattended run build and check its own work. Everything
else stays in `needsApproval`: code carried on the command line (`-c`, `-e`, `-m`, a bare
`-`), a bare interpreter, a package-manager verb that installs (`npm install`, `npm ci`) or
writes outside the workspace (`npm publish`, `npm link`, `npm config`), and a runner that
fetches what it runs (`npx`, `pipx`, `deno`, `wsl`). To stop one pinned form, put it on
`blocked`: the lists decide the tiers, and the rule only says which of an interpreter's forms
name a file.

A fresh install's `autoRun` is the read-only tool set — `git status`/`diff`/`log`/`branch`/
`show`/`rev-parse`/`ls-files`/`blame`/`describe`/`shortlog`, `git stash list`, `dir`, `ls`,
`tree`, `cat`, `type`, `head`, `tail`, `findstr`, `wc`, `where`, `which`, `pwd`, `echo`,
`printf` — plus the project's own scripts and checks: `npm run`, `npm test`, `pnpm run`,
`yarn run`, `pytest`, `tsc --noEmit`. `copy` is deliberately absent and must not be added: it
writes a file the filesystem gate never sees. **Settings → Permissions → Terminal commands** has
a **Restore the default commands** action that adds any missing default back.

The deliberate exceptions are two hand-written lists, `shell.trustedAutoRun` and
`shell.trustedInline`, and they are the only ones — the model cannot reach `policy.json`, an
entry trusts exactly the prefix it names (`npx prettier` trusts nothing else that starts with
`npx`), and a prefix that chains commands is refused when the policy is saved.

`shell.trustedAutoRun` exempts a prefix from the guarantee above, so an unattended run can do
that one thing anyway. `shell.trustedInline` is the narrower list beside it: the interpreter
prefixes whose code-on-the-line the user is willing to run unattended. It is read only for an
`inline` invocation, and the flag is part of the prefix, so `python -c` covers
`python -c print(1)` and neither `python -m venv .venv` nor `node -e process.exit()`. A chain
is still a card — including the `;` inside the code of `python -c "import sys; print(sys.version)"`,
which is the one case that needs a script file — and a `blocked` word still refuses the line.
A fresh install ships both lists empty; a stored policy that named the prefix in `autoRun` keeps
it there.

The first-run setup wizard offers the same switch on its *permissions* page, as
**Run interpreter commands without asking** — same policy field, same default off.

`shell.autoRunInterpreter` is the switch instead of the two lists. With it `true`, the
interpreter rule above stops deciding anything: an `inline` invocation, a bare interpreter, an
install from the network and `npx`/`dlx` all run without a card, whether or not the prefix is
in `autoRun`, and a prefix that stayed in `needsApproval` is not asked about either. Two things
still hold — a `blocked` word refuses the line, and a chain or a redirect is carded before the
rule is read. It ships `false` and the settings panel shows a warning for as long as it is on,
because it removes a boundary rather than widening it.

One command per call: a line that chains or redirects (`&`, `|`, `<`, `>`, `;`, a backtick, a
newline or `$( )`) is classified before its first token is matched, so it is never auto-run.
It raises one approval card that shows the whole line, and no prefix in `autoRun` covers it —
the user approves the two commands together or not at all. Characters that only expand, escape
or group (`%`, `!`, `^`, `(`, `)`, a lone `$`) are not a chain, so `git log --format=%H` and
`dir "C:\Program Files (x86)"` stay one command and keep their tier. The working directory must
itself pass the filesystem policy. A per-run grant list (a schedule entry's own prefixes)
widens `autoRun` for that run only.

## Filesystem

`workspaceOnly: true` confines read/write to the permitted roots: the session workspace,
`agent.workingDir` — which falls back to `workspace.root`, so normally the same folder — and
any `allowedRoots`. `writable: false` blocks all writes. Paths are resolved before comparison,
so `..` escapes are rejected.

`filesystem.autoRun` is the card-free write tier: workspace-relative globs whose writes skip the
approval card and are still audited. The default — `.beecode/tmp/**`, `.beecode/slates/**` and
`docs/**` — covers the scratch folder, the slate store and where a document written for a person
lands; a glob that is absolute, climbs out with `..` or matches everything is refused at save
time, and nothing outside the workspace can ever match. **Settings → Permissions → Files and
folders** edits the list and carries one-click buttons for `docs/**`, `src/**`, `tests/**` and
`.local/**`, so a user whose unattended run has to save a source file does not have to know glob
syntax.

The first-run setup wizard offers the same switch on its *permissions* page, as
**Write anywhere in the workspace without asking** — same policy field, same default off.

`filesystem.autoRunWorkspace: true` is the blanket form of the same tier: every write the file
policy already allows skips the approval card, wherever it lands in the workspace, and the glob
list becomes redundant. It removes the card, not the boundary — `workspaceOnly` confinement,
`writable: false` and the read-only knowledge folders refuse exactly as before, and every write
is still audited. Off by default, and **Settings → Permissions → Files and folders** shows a
warning beside the toggle for as long as it is on.

The mutating file tools are `fs_write`, `fs_edit`, `fs_mkdir`, `fs_delete`, `fs_move` and
`fs_redact_image`. A move is
evaluated twice — both the source and the destination must pass as writes — and neither end
may be the workspace root. `fs_delete` refuses the workspace root too and needs
`recursive: true` before it removes a directory, so a delete of `.` cannot wipe the
workspace by accident. `fs_redact_image` reads one PNG and writes another, so both ends are
checked and the source is never overwritten unless the caller names it as the target.

## Audit trail

Every decision — allowed, denied, approved, denied-by-user, failed — is appended to
`~/.beecode/audit.jsonl`:

```json
{"id":"m1x2-8f3a","at":"2025-11-18T08:31:02.114Z","tool":"desktop_type",
 "action":"type","app":"notepad","target":"Untitled - Notepad [132456]",
 "outcome":"allowed","detail":"type permitted for \"notepad\"","sessionId":"s_..."}
```

It is surfaced live in the **Activity** panel, which also walks the chain and prints one
line: *chain verified through &lt;time&gt;*, or a break marker on the record that does not
verify.

### Tamper-evidence

Every record carries `prev` (the `hash` of the record before it, or `genesis` where the
chain starts) and `hash` (sha256 over the record's canonical JSON — keys sorted at every
level, no whitespace, `hash` itself excluded). Editing a record stops its hash matching;
deleting one stops the next record's link matching. The walk covers the rotated files too,
oldest first, so a record that was removed across a rotation boundary shows up the same way.

A hash chain cannot see a rewrite of its own head: whoever recomputes the first record's
hash moves the anchor. Verification anchors at the first hashed record it can see and
reports that anchor, so a trail that starts at `genesis` is a complete history and one that
starts at a hash has had older files pruned. Records written before this existed (0.4.4)
have no hash: they read as *pre-chain* history and the chain starts after them, rather than
the whole file being reported broken.

### Retention

At 2 MB the live file is renamed to `audit-YYYYMMDD.jsonl` (with `-2`, `-3` on a second
rotation the same day) and a fresh `audit.jsonl` starts. The newest 14 rotated files are
kept (`config.audit.retainedFiles`, 1–365); the oldest is deleted only after a new rotation
has landed, and the newest rotated file is never the one deleted. A 0.4.4 `audit.jsonl.1`
is treated as the oldest file of the chain and pruned the same way. `audit.list` is a tail
reader — it fills its window from the live file and then from the newest rotated files.

## Secret storage

LLM API keys live in `~/.beecode/secrets.json` -- a JSON object keyed by model-preset id,
created with mode `0600` and never placed in `config.json`. Every value is **sealed at rest**
with AES-256-GCM under the wallet key, the same key and construction the Safe Wallet uses
(`src/service/sealing.ts`), so the file holds no readable key material:

```json
{ "env-llm": "enc:v1:<iv>:<tag>:<ciphertext>" }
```

The string is self-describing and carries its own random 12-byte IV -- per value, never per
file, never reused. A value without the `enc:v1:` prefix is plain text written by an older
version: on the first load that finds one, the file is sealed in one pass and rewritten
atomically (a temp file in the same directory, renamed over the target). The plain-text
original is copied to `secrets.json.plain.bak` (mode `0600`) first, and that copy is removed
on the next start that finds the file sealed. A value that will not open -- a missing key, a
rotated one, a damaged line -- is reported, skipped for that run, and written back byte for
byte, so it is never silently an empty string and no later save destroys it.

The key is the host's `BEECODE_WALLET_KEY` (protected by Electron `safeStorage`, see
`src/main/walletKey.ts`) or, when there is none, `~/.beecode/wallet.key` (mode `0600`, minted
on a first run that has nothing to orphan). If no key can be resolved while values are already
on disk, **nothing is written**: the store refuses the save and reports why. Deleting the key
file does not put the store back into plain text -- the values it sealed become unreadable
instead, and they stay in the file so the key can be restored.

`config.json` is shareable user state, so a preset only ever *names* the environment variable
that holds its key (`apiKeyEnv`); the value is resolved from `secrets.json`, then that
variable, then `.env.llm`. `config.get` reports `hasKey` and never the secret itself, and
Settings shows one line saying whether the store is sealed and, when it is not, why. There is
no switch for it: this is not a preference.

A `secrets.json` that will not parse is not treated as an empty one. It is moved out of the
way to `secrets.json.corrupt-<epoch>` in the same directory (the newest three copies are kept,
older ones removed), the store stays empty for that run, and it refuses both saves and pruning
until the next start -- a bad read must not become a data-loss event.

The mode is passed to the `open` that *creates* the file, not applied by a `chmod`
afterwards, so a new secrets file is never briefly world-readable. A umask cannot weaken it:
the mask only clears group/other bits, and `0600` has none. Files written before this change
keep whatever mode they had until the next save, which tightens them.

Sealing is not a substitute for the account. On POSIX `0600` is real. On Windows `chmod`
only toggles the read-only attribute, and `fs.stat` reports a synthetic `666` for any
writable file, so the control that actually applies is the inherited profile ACL on the home
directory. On a default install that grants the owning user, `Administrators` and `SYSTEM` --
and no `Users`/`Everyone` entry -- which can be checked with
`(Get-Acl "$env:USERPROFILE\.beecode\secrets.json").AccessToString`. Anyone who can read
both `secrets.json` and the key -- or ask the host for it -- can open the file, so a key is
only as safe as the account and the machine.

The store is pruned when a preset is removed, but nothing expires a key: **if a key is ever
pasted into the wrong field or shared, rotating it is the only revocation.**

A model that runs on a provider **sign-in** rather than a key (Settings → Models, or
`login.*` in `docs/service-protocol.md`) has a second credential file beside it:
`~/.beecode/llm-logins.json`, the same `0600` mode and the same rule -- held by the
service, never reported to the renderer, never copied into `config.json`. A preset only
names which sign-in it uses (`login`). Those tokens are issued by the provider, so signing
out is what revokes them there, and deleting the file signs every provider out at once.

## Words for everyone else

The policy document is written for people who know what `deniedExe` or `workspaceOnly` means;
the screen is not. **Every label in Settings → Permissions names the decision, not the field**,
and each toggle carries its consequence in one line underneath. Keep that mapping when you
touch the editor (`src/renderer/panels.ts`):

| Policy field | What the user sees |
| --- | --- |
| `allowedApps` | *Apps beeCode may use* — "Apps that are not on this list are never opened or touched" |
| `allowedApps[].actions` | Chips such as *See the window*, *Use buttons and menus*, *Click*; the raw id (`read`, `invoke`, `click`) is only a tooltip |
| `allowedApps[].autoApprove` | *Do it without asking* |
| `deniedExe` | *Programs that are never touched* |
| `shell.*` | *Terminal commands*, explained as "the text window where commands are typed" |
| `filesystem.workspaceOnly` | *Only work inside this project folder*, marked as the recommended setting |
| `filesystem.writable` | *Allow beeCode to change files* — "Off means look but do not touch" |
| `filesystem.autoRunWorkspace` | *Write anywhere in the workspace without asking* — the warned blanket grant, with the narrower glob list still offered above it |
| `desktop.allowInput` | *Let beeCode move the mouse and type* |
| `desktop.pointerGlide` | *Glide the pointer to what it clicks* — on by default, so the pointer is seen to travel to a target before the click lands |
| `subagents.enabled` | *Let beeCode hand work to helper agents* |
| `agent.autoApproveTools` | *Advanced: things beeCode may do without asking you first* |

The approval card follows the same rule: it asks **"May I go ahead?"**, says that nothing
happens until the user answers, offers *Yes, just this once* / *Yes, and do not ask again this
session* / *No, do not do this*, and keeps the policy `reason` and the raw tool arguments
behind the *"Why is it asking, and what exactly will it do?"* disclosure. That is why the
`reason` strings in `src/service/tools/*` may stay technical: they are disclosure copy, while
the headline is the tool's `summary`. `npm run smoke` asserts the card titles, so dropping a
card or reverting to jargon fails the check.

## Recommendations

* Keep `deniedExe` broad. Browsers and terminals are the highest-risk apps: anything they
  can reach is effectively reachable by the agent (they can download and run code).
* Prefer `read` + `screenshot` rules for apps you only want the agent to observe.
* Leave `autoApprove` **off** for anything that can spend money, send messages or change
  data. It is a convenience for scratchpads, not for line-of-business apps.
* Review the audit log after any `autonomous` session.

## Picking an app

The add-app form is a picker, in this order:

1. **The list.** `bridge.listInstalledApps()` scans the two Start Menu trees
   (`%ProgramData%\Microsoft\Windows\Start Menu\Programs` and the per-user equivalent),
   reads every `.lnk` with `shell.readShortcutLink` and keeps the targets that end in
   `.exe`. The shortcut name is what the user reads; the target is what the policy
   matches. Installer/updater shortcuts (`unins*`, `setup*`, `update*`) are dropped and
   the scan is cached for five minutes. The scan publishes rows as it reads them and the
   caller waits at most three seconds, so one shortcut on a dead network share shows up as
   a missing row, not an empty picker. Until the list lands the field reads "Reading the
   apps on this computer…"; the smoke check waits for that text to disappear and asserts a
   non-zero app count, because a snapshot taken mid-scan made a broken picker look green.
   The list is a searchable select (`src/renderer/searchSelect.ts`), not a native
   `<select>`: a Start Menu scan routinely runs past a hundred entries, and a popup that
   can only be scrolled is as useless here as for a provider's model list. The trigger
   keeps the box of the field it replaced, the panel that opens holds a filter box and the
   matching rows, and the scan landing later repaints the trigger.
2. **Browse.** `bridge.pickExecutable()` opens a native dialog filtered to `.exe`, for a
   program that has no Start Menu entry. This is the advanced route, not the default.
3. **Advanced disclosure.** The raw `id` / display name / program-file fields, for several
   file names (comma-separated) or a hand-written id.

A new rule always starts read-only (`launch, focus, read, screenshot`); everything else is
ticked in the list afterwards. Adding an app whose program file is already allowed is
refused rather than silently duplicated.

## Mode labels

`src/shared/modes.ts` maps the wire ids to what the user reads — the ids themselves are
unchanged, so prompts, schedules and the protocol keep working:

| Mode id | Label | Meaning shown as a tooltip |
| --- | --- | --- |
| `ask` | Ask first | Reads and explains, stops to ask before changing anything |
| `plan` | Plan only | Writes a step-by-step plan, changes nothing |
| `act` | Work on it | Does the work, asks when the permission rules say so |
| `autonomous` | Hands off | Finishes without stopping to ask — only for trusted work |

The label is copy, the gate is the rule: `autonomous` decides nothing by itself. The
permission rules run in every mode, and the mode only says whether anyone is there to answer a
card. A call that would need approval is refused in `autonomous` — no `approval.request` is
raised, the model gets the refusal and its reason, and the audit trail records
`autonomous-refusal`. What still runs unattended is what needs no approval at all: an
`autoRun` shell prefix — which includes any interpreter prefix that pins its script
(`npm run build`, `node scripts/build.mjs`) — an action allowed by a rule with
`autoApprove: true`, a tool in `agent.autoApproveTools`, or one granted "allow for session".

The topbar selector is the field called **how much it decides**. Its options are rendered
from this module at boot rather than written into `index.html`, so the labels above are the
only copy: change a label here and the selector, the Settings "Default mode" field and the
schedule editor all follow. Choosing a mode also prints its one-line explanation in the
status line, because "Work on it" alone does not say whether beeCode still asks.
