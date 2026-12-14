/**
 * Corner notices: short cards stacked above the bottom-right corner, saying that something
 * happened while the user was looking at something else.
 *
 * A notice is not a dialog — it never takes focus and never blocks the composer. One that can
 * take the user to whatever it announces carries a single action button. An info or warn
 * notice fades on its own so a background event cannot leave the UI waiting for a click; an
 * error notice stays until the user dismisses it, because it usually needs acting on.
 */

import { statusTtl, type StatusLevel } from './status';

export interface NoticeAction {
  label: string;
  run: () => void;
}

const LEVEL_CLASS: Record<StatusLevel, string> = {
  info: 'notice',
  warn: 'notice notice-warn',
  error: 'notice notice-error',
};

export interface Notice {
  title: string;
  body?: string;
  /** Defaults to info: a neutral card that clears itself. */
  level?: StatusLevel;
  /** Kept as a callback so the notice never has to know what it announces. */
  action?: NoticeAction;
  /** Milliseconds before the card fades on its own; 0 keeps it until dismissed. */
  timeout?: number;
}

const HOST_ID = 'notice-host';
/** More than a couple of stacked cards would cover the composer. */
const MAX_VISIBLE = 3;
/** Matches the `notice-out` animation in styles.css. */
const EXIT_MS = 160;

/** Show a notice; the DOM host is created on first use and kept afterwards. */
export function notify(notice: Notice): void {
  if (typeof document === 'undefined') return;
  const host = noticeHost();

  const level = notice.level ?? 'info';
  const card = document.createElement('div');
  card.className = LEVEL_CLASS[level];

  const text = document.createElement('div');
  text.className = 'notice-text';
  text.append(paragraph('notice-title', notice.title));
  if (notice.body) text.append(paragraph('notice-body', notice.body));
  card.append(text);

  const action = notice.action;
  if (action) {
    card.append(
      button('notice-action', action.label, () => {
        dismiss(card);
        action.run();
      }),
    );
  }
  card.append(button('notice-close', '×', () => dismiss(card), 'Dismiss'));

  host.append(card);
  trim(host);

  const timeout = notice.timeout ?? statusTtl(level);
  if (timeout > 0) window.setTimeout(() => dismiss(card), timeout);
}

/** Drop every notice on screen — used when the surface they refer to goes away. */
export function clearNotices(): void {
  if (typeof document === 'undefined') return;
  const host = document.getElementById(HOST_ID);
  if (!host) return;
  for (const card of host.querySelectorAll<HTMLElement>('.notice')) dismiss(card);
}

function noticeHost(): HTMLElement {
  const existing = document.getElementById(HOST_ID);
  if (existing) return existing;
  const host = document.createElement('div');
  host.id = HOST_ID;
  host.className = 'notices';
  host.setAttribute('role', 'status');
  host.setAttribute('aria-live', 'polite');
  document.body.append(host);
  return host;
}

function paragraph(className: string, text: string): HTMLParagraphElement {
  const node = document.createElement('p');
  node.className = className;
  node.textContent = text;
  return node;
}

function button(className: string, label: string, onClick: () => void, title?: string): HTMLButtonElement {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = className;
  node.textContent = label;
  // The close button is an × glyph, so it is the one that needs a spoken name.
  if (title) {
    node.title = title;
    node.setAttribute('aria-label', title);
  }
  node.addEventListener('click', onClick);
  return node;
}

/** Fade the card out, then take it out of the stack. Calling it twice does nothing. */
function dismiss(card: HTMLElement): void {
  if (card.classList.contains('notice-out')) return;
  card.classList.add('notice-out');
  window.setTimeout(() => card.remove(), EXIT_MS);
}

/**
 * Keep the stack short: a burst of slates must not bury the window under cards, so the
 * oldest one makes room for the newest.
 */
function trim(host: HTMLElement): void {
  const cards = [...host.querySelectorAll<HTMLElement>('.notice')].filter(
    (card) => !card.classList.contains('notice-out'),
  );
  for (const card of cards.slice(0, Math.max(0, cards.length - MAX_VISIBLE))) dismiss(card);
}
