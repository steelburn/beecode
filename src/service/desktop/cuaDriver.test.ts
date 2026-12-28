import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CuaDriver, cuaHandle, parseCuaHandle, parseSendKeys, type CuaMcpClient } from './cuaDriver';
import type { McpCallResult } from '../mcp/client';

/** The tool names cua-driver 0.84 advertises. */
const TOOLS = ['apps', 'computer', 'browser', 'recording'];

const ROWS = [
  '[0] Document "Text editor" [value="hello"] actions=[set_value,text,scroll]',
  '[1] Button "Save" actions=[select]',
  '[2] Button "Close"',
  '[3] Text "hello"',
];

const BOUNDS = { x: 10, y: 20, width: 800, height: 600 };

const WINDOWS: Record<number, Record<string, { title: string; bounds: typeof BOUNDS }>> = {
  42: {
    '100': { title: 'notes - Notepad', bounds: BOUNDS },
    '101': { title: 'Untitled - Notepad', bounds: BOUNDS },
  },
  7: { '200': { title: 'editor', bounds: BOUNDS } },
  99: { '300': { title: 'Calculator', bounds: BOUNDS } },
};

/** A PNG header with the given size — enough for the adapter to read width and height. */
function png(width: number, height: number): string {
  const head = Buffer.alloc(24);
  head.writeUInt32BE(0x89504e47, 0);
  head.writeUInt32BE(0x0d0a1a0a, 4);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'ascii');
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return head.toString('base64');
}

interface Harness {
  client: CuaMcpClient;
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  connects: number;
  closes: number;
}

interface HarnessOptions {
  tools?: string[];
  rows?: string[];
  /** Replace the default answer for one tool; `undefined` keeps the simulation. */
  answer?: (name: string, args: Record<string, unknown>) => McpCallResult | undefined;
  /** Refuse the first action batch the way the driver refuses a spent view. */
  staleFirstAction?: boolean;
  /** Refuse the first action batch the way 0.84 refuses a window that shifted under it. */
  shiftedFirstAction?: boolean;
  /** List Store apps too — an `ApplicationFrameHost.exe` entry hosting one frame. */
  frameHost?: boolean;
  /** Print `Windows: {...}` only on the first observe of a selection, the way 0.84 does. */
  tableOnce?: boolean;
}

/**
 * A stand-in for the 0.84 driver: `apps` lists two apps, `computer` answers with a numbered
 * view over the selected app's frontmost window and mints a new view id for every call.
 */
function harness(options: HarnessOptions = {}): Harness {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const tools = options.tools ?? TOOLS;
  const rows = options.rows ?? ROWS;
  const out: Harness = {
    calls,
    connects: 0,
    closes: 0,
    client: {
      info: { version: '0.84.1' },
      connect: async () => {
        out.connects += 1;
      },
      listTools: async () => tools.map((name) => ({ name })),
      close: async () => {
        out.closes += 1;
      },
      callTool: async (name, args) => {
        calls.push({ name, args });
        const custom = options.answer?.(name, args);
        if (custom) return custom;
        return simulate(name, args);
      },
    },
  };

  let view = 0;
  let selected = 0;
  let stale = options.staleFirstAction === true;
  let shifted = options.shiftedFirstAction === true;
  /** True until the current selection has printed its `Windows: {...}` table. */
  let tablePending = true;

  function viewOf(pid: number, windowId?: string): McpCallResult {
    view += 1;
    const windows = WINDOWS[pid] ?? {};
    const table = options.tableOnce !== true || tablePending;
    tablePending = false;
    const open = windowId ?? Object.keys(windows)[0];
    const text = [
      'Showing the frontmost window of this app.',
      ...(table ? [`Windows: ${JSON.stringify(windows)}`] : []),
      `Current view ${view} · window ${open}`,
      '- Window "notes - Notepad"',
      ...rows.map((row) => `  - ${row}`),
    ].join('\n');
    return {
      text,
      isError: false,
      blocks: [{ type: 'image', mimeType: 'image/png', data: png(800, 600) }],
      meta: { 'ai.cua/live': { view, window: Number(open) } },
    };
  }

  function simulate(name: string, args: Record<string, unknown>): McpCallResult {
    if (name === 'apps') {
      if (typeof args.select === 'number') {
        selected = args.select;
        tablePending = true;
        return { text: `Selected pid ${args.select}. Observe it with computer({}).`, isError: false };
      }
      const apps = [
        { app: 'Notepad.exe', pid: 42, title: 'notes - Notepad', windows: 2 },
        { app: 'Code.exe', pid: 7, title: 'editor', windows: 1 },
        ...(options.frameHost === true
          ? [{ app: 'ApplicationFrameHost.exe', pid: 99, title: 'Calculator', windows: 1 }]
          : []),
      ];
      return {
        text: `Apps with visible windows, frontmost first: ${JSON.stringify(apps)}. Selected: none.`,
        isError: false,
      };
    }
    if (Array.isArray(args.actions)) {
      if (!args.view) return { text: 'Missing view.', isError: true };
      if (stale) {
        stale = false;
        return {
          text: `No actions sent. The view ${String(args.view)} is stale or missing view — here is a fresh one.`,
          isError: true,
          meta: { 'ai.cua/live': { view: 99, window: 100 } },
        };
      }
      if (shifted) {
        shifted = false;
        return {
          text: 'No actions sent.\nStopped before action 1: pixels changed.\nCurrent view 99 · window 100',
          isError: true,
          meta: { 'ai.cua/live': { view: 99, window: 100 } },
        };
      }
      view += 1;
      return {
        text: `Applied ${args.actions.length} action(s).`,
        isError: false,
        meta: { 'ai.cua/live': { view, window: 100 } },
      };
    }
    const windowId = typeof args.window === 'number' ? String(args.window) : undefined;
    return viewOf(selected, windowId);
  }

  return out;
}

