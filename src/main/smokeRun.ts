// The isolation a smoke run needs, kept apart from the harness itself.
//
// This module is electron-free on purpose: a unit test can drive it without booting the
// app, which is the only way to prove that a run leaves the user's own stores alone.
// `smoke.ts` re-exports the three entry points, so `main.ts` still talks to one module.

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';

/** Where a run looks for the user's real stores, and which environment it may redirect. */
export interface SmokeRunOptions {
  /** The folder the gate was started from, whose slates are guarded too. */
  cwd?: string;
  /** The user's home directory. */
  home?: string;
  /** The environment to point at throwaway dirs; `process.env` in a real run. */
  env?: Record<string, string | undefined>;
}
/** A directory a smoke run must leave byte-identical, and its digest before the run. */
export interface GuardedDir {
  label: string;
  dir: string;
  digest: string | null;
}

/** The isolation a run was started with. */
export interface SmokeRun {
  /** Temp root created for this run, or null when the launcher had already isolated it. */
  temp: string | null;
  home: string;
  workspace: string;
  guarded: GuardedDir[];
}

/** Content digest of a directory: null when it is not there at all. */
function digestDirSync(dir: string): string | null {
  let entries: string[];
  try {
    entries = (readdirSync(dir, { recursive: true }) as string[]).slice().sort();
  } catch {
    return null;
  }
  const hash = createHash('sha256');
  for (const entry of entries) {
    const full = join(dir, entry);
    const stat = statSync(full, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    // The relative path matters as much as the bytes: a renamed slate is a changed store.
    hash.update(relative(dir, full).split(sep).join('/'));
    hash.update('\0');
    hash.update(readFileSync(full));
  }
  return hash.digest('hex');
}

/** The workspace the user's real config points at, if it names one. */
function realWorkspaceRoot(homeRoot: string): string {
  const home = join(homeRoot, '.beecode');
  try {
    const parsed = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as {
      workspace?: { root?: string };
    };
    return (parsed.workspace?.root ?? '').trim();
  } catch {
    return '';
  }
}

/**
 * The stores a run may not touch: the user's own home slates, the slates of the workspace
 * their config names, and the slates of whatever folder the gate was started from.
 */
function guardDirs(cwd: string, homeRoot: string): { label: string; dir: string }[] {
  const guarded = [{ label: 'user home', dir: join(homeRoot, '.beecode', 'slates') }];
  const root = realWorkspaceRoot(homeRoot);
  if (root) guarded.push({ label: 'configured workspace', dir: join(root, '.beecode', 'slates') });
  guarded.push({ label: 'current folder', dir: join(cwd, '.beecode', 'slates') });
  return guarded;
}

/**
 * Called from main.ts before anything reads BEECODE_HOME or BEECODE_WORKSPACE. Points both
 * at a throwaway root unless the launcher already set them, and hashes the real stores.
 */
export function openSmokeRun(options: SmokeRunOptions = {}): SmokeRun {
  const cwd = options.cwd ?? process.cwd();
  const homeRoot = options.home ?? homedir();
  const env = options.env ?? process.env;
  const guarded = guardDirs(cwd, homeRoot).map((g) => ({ ...g, digest: digestDirSync(g.dir) }));
  let temp: string | null = null;
  if (!env.BEECODE_HOME || !env.BEECODE_WORKSPACE) {
    temp = mkdtempSync(join(tmpdir(), 'beecode-smoke-'));
    // A normal run removes the root itself, failure included. This is the safety net for the
    // exits that never reach that code: another instance holding the lock, a crash during
    // boot, `app.exit()` from somewhere else.
    const root = temp;
    process.once('exit', () => {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // Nothing is recoverable at exit; a leftover temp dir is not worth a crash.
      }
    });
    if (!env.BEECODE_HOME) {
      env.BEECODE_HOME = join(temp, 'home');
      mkdirSync(env.BEECODE_HOME, { recursive: true });
    }
    if (!env.BEECODE_WORKSPACE) {
      env.BEECODE_WORKSPACE = join(temp, 'workspace');
      mkdirSync(env.BEECODE_WORKSPACE, { recursive: true });
    }
  }
  return {
    temp,
    home: env.BEECODE_HOME ?? '',
    workspace: env.BEECODE_WORKSPACE ?? '',
    guarded,
  };
}

/** What changed in the user's stores during the run — empty means untouched. */
export function smokeRunProblems(run: SmokeRun): string[] {
  const problems: string[] = [];
  for (const g of run.guarded) {
    const now = digestDirSync(g.dir);
    if (now === g.digest) continue;
    const what = g.digest === null ? 'appeared' : now === null ? 'disappeared' : 'changed';
    problems.push(`${g.label} slates ${what}: ${g.dir}`);
  }
  return problems;
}

/** Remove the throwaway root. Safe to call twice and after a failed run. */
export function removeSmokeRun(run: SmokeRun): void {
  if (!run.temp) return;
  try {
    rmSync(run.temp, { recursive: true, force: true });
  } catch {
    // A leftover temp dir must not turn a passing gate into a failing one.
  }
}
