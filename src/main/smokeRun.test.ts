import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSmokeRun, removeSmokeRun, smokeRunProblems } from './smokeRun';

/**
 * A throwaway "real machine": a home directory, the folder the gate is started from, and an
 * empty environment. Neither has been isolated yet — that is what `openSmokeRun` is for.
 */
function machine(): { root: string; home: string; cwd: string; env: Record<string, string | undefined> } {
  const root = mkdtempSync(join(tmpdir(), 'smoke-run-test-'));
  const home = join(root, 'home');
  const cwd = join(root, 'project');
  mkdirSync(join(home, '.beecode', 'slates', 's1'), { recursive: true });
  mkdirSync(join(cwd, '.beecode', 'slates', 's1'), { recursive: true });
  writeFileSync(join(home, '.beecode', 'slates', 's1', 'note.md'), 'home slate\n', 'utf8');
  writeFileSync(join(cwd, '.beecode', 'slates', 's1', 'note.md'), 'project slate\n', 'utf8');
  return { root, home, cwd, env: {} };
}

test('a run with no redirect of its own points both roots at a throwaway dir and cleans it up', () => {
  const m = machine();
  try {
    const run = openSmokeRun({ cwd: m.cwd, home: m.home, env: m.env });
    try {
      assert.ok(run.temp, 'a temp root is created when neither variable is set');
      assert.equal(run.home, join(run.temp, 'home'));
      assert.equal(run.workspace, join(run.temp, 'workspace'));
      assert.ok(existsSync(run.home), 'the home directory exists before anything reads it');
      assert.ok(existsSync(run.workspace));
      assert.equal(m.env.BEECODE_HOME, run.home, 'the app reads the redirected value');
      assert.equal(m.env.BEECODE_WORKSPACE, run.workspace);
      assert.deepEqual(smokeRunProblems(run), [], 'a clean run has nothing to report');
    } finally {
      removeSmokeRun(run);
    }
    assert.equal(existsSync(run.temp), false, 'the temp root is removed afterwards');
    assert.ok(existsSync(join(m.home, '.beecode', 'slates', 's1', 'note.md')), 'the real store is untouched');
  } finally {
    rmSync(m.root, { recursive: true, force: true });
  }
});

test('a launcher that isolated the run itself keeps its dirs and no temp root is made', () => {
  const m = machine();
  try {
    const launcherHome = join(m.root, 'launcher-home');
    const launcherWorkspace = join(m.root, 'launcher-workspace');
    const env = { BEECODE_HOME: launcherHome, BEECODE_WORKSPACE: launcherWorkspace };
    const run = openSmokeRun({ cwd: m.cwd, home: m.home, env });
    assert.equal(run.temp, null);
    assert.equal(run.home, launcherHome);
    assert.equal(run.workspace, launcherWorkspace);
    removeSmokeRun(run);
    assert.deepEqual(env, { BEECODE_HOME: launcherHome, BEECODE_WORKSPACE: launcherWorkspace });
  } finally {
    rmSync(m.root, { recursive: true, force: true });
  }
});

test('only one of the two variables set: the other one is redirected, the given one kept', () => {
  const m = machine();
  try {
    const launcherHome = join(m.root, 'launcher-home');
    mkdirSync(launcherHome, { recursive: true });
    const env: Record<string, string | undefined> = { BEECODE_HOME: launcherHome };
    const run = openSmokeRun({ cwd: m.cwd, home: m.home, env });
    try {
      assert.ok(run.temp);
      assert.equal(run.home, launcherHome);
      assert.equal(run.workspace, join(run.temp, 'workspace'));
    } finally {
      removeSmokeRun(run);
    }
    assert.ok(existsSync(launcherHome), 'the dir the launcher named survives the cleanup');
  } finally {
    rmSync(m.root, { recursive: true, force: true });
  }
});

