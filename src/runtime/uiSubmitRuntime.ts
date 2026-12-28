/**
 * The runtime a live slate ships with when its widget collects input.
 *
 * It is the whole of a widget's behaviour: collect the fields of the form the compiler
 * emitted, post `{ submissionId, fields }` to the slate's own submit path and say what
 * happened. It knows nothing about the fields it sends — the schema that judges them
 * lives in the host — so one runtime serves every widget and can be shipped as a file.
 *
 * This module is the source of `ui-runtime.js`: `scripts/build.mjs` bundles it as its own
 * IIFE target, before the bundles that embed, serve and archive it. Nothing here runs at
 * import time, so it stays safe to import in a non-DOM context.
 */

type StatusKind = '' | 'ok' | 'err';

/** The one error shape the submit endpoint answers with. */
interface SubmitError {
  field?: string;
  message?: string;
}

interface SubmitAnswer {
  ok?: boolean;
  errors?: SubmitError[];
}

/** Say what happened in the form's own status line, if the widget has one. */
function say(status: Element | null, text: string, kind: StatusKind): void {
  if (!status) return;
  status.textContent = text;
  status.className = 'ui-form-status' + (kind ? ' ui-form-status-' + kind : '');
}

function submissionId(): string {
  const crypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (crypto && crypto.randomUUID) return crypto.randomUUID();
  return String(Date.now()) + '-' + Math.random().toString(16).slice(2);
}

function messageOf(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message) return message;
  }
  return String(error);
}

function wire(form: HTMLFormElement): void {
  const status = form.querySelector('.ui-form-status');
  const button = form.querySelector('.ui-form-send') as HTMLButtonElement | null;
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const fields: Record<string, string> = {};
    new FormData(form).forEach((value, key) => {
      fields[key] = String(value);
    });
    if (button) button.disabled = true;
    say(status, 'Sending...', '');
    fetch(location.pathname + '/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ submissionId: submissionId(), fields }),
    })
      .then((response) => response.json())
      .then((body: SubmitAnswer) => {
        if (body && body.ok) {
          say(status, 'Sent.', 'ok');
          const done = form.querySelectorAll('input,button,select,textarea');
          for (let k = 0; k < done.length; k++) {
            (done[k] as HTMLButtonElement).disabled = true;
          }
          return;
        }
        const errors = (body && body.errors) || [];
        say(
          status,
          errors.length
            ? errors
                .map((e) => (e && e.field ? e.field + ': ' : '') + ((e && e.message) || 'refused'))
                .join('; ')
            : 'the app refused the answer',
          'err',
        );
        if (button) button.disabled = false;
      })
      .catch((error: unknown) => {
        say(status, 'could not send: ' + messageOf(error), 'err');
        if (button) button.disabled = false;
      });
  });
}

/** Wire every widget form on the page. */
function install(doc: Document): void {
  const forms = doc.querySelectorAll<HTMLFormElement>('form[data-ui-form]');
  for (let i = 0; i < forms.length; i++) wire(forms[i]);
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => install(document));
  } else {
    install(document);
  }
}
