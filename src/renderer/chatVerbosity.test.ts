import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CHAT_VERBOSITY_DEFAULT,
  CHAT_VERBOSITY_OPTIONS,
  CHAT_VERBOSITY_STORAGE_KEY,
  clampChatVerbosity,
  readChatVerbosity,
  toolCardStartsOpen,
  toolCardVisible,
  turnActivityVisible,
  writeChatVerbosity,
} from './chatVerbosity';

/** A storage that keeps its map where the assertions can read it. */
function memoryStorage(seed: Record<string, string> = {}) {
  const map = new Map(Object.entries(seed));
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
  };
}

test('the chat verbosity levels climb from quiet to detailed, with normal in between', () => {
  assert.deepEqual(
    CHAT_VERBOSITY_OPTIONS.map((option) => option.level),
    ['quiet', 'normal', 'detailed'],
  );
  assert.equal(CHAT_VERBOSITY_DEFAULT, 'normal', 'the transcript keeps its old density');
});

test('clampChatVerbosity defaults anything it does not know to normal', () => {
  assert.equal(clampChatVerbosity('quiet'), 'quiet');
  assert.equal(clampChatVerbosity('detailed'), 'detailed');
  assert.equal(clampChatVerbosity('loud'), 'normal');
  assert.equal(clampChatVerbosity(undefined), 'normal');
  assert.equal(clampChatVerbosity(null), 'normal');
  assert.equal(clampChatVerbosity(5), 'normal');
});

test('a stored level round-trips, and a missing or broken one reads as the default', () => {
  const storage = memoryStorage();
  assert.equal(readChatVerbosity(storage), CHAT_VERBOSITY_DEFAULT, 'nothing stored yet');

  writeChatVerbosity('quiet', storage);
  assert.equal(storage.map.get(CHAT_VERBOSITY_STORAGE_KEY), 'quiet');
  assert.equal(readChatVerbosity(storage), 'quiet');

  assert.equal(readChatVerbosity(memoryStorage({ [CHAT_VERBOSITY_STORAGE_KEY]: 'verbose' })), 'normal');
});

test('a storage that throws leaves the default in force instead of breaking the transcript', () => {
  const hostile = {
    getItem: (): string | null => {
      throw new Error('storage is locked down');
    },
    setItem: (): void => {
      throw new Error('storage is locked down');
    },
  };
  assert.equal(readChatVerbosity(hostile), CHAT_VERBOSITY_DEFAULT);
  assert.doesNotThrow(() => writeChatVerbosity('detailed', hostile));
});

test('a quiet chat keeps the failed card and the one carrying a preview', () => {
  assert.equal(toolCardVisible('quiet', false), false);
  assert.equal(toolCardVisible('quiet', undefined), false, 'a running call is not a failure yet');
  assert.equal(toolCardVisible('quiet', true), true);
  assert.equal(toolCardVisible('quiet', false, true), true, 'a preview is the answer, not detail');
  assert.equal(toolCardVisible('normal', false), true);
  assert.equal(toolCardVisible('detailed', false), true);
});

test('only the detailed chat opens cards without a preview', () => {
  assert.equal(toolCardStartsOpen('detailed', false), true);
  assert.equal(toolCardStartsOpen('normal', false), false);
  assert.equal(toolCardStartsOpen('normal', true), true, 'a preview is the answer, never hidden');
  assert.equal(toolCardStartsOpen('quiet', true), true, 'the one card quiet keeps is the preview');
});

test('quiet is the level that needs the live strip, because it hides the tool cards', () => {
  assert.equal(turnActivityVisible('quiet'), true);
  assert.equal(turnActivityVisible('normal'), false, 'the cards already say what is running');
  assert.equal(turnActivityVisible('detailed'), false);
});
