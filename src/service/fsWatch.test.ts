import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { FsChange } from '../shared/protocol';
import { watchWorkspace, type WorkspaceWatch } from './fsWatch';

/**
 * The watch is a hint, not a log: what matters is that a file appearing in the workspace
 * produces one debounced batch, that a burst collapses into it, and that nothing fires after
 * `dispose()`.
 *
 * Two things used to make these tests fail only under load, when `node --test` runs every
 * other suite on the same machine:
 *
 *  - Delivery was a race. A tight `debounceMs` assumed the writes finish before the timer
 *    fires; on a busy machine they don't, so one burst split into several batches and the
 *    counts broke. The count-sensitive tests therefore never let the timer decide: they use
 *    a window far longer than the test and call `flush()` once the file system has had a
 *    quiet moment to report the writes. How fast a write lands no longer changes the result.
 *  - The root was shared by the whole file. An event still in flight from the previous test
 *    landed in the next test's watcher and polluted its first batch. Every test now gets a
 *    folder of its own.
 */

/** Longer than any file-system event takes to arrive, even on a loaded machine. */
const QUIET_MS = 250;

/**
 * A debounce window that cannot fire inside a test. Delivery is driven by `flush()` instead,
 * which is what removes the timer from the outcome of the count assertions.
 */
const NO_TIMER = 60_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (check: () => boolean, ms = 4000): Promise<boolean> => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await sleep(10);
  }
  return check();
};

/** Run one test against a folder of its own, removed afterwards whatever happens. */
const withRoot = async (run: (root: string) => Promise<void>): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), 'beecode-fswatch-'));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const collect = (): { batches: FsChange[]; onChange: (change: FsChange) => void } => {
  const batches: FsChange[] = [];
  return { batches, onChange: (change) => batches.push(change) };
};

/**
 * Hand over what the watcher has buffered, after the file system has had time to report the
 * writes. The second quiet period is the point: an event that arrives after the first flush
 * shows up as an extra batch, which is exactly what the "one burst, one batch" assertions
 * are there to catch.
 */
const deliver = async (watch: WorkspaceWatch): Promise<void> => {
  await sleep(QUIET_MS);
  watch.flush();
  await sleep(QUIET_MS);
  watch.flush();
};

test('a new file in the root produces one debounced batch', async () => {
  await withRoot(async (root) => {
    const { batches, onChange } = collect();
    // The one test that lets the debounce timer deliver, so the timer itself stays covered.
    // Its window is wide enough that no write can outrun it on a loaded machine.
    const watch = watchWorkspace({ roots: [root], onChange, debounceMs: 300 });
    try {
      await writeFile(join(root, 'one.txt'), 'one');
      assert.ok(await waitFor(() => batches.length > 0), 'no change was reported');
      assert.equal(batches.length, 1, 'one write is one batch');
      assert.equal(batches[0].root, root);
      assert.equal(batches[0].truncated, false);
      assert.ok(
        batches[0].paths.length >= 1 && batches[0].paths.length <= 3,
        `unexpected path count ${batches[0].paths.length}`,
      );
      assert.ok(batches[0].at.length > 0, 'the batch has no timestamp');
      // A single write must not repeat itself once the window has passed again.
      await sleep(QUIET_MS * 2);
      assert.equal(batches.length, 1, 'the same write was reported twice');
    } finally {
      watch.dispose();
    }
  });
});

test('three writes in a row coalesce into one batch', async () => {
  await withRoot(async (root) => {
    const { batches, onChange } = collect();
    const watch = watchWorkspace({ roots: [root], onChange, debounceMs: NO_TIMER });
    try {
      await writeFile(join(root, 'two.txt'), 'two');
      await writeFile(join(root, 'three.txt'), 'three');
      await writeFile(join(root, 'four.txt'), 'four');
      await deliver(watch);
      assert.equal(batches.length, 1, 'the burst was split into several batches');
      assert.equal(batches[0].truncated, false);
      assert.ok(
        batches[0].paths.length >= 1 && batches[0].paths.length <= 3,
        `unexpected path count ${batches[0].paths.length}`,
      );
    } finally {
      watch.dispose();
    }
  });
});

test('a burst is capped and marked truncated', async () => {
  await withRoot(async (root) => {
    const { batches, onChange } = collect();
    const watch = watchWorkspace({ roots: [root], onChange, debounceMs: NO_TIMER, maxPaths: 2 });
    try {
      for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) {
        await writeFile(join(root, `${name}.txt`), name);
      }
      await deliver(watch);
      assert.equal(batches.length, 1, 'the burst was split into several batches');
      assert.equal(batches[0].paths.length, 2, 'the cap was not applied');
      assert.equal(batches[0].truncated, true, 'a capped batch must say so');
    } finally {
      watch.dispose();
    }
  });
});

test('nothing is reported after dispose', async () => {
  await withRoot(async (root) => {
    const { batches, onChange } = collect();
    const watch = watchWorkspace({ roots: [root], onChange, debounceMs: NO_TIMER });
    await writeFile(join(root, 'before.txt'), 'x');
    await deliver(watch);
    assert.equal(batches.length, 1, 'the watched write was not reported');

    watch.dispose();
    await writeFile(join(root, 'after.txt'), 'y');
    await deliver(watch);
    assert.equal(batches.length, 1, 'dispose did not stop the watch');
  });
});

test('a listener that throws does not kill the watch', async () => {
  await withRoot(async (root) => {
    let calls = 0;
    const watch = watchWorkspace({
      roots: [root],
      debounceMs: NO_TIMER,
      onChange: () => {
        calls += 1;
        throw new Error('listener blew up');
      },
    });
    try {
      await writeFile(join(root, 'throwing.txt'), 'x');
      await deliver(watch);
      // Still watching: a second write is reported even though the first listener call threw.
      await writeFile(join(root, 'throwing-again.txt'), 'y');
      await deliver(watch);
      assert.ok(calls > 1, `the watch stopped after the listener threw (${calls} call(s))`);
    } finally {
      watch.dispose();
    }
  });
});

test('a root that does not exist is skipped, not fatal', async () => {
  await withRoot(async (root) => {
    const { batches, onChange } = collect();
    const watch = watchWorkspace({ roots: [join(root, 'missing')], onChange, debounceMs: NO_TIMER });
    try {
      await writeFile(join(root, 'ignored.txt'), 'x');
      await deliver(watch);
      assert.equal(batches.length, 0, 'a root that was never watchable reported a change');
    } finally {
      watch.dispose();
    }
  });
});
