/**
 * Chat verbosity: how much of a turn the Chat tab paints.
 *
 * This is a display preference, not a model instruction — how much detail the *assistant's
 * replies* carry is `agent.verbosity` in the service config, and the two are deliberately
 * separate knobs. `quiet` leaves the answers, the slates and the failures and hides the tool
 * cards; `normal` shows every tool card collapsed to its one-line head, which is what the
 * transcript has always done; `detailed` shows them already open, arguments and result in
 * the flow.
 *
 * Stored beside the colour scheme in localStorage: nothing here is visible to the service,
 * and a window that cannot read storage still gets `normal`.
 */
import { h } from './dom';

export type ChatVerbosity = 'quiet' | 'normal' | 'detailed';

export const CHAT_VERBOSITY_DEFAULT: ChatVerbosity = 'normal';

/** Where the choice is remembered — renderer-only, like the colour scheme's mode. */
export const CHAT_VERBOSITY_STORAGE_KEY = 'beecode.chatVerbosity';

export interface ChatVerbosityOption {
  level: ChatVerbosity;
  label: string;
  hint: string;
}

export const CHAT_VERBOSITY_OPTIONS: readonly ChatVerbosityOption[] = [
  { level: 'quiet', label: 'Quiet', hint: 'Answers, slates and failed tools only — no tool cards' },
  { level: 'normal', label: 'Normal', hint: 'Every tool card, collapsed to its one-line head' },
  { level: 'detailed', label: 'Detailed', hint: 'Every tool card already open, with its arguments and result' },
];

export function isChatVerbosity(value: unknown): value is ChatVerbosity {
  return CHAT_VERBOSITY_OPTIONS.some((option) => option.level === value);
}

/** Anything unknown — a hand-edited key, an older build's value — lands on `normal`. */
export function clampChatVerbosity(value: unknown): ChatVerbosity {
  return isChatVerbosity(value) ? value : CHAT_VERBOSITY_DEFAULT;
}

function defaultStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/** `storage` is injectable so the tests need no window. */
export function readChatVerbosity(
  storage: Pick<Storage, 'getItem'> | undefined = defaultStorage(),
): ChatVerbosity {
  try {
    return clampChatVerbosity(storage?.getItem(CHAT_VERBOSITY_STORAGE_KEY));
  } catch {
    return CHAT_VERBOSITY_DEFAULT;
  }
}

export function writeChatVerbosity(
  level: ChatVerbosity,
  storage: Pick<Storage, 'setItem'> | undefined = defaultStorage(),
): void {
  try {
    storage?.setItem(CHAT_VERBOSITY_STORAGE_KEY, clampChatVerbosity(level));
  } catch {
    /* a full or locked-down storage keeps the choice for this window only */
  }
}

/**
 * Quiet hides a tool card unless the call failed or the card carries a media preview: a
 * failure is the one row worth keeping, because the answer alone would not say that something
 * broke, and a preview is the answer itself rather than detail (see `toolMedia.ts`).
 */
export function toolCardVisible(
  level: ChatVerbosity,
  failed: boolean | undefined,
  hasMedia: boolean | undefined = false,
): boolean {
  return level !== 'quiet' || failed === true || hasMedia === true;
}

/**
 * Detailed opens every card, normal opens only the ones that carry a preview (a media tool's
 * screenshot is the answer, not detail), and quiet reaches here only for the card it keeps —
 * the preview — so that one opens too.
 */
export function toolCardStartsOpen(
  level: ChatVerbosity,
  hasPreview: boolean,
): boolean {
  return hasPreview || level === 'detailed';
}

/**
 * Quiet is the level that needs another live signal: it hides the tool cards, so a long tool
 * call would leave the chat looking idle. The other two levels show what is running in the
 * cards themselves, and the turn-activity strip stays out of their way.
 */
export function turnActivityVisible(level: ChatVerbosity): boolean {
  return level === 'quiet';
}

/** One button of the picker: the level, its name and the promise it makes. */
export interface ChatVerbosityControl {
  current(): ChatVerbosity;
  /** Remember the level (and repaint the transcript with it). */
  select(level: ChatVerbosity): void;
}

/** The picker Settings → Appearance paints under the colour schemes. */
export function chatVerbosityPicker(control: ChatVerbosityControl): HTMLElement {
  const card = h('div', { class: 'card settings-head chat-verbosity' }, h('h4', { text: 'Chat verbosity' }));
  const row = h('div', { class: 'chat-verbosity-row', role: 'radiogroup', 'aria-label': 'Chat verbosity' });
  const buttons = new Map<ChatVerbosity, HTMLButtonElement>();
  const sync = (): void => {
    for (const [level, button] of buttons) {
      const on = level === control.current();
      button.classList.toggle('active', on);
      button.setAttribute('aria-checked', on ? 'true' : 'false');
    }
  };
  for (const option of CHAT_VERBOSITY_OPTIONS) {
    const button = h('button', {
      class: 'chat-verbosity-option',
      type: 'button',
      role: 'radio',
      'data-chat-verbosity': option.level,
      title: option.hint,
      on: {
        click: () => {
          control.select(option.level);
          sync();
        },
      },
    }, h('span', { text: option.label }), h('span', { class: 'chat-verbosity-hint', text: option.hint }));
    buttons.set(option.level, button);
    row.append(button);
  }
  sync();
  card.append(
    row,
    h('div', {
      class: 'sub',
      text: 'What the Chat tab shows: how many tool cards appear, and whether they start open. Reply verbosity is a separate setting, in Configuration.',
    }),
  );
  return card;
}
