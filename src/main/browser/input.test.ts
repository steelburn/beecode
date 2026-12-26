import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KEY_CODES, keyInfo, sendClick, sendKey, type CdpClient } from './input';

test('keyInfo is case- and alias-tolerant, and defaults to Enter', () => {
  assert.equal(keyInfo('Enter')?.vk, 13);
  assert.equal(keyInfo('enter')?.vk, 13);
  assert.equal(keyInfo('esc')?.vk, 27);
  assert.equal(keyInfo('ESCAPE')?.vk, 27);
  assert.equal(keyInfo('arrowdown')?.vk, 40);
  assert.equal(keyInfo('down')?.vk, 40);
  // No key sent at all means Enter — the same default the agent's `press` used to assume.
  assert.equal(keyInfo(undefined)?.vk, 13);
  assert.equal(keyInfo('   ')?.vk, 13);
});

test('an unsupported key resolves to undefined so the caller can report it', () => {
  assert.equal(keyInfo('F13'), undefined);
  assert.equal(keyInfo('Hyper'), undefined);
});

test('every table entry carries the fields the protocol needs', () => {
  for (const [name, info] of Object.entries(KEY_CODES)) {
    assert.ok(info.code, `${name} has a code`);
    assert.ok(info.vk > 0, `${name} has a virtual key code`);
    assert.equal(info.key, name);
  }
});

test('sendKey dispatches a down/up pair, with text only when the key produces one', async () => {
  const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const client: CdpClient = {
    async sendCommand(method, params) {
      sent.push({ method, params });
      return undefined;
    },
  };
  await sendKey(client, KEY_CODES.Enter);
  assert.deepEqual(
    sent.map((s) => [s.method, s.params?.type]),
    [
      ['Input.dispatchKeyEvent', 'keyDown'],
      ['Input.dispatchKeyEvent', 'keyUp'],
    ],
  );
  assert.equal(sent[0].params?.text, '\r');
  assert.equal(sent[1].params?.text, undefined);

  sent.length = 0;
  await sendKey(client, KEY_CODES.Tab);
  assert.equal(sent[0].params?.text, undefined);
});

test('sendClick moves, presses and releases at rounded coordinates', async () => {
  const sent: Array<Record<string, unknown>> = [];
  const client: CdpClient = {
    async sendCommand(_method, params) {
      sent.push(params ?? {});
      return undefined;
    },
  };
  await sendClick(client, { x: 10.4, y: 20.6 });
  assert.deepEqual(
    sent.map((p) => p.type),
    ['mouseMoved', 'mousePressed', 'mouseReleased'],
  );
  assert.equal(sent[0].x, 10);
  assert.equal(sent[0].y, 21);
  assert.equal(sent[1].button, 'left');
  assert.equal(sent[1].clickCount, 1);
});
