import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { mayReveal, revealRoots } from './revealTargets';

test('revealRoots allows the workspace and the app memory folder, nothing else', () => {
  const home = mkdtempSync(join(tmpdir(), 'beecode-reveal-'));
  const previous = process.env.BEECODE_HOME;
  process.env.BEECODE_HOME = home;
  try {
    const workspace = join(home, 'work', 'project');
    const roots = revealRoots(workspace);
    // The notes folder the Memory panel opens: user scope, so outside every workspace.
    assert.equal(mayReveal(join(home, 'memory', 'notes', 'pref.md'), roots), true);
    assert.equal(mayReveal(join(home, 'memory', 'repos', 'abc123', 'notes'), roots), true);
    assert.equal(mayReveal(join(home, 'memory'), roots), true);
    // The workspace itself and anything below it still work.
    assert.equal(mayReveal(workspace, roots), true);
    assert.equal(mayReveal(join(workspace, 'src', 'app.ts'), roots), true);
    // A sibling of the memory folder, another drive or a prefix trick does not.
    assert.equal(mayReveal(join(home, 'config.json'), roots), false);
    assert.equal(mayReveal(join(home, 'memory-evil', 'notes'), roots), false);
    assert.equal(mayReveal(join(home, 'work', 'other-project'), roots), false);
    assert.equal(mayReveal(join(home, '..', 'anything'), roots), false);
  } finally {
    if (previous === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('revealRoots still allows the memory folder when no workspace is open', () => {
  const home = mkdtempSync(join(tmpdir(), 'beecode-reveal-'));
  const previous = process.env.BEECODE_HOME;
  process.env.BEECODE_HOME = home;
  try {
    const roots = revealRoots('');
    assert.equal(mayReveal(join(home, 'memory', 'notes'), roots), true);
    assert.equal(mayReveal(join(tmpdir(), 'elsewhere'), roots), false);
  } finally {
    if (previous === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});
