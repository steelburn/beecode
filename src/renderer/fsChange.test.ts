import assert from 'node:assert/strict';
import test from 'node:test';
import type { FsChange, FsListing } from '../shared/protocol';
import { changeTouchesFolder, isInside, sameListing } from './fsChange';

/**
 * The silent-refresh contract, tested without a DOM or a watcher: a change batch either is
 * relevant to the folder on screen or it is not, and a re-read either differs from what is
 * painted or it does not.
 */

function listing(path: string, ...names: string[]): FsListing {
  return {
    path,
    entries: names.map((name) => ({
      name,
      path: `${path}/${name}`,
      dir: false,
      size: 1,
    })),
    truncated: false,
  };
}

function change(root: string, ...paths: string[]): FsChange {
  return { root, paths, truncated: false, at: '2026-01-01T00:00:00.000Z' };
}

test('isInside: the folder itself and its children, nothing that merely shares a prefix', () => {
  assert.equal(isInside('/work/beecode', '/work/beecode'), true);
  assert.equal(isInside('/work/beecode/src/main.ts', '/work/beecode'), true);
  assert.equal(isInside('/work/beecode/src', '/work/beecode/'), true);
  assert.equal(isInside('/work/beecode-2/file.ts', '/work/beecode'), false);
  assert.equal(isInside('/work/other/file.ts', '/work/beecode'), false);
});

test('isInside ignores case and Windows separators', () => {
  assert.equal(isInside('C:\\Work\\BeeCode\\src\\a.ts', 'c:/work/beecode'), true);
  assert.equal(isInside('c:/work/beecode/a.ts', 'C:\\Work\\BeeCode\\'), true);
});

test('changeTouchesFolder: only the batches that can change the folder on screen count', () => {
  const folder = '/work/beecode/src';
  assert.equal(changeTouchesFolder(change('/work/beecode', '/work/beecode/src/new.ts'), folder), true);
  assert.equal(changeTouchesFolder(change('/work/beecode', '/work/beecode/README.md'), folder), false);
  // A truncated batch could hide a relevant path, so it always counts.
  assert.equal(
    changeTouchesFolder(
      { root: '/work/beecode', paths: [], truncated: true, at: '2026-01-01T00:00:00.000Z' },
      folder,
    ),
    true,
  );
});

test('sameListing: a repaint is skipped unless the entries really changed', () => {
  const before = listing('/work/beecode/src', 'a.ts', 'b.ts');
  assert.equal(sameListing(before, listing('/work/beecode/src', 'a.ts', 'b.ts')), true);
  // A new file, a removed file, another order and another folder all differ.
  assert.equal(sameListing(before, listing('/work/beecode/src', 'a.ts', 'b.ts', 'c.ts')), false);
  assert.equal(sameListing(before, listing('/work/beecode/src', 'a.ts')), false);
  assert.equal(sameListing(before, listing('/work/beecode/src', 'b.ts', 'a.ts')), false);
  assert.equal(sameListing(before, listing('/work/beecode/lib', 'a.ts', 'b.ts')), false);
  // A size change is a real change: the row shows it.
  const grown = listing('/work/beecode/src', 'a.ts', 'b.ts');
  grown.entries[0].size = 99;
  assert.equal(sameListing(before, grown), false);
  // Nothing painted yet: the first listing must always reach the DOM.
  assert.equal(sameListing(undefined, before), false);
});
