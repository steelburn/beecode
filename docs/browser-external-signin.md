# Signing in outside the internal browser

**Status: first version implemented (`src/main/browser/externalSignin.ts`), not yet tried in the app.
The handoff was prototyped first (see [Prototype results](#prototype-results)); manual Google sign-ins
carried over for Gmail and a third-party site with the probe.**

The dock has the button on any site (Google's rejection page also shows it in the notice). Microsoft, Google and GitHub OAuth pages do not replace the remembered site. It opens the last page the tab headed to
outside `accounts.google.com`, imports only unexpired, non-partitioned cookies for that site
(`google.com` for Google's own apps), then reloads the page. Tab storage such as `localStorage` is
not copied. Where this differs from the proposal below, this paragraph is current.

## Problem

Google and some other identity providers refuse to sign in from an embedded browser. The
[internal browser](./browser.md) already presents a Chrome user agent by default, which does not
reliably avoid this. Today beeCode only detects the refusal (`isGoogleSignInRefused` in
`src/shared/browser.ts`) and suggests the site's own email or password sign-in.

## Proposal

Let the user sign in with an installed Chrome or Edge, then copy that session into the
workspace's browser partition and carry on in the embedded view.

The everyday system browser cannot be used, because its cookies are not reachable. The OAuth
loopback redirect does not apply either: it signs in an app that owns an OAuth client, not an
arbitrary website.

## Flow

1. The refusal is detected and the dock offers **Sign in using Chrome/Edge**.
2. beeCode launches the installed browser on the **site's** sign-in page with a new, empty
   profile (`--user-data-dir`) and no debugging or automation flags.
3. The user signs in and closes the window.
4. beeCode reopens the same profile headless and reads the cookies over the DevTools protocol,
   using `--remote-debugging-pipe` so that no network port is opened.
5. The selected cookies are written with `session.cookies.set` into the partition named by
   `browserPartition`.
6. The embedded tab reloads and the temporary profile is deleted.

The URL for step 2 is the page the user was on before being sent to the provider, not the
provider's rejection page.

## Rules

- **User only.** There is no agent tool for this, and the agent cannot start it.
- **Never the real profile.** Each attempt gets a fresh one.
- **Narrow copy.** Only cookies for the site being signed into are imported. Provider cookies
  stay behind unless the site is the provider's own app.
- **Host policy applies.** A host the policy refuses cannot be signed into this way.
- **No secrets in output.** Cookie values never reach logs, the audit trail or the model. The
  audit records the host and the number of cookies.
- **Always clean up.** The profile is deleted on success, cancel and failure, and leftovers are
  removed at the next start.
- **Say what it grants.** The button states that the agent will be able to act as the signed-in
  account on that site.

Imported cookies last as long as the partition does (`browser.persistSession`, off by default),
and the existing clear-data control removes them.

## Limits

- Only cookies are copied. A site that keeps its token in `localStorage` or IndexedDB (Firebase
  Auth, for example) stays signed out.
- Google's own apps may reject or expire copied cookies, in particular device-bound ones.
- A site that ties its session to the browser fingerprint or user agent may sign the user out.
- Chrome or Edge must be installed. Firefox and Safari are out of scope.

## Prototype results

`node scripts/probes/probe-signin.mjs` opens each installed browser on a local test login that
sets one session cookie and one persistent cookie, moves them into an Electron partition and
asks the test server which it receives. Run on Windows with Chrome and Edge, which agreed:

| How the cookies were read | Persistent | Session | `navigator.webdriver` during sign-in |
|---|---|---|---|
| Close the window, reopen headless | moved | **lost** | `false` |
| Same, with the restore preference or `--restore-last-session` | moved | **lost** | `false` |
| Close the window, reopen with a window and both of the above | moved | **lost** | `false` |
| Over a debugging pipe while the window is open | moved | moved | `true` |

- The handoff itself works: Electron sent the imported cookies back to the server.
- Step 4 as written only carries **persistent** cookies. A site that keeps its login in a
  session cookie stays signed out.
- The live read is visible to the sign-in page as automation, so Google may well refuse it
  (not tested). Hiding that signal would be evading the provider's check, which this design
  should not do.
- With `--restore-last-session`, reopening could load the site again in the background.
- In the first run one Edge profile could not be deleted. Cleanup needs retries and the
  next-start sweep.

**Recommendation:** keep close-then-read, support persistent cookies only, ask the user to tick
"Stay signed in" where a site offers it, and say plainly when nothing usable was copied.

Not covered: `Secure`, `SameSite=None`, domain-wide and partitioned cookies, HTTPS, macOS and
Linux.

## Trying a real sign-in

```
node scripts/probes/probe-signin.mjs --url=https://site.example/login [--browser=chrome|edge] [--domain=a.com,b.com]
```

1. Sign in in the browser that opens, ticking "Stay signed in" if offered.
2. Close every window of that browser. A beeCode probe window then opens with the copied cookies.
3. Check whether you are signed in, then close it. The report prints.

Only cookies for the URL's host, its parents and subdomains, plus `--domain`, are copied. For a
Google app use `--url=https://mail.google.com/ --domain=google.com`. The report lists cookie names,
domains and expiry, never values. The temporary profile is deleted once the cookies are read, and
the partition is in memory. If the run is killed outright, delete
`.local/dist-test/probe-signin/profiles` by hand.

### Real sign-in

On Windows, a manual Gmail sign-in through the probe was reported to open the inbox after the
handoff. This was a single run. It did not test how long the session lasts, or use after a restart.
Windows showed a passkey error on the Google sign-in page in the temporary profile; the sign-in
still completed. The cause is unknown. A third-party site using "Sign in with Google" was also reported to work; the site was not recorded.

## Still to check

1. Does a third-party site stay signed in over hours or days, and after a restart?
2. Does a Google app stay signed in over hours or days? Gmail opened right after the import.
3. Does closing the window end the process on macOS and Linux? It did on Windows. Where it does
   not, an explicit **Done** button may be needed.

## Open questions

- What counts as "the site"? Sign-in often spans subdomains (`auth.example.com`,
  `app.example.com`), and matching by registrable domain needs a public suffix list.
- Should partitioned (CHIPS) cookies be copied?

## Login lifetime test

Run the probe with `--url=... --keep`, later with `--reopen` (repeat at intervals), then `--forget`.
Result: pending for real sites. Keep, reopen and forget were verified against a local page.
The kept cookies are stored on disk under `.local/dist-test/probe-signin/user-data`.

## Unattended runs

Scheduled runs keep a login only with **Keep cookies and cache (per workspace)** on, in the same workspace folder.
beeCode must be running: the tray menu offers **Start at login** on packaged Windows and macOS builds.
Scheduled prompts carry an instruction not to sign in; a reply starting `SIGN-IN REQUIRED` raises a notification.
This depends on the model following the instruction.
