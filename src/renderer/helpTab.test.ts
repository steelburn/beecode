import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HELP_OPEN_KEY,
  HELP_RETURN_KEY,
  readHelpOpen,
  readHelpReturn,
  writeHelpOpen,
  writeHelpReturn,
} from './helpTab';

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

test('the help starts closed in a window that has stored nothing', () => {
  withStorage(() => {
    assert.equal(readHelpOpen(), false);
    assert.equal(readHelpReturn(), false);
  });
});

test('open and return survive a round trip through storage', () => {
  withStorage((store) => {
    writeHelpOpen(true);
    writeHelpReturn(true);
    assert.equal(store.get(HELP_OPEN_KEY), 'on');
    assert.equal(store.get(HELP_RETURN_KEY), 'on');
    assert.equal(readHelpOpen(), true);
    assert.equal(readHelpReturn(), true);

    // Closing the tab clears the return flag too, or the next launch would activate a tab
    // that is no longer in the strip.
    writeHelpOpen(false);
    writeHelpReturn(false);
    assert.equal(readHelpOpen(), false);
    assert.equal(readHelpReturn(), false);
  });
});

test('the help keys do not collide with the gallery keys', () => {
  assert.notEqual(HELP_OPEN_KEY, 'beecode.gallery.open');
  assert.notEqual(HELP_RETURN_KEY, 'beecode.gallery.return');
  assert.notEqual(HELP_OPEN_KEY, HELP_RETURN_KEY);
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
    assert.equal(readHelpOpen(), false);
    assert.doesNotThrow(() => writeHelpOpen(true));
  } finally {
    scope.localStorage = previous;
  }
});
