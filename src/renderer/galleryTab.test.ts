import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GALLERY_OPEN_KEY,
  GALLERY_RETURN_KEY,
  parseFlag,
  readGalleryOpen,
  readGalleryReturn,
  writeGalleryOpen,
  writeGalleryReturn,
} from './galleryTab';

/** A stand-in for the renderer's localStorage: the module only gets and sets keys. */
function withStorage(run: (store: Map<string, string>) => void): void {
  const store = new Map<string, string>();
  const scope = globalThis as unknown as { localStorage?: Storage };
  const previous = scope.localStorage;
  scope.localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
  } as Storage;
  try {
    run(store);
  } finally {
    scope.localStorage = previous;
  }
}

test('parseFlag reads only the values this window could have written', () => {
  assert.equal(parseFlag('on'), true);
  assert.equal(parseFlag('1'), true);
  assert.equal(parseFlag('true'), true);
  assert.equal(parseFlag('off'), false);
  assert.equal(parseFlag('0'), false);
  assert.equal(parseFlag(''), false);
  assert.equal(parseFlag(null), false);
  assert.equal(parseFlag('gallery'), false);
});

test('the gallery starts closed in a window that has stored nothing', () => {
  withStorage(() => {
    assert.equal(readGalleryOpen(), false);
    assert.equal(readGalleryReturn(), false);
  });
});

test('open and return survive a round trip through storage', () => {
  withStorage((store) => {
    writeGalleryOpen(true);
    writeGalleryReturn(true);
    assert.equal(store.get(GALLERY_OPEN_KEY), 'on');
    assert.equal(store.get(GALLERY_RETURN_KEY), 'on');
    assert.equal(readGalleryOpen(), true);
    assert.equal(readGalleryReturn(), true);

    // Closing the tab takes the return flag with it, or the next launch would activate a tab
    // that no longer exists.
    writeGalleryOpen(false);
    writeGalleryReturn(false);
    assert.equal(readGalleryOpen(), false);
    assert.equal(readGalleryReturn(), false);
  });
});

test('a window with storage disabled forgets the tab instead of throwing', () => {
  const scope = globalThis as unknown as { localStorage?: Storage };
  const previous = scope.localStorage;
  scope.localStorage = {
    getItem: () => {
      throw new Error('denied');
    },
    setItem: () => {
      throw new Error('denied');
    },
  } as unknown as Storage;
  try {
    assert.equal(readGalleryOpen(), false);
    assert.doesNotThrow(() => writeGalleryOpen(true));
  } finally {
    scope.localStorage = previous;
  }
});
