import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CuaDriver, cuaHandle, parseCuaHandle, parseSendKeys, type CuaMcpClient } from './cuaDriver';

/** The tool names a 0.28 cua-driver advertises, cut down to what these tests touch. */
const TOOLS = [
  'list_windows',
  'get_window_state',
  'click',
  'type_text',
  'press_key',
  'hotkey',
];

const WINDOWS = {
  windows: [
    {
      window_id: 7,
      pid: 4321,
      app_name: 'Calculator',
      title: 'Calculator',
      bounds: { x: 0, y: 0, width: 400, height: 300 },
      z_index: 3,
      on_current_space: true,
    },
    { window_id: 9, pid: 55, app_name: 'Notes', title: 'Notes', minimized: true, z_index: 9 },
  ],
};

const STATE = {
  elements: [
    {
      element_index: 0,
      element_token: 'tok-result',
      role: 'Text',
      label: 'Result',
      automation_id: 'calc-result',
      value: '4',
      depth: 1,
      actions: ['invoke'],
      frame: { x: 1, y: 2, w: 100, h: 20 },
    },
    {
      element_index: 1,
      element_token: 'tok-five',
      role: 'Button',
      label: 'Five',
      automation_id: 'calc-five',
      depth: 2,
    },
  ],
  element_count: 2,
};

type Answer = unknown | ((args: Record<string, unknown>) => unknown);

function fake(options: { tools?: string[]; answers?: Record<string, Answer>; version?: string } = {}) {
  const tools = options.tools ?? TOOLS;
  const answers = options.answers ?? {};
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const counters = { connects: 0, closes: 0 };
  const client: CuaMcpClient = {
    info: { version: options.version ?? '0.28.0' },
    async connect() {
      counters.connects += 1;
    },
    async listTools() {
      return tools.map((name) => ({ name }));
    },
    async callTool(name, args) {
      calls.push({ name, args });
      if (!(name in answers)) return { text: `no answer for ${name}`, isError: true };
      const answer = answers[name];
      const value = typeof answer === 'function' ? (answer as (a: Record<string, unknown>) => unknown)(args) : answer;
      return { text: JSON.stringify(value), isError: false, structured: value };
    },
    async close() {
      counters.closes += 1;
    },
  };
  return { client, calls, counters };
}

function driver(parts: ReturnType<typeof fake>, tools?: string[]): CuaDriver {
  void tools;
  return new CuaDriver({ client: parts.client });
}

test('cuaHandle round-trips pid and window id', () => {
  assert.equal(cuaHandle(4321, 7), 'cua:4321:7');
  assert.deepEqual(parseCuaHandle('cua:4321:7'), { pid: 4321, windowId: '7' });
  assert.equal(parseCuaHandle('4321'), undefined);
  assert.equal(parseCuaHandle('cua:abc:7'), undefined);
  assert.equal(parseCuaHandle('cua:4321'), undefined);
});

test('parseSendKeys: SendKeys chords become modifiers plus one key per token', () => {
  assert.deepEqual(parseSendKeys('^s'), [{ modifiers: ['ctrl'], key: 's' }]);
  assert.deepEqual(parseSendKeys('%{F4}'), [{ modifiers: ['alt'], key: 'f4' }]);
  assert.deepEqual(parseSendKeys('^+{TAB}'), [{ modifiers: ['ctrl', 'shift'], key: 'tab' }]);
  const typed = parseSendKeys('hi');
  assert.equal(typed.length, 2);
  assert.deepEqual(typed.map((step) => step.key), ['h', 'i']);
  assert.deepEqual(typed[0].modifiers, []);
});

test('listWindows maps cua-driver rows and marks the front-most window', async () => {
  const parts = fake({ answers: { list_windows: WINDOWS } });
  const windows = await driver(parts).listWindows();

  assert.equal(windows.length, 2);
  assert.equal(windows[0].handle, 'cua:4321:7');
  assert.equal(windows[0].processId, 4321);
  assert.equal(windows[0].title, 'Calculator');
  assert.equal(windows[0].exe, 'Calculator', 'app_name is the closest thing to an executable');
  // The minimized window carries the higher z_index; it is not a foreground candidate.
  assert.equal(windows.filter((window) => window.isForeground).length, 1);
  assert.equal(windows.find((window) => window.isForeground)?.handle, 'cua:4321:7');
  assert.equal(windows[1].isVisible, false);
  await driver(parts).dispose();
});

