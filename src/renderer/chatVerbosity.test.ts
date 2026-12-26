import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CHAT_VERBOSITY_DEFAULT,
  CHAT_VERBOSITY_OPTIONS,
  CHAT_VERBOSITY_STORAGE_KEY,
  chatVerbosityForLevel,
  chatVerbosityLabel,
  clampChatVerbosity,
  readChatVerbosity,
  toolCardStartsOpen,
  toolCardVisible,
  verbositySlider,
  writeChatVerbosity,
  type ChatVerbosity,
  type ChatVerbosityControl,
} from './chatVerbosity';
import { FakeElement, installFakeDocument } from './testDom';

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

test('the reply-verbosity slider carries the chat with it, both ends named', () => {
  assert.equal(chatVerbosityForLevel(1), 'quiet', 'terse answers need no tool cards');
  assert.equal(chatVerbosityForLevel(2), 'quiet');
  assert.equal(chatVerbosityForLevel(3), 'normal', 'balanced is the transcript we always had');
  assert.equal(chatVerbosityForLevel(4), 'detailed');
  assert.equal(chatVerbosityForLevel(5), 'detailed', 'verbose answers come with the evidence');
  assert.equal(chatVerbosityForLevel(Number.NaN), CHAT_VERBOSITY_DEFAULT);
  assert.equal(chatVerbosityLabel(chatVerbosityForLevel(5)), 'Detailed');
  assert.equal(chatVerbosityLabel('quiet'), 'Quiet');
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

installFakeDocument();

/**
 * The fake DOM records the event *types* `h` attaches but not the handlers, so a drag cannot
 * be simulated on it. Patching the prototype keeps the handler as well: the test then moves
 * the slider the way a user does instead of reaching into the module.
 */
type InputHandler = (event: unknown) => void;
const inputHandlers = new WeakMap<FakeElement, InputHandler>();
const proto = FakeElement.prototype as unknown as {
  addEventListener(type: string, handler?: InputHandler): void;
};
proto.addEventListener = function (this: FakeElement, type: string, handler?: InputHandler): void {
  this.listeners.push(type);
  if (handler) inputHandlers.set(this, handler);
};

/** A `ChatVerbosityControl` that records the levels asked for instead of repainting. */
function recordingChat(start: ChatVerbosity): { control: ChatVerbosityControl; selected: ChatVerbosity[] } {
  let current = start;
  const selected: ChatVerbosity[] = [];
  return {
    selected,
    control: {
      current: () => current,
      select: (level: ChatVerbosity) => {
        current = level;
        selected.push(level);
      },
    },
  };
}

/** Move the slider to `value`, the way a user dragging it does. */
function drag(root: HTMLElement, value: number): void {
  const range = root.querySelector('input.onboarding-range') as unknown as FakeElement;
  range.value = String(value);
  const handler = inputHandlers.get(range);
  assert.ok(handler, 'the slider listens for input');
  if (handler) handler({ target: range });
}

/** The hint under the slider, as it reads now. */
function hintOf(root: HTMLElement): string {
  return (root.querySelector('.onboarding-choice-hint') as unknown as FakeElement).textContent ?? '';
}

test('setup’s verbosity slider carries the chat level the number stands for', () => {
  const { control, selected } = recordingChat('normal');
  const drafts: number[] = [];
  const root = verbositySlider({ level: 3, chat: control, onChange: (at) => drafts.push(at) });

  assert.ok(hintOf(root).includes('Normal'), 'the hint names the level setup starts on');

  drag(root, 5);
  assert.deepEqual(selected, ['detailed'], 'a drag to 5 selects the detailed chat');
  assert.equal(drafts.at(-1), 5, 'the number is carried back to the draft');
  assert.ok(hintOf(root).includes('Detailed'), 'the hint names the level the drag landed on');

  drag(root, 1);
  drag(root, 2);
  assert.deepEqual(selected, ['detailed', 'quiet'], '1 and 2 are one level: dragging across them selects quiet once');
  assert.ok(hintOf(root).includes('Quiet'));
  assert.deepEqual([drafts.at(-2), drafts.at(-1)], [1, 2], 'every tick still reports its own number');
});

test('a slider left on its own level does not repaint the chat', () => {
  const { control, selected } = recordingChat('normal');
  const root = verbositySlider({ level: 3, chat: control, onChange: () => {} });

  drag(root, 3);
  assert.deepEqual(selected, [], 'the chat already shows this level');
});
