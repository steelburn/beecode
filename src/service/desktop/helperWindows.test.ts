import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HelperWindows } from './helperWindows';

const record = (handle: string, exe: string, processId: number) => ({
  handle,
  exe,
  processId,
  title: exe,
  isVisible: true,
  bounds: { x: 0, y: 0, width: 400, height: 300 },
});

/** A scripted helper: the first `list` is the desktop before the launch. */
function fake(after: ReturnType<typeof record>[], startedAt: () => number) {
  const sent: string[] = [];
  let lists = 0;
  const request = async (cmd: string) => {
    sent.push(cmd);
    if (cmd === 'list') return lists++ ? after : [record('1', 'explorer.exe', 10)];
    if (cmd === 'spawn') return { processId: 50 };
    if (cmd === 'process') return { alive: false, startedAt: startedAt() };
    return [];
  };
  return { sent, windows: new HelperWindows({ request: request as never }) };
}

test('launch reports the new window of the launched exe', async () => {
  const { windows } = fake([record('2', 'app.exe', 50)], () => 0);
  const result = await windows.launch('C:\\x\\app.exe', []);
  assert.equal(result.windowCreated, true);
  assert.equal(result.window?.handle, '2');
});

test('launch matches a packaged app by the start time of its process', async () => {
  const { windows } = fake([record('3', 'CalculatorApp.exe', 77)], () => Date.now());
  const result = await windows.launch('calc.exe', []);
  assert.equal(result.window?.handle, '3');
  assert.match(result.detail ?? '', /separate process/);
});

test('launch waits for a window that appears after its launcher has exited', async () => {
  const home = record('1', 'explorer.exe', 10);
  let lists = 0;
  const request = async (cmd: string) => {
    if (cmd === 'spawn') return { processId: 50 };
    if (cmd === 'process') return { alive: false, startedAt: 0 };
    lists += 1;
    return lists < 4 ? [home] : [home, record('4', 'explorer.exe', 10)];
  };
  const windows = new HelperWindows({ request: request as never });
  const result = await windows.launch('explorer.exe', ['C:\\x']);
  assert.equal(result.windowCreated, true);
  assert.equal(result.window?.handle, '4');
});

test('a handle from another driver is refused before the helper is asked', async () => {
  const { windows, sent } = fake([], () => 0);
  await assert.rejects(windows.close('cua:1'), /invalid window handle/);
  assert.deepEqual(sent, []);
});
