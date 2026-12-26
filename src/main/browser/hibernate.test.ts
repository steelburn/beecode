import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HibernateStore, type HibernatedTab } from './hibernate';

function flushed(id: string, at: number, extra: Partial<HibernatedTab> = {}): HibernatedTab {
  return { id, url: `https://example.test/${id}`, title: id, zoom: 1, at, ...extra };
}

function workspace<T>(fn: (root: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'beecode-hibernate-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a flushed tab comes back off disk as the tab it was', () => {
  workspace((root) => {
    const store = new HibernateStore(root);
    store.save('/ws', flushed('tab-2', 200, { scroll: { x: 0, y: 640 }, sessionId: 's1', zoom: 1.25 }));
    store.save('/ws', flushed('tab-1', 100));

    const back = store.list('/ws');
    // Most recently flushed first, so the tab the user was on is the one that comes back on top.
    assert.deepEqual(back.map((tab) => tab.id), ['tab-2', 'tab-1']);
    const restored = back[0];
    assert.equal(restored.url, 'https://example.test/tab-2');
    assert.equal(restored.zoom, 1.25);
    assert.deepEqual(restored.scroll, { x: 0, y: 640 });
    assert.equal(restored.sessionId, 's1');
  });
});

test('each workspace has its own folder, and an empty one reads as nothing', () => {
  workspace((root) => {
    const store = new HibernateStore(root);
    store.save('/ws-a', flushed('tab-1', 1));
    store.save('/ws-b', flushed('tab-2', 1));
    assert.deepEqual(store.list('/ws-a').map((tab) => tab.id), ['tab-1']);
    assert.deepEqual(store.list('/ws-b').map((tab) => tab.id), ['tab-2']);
    assert.deepEqual(store.list('/ws-c'), []);
    // Two spellings of one folder are one workspace, so they share a folder.
    assert.equal(store.folder('/ws-a/'), store.folder('/ws-a'));
  });
});

test('removing one tab leaves the others; clearing empties the folder', () => {
  workspace((root) => {
    const store = new HibernateStore(root);
    store.save('/ws', flushed('tab-1', 1));
    store.save('/ws', flushed('tab-2', 2));
    store.remove('/ws', 'tab-1');
    assert.deepEqual(store.list('/ws').map((tab) => tab.id), ['tab-2']);
    store.clear('/ws');
    assert.deepEqual(store.list('/ws'), []);
  });
});

test('a record that is not ours is skipped, not trusted', () => {
  workspace((root) => {
    const store = new HibernateStore(root);
    store.save('/ws', flushed('tab-1', 1));
    writeFileSync(join(store.folder('/ws'), 'tab-2.json'), '{ not json', 'utf8');
    writeFileSync(join(store.folder('/ws'), 'tab-3.json'), JSON.stringify({ id: 'tab-3' }), 'utf8');
    // A tab id that is not a file name never reaches the disk in the first place.
    store.save('/ws', flushed('../escape', 3));
    assert.deepEqual(store.list('/ws').map((tab) => tab.id), ['tab-1']);
  });
});

test('host.ts restores a flushed set on the first read, and only up to the cap', () => {
  // Two bugs pinned here, both reported from a live app. The dock opened empty after a restart
  // because adoption only ran when the workspace *changed*; and once it did run, the set came
  // back over `maxTabs` because the records were sliced by the cap without counting the tabs
  // already in the strip. `host.ts` is read as source — the alternative is an Electron runtime
  // a plain-node test cannot have.
  const host = readFileSync('src/main/browser/host.ts', 'utf8');
  assert.match(
    host,
    /this\.ensureAdopted\(this\.owner\);\s+return this\.stateFor\(this\.owner\);/,
    'state() restores the set before it reads it',
  );
  assert.match(host, /this\.ensureAdopted\(current\);/, 'a workspace switch adopts too');
  assert.match(host, /adoptableRecords\(/, 'the budget comes from the shared decision');
  assert.match(host, /live\.length,/, 'measured against the tabs already in the strip');
  assert.doesNotMatch(
    host,
    /records\.slice\(0, config\.maxTabs\)/,
    'the per-call slice that ignored the live tabs is gone',
  );
  assert.match(
    host,
    /nextSequence\(records\.map\(/,
    'new ids are numbered above every record on disk, not just the adopted ones',
  );
});

test('host.ts parks the set on quit instead of closing it', () => {
  // `closeTab` deletes the record, so disposing through it wiped every parked set on a
  // graceful quit — the next run opened empty, with only a killed process leaving records
  // behind. The restore path is worthless if the exit path deletes what it reads.
  const host = readFileSync('src/main/browser/host.ts', 'utf8');
  assert.match(
    host,
    /if \(this\.opts\.config\(\)\.hibernateInactiveWorkspaces\) this\.parkAll\(\);/,
    'dispose parks when hibernation is on',
  );
  assert.match(host, /private parkAll\(\): void \{/);
  assert.match(
    host,
    /this\.evictedOnOpen = this\.enforceTabCap\(owner, tab\.id\);\s+return tab;/,
    'the tab just opened owns the slot the cap reserves',
  );
  // The record has to be written *after* the close, or `closeTab`'s remove takes it straight
  // back off the disk.
  assert.match(
    host,
    /private parkAll\(\): void \{[\s\S]{0,400}?this\.closeTab\(tab\.id\);\s+this\.store\.save\(/,
    'the save follows the close',
  );
});
