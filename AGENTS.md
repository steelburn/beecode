# AGENTS.md — beecode

<!-- ado-code:managed -->
## What This Is
beeCode — agentic desktop application with a background agent service, a permissioned desktop-control layer and subagent delegation

## Build & Test
- Tier 1 — every edit: `npx tsc --noEmit` (seconds, and a handful of lines of output)
- Tier 2 — while iterating (default): `npm run test:changed` (seconds, and only the suites you broke print anything)
- Tier 3 — before commit: `npm test` (minutes, and the whole reporter output is billed to the user)
- Default: run the cheapest tier that can fail because of your change; escalate one tier at a time and name the tier you ran.
- Testing is billed to the user in tokens: quote only the failing test and the head of its error, prefer one file or a `--grep <name>` filter over the whole suite, and never paste a full test log.
- A red run already names the failing tests: read that block instead of re-running the suite to see the failure.
- Tests run in parallel by default — keep them order-independent (own fixture, no fixed port, no order dependence). A single-worker run is diagnosis only: fix the shared state, do not commit the flag.
- `npm run build` — dev build, keeps the source maps (a stack then points at a real file:line). `npm run dist` / `npm run package` rebuild with `--no-maps` in `predist`/`prepackage`: a map carries `sourcesContent`, i.e. the whole `src/` tree, and was 6.6 MB of `app.asar`

## Project Structure
- `dist/` — project directory
- `docs/` — project directory
- `release/` — the only generated directories kept in place, because electron-builder, package.json's main, and the docs depend on those names
- `resources/` — project directory
- `scripts/` — project directory
- `src/` — application source (not expanded; see the README architecture diagram)

## Documentation Conventions
- Extend an existing document instead of adding a per-step or per-turn .md file.
- Record progress in the chat or the work item, never in a new markdown file.
- One new doc per change, and only when documentation was requested.
- Reference `.ado-code/understanding/` and this file instead of duplicating them.
- Do not add files under `.ado-code/`; that tree is garbage-collected.

## Repository Understanding
> Digest of the ADO Code repository-understanding cache; refreshed automatically
> as the repository changes and via "ADO Code: Refresh Repository Understanding".
> The managed sections above and this digest are rewritten when ADO Code syncs
> AGENTS.md — everything outside the managed block is preserved.

# beeCode: Repository Understanding

**Note:** This summary is built from a truncated snapshot (AGENTS.md, README head, top-level listing, package.json). `src/` and `docs/` were not expanded, so treat the module details below as partial.

### Directory Structure and Documentation

```
.beecode/        .local/ (gitignored scratch)   docs/       release/ (installers)
resources/       scripts/                       src/
.env.llm.example .nvmrc   CHANGELOG.md   electron-builder.yml   tsconfig.json
package.json   package-lock.json   README.md   AGENTS.md
```

_…digest cut at 600 characters._
> Full map: `.ado-code/understanding/repo.md` — read the line ranges you need instead of copying it here.
<!-- ado-code:managed-end -->

## Workspace Layout
- Generated output never lands at the workspace root. One gitignored scratch root holds all of
  it: `.local/dist-test/` (test bundles, smoke/probe/driver reports, throwaway Electron
  profiles), `.local/logs/` (`app-out.log` / `app-err.log` from a local run) and
  `.local/release-local/` (scratch packaging, so `release/` stays untouched). The paths are
  defined once in `scripts/paths.mjs` — import them instead of re-deriving a path by hand.
- Anything that boots the app — smoke gate, probes, `manual:check` — must also point
  `BEECODE_HOME` at a scratch folder (`smoke.mjs` uses `.local/dist-test/smoke-home`). With the
  variable unset the app writes sessions, `policy.json`, `audit.jsonl`, skills, themes and
  knowledge shelves into the developer's real `~/.beecode`.
- The `--smoke` harness is its own bundle: `src/main/smoke.ts` → `dist/smoke.js`, required
  by path from `main.ts` only when the flag is on the command line, so no probe string ships
  in `dist/main.js`. A run isolates itself — `openSmokeRun()` (`src/main/smokeRun.ts`) points
  `BEECODE_HOME` / `BEECODE_WORKSPACE` at a temp root unless the launcher already set them,
  and the run fails if any real `slates` store changed — so a plain `electron . --smoke` is
  safe as well.
- `dist/` (build) and `release/` (packaged installers) are the only generated directories kept
  in place: electron-builder, `package.json`'s `main` and the docs all assume those names.
- Scripts the npm scripts run sit at the top of `scripts/`. One-off harnesses are grouped:
  `scripts/probes/` (live proof-of-behaviour probes, each a `.main.ts` plus a `.mjs` runner that
  bundles and launches it) and `scripts/verify/` (checks against a built or shipped artifact, or
  the live model endpoint).
- Do not write a scratch file to the workspace root — add a subdirectory under `.local/`.

## Conventions
- Follow existing code patterns in the project
- Run tests before committing
- `docs/README.md` indexes the subsystem pages — read the page for what you are about to change, and treat that page as part of the change
- `CONTRIBUTING.md` is the human-facing version of this file: test tiers, the CRLF rule, the changelog rule and what a pull request carries
- `CHANGELOG.md` is one `## [Unreleased]` block followed by one `## [x.y.z] - YYYY-MM-DD` per release; entries sit under Added, Changed or Fixed in that order and open with a bold sentence — `src/shared/changelog.test.ts` enforces the shape
- Every text file in this repo is CRLF; a multi-line edit written with bare LF shows the whole file up in `git diff`

## What NOT to Do
- Do not commit without running tests
- Do not add unnecessary dependencies