test('uiTree maps elements into the shared node shape', async () => {
  const parts = fake({
    answers: { list_windows: WINDOWS, get_window_state: STATE },
  });
  const driver_ = driver(parts);
  const tree = await driver_.uiTree('cua:4321:7', 4, 200);

  assert.equal(tree.nodes.length, 2);
  const [first, second] = tree.nodes;
  assert.equal(first.name, 'Result');
  assert.equal(first.controlType, 'Text');
  assert.equal(first.automationId, 'calc-result');
  assert.deepEqual(first.patterns, ['invoke']);
  assert.equal(first.bounds?.width, 100);
  assert.equal(second.controlType, 'Button');
  assert.equal(second.enabled, true);
  assert.equal(second.patterns.length, 0);
  await driver_.dispose();
});

test('readText prefers the element value and reports where it came from', async () => {
  const parts = fake({ answers: { list_windows: WINDOWS, get_window_state: STATE } });
  const driver_ = driver(parts);
  const readback = await driver_.readText('cua:4321:7', { automationId: 'calc-result' });

  assert.equal(readback.text, '4');
  assert.equal(readback.length, 1);
  assert.equal(readback.truncated, false);
  assert.equal(readback.source, 'value');
  assert.equal(readback.controlType, 'Text');
  await driver_.dispose();
});

test('readText clips a long value at the prefix limit but reports the whole length', async () => {
  const long = 'x'.repeat(600);
  const parts = fake({
    answers: {
      list_windows: WINDOWS,
      get_window_state: { elements: [{ element_token: 't', role: 'Edit', value: long }] },
    },
  });
  const driver_ = driver(parts);
  const readback = await driver_.readText('cua:4321:7');

  assert.equal(readback.length, 600);
  assert.equal(readback.truncated, true);
  assert.equal(readback.text.length, 512);
  await driver_.dispose();
});

test('invoke without a matching element never clicks and says so', async () => {
  const parts = fake({ answers: { list_windows: WINDOWS, get_window_state: STATE } });
  const driver_ = driver(parts);
  const result = await driver_.invoke('cua:4321:7', { name: 'Seven' });

  assert.equal(result.ok, false);
  assert.match(result.detail, /no element matched name=Seven/);
  assert.equal(parts.calls.some((call) => call.name === 'click'), false);
  await driver_.dispose();
});

test('invoke clicks the resolved element token and reports the driver effect', async () => {
  const parts = fake({
    answers: {
      list_windows: WINDOWS,
      get_window_state: STATE,
      click: { effect: 'confirmed', delivery: { mode: 'background', delivered_count: 1 }, summary: 'clicked' },
    },
  });
  const driver_ = driver(parts);
  const result = await driver_.invoke('cua:4321:7', { automationId: 'calc-five' });

  assert.equal(result.ok, true);
  assert.match(result.detail, /confirmed/);
  const click = parts.calls.find((call) => call.name === 'click');
  assert.ok(click);
  assert.equal(click.args.element_token, 'tok-five');
  assert.deepEqual(click.args.target, { kind: 'window', pid: 4321, window_id: 7 });
  await driver_.dispose();
});

test('a suspected no-op is reported as a failed action, not a success', async () => {
  const parts = fake({
    answers: {
      list_windows: WINDOWS,
      get_window_state: STATE,
      click: { effect: 'suspected_noop', summary: 'nothing changed' },
    },
  });
  const driver_ = driver(parts);
  const result = await driver_.invoke('cua:4321:7', {});

  assert.equal(result.ok, false);
  assert.match(result.detail, /suspected_noop/);
  await driver_.dispose();
});

test('sendKeys walks the chord through hotkey and press_key', async () => {
  const parts = fake({
    answers: {
      list_windows: WINDOWS,
      hotkey: { effect: 'confirmed' },
      press_key: { effect: 'confirmed' },
    },
  });
  const driver_ = driver(parts);
  const result = await driver_.sendKeys('cua:4321:7', '^ab');

  assert.equal(result.typed, 2);
  const names = parts.calls.map((call) => call.name).filter((name) => name !== 'list_windows');
  // SendKeys holds the modifier across the token, so `^ab` is ctrl+a then ctrl+b.
  assert.deepEqual(names, ['hotkey', 'hotkey']);
});

