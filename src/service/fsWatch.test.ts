import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { FsChange } from '../shared/protocol';
import { watchWorkspace } from './fsWatch';

/**
 * The watch is a hint, not a log: what matters is that a file appearing in the workspace
 * produces exactly one debounced batch, that a burst collapses into it, and that nothing
 * fires after dispose. Recursive watching is only supported on macOS and Windows, so the
 * nested case is skipped elsewhere rather than pretended to work.
 */

let root = '';

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'beecode-watch-'));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

const waitFor = async (check: () => boolean, ms = 4000): Promise<boolean> => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return check();
};

test('a new file in the root produces one debounced batch', async () => {
  const batches: FsChange[] = [];
  const watch = watchWorkspace({ roots: [root], onChange: (change) => batches.push(change), debounceMs: 30 });
  try {
    await writeFile(join(root, 'one.txt'), 'one');
    assert.ok(await waitFor(() => batches.length > 0), 'no change reported');
    const afterFirst = batches.length;
    // Three writes in a row must not become three events: they coalesce into one batch.
    await writeFile(join(root, 'two.txt'), 'two');
    await writeFile(join(root, 'three.txt'), 'three');
    await writeFile(join(root, 'four.txt'), 'four');
    assert.ok(await waitFor(() => batches.length > afterFirst), 'burst not reported');
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(batches.length, afterFirst + 1);
    assert.equal(batches[afterFirst].root, root);
    assert.equal(batches[afterFirst].truncated, false);
    assert.ok(batches[afterFirst].paths.length >= 1 && batches[afterFirst].paths.length <= 3);
    assert.ok(batches[afterFirst].at.length > 0);
  } finally {
    watch.dispose();
  }
});

test('a burst is capped and marked truncated', async () => {
  const batches: FsChange[] = [];
  const watch = watchWorkspace({
    roots: [root],
    onChange: (change) => batches.push(change),
    debounceMs: 40,
    maxPaths: 2,
  });
  try {
    for (let index = 0; index < 6; index += 1) await writeFile(join(root, `burst-${index}.txt`), 'x');
    assert.ok(await waitFor(() => batches.length > 0), 'no change reported');
    assert.ok(batches[0].paths.length <= 2, 'cap not applied');
    assert.equal(batches[0].truncated, true);
  } finally {
    watch.dispose();
  }
});

test('nothing is reported after dispose', async () => {
  const batches: FsChange[] = [];
  const watch = watchWorkspace({ roots: [root], onChange: (change) => batches.push(change), debounceMs: 20 });
  await writeFile(join(root, 'before-dispose.txt'), 'x');
  assert.ok(await waitFor(() => batches.length > 0), 'no change reported');
  watch.dispose();
  const seen = batches.length;
  await writeFile(join(root, 'after-dispose.txt'), 'x');
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(batches.length, seen);
});

test('a missing root is skipped rather than thrown', () => {
  const watch = watchWorkspace({ roots: [join(root, 'nope'), '  '], onChange: () => {} });
  assert.deepEqual(watch.roots, [join(root, 'nope')]);
  watch.dispose();
  watch.dispose();
});

test('a throwing listener keeps the watcher alive', async () => {
  let calls = 0;
  const watch = watchWorkspace({
    roots: [root],
    onChange: () => {
      calls += 1;
      throw new Error('boom');
    },
    debounceMs: 20,
    log: { debug() {}, info() {}, warn() {}, error() {} },
  });
  try {
    await writeFile(join(root, 'throwing.txt'), 'x');
    assert.ok(await waitFor(() => calls > 0), 'listener never called');
  } finally {
    watch.dispose();
  }
});