function driverOf(parts: Harness): CuaDriver {
  return new CuaDriver({ client: parts.client });
}

test('cuaHandle round-trips pid and window id', () => {
  const handle = cuaHandle(42, '100');
  assert.equal(handle, 'cua:42:100');
  assert.deepEqual(parseCuaHandle(handle), { pid: 42, windowId: '100' });
  assert.equal(parseCuaHandle('7:100'), undefined);
});

test('parseSendKeys: SendKeys chords become modifiers plus one key per token', () => {
  assert.deepEqual(parseSendKeys('^s'), [{ modifiers: ['ctrl'], key: 's' }]);
  assert.deepEqual(parseSendKeys('{ENTER}'), [{ modifiers: [], key: 'enter' }]);
  assert.deepEqual(parseSendKeys('{TAB}'), [{ modifiers: [], key: 'tab' }]);
  assert.deepEqual(parseSendKeys('^%{DELETE}'), [{ modifiers: ['ctrl', 'alt'], key: 'delete' }]);
});

test('listWindows reads the app list and observes each app for its window ids', async () => {
  const parts = harness();
  const windows = await driverOf(parts).listWindows();

  assert.deepEqual(
    windows.map((w) => w.handle),
    ['cua:42:100', 'cua:42:101', 'cua:7:200'],
  );
  assert.equal(windows[0].isForeground, true, 'the front-most app leads the list');
  assert.equal(windows[1].isForeground, false);
  assert.equal(windows[0].exe, 'Notepad.exe');
  assert.equal(windows[0].processId, 42);
  assert.equal(windows[0].title, 'notes - Notepad');
  assert.deepEqual(windows[0].bounds, BOUNDS);
  assert.deepEqual(
    parts.calls.map((call) => call.name),
    ['apps', 'apps', 'computer', 'apps', 'computer'],
    'one apps.select + computer pair per app',
  );
  assert.deepEqual(parts.calls[1].args, { select: 42 });
});

// identify() only unwraps a frame host on Windows: the child-process lookup is PowerShell.
test('listWindows with an exe filter finds a Store app through its frame host', {
  skip: process.platform === 'win32' ? false : 'a Store app is a Windows frame host',
}, async () => {
  const parts = harness({ frameHost: true });
  const driver = driverOf(parts);
  // On Windows PowerShell reads the frame's child process; here it is already known.
  (driver as unknown as { hosted: Map<string, { pid: number; exe: string }> }).hosted.set('cua:99:300', {
    pid: 555,
    exe: 'CalculatorApp.exe',
  });

  const windows = await driver.listWindows({ exe: ['CalculatorApp.exe'] });
  assert.deepEqual(
    windows.map((w) => `${w.handle} ${w.exe}`),
    ['cua:99:300 CalculatorApp.exe'],
  );
});

