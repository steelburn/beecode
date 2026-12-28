# Design: Safe Wallet sign-in for the internal browser

Status: **proposed, not implemented**. Based on reading the code; nothing here has been run.

## Goal

Keep website logins in the Safe Wallet and fill them into the internal browser, so an external
password manager is not needed for password logins. The password must not reach the model, the
transcript or the logs.

Not covered: passkeys, one-time codes, password generation, import from other managers, and
Google sign-in (Google refuses embedded browsers; use the site's own login).

## Current gaps

| Gap | Where |
|---|---|
| The wallet key is in the service's environment, and `childEnvironment()` passes that environment on to commands | `src/main/walletKey.ts`, `src/service/python.ts` |
| An element's accessible name can fall back to its `value`, and snapshots also report values. No password exception was seen | `src/main/browser/agentScript.ts` |
| No entry kind is tied to a website | `WalletEntryKind`, `src/shared/protocol.ts` |

## Threat model

Protect against:

- the model, including one steered by text on a hostile page, reading or choosing where to send a password;
- lookalike sites;
- secrets ending up in transcripts, logs, snapshots or screenshots.

**Not protected against:** malware, or an approved shell command, running as your OS user. It can
use the same OS keychain that beeCode uses. A signed-in session can also be used by the agent
whatever happens to the password.

## Phase 0: close the gaps

Worth doing even if autofill is never built.

1. Send the wallet key to the service as its first message over stdin, not as an environment
   variable. Deleting the variable after startup is a smaller first step, but on Linux the
   initial environment stays readable in `/proc`.
2. Never put a password field's value in a snapshot, as its value or as its name.
3. Check the fallback `wallet.key` file: file and shell tools should refuse to read it and
   `wallet.json`. This is a speed bump for shell commands, not a boundary.

## Phase 1: manual Fill

### Entry

A new kind, `web`:

| Field | Storage |
|---|---|
| `origin` (for example `https://github.com`) | setting |
| `username` | setting |
| `password` | secret |

### Flow

1. The browser toolbar shows **Fill** when the tab's origin matches an entry.
2. You click it, and pick the account if there are several.
3. The main process asks the service for that one entry, giving the tab's current origin.
4. The service checks the origin and returns the values over the stdio pipe.
5. The main process checks the origin again and fills the fields. It does not submit.

### Rules

- Exact match on scheme, host and port. No subdomain or "similar name" matching. HTTPS only.
- Fill the top frame only; no iframes.
- There is **no agent tool** for filling. The agent may ask you to sign in.
- The request that reveals a password is host-only. It is not part of the UI bridge and is
  refused over the HTTP transport.
- Request and response bodies are never logged.
- After a fill, the field stays redacted in snapshots even if a "show password" control turns it
  into a text field. It clears on navigation.
- Screenshots are blocked while a filled field is visible as text.
- Desktop-control tools must not be able to click beeCode's own **Fill** button. To be verified.

A page can read what is filled into it. The origin rule limits which page that is, but a
compromised real site is out of reach.

## Phase 2: later

- **Save to wallet** prompt after a sign-in you typed yourself.
- Agent-requested fill, with an approval prompt each time that auto-approve modes cannot skip.
- One-time codes (TOTP). This puts both factors in one place, so it needs its own decision.

## Tests

| Check | Expected |
|---|---|
| Shell command prints its environment | No wallet key |
| Snapshot of a page with a filled password field | Value absent from the whole result |
| Same, after toggling "show password" | Still absent |
| Entry for `https://github.com`, tab on `https://github.com.example.net` or `http://` | No Fill |
| Page navigates between the click and the fill | Nothing filled |
| Reveal request over HTTP | Refused |
| Search transcript and logs for a canary password | No match |

## Open questions

1. Should Fill ask for Windows Hello or an OS password first?
2. Should an existing `basic` entry be convertible to `web`?
3. Are sessions persisted per site, or only through the global `persistSession` setting?
