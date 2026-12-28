import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HelperUi } from './helperUi';

/** A helper that types into a string, dropping anything past `capacity`. */
function fakeHelper(capacity = 100) {
  let text = 'ab';
  return {
    request: async <T>(cmd: string, args: object = {}): Promise<T> => {
      if (cmd === 'type') {
        const typed = (args as { text: string }).text;
        text = (text + typed).slice(0, capacity);
        return { typed: typed.length } as T;
      }
      if (cmd === 'readText') return { handle: '1', text, length: text.length, truncated: false } as T;
      return null as T;
    },
  };
}

const ui = (helper: ReturnType<typeof fakeHelper>) => new HelperUi(helper, async () => undefined);

test('typing is verified by reading the text back', async () => {
  const result = await ui(fakeHelper()).typeText('1', 'cd');
  assert.equal(result.verified, true);
  assert.equal(result.appended, true);
  assert.equal(result.delta, 2);
});

test('a short read-back is a failure, not an ok', async () => {
  await assert.rejects(ui(fakeHelper(3)).typeText('1', 'cdef'), /only 1 of 4 characters/);
});

test('a tree of a window that went away is an error', async () => {
  const helper = { request: async <T>() => ({ nodes: [], truncated: false, expanded: 0 }) as T };
  await assert.rejects(new HelperUi(helper, async () => undefined).uiTree('7', 4, 10), /went away/);
});