test('listWindows with an exe filter observes only the app named', async () => {
  const parts = harness();
  const windows = await driverOf(parts).listWindows({ exe: ['notepad.exe'] });

  assert.deepEqual(
    windows.map((w) => w.handle),
    ['cua:42:100', 'cua:42:101'],
  );
  assert.deepEqual(
    parts.calls.map((call) => call.name),
    ['apps', 'apps', 'computer'],
    'the other app is never selected, so it is never observed',
  );
  assert.deepEqual(parts.calls[1].args, { select: 42 });
});

test('resolveWindow observes the app the handle names, not the whole desktop', async () => {
  const parts = harness();
  const window = await driverOf(parts).resolveWindow('cua:7:200');

  assert.equal(window?.handle, 'cua:7:200');
  assert.equal(window?.exe, 'Code.exe');
  assert.deepEqual(
    parts.calls.map((call) => call.name),
    ['apps', 'apps', 'computer'],
  );
  assert.deepEqual(parts.calls[1].args, { select: 7 });
  assert.equal(await driverOf(harness()).resolveWindow('nonsense'), undefined);
});

test('uiTree maps the numbered rows into the shared node shape', async () => {
  const parts = harness();
  const driver = driverOf(parts);
  const tree = await driver.uiTree('cua:42:100', 5, 50);

  assert.equal(tree.window.handle, 'cua:42:100');
  assert.equal(tree.truncated, false);
  assert.deepEqual(
    tree.nodes.map((node) => [node.index, node.controlType, node.name]),
    [
      [0, 'Document', 'Text editor'],
      [1, 'Button', 'Save'],
      [2, 'Button', 'Close'],
      [3, 'Text', 'hello'],
    ],
  );
  assert.equal(tree.nodes[0].value, 'hello');
  assert.equal(tree.nodes[0].text, 'hello');
  assert.deepEqual(tree.nodes[0].patterns, ['set_value', 'text', 'scroll']);
});

test('uiTree reports truncation instead of silently cutting the walk', async () => {
  const parts = harness();
  const tree = await driverOf(parts).uiTree('cua:42:100', 5, 2);
  assert.equal(tree.nodes.length, 2);
  assert.equal(tree.truncated, true);
});

test('readText reads the row value and reports where it came from', async () => {
  const parts = harness();
  const read = await driverOf(parts).readText('cua:42:100');
  assert.equal(read.text, 'hello');
  assert.equal(read.length, 5);
  assert.equal(read.truncated, false);
  assert.equal(read.source, 'value');
  assert.equal(read.controlType, 'Document');
  assert.equal(read.handle, 'cua:42:100');
});

test('readText reports an empty document as empty, not as the window title', async () => {
  const parts = harness({
    rows: [
      '[0] Document "Text editor" actions=[text]',
      '[1] TitleBar "Untitled - Notepad" [value="Untitled - Notepad"]',
    ],
  });
  const read = await driverOf(parts).readText('cua:42:100');

  assert.equal(read.text, '');
  assert.equal(read.length, 0);
  assert.equal(read.controlType, 'Document', 'the empty Document row, not the title bar');
});

test('readText clips a long value at the prefix limit but reports the whole length', async () => {
  const long = 'x'.repeat(900);
  const parts = harness({
    rows: [`[0] Document "Text editor" [value="${long}"] actions=[text]`],
  });
  const read = await driverOf(parts).readText('cua:42:100');
  assert.equal(read.length, 900);
  assert.equal(read.truncated, true);
  assert.equal(read.text.length, 512);
});

test('invoke clicks the row the selector resolves to', async () => {
  const parts = harness();
  const driver = driverOf(parts);
  const result = await driver.invoke('cua:42:100', { controlType: 'Button', name: 'Save' });

  assert.equal(result.ok, true);
  const call = parts.calls.at(-1);
  assert.equal(call?.name, 'computer');
  assert.deepEqual(call?.args.actions, [{ click: { row: 1 } }]);
  assert.equal(typeof call?.args.view, 'number', 'the action carries the single-use view');
});

test('invoke without a matching row never clicks and says so', async () => {
  const parts = harness();
  const driver = driverOf(parts);
  const result = await driver.invoke('cua:42:100', { name: 'Nope' });

  assert.equal(result.ok, false);
  assert.match(result.detail, /no row matched/);
  assert.equal(
    parts.calls.filter((call) => Array.isArray(call.args.actions)).length,
    0,
    'the driver was observed but no action was sent',
  );
});

