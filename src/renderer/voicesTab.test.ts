import assert from 'node:assert/strict';
import test from 'node:test';
import { readVoicesOpen, readVoicesReturn, writeVoicesOpen, writeVoicesReturn } from './voicesTab';

/** A stand-in for the renderer's localStorage: the module only gets and sets keys. */
function withStorage(run: (store: Map<string, string>) => void): void {
  const store = new Map<string, string>();
  const scope = globalThis as unknown as {
    localStorage?: { getItem(key: string): string | null; setItem(key: string, value: string): void };
  };
  const previous = scope.localStorage;
  scope.localStorage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
  };
  try {
    run(store);
  } finally {
    if (previous === undefined) delete scope.localStorage;
    else scope.localStorage = previous;
  }
}

test('the Voices tab is offered until it is closed, and once closed stays closed', () => {
  withStorage((store) => {
    assert.equal(readVoicesOpen(), true, 'a fresh profile gets the button');
    writeVoicesOpen(false);
    assert.equal(readVoicesOpen(), false);
    assert.equal(store.get('beecode.voices.open'), 'off');
    writeVoicesOpen(true);
    assert.equal(readVoicesOpen(), true);
  });
});

test('the page only comes back after a restart once it was on screen at shutdown', () => {
  withStorage((store) => {
    assert.equal(readVoicesReturn(), false);
    writeVoicesReturn(true);
    assert.equal(readVoicesReturn(), true);
    assert.equal(store.get('beecode.voices.return'), 'on');
    assert.notEqual(store.get('beecode.voices.return'), store.get('beecode.voices.open'));
  });
});

test('a window without storage reads as open and does not throw when written', () => {
  const scope = globalThis as unknown as { localStorage?: unknown };
  const previous = scope.localStorage;
  scope.localStorage = undefined;
  try {
    assert.equal(readVoicesOpen(), true, 'the fallback is the visible default');
    assert.equal(readVoicesReturn(), false);
    assert.doesNotThrow(() => writeVoicesOpen(false));
    assert.doesNotThrow(() => writeVoicesReturn(true));
  } finally {
    scope.localStorage = previous;
  }
});
