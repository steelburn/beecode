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
import { VERBOSITY_MAX, VERBOSITY_MIN, clampVerbosity, verbosityLabel } from '../shared/verbosity';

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

/**
 * The chat level a reply-verbosity number stands for.
 *
 * Setup asks verbosity once, on the five-point scale, and both knobs follow that one answer:
 * the number is the model instruction, this is what the Chat tab paints. Terse and concise
 * stay quiet — the answer is the whole answer — balanced is the transcript's normal, and the
 * two verbose steps open the tool cards.
 */
export function chatVerbosityForLevel(level: number): ChatVerbosity {
  if (!Number.isFinite(level)) return CHAT_VERBOSITY_DEFAULT;
  if (level <= 2) return 'quiet';
  if (level >= 4) return 'detailed';
  return 'normal';
}

/**
 * Move the Chat tab with setup's one verbosity slider.
 *
 * The slider is the only control setup has for verbosity, so a drag has to carry both knobs:
 * the number the caller stores in the config, and the chat level that decides what the
 * transcript paints. It is applied only when it changes, so dragging across 1 → 2 does not
 * rebuild the transcript twice for the same level, and the level it landed on is returned so
 * the hint under the slider can name it instead of recomputing the mapping.
 */
export function applyChatVerbosityForLevel(
  control: ChatVerbosityControl,
  level: number,
): ChatVerbosity {
  const chat = chatVerbosityForLevel(level);
  if (control.current() !== chat) control.select(chat);
  return chat;
}

/** The name a level is shown under, in the picker and in setup's slider hint. */
export function chatVerbosityLabel(level: ChatVerbosity): string {
  return CHAT_VERBOSITY_OPTIONS.find((option) => option.level === level)?.label ?? level;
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

/** One button of the picker: the level, its name and the promise it makes. */
export interface ChatVerbosityControl {
  current(): ChatVerbosity;
  /** Remember the level (and repaint the transcript with it). */
  select(level: ChatVerbosity): void;
}

/**
 * The three levels as one row of buttons, applied on press. Both surfaces that offer the choice
 * — Settings → Appearance and Configuration → Agents — paint this same row, so the two cannot
 * promise different things for a level.
 */
export function chatVerbosityRow(control: ChatVerbosityControl): HTMLElement {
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
  return row;
}

/**
 * Setup's one verbosity control: a five-point slider for the replies, and the chat level it
 * carries with it.
 *
 * First-run setup asks verbosity once, so a drag has to move both knobs and say so: the
 * number drives the reply style, `chat` is selected with the level that number stands for, and
 * the hint under the slider names that level. The chat level is applied on every tick, like the
 * colour scheme, so the transcript behind the dialog is already the one being described.
 *
 * `onChange` carries the clamped number back to whoever owns the draft; the wizard keeps it in
 * its own state so a repaint of the page does not lose a drag that has not been saved yet.
 */
export function verbositySlider(options: {
  level: number;
  chat: ChatVerbosityControl;
  onChange(level: number): void;
}): HTMLElement {
  const level = clampVerbosity(options.level);
  const range = h('input', {
    class: 'onboarding-range',
    type: 'range',
    min: String(VERBOSITY_MIN),
    max: String(VERBOSITY_MAX),
    step: '1',
  }) as HTMLInputElement;
  range.value = String(level);
  const rangeValue = h('span', { class: 'onboarding-range-value', text: verbosityLabel(level) });
  const note = (at: number): string =>
    `How much detail answers carry, and how much of a turn the Chat tab paints — now ${chatVerbosityLabel(
      chatVerbosityForLevel(at),
    )}: 1 terse, 5 verbose.`;
  const hint = h('span', { class: 'onboarding-choice-hint', text: note(level) });
  range.addEventListener('input', () => {
    const next = clampVerbosity(Number(range.value));
    rangeValue.textContent = verbosityLabel(next);
    // The level named in the hint is the one the transcript was just rebuilt at.
    applyChatVerbosityForLevel(options.chat, next);
    hint.textContent = note(next);
    options.onChange(next);
  });
  return h(
    'div',
    { class: 'onboarding-verbosity' },
    h('span', { class: 'onboarding-field-label', text: 'Verbosity' }),
    h('div', { class: 'onboarding-range-wrap' }, range, rangeValue),
    hint,
  );
}

/** The picker Settings → Appearance paints under the colour schemes. */
export function chatVerbosityPicker(control: ChatVerbosityControl): HTMLElement {
  const card = h('div', { class: 'card settings-head chat-verbosity' }, h('h4', { text: 'Chat verbosity' }));
  card.append(
    chatVerbosityRow(control),
    h('div', {
      class: 'sub',
      text: 'What the Chat tab shows: how many tool cards appear, and whether they start open. The same choice sits in Configuration → Agents, beside Reply verbosity — the separate knob for how detailed the answers themselves are.',
    }),
  );
  return card;
}