test('setValue sets the resolved row', async () => {
  const parts = harness();
  const driver = driverOf(parts);
  const result = await driver.setValue('cua:42:100', { controlType: 'Document' }, 'goodbye');

  assert.equal(result.ok, true);
  assert.deepEqual(parts.calls.at(-1)?.args.actions, [{ set: { row: 0, value: 'goodbye' } }]);
});

test('a stale view is re-observed once and the action retried', async () => {
  const parts = harness({ staleFirstAction: true });
  const driver = driverOf(parts);
  const result = await driver.invoke('cua:42:100', { name: 'Save' });

  assert.equal(result.ok, true, 'the retry used the view the refusal handed back');
  const actions = parts.calls.filter((call) => Array.isArray(call.args.actions));
  assert.equal(actions.length, 2);
  assert.equal(actions[1].args.view, 99);
});

test('typeText types at the insertion point', async () => {
  const parts = harness();
  const result = await driverOf(parts).typeText('cua:42:100', 'more text');

  assert.equal(result.typed, 9);
  assert.equal(result.verified, true);
  assert.deepEqual(parts.calls.at(-1)?.args.actions, [{ insert: 'more text' }]);
});

test('a shifted window is retried once with the view the refusal handed back', async () => {
  const parts = harness({ shiftedFirstAction: true });
  const result = await driverOf(parts).invoke('cua:42:100', { name: 'Save' });

  assert.equal(result.ok, true, 'the retry used the fresh view');

  const actions = parts.calls.filter((call) => Array.isArray(call.args.actions));
  assert.equal(actions.length, 2);
  assert.equal(actions[1].args.view, 99, 'the refusal said "pixels changed" and handed back view 99');
});

test('typeText of an empty string sends nothing', async () => {
  const parts = harness();
  const result = await driverOf(parts).typeText('cua:42:100', '');

  assert.equal(result.typed, 0);
  const actions = parts.calls.filter((call) => Array.isArray(call.args.actions));
  assert.equal(actions.length, 0, '0.84 rejects an empty insert, so nothing may be sent');
});

test('sendKeys sends a navigation key through the key action', async () => {
  const parts = harness();
  await driverOf(parts).sendKeys('cua:42:100', '{ENTER}');
  assert.deepEqual(parts.calls.at(-1)?.args.actions, [{ key: 'enter' }]);
});

test('sendKeys maps a ctrl chord onto the shortcut the driver publishes', async () => {
  const parts = harness();
  await driverOf(parts).sendKeys('cua:42:100', '^s');
  assert.deepEqual(parts.calls.at(-1)?.args.actions, [{ shortcut: 'save' }]);
});

test('sendKeys refuses a key the 0.84 surface does not publish', async () => {
  const parts = harness();
  const driver = driverOf(parts);
  await assert.rejects(
    () => driver.sendKeys('cua:42:100', '{F5}'),
    /cannot press "f5".*navigation keys/,
  );
  await assert.rejects(() => driver.sendKeys('cua:42:100', '^+{ESC}'), /cannot send ctrl\+shift\+escape/);
  assert.equal(
    parts.calls.filter((call) => Array.isArray(call.args.actions)).length,
    0,
    'nothing was sent',
  );
});

test('sendKeys inserts plain characters as text, one action per run', async () => {
  const parts = harness();
  await driverOf(parts).sendKeys('cua:42:100', 'Ab84{ENTER}7~');
  assert.deepEqual(parts.calls.at(-1)?.args.actions, [
    { insert: 'Ab84' },
    { key: 'enter' },
    { insert: '7' },
    { key: 'enter' },
  ]);
});

test('close clicks the window Close button the driver lists', async () => {
  const parts = harness();
  await driverOf(parts).close('cua:42:100');
  assert.deepEqual(parts.calls.at(-1)?.args.actions, [{ click: { row: 2 } }]);
});

test('close sends escape when the window has no button of its own to press', async () => {
  const parts = harness({ rows: ['[0] Document "Text editor" [value="hi"]'] });
  await driverOf(parts).close('cua:42:100');
  assert.deepEqual(parts.calls.at(-1)?.args.actions, [{ key: 'escape' }]);
});

