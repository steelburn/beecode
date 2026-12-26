import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adoptableRecords, evictionVictims, nextSequence, tabInfo, type Tab } from './tabs';

function tab(id: string, lastUsed: number, extra: Partial<Tab> = {}): Tab {
  return {
    id,
    url: `https://example.test/${id}`,
    title: id,
    loading: false,
    owner: '/ws',
    lastUsed,
    zoom: 1,
    userAgentPreset: 'native',
    gestureUntil: 0,
    userGestureUntil: 0,
    hibernated: false,
    ...extra,
  };
}

test('the tab cap closes the least recently used tabs, never the active one', () => {
  const tabs = [tab('tab-1', 10), tab('tab-2', 30), tab('tab-3', 20)];
  // Three live tabs, cap two, and a fourth about to be opened: two of them have to go — the
  // oldest first, so tab-2 (30) survives.
  assert.deepEqual(evictionVictims(tabs, '/ws', 2, { keep: 'tab-4' }), ['tab-1', 'tab-3']);
  // Cap one with the tab being opened kept: everything else goes, oldest first.
  assert.deepEqual(evictionVictims(tabs, '/ws', 1, { keep: 'tab-3' }), ['tab-1', 'tab-2']);
});

test('another workspace never pays for a tab opened here', () => {
  const tabs = [tab('tab-1', 10), tab('tab-2', 20, { owner: '/other' })];
  assert.deepEqual(evictionVictims(tabs, '/ws', 1, { keep: 'tab-3' }), ['tab-1']);
  assert.deepEqual(evictionVictims(tabs, '/other', 1, { keep: 'tab-3' }), ['tab-2']);
});

test('under the cap nothing is evicted', () => {
  const tabs = [tab('tab-1', 10)];
  assert.deepEqual(evictionVictims(tabs, '/ws', 4, { keep: 'tab-2' }), []);
  assert.deepEqual(evictionVictims([], '/ws', 4), []);
});

test('the reported tab carries its failure and its hibernated flag', () => {
  const hibernated = tabInfo(tab('tab-1', 1, { hibernated: true }), 'tab-1');
  assert.equal(hibernated.active, true);
  assert.equal(hibernated.hibernated, true);
  assert.equal('error' in hibernated, false);

  const failed = tabInfo(tab('tab-2', 1, { error: 'the site refused the connection' }), 'tab-1');
  assert.equal(failed.active, false);
  assert.equal(failed.error, 'the site refused the connection');
});

test('a restored tab id cannot collide with a fresh one', () => {
  assert.equal(nextSequence([]), 0);
  assert.equal(nextSequence(['tab-3', 'tab-11', 'tab-2']), 11);
  // Ids that are not ours are ignored rather than trusted.
  assert.equal(nextSequence(['tab-x', 'other', 'tab-7']), 7);
});

const record = (id: string) => ({ id });

test('adoption stops at the room the cap leaves', () => {
  const records = [record('tab-9'), record('tab-8'), record('tab-7'), record('tab-6')];
  // Four live tabs and a cap of four: nothing is adopted. This is the reported bug — the set
  // came back with all four records on top of the four tabs it already had, eight in a strip
  // meant to hold four.
  assert.deepEqual(
    adoptableRecords(records, ['tab-1', 'tab-2', 'tab-3', 'tab-4'], 4, 4),
    [],
  );
  // Two live tabs leave room for the two newest records, not for all four.
  assert.deepEqual(
    adoptableRecords(records, ['tab-1', 'tab-2'], 2, 4).map((r) => r.id),
    ['tab-9', 'tab-8'],
  );
  assert.deepEqual(adoptableRecords(records, [], 0, 4).length, 4);
  assert.deepEqual(adoptableRecords(records, [], 0, 2).map((r) => r.id), ['tab-9', 'tab-8']);
});

test('a record whose id a live tab already holds is not adopted twice', () => {
  const records = [record('tab-9'), record('tab-2'), record('tab-8')];
  assert.deepEqual(
    adoptableRecords(records, ['tab-2'], 1, 4).map((r) => r.id),
    ['tab-9', 'tab-8'],
  );
});

test('a set already at or over the cap adopts nothing', () => {
  const records = [record('tab-9')];
  assert.deepEqual(adoptableRecords(records, ['tab-1', 'tab-2'], 2, 1), []);
  assert.deepEqual(adoptableRecords(records, ['tab-1'], 6, 4), []);
});

test('a nonsense cap or count still leaves a usable budget', () => {
  const records = [record('tab-9')];
  assert.deepEqual(
    adoptableRecords(records, [], Number.NaN, 4).map((r) => r.id),
    ['tab-9'],
  );
  assert.deepEqual(
    adoptableRecords(records, [], 0, Number.NaN).map((r) => r.id),
    ['tab-9'],
  );
});