test('a slate written into the real stores during the run fails the gate', () => {
  const m = machine();
  try {
    const run = openSmokeRun({ cwd: m.cwd, home: m.home, env: m.env });
    try {
      // Something the harness did by mistake: it reached the user's own store instead of
      // the redirected one. The digest was taken before the run, so this is now visible.
      writeFileSync(join(m.home, '.beecode', 'slates', 's1', 'note.md'), 'clobbered\n', 'utf8');
      writeFileSync(join(m.cwd, '.beecode', 'slates', 's1', 'extra.md'), 'new slate\n', 'utf8');
      const problems = smokeRunProblems(run);
      assert.equal(problems.length, 2, JSON.stringify(problems));
      assert.match(problems.join('\n'), /user home slates changed/);
      assert.match(problems.join('\n'), /current folder slates changed/);
    } finally {
      removeSmokeRun(run);
    }
  } finally {
    rmSync(m.root, { recursive: true, force: true });
  }
});

test('a store that did not exist before the run is reported when it appears', () => {
  const m = machine();
  try {
    rmSync(join(m.cwd, '.beecode'), { recursive: true, force: true });
    const run = openSmokeRun({ cwd: m.cwd, home: m.home, env: m.env });
    try {
      mkdirSync(join(m.cwd, '.beecode', 'slates', 's1'), { recursive: true });
      const problems = smokeRunProblems(run);
      assert.equal(problems.length, 1, JSON.stringify(problems));
      assert.match(problems[0], /current folder slates appeared/);
    } finally {
      removeSmokeRun(run);
    }
  } finally {
    rmSync(m.root, { recursive: true, force: true });
  }
});

test('the workspace named in the real config is guarded as well', () => {
  const m = machine();
  const project = join(m.root, 'configured');
  try {
    mkdirSync(join(project, '.beecode', 'slates', 's9'), { recursive: true });
    writeFileSync(join(project, '.beecode', 'slates', 's9', 'note.md'), 'configured slate\n', 'utf8');
    writeFileSync(
      join(m.home, '.beecode', 'config.json'),
      JSON.stringify({ workspace: { root: project } }),
      'utf8',
    );
    const run = openSmokeRun({ cwd: m.cwd, home: m.home, env: m.env });
    try {
      assert.deepEqual(smokeRunProblems(run), []);
      writeFileSync(join(project, '.beecode', 'slates', 's9', 'note.md'), 'touched\n', 'utf8');
      const problems = smokeRunProblems(run);
      assert.equal(problems.length, 1, JSON.stringify(problems));
      assert.match(problems[0], /configured workspace slates changed/);
    } finally {
      removeSmokeRun(run);
    }
  } finally {
    rmSync(m.root, { recursive: true, force: true });
  }
});

test('cleanup twice is harmless and never touches a dir the run did not create', () => {
  const m = machine();
  try {
    const run = openSmokeRun({ cwd: m.cwd, home: m.home, env: m.env });
    const temp = run.temp;
    assert.ok(temp);
    removeSmokeRun(run);
    removeSmokeRun(run);
    assert.equal(existsSync(temp), false);
    assert.ok(existsSync(join(m.cwd, '.beecode', 'slates', 's1', 'note.md')));
  } finally {
    rmSync(m.root, { recursive: true, force: true });
  }
});

test('an exit that never reaches the harness still removes the temp root', () => {
  const m = machine();
  try {
    const before = process.listeners('exit').length;
    const run = openSmokeRun({ cwd: m.cwd, home: m.home, env: m.env });
    const temp = run.temp;
    assert.ok(temp);
    const added = process.listeners('exit').slice(before) as Array<() => void>;
    assert.equal(added.length, 1, 'the run registers exactly one safety net');
    // What Node does on `app.exit()`, a crash path or a second instance: the handler runs
    // and the harness never gets to its own cleanup.
    added[0]();
    assert.equal(existsSync(temp), false, 'the temp root went with the process');
    assert.ok(existsSync(join(m.home, '.beecode', 'slates', 's1', 'note.md')), 'the user store stayed');
    removeSmokeRun(run);
  } finally {
    rmSync(m.root, { recursive: true, force: true });
  }
});