test('close presses a dialog Cancel button before reaching for escape', async () => {
  const parts = harness({
    rows: ['[0] Document "Text editor" [value="hi"]', '[1] Button "Cancel" actions=[invoke]'],
  });
  await driverOf(parts).close('cua:42:100');
  assert.deepEqual(parts.calls.at(-1)?.args.actions, [{ click: { row: 1 } }]);
});

test('click subtracts the window origin so the driver gets a frame point', async () => {
  const parts = harness();
  await driverOf(parts).click('cua:42:100', 110, 120);
  assert.deepEqual(parts.calls.at(-1)?.args.actions, [{ click: { point: [100, 100] } }]);
});

test('click refuses a screen point outside the window with the rect it missed', async () => {
  const parts = harness();
  await assert.rejects(
    () => driverOf(parts).click('cua:42:100', 5, 5),
    /5,5 is outside the window.*10,20–810,620/,
  );
});

test('screenshot returns the image block with the PNG own size', async () => {
  const parts = harness();
  const shot = await driverOf(parts).screenshot('cua:42:100');
  assert.equal(shot.source, 'window');
  assert.equal(shot.width, 800);
  assert.equal(shot.height, 600);
  assert.equal(shot.handle, 'cua:42:100');
  assert.ok(shot.png.length > 0);
});

test('resize is refused instead of faked', async () => {
  const parts = harness();
  const driver = driverOf(parts);
  await assert.rejects(() => driver.resize('cua:42:100', 100, 100), /cannot resize a window/);
});

test('a driver that predates the 0.84 surface fails with what it does offer', async () => {
  const parts = harness({ tools: ['list_windows', 'get_window_state'] });
  await assert.rejects(
    () => driverOf(parts).listWindows(),
    /publishes list_windows, get_window_state — this adapter speaks the 0\.84 surface/,
  );
});

test('a refusal from the driver surfaces as a driver error with its own words', async () => {
  const parts = harness({
    answer: (name) => (name === 'apps' ? { text: 'cua-driver refused: no such app', isError: true } : undefined),
  });
  await assert.rejects(() => driverOf(parts).listWindows(), /cua-driver refused: no such app/);
});

test('listWindows skips an app that will not answer instead of failing the whole list', async () => {
  const parts = harness({
    answer: (name, args) =>
      name === 'apps' && args.select === 42
        ? { text: 'app vanished', isError: true }
        : undefined,
  });
  const windows = await driverOf(parts).listWindows();
  assert.deepEqual(
    windows.map((w) => w.handle),
    ['cua:7:200'],
  );
});

test('dispose closes the child and the next call starts a new one', async () => {
  const parts = harness();
  const driver = driverOf(parts);
  await driver.listWindows();
  assert.equal(parts.connects, 1);

  await driver.dispose();
  assert.equal(parts.closes, 1);

  await driver.listWindows();
  assert.equal(parts.connects, 2);
});

test('resolveWindow still finds the window when a later view omits the Windows table', async () => {
  const parts = harness({ tableOnce: true });
  const driver = driverOf(parts);

  // The first observe of a selection prints the `Windows: {...}` table …
  const front = await driver.foregroundWindow();
  assert.equal(front?.handle, 'cua:42:100');

  // … every later view of that app omits it, so the table has to be remembered per app.
  const other = await driver.resolveWindow('cua:42:101');
  assert.equal(other?.handle, 'cua:42:101');
  assert.equal(other?.title, 'Untitled - Notepad');
  assert.deepEqual(other?.bounds, BOUNDS);
  assert.equal(parts.calls.filter((call) => call.name === 'computer').length, 2);
  assert.deepEqual(parts.calls.at(-1)?.args, {});

  // A third view of the same app resolves the frontmost window from the same table.
  const again = await driver.foregroundWindow();
  assert.equal(again?.title, 'notes - Notepad');
  assert.deepEqual(again?.bounds, BOUNDS);
});

test('foregroundWindow falls back to the next app when the front one cannot be previewed', async () => {
  let observes = 0;
  const parts = harness({
    answer: (name) => {
      if (name !== 'computer') return undefined;
      observes += 1;
      return observes === 1
        ? {
            text: 'preview unavailable. Observe again before deciding whether to retry.',
            isError: true,
          }
        : undefined;
    },
  });
  const front = await driverOf(parts).foregroundWindow();

  assert.equal(front?.handle, 'cua:7:200');
  assert.equal(front?.title, 'editor');
  assert.equal(front?.isForeground, false);
});