test('sendKeys sends a bare token through press_key', async () => {
  const parts = fake({
    answers: { list_windows: WINDOWS, press_key: { effect: 'confirmed' } },
  });
  const driver_ = driver(parts);
  const result = await driver_.sendKeys('cua:4321:7', '{ENTER}');

  assert.equal(result.typed, 1);
  const press = parts.calls.find((call) => call.name === 'press_key');
  assert.ok(press);
  assert.equal(press.args.key, 'enter');
  await driver_.dispose();
  await driver_.dispose();
});

test('sendKeys rejects a string that is not a SendKeys chord', async () => {
  const parts = fake({ answers: { list_windows: WINDOWS } });
  const driver_ = driver(parts);
  await assert.rejects(() => driver_.sendKeys('cua:4321:7', '   '), /not a SendKeys chord/);
  await driver_.dispose();
});

test('activate and launch are refused instead of faked', async () => {
  const parts = fake({ answers: { list_windows: WINDOWS } });
  const driver_ = driver(parts);

  assert.equal(driver_.capabilities.activate, false);
  // No tool raises a window, so activate just hands back the live window — the controller is
  // what refuses `focus`, on the strength of `capabilities.activate` above.
  const window = await driver_.activate('cua:4321:7');
  assert.equal(window.handle, 'cua:4321:7');
  assert.equal(parts.calls.some((call) => call.name !== 'list_windows'), false);
  await assert.rejects(() => driver_.close('cua:4321:7'), /has no "closeWindow" tool/);
  await assert.rejects(() => driver_.launch('/usr/bin/calc', []), /has no "launch" tool/);
  await driver_.dispose();
});

test('a build that spells the tool differently is still driven', async () => {
  const parts = fake({
    tools: ['list_windows', 'window_state'],
    answers: { list_windows: WINDOWS, window_state: STATE },
  });
  const driver_ = driver(parts);
  const tree = await driver_.uiTree('cua:4321:7', 2, 50);

  assert.equal(tree.nodes.length, 2);
  assert.equal(parts.calls.some((call) => call.name === 'window_state'), true);
  await driver_.dispose();
});

test('a build without a capability fails with what it does offer', async () => {
  const parts = fake({ tools: ['screenshot_only', 'something_else'] });
  const driver_ = driver(parts);

  await assert.rejects(() => driver_.listWindows(), (err: Error) => {
    assert.match(err.message, /no "listWindows" tool/);
    assert.match(err.message, /screenshot_only/);
    return true;
  });
  assert.equal(parts.counters.connects, 1, 'the client is connected once and then reused');
  await driver_.dispose();
});

test('a window that vanished is reported, not silently re-resolved', async () => {
  const parts = fake({ answers: { list_windows: { windows: [] } } });
  const driver_ = driver(parts);
  await assert.rejects(() => driver_.uiTree('cua:4321:7', 2, 50), /window cua:4321:7 is gone/);
  await driver_.dispose();
});

test('a driver error from the tool call surfaces as a driver error', async () => {
  const parts = fake({ answers: { list_windows: WINDOWS }, tools: TOOLS });
  // get_window_state is deliberately unanswered, so the fake answers with isError.
  const driver_ = driver(parts);
  await assert.rejects(() => driver_.uiTree('cua:4321:7', 2, 50), /get_window_state failed/);
  await driver_.dispose();
});

test('dispose closes the child and the next call starts a new one', async () => {
  const parts = fake({ answers: { list_windows: WINDOWS } });
  const driver_ = driver(parts);

  await driver_.listWindows();
  assert.equal(parts.counters.connects, 1);
  await driver_.dispose();
  assert.equal(parts.counters.closes, 1);

  await driver_.listWindows();
  assert.equal(parts.counters.connects, 2, 'a disposed driver reconnects on demand');
  await driver_.dispose();
  assert.equal(parts.counters.closes, 2);
});

test('info reports the handshake for a readiness probe', async () => {
  const parts = fake({ answers: { list_windows: WINDOWS }, version: '0.28.4' });
  const driver_ = driver(parts);
  await driver_.listWindows();

  assert.equal(driver_.info.version, '0.28.4');
  assert.deepEqual(driver_.info.tools, TOOLS);
  await driver_.dispose();
});
