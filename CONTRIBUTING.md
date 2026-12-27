# Contributing to beeCode

Thanks for helping. This page is the short version; `AGENTS.md` holds the house rules the
codebase is written to, and each page under [`docs/`](docs/README.md) explains the
subsystem it covers.

## Setting up

```bash
npm ci                    # Node 24.24.0 — see .nvmrc
npm run build
npm run start             # builds, then launches Electron
```

The app writes to `~/.beecode` (sessions, `policy.json`, `audit.jsonl`, skills, themes,
knowledge shelves). Point `BEECODE_HOME` at a scratch folder if you do not want a test run
to touch your real profile — everything that boots the app (`npm run smoke`,
`npm run manual:check`) already does.

## The three test tiers

| When | Command | Cost |
| --- | --- | --- |
| every edit | `npm run typecheck` | seconds, a few lines of output |
| while iterating | `npm run test:changed` | seconds, only broken suites print |
| before you commit | `npm test` | minutes, the whole reporter output |

`npm run check` runs typecheck + styles + test + build + smoke. Run it before opening a
pull request when you have touched the permission model, the desktop controller or the
packaged app.

## House rules

* **No new dependencies without a reason.** The runtime dependencies are zero on purpose:
  Electron and esbuild are dev dependencies, and the shipped Python and media toolchains
  are vendored into `resources/`.
* **Line endings are CRLF** in `src/**`, `docs/**` and `CHANGELOG.md`. A multi-line patch
  written with bare LF makes the whole file show up in `git diff`.
* **Scratch output never lands at the repo root.** It goes in `.local/` — `.local/dist-test/`,
  `.local/logs/`, `.local/release-local/`. The paths are defined once in `scripts/paths.mjs`.
* **A behaviour change updates its documentation.** A page under `docs/` that no longer
  describes the code is a bug in the change.
* **A changelog entry states the reason.** Under `## [Unreleased]`, in **Added**,
  **Changed** or **Fixed**: a bold sentence naming what changed, then why.

## Pull requests

1. Branch off `main` and keep one concern per pull request.
2. Reference the issue the change answers, if there is one.
3. Say what you changed and why; the [pull request template](.github/PULL_REQUEST_TEMPLATE.md)
   asks for the parts a reviewer cannot infer from the diff.
4. CI runs `typecheck`, `styles` and `test` on Node 24 for every push.

## Releasing

A release is one commit and one tag. The installers are built by the workflow, not by hand.

1. Close the changelog: insert `## [x.y.z] - YYYY-MM-DD` directly under `## [Unreleased]` in
   `CHANGELOG.md`, so everything written under `[Unreleased]` becomes that release's section.
2. Bump the version in `package.json` and the first two versions in `package-lock.json`.
3. Commit as `Release x.y.z` and tag that commit: `git tag -a v0.4.2 -m "Release 0.4.2"`.
4. Push the commit and the tag. The tag push starts
   [`.github/workflows/release.yml`](.github/workflows/release.yml), which packages on the
   self-hosted Windows, Linux and macOS runners — a `.dmg` is only made on macOS and an
   AppImage only on Linux, so each platform packages on itself — and publishes the GitHub
   release: `beeCode.Setup.x.y.z.exe`, the AppImage, `.deb` and `.tar.gz`, and the `.dmg`.
   The notes are the changelog section itself, read out of `CHANGELOG.md` by
   `scripts/release-notes.mjs`, and the release stays a draft until every installer has
   uploaded.
5. A platform can be rebuilt without moving the tag:
   `gh workflow run release.yml -f tag=v0.4.2`.

A self-hosted runner needs no tooling of its own: `actions/setup-node` fetches Node from
`.nvmrc` on every run, and checkout downloads the tree without git. The one thing the workflow
cannot supply is `fakeroot` on Linux — the `.deb` goes through fpm, the runner has no
passwordless sudo — so without it the release goes out with no `.deb` and the job says so. The
macOS `.dmg` is unsigned: no Developer ID certificate lives on that machine.

## Reporting a problem

[Issues](https://github.com/steelburn/beecode/issues) are open. A useful desktop bug report
carries the beeCode version (Settings → About), the OS, the steps, and the log file from
`~/.beecode/logs/`. A security problem goes to [SECURITY.md](SECURITY.md) instead — not to
a public issue.
