import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UI_RUNTIME_FILE, UI_RUNTIME_VERSION, recompilableRuntime } from '../shared/uiRuntime';
import { UI_RUNTIME_TEXT } from '../shared/uiRuntimeBundle';
// Imported for its side effect: with no document around it has to do nothing at all.
import './uiSubmitRuntime';

test('the bundled submit runtime is one valid, self-starting IIFE', () => {
  // A syntax error here would only surface in a live slate, which no unit test opens.
  assert.doesNotThrow(() => new Function(UI_RUNTIME_TEXT));
  assert.match(UI_RUNTIME_TEXT, /^"use strict";\(\(\)=>\{/);
  assert.equal(UI_RUNTIME_FILE, 'ui-runtime.js');
  assert.equal(UI_RUNTIME_VERSION, 1);
});

test('the bundled runtime posts the form it was given to its own submit path', async () => {
  const posted: { url: string; body: { submissionId?: string; fields?: unknown } }[] = [];
  const status = { textContent: '', className: '' };
  const button = { disabled: false };
  const listeners: ((event: { preventDefault(): void }) => void)[] = [];
  const form = {
    querySelector: (selector: string) => (selector === '.ui-form-status' ? status : button),
    querySelectorAll: () => [button],
    addEventListener: (_type: string, listener: (event: { preventDefault(): void }) => void) => {
      listeners.push(listener);
    },
  };

  const globals = globalThis as Record<string, unknown>;
  const saved = {
    document: globals.document,
    location: globals.location,
    FormData: globals.FormData,
    fetch: globals.fetch,
  };
  try {
    globals.document = { readyState: 'complete', querySelectorAll: () => [form] };
    globals.location = { pathname: '/session/choose/v3' };
    globals.FormData = class {
      forEach(visit: (value: string, key: string) => void) {
        visit('two', 'answer');
      }
    };
    globals.fetch = async (url: string, init: { body: string }) => {
      posted.push({ url, body: JSON.parse(init.body) });
      return { json: async () => ({ ok: true }) };
    };

    new Function(UI_RUNTIME_TEXT)();
    assert.equal(listeners.length, 1);
    listeners[0]({ preventDefault: () => undefined });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(posted.length, 1);
    assert.equal(posted[0].url, '/session/choose/v3/submit');
    assert.deepEqual(posted[0].body.fields, { answer: 'two' });
    assert.equal(typeof posted[0].body.submissionId, 'string');
    assert.equal(status.textContent, 'Sent.');
    assert.equal(status.className, 'ui-form-status ui-form-status-ok');
    assert.equal(button.disabled, true);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
  }
});

test('a version stamped by a newer runtime is not recompiled or repackaged', () => {
  assert.equal(recompilableRuntime(undefined), true);
  assert.equal(recompilableRuntime(UI_RUNTIME_VERSION), true);
  assert.equal(recompilableRuntime(UI_RUNTIME_VERSION + 1), false);
});
