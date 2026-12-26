import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LoadWatch, loadErrorText, quietWindow, setQuietWindow } from './loading';

/**
 * The load bookkeeping is timing, so the tests stay on real timers with tiny budgets: a wait
 * that has to poll shows up as a hang rather than as a wrong answer.
 */
const FAST = { timeoutMs: 300, graceMs: 5, quietMs: 0 };

test('an idle tab answers at once instead of waiting for a load that never starts', async () => {
  const watch = new LoadWatch();
  const started = Date.now();
  const state = await watch.settled(FAST);
  assert.equal(state.loading, false);
  assert.equal(state.error, undefined);
  // The grace window is the whole cost: nowhere near the timeout.
  assert.ok(Date.now() - started < 200, 'settled() paid the full timeout for an idle tab');
});

test('the waiter wakes on did-stop-loading, not on a poll', async () => {
  const watch = new LoadWatch();
  watch.start();
  assert.equal(watch.busy, true);
  const waiting = watch.settled({ ...FAST, timeoutMs: 5000 });
  setTimeout(() => watch.stop(), 20);
  const started = Date.now();
  const state = await waiting;
  assert.equal(state.loading, false);
  assert.ok(Date.now() - started < 1000, 'the waiter was not woken by the event');
});

test('a page that never stops gives up at the budget and says it is still loading', async () => {
  const watch = new LoadWatch();
  watch.start();
  const state = await watch.settled({ timeoutMs: 40, graceMs: 0, quietMs: 0 });
  assert.equal(state.loading, true);
});

test('a failed load is reported, and a fresh attempt clears it', async () => {
  const watch = new LoadWatch();
  watch.start();
  watch.fail('the site refused the connection');
  assert.deepEqual(watch.state, { loading: false, error: 'the site refused the connection' });

  watch.start();
  assert.deepEqual(watch.state, { loading: true });
});

test('a failure that arrives while someone is waiting is handed to that waiter', async () => {
  const watch = new LoadWatch();
  watch.start();
  const waiting = watch.settled({ ...FAST, timeoutMs: 2000 });
  setTimeout(() => watch.fail('timed out'), 10);
  const state = await waiting;
  assert.equal(state.loading, false);
  assert.equal(state.error, 'timed out');
});

test('the quiet window is configurable, and defaulted', () => {
  const original = quietWindow();
  try {
    setQuietWindow(0);
    assert.equal(quietWindow(), 0);
    setQuietWindow(250);
    assert.equal(quietWindow(), 250);
  } finally {
    setQuietWindow(original);
  }
  assert.ok(quietWindow() >= 0);
});

test('a Chromium failure code becomes something a reader can act on', () => {
  assert.match(loadErrorText(-106, 'ERR_INTERNET_DISCONNECTED'), /offline|connect/i);
  assert.match(loadErrorText(-105, 'ERR_NAME_NOT_RESOLVED'), /domain|resolve|find/i);
  // An unknown code still says what happened rather than swallowing it.
  assert.match(loadErrorText(-999, 'ERR_SOMETHING_NEW'), /ERR_SOMETHING_NEW/);
});
