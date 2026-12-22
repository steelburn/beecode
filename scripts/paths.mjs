// Where generated output is allowed to land.
//
// Everything regenerable — test bundles, smoke and probe reports, Electron profiles,
// packaging scratch, logs — goes under `.local/` (gitignored, one entry in `.gitignore`)
// so the workspace root reads as source only: src/, scripts/, docs/, resources/ plus the
// canonical build products (`dist/`, `release/`). Never write generated output to the
// workspace root from a script; add a subdirectory under `.local/` instead.
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root — the parent of `scripts/`, also the cwd every script runs from. */
export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The single scratch root. Ignored by git as a whole. */
export const localDir = join(root, '.local');

/** Test bundles, smoke/probe/driver reports and the throwaway Electron profiles. */
export const distTestDir = join(localDir, 'dist-test');

/** `app-out.log` / `app-err.log` from a local Electron run, and detached-run transcripts. */
export const logsDir = join(localDir, 'logs');

/** Scratch packaging output (`electron-builder --dir`), kept so `release/` is untouched. */
export const releaseLocalDir = join(localDir, 'release-local');
