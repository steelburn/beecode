import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { defaultPolicy } from '../../shared/defaults';
import { AuditLog } from '../audit';
import { resetExecutableCache } from '../executables';
import { PolicyEngine } from '../policy';
import { DesktopController, DesktopDeniedError } from './controller';
import { MockDriver } from './mockDriver';
import type { CuaMcpClient } from './cuaDriver';

/**
 * `notepad` is the app these tests drive. The driver is a mock and never runs anything, so a
 * stub of the same name on PATH is enough for the launch to resolve it — Windows already has
 * the real one, and POSIX has no notepad at all.
 */
function stubNotepad(dir: string): () => void {
  if (process.platform === 'win32') return () => {};
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'notepad.exe'), '#!/bin/sh\n', { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = [bin, before ?? ''].join(delimiter);
  resetExecutableCache();
  return () => {
    process.env.PATH = before;
    resetExecutableCache();
  };
}

async function harness() {
  const dir = await mkdtemp(join(tmpdir(), 'beecode-desktop-'));
  const restorePath = stubNotepad(dir);
  const audit = new AuditLog(join(dir, 'audit.jsonl'));
  const policy = new PolicyEngine(defaultPolicy(), [dir]);
  const controller = new DesktopController(policy, audit, { allowInput: true, driver: 'mock' });
  return {
    dir,
    audit,
    policy,
    controller,
    cleanup: async () => {
      restorePath();
      // An audit append can still be in flight; deleting the folder under it fails ENOTEMPTY.
      await audit.flush();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('listWindows marks permissible apps and their actions', async () => {
  const { controller, cleanup } = await harness();
  try {
    const windows = await controller.listWindows();
    assert.equal(windows.length, 1);
    assert.equal(windows[0]?.appId, 'notepad');
    assert.equal(windows[0]?.permitted, true);
    assert.ok(windows[0]?.actions.includes('type'));
  } finally {
    await cleanup();
  }
});

test('unknown app never reaches the driver', async () => {
  const { controller, cleanup } = await harness();
  try {
    await assert.rejects(() => controller.focus({ app: 'excel' }), DesktopDeniedError);
  } finally {
    await cleanup();
  }
});

test('typing into a permitted app works and is audited', async () => {
  const { controller, audit, cleanup } = await harness();
  try {
    const { window, result } = await controller.typeText({ app: 'notepad' }, 'hello beeCode');
    assert.equal(window.exe, 'notepad.exe');
    // The mutation is only accepted as done when the driver read the text back.
    assert.equal(result.typed, 'hello beeCode'.length);
    assert.equal(result.readback?.text, 'hello beeCode');
    assert.equal(result.delta, 'hello beeCode'.length);
    const tree = await controller.read({ app: 'notepad' });
    assert.equal(tree.window.handle, window.handle);
    const editor = tree.nodes.find((n) => n.automationId === 'Editor');
    assert.equal(editor?.value, 'hello beeCode');

    const entries = await audit.recent(10);
    assert.ok(entries.some((e) => e.action === 'type' && e.outcome === 'allowed' && e.app === 'notepad'));
  } finally {
    await cleanup();
  }
});

test('an action missing from the app rule is refused', async () => {
  const { controller, policy, cleanup } = await harness();
  try {
    // Restrict the seeded notepad window to focus/read only, then try to type into it.
    const draft = policy.get();
    draft.allowedApps = draft.allowedApps.map((app) =>
      app.id === 'notepad' ? { ...app, actions: ['focus', 'read'], autoApprove: false } : app,
    );
    await assert.rejects(() => controller.typeText({ app: 'notepad' }, 'nope'), DesktopDeniedError);
    // ...while the permitted actions still work.
    const focused = await controller.focus({ app: 'notepad' });
    assert.equal(focused.exe, 'notepad.exe');
  } finally {
    await cleanup();
  }
});

test('allowInput=false blocks synthetic input entirely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'beecode-desktop-'));
  try {
    const policy = new PolicyEngine(defaultPolicy(), [dir]);
    const controller = new DesktopController(policy, new AuditLog(join(dir, 'audit.jsonl')), {
      allowInput: false,
      driver: 'mock',
    });
    await assert.rejects(() => controller.typeText({ app: 'notepad' }, 'x'), DesktopDeniedError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('launching resolves the executable and reports a pid', async () => {
  const { controller, cleanup } = await harness();
  try {
    const res = await controller.launch('notepad');
    assert.match(res.exe.toLowerCase(), /notepad\.exe$/);
    assert.equal(typeof res.spawnerProcessId, 'number');
    assert.ok(res.window, 'the result names the window, not only the process it spawned');
  } finally {
    await cleanup();
  }
});

test('denied window actions are recorded as denials in the audit log', async () => {
  const { controller, audit, cleanup } = await harness();
  try {
    await assert.rejects(() => controller.focus({ app: 'msedge' }), DesktopDeniedError);
    const entries = await audit.recent(5);
    assert.ok(entries.some((e) => e.outcome === 'denied'));
  } finally {
    await cleanup();
  }
});

test('mock driver implements the screenshot contract', async () => {
  const { controller, cleanup } = await harness();
  try {
    const shot = await controller.screenshot({ app: 'notepad' });
    assert.ok(shot.png.length > 20);
    assert.equal(typeof shot.width, 'number');
  } finally {
    await cleanup();
  }
});

test('MockDriver is the driver used when the platform is not Windows or mock is configured', async () => {
  const { controller, cleanup } = await harness();
  try {
    assert.equal(controller.driver instanceof MockDriver, true);
    assert.equal(controller.driverName, 'mock');
  } finally {
    await cleanup();
  }
});

test('clicking inside a permitted window reaches the driver and is audited', async () => {
  const { controller, audit, cleanup } = await harness();
  try {
    const res = await controller.click({ app: 'notepad' }, 150, 140);
    assert.deepEqual(res.point, { x: 150, y: 140 });
    assert.equal(res.window.title.length > 0, true);
    const entries = await audit.recent(10);
    assert.ok(entries.some((e) => e.action === 'click' && e.outcome === 'allowed'));
  } finally {
    await cleanup();
  }
});

test('a click outside the window frame never reaches the desktop', async () => {
  const { controller, cleanup } = await harness();
  try {
    // The mock notepad sits at 100,100 with 800x600: 5,5 is another application's pixels.
    await assert.rejects(() => controller.click({ app: 'notepad' }, 5, 5), /outside/);
  } finally {
    await cleanup();
  }
});

test('a drag reaches the driver as one gesture, split into steps, and is audited', async () => {
  const { controller, audit, cleanup } = await harness();
  try {
    const res = await controller.drag({ app: 'notepad' }, { x: 200, y: 200 }, { x: 500, y: 300 });
    assert.deepEqual(res.from, { x: 200, y: 200 });
    assert.deepEqual(res.to, { x: 500, y: 300 });
    // 316 px of travel in 6 px steps: the pointer crosses the window instead of appearing
    // at the end, which is what makes an app record a stroke rather than one dot.
    assert.equal(res.steps, 53);
    const entries = await audit.recent(10);
    assert.ok(entries.some((e) => e.action === 'drag' && e.outcome === 'allowed'));
  } finally {
    await cleanup();
  }
});

test('a drag that starts or ends outside the frame never reaches the desktop', async () => {
  const { controller, cleanup } = await harness();
  try {
    // The mock notepad sits at 100,100 with 800x600: 5,5 is another application's pixels,
    // and so is 5000,5000 — both ends of the gesture are checked, not just the press.
    await assert.rejects(
      () => controller.drag({ app: 'notepad' }, { x: 5, y: 5 }, { x: 300, y: 300 }),
      /outside/,
    );
    await assert.rejects(
      () => controller.drag({ app: 'notepad' }, { x: 300, y: 300 }, { x: 5000, y: 5000 }),
      /outside/,
    );
  } finally {
    await cleanup();
  }
});

test('resizing clamps to the supported range and reports the applied size', async () => {
  const { controller, audit, cleanup } = await harness();
  try {
    const sized = await controller.resize({ app: 'notepad' }, 1024, 768);
    assert.deepEqual(sized.size, { width: 1024, height: 768 });
    const tiny = await controller.resize({ app: 'notepad' }, 10, 10);
    assert.deepEqual(tiny.size, { width: 200, height: 120 });
    const entries = await audit.recent(10);
    assert.ok(entries.some((e) => e.action === 'resize' && e.outcome === 'allowed'));
  } finally {
    await cleanup();
  }
});

/**
 * cua-driver delivers input into a window in the background, so it reports
 * `capabilities.activate === false` and has no focus to change. The controller used to call
 * `activate` before every mutation, which made invoke/setValue fail on exactly the driver that
 * never needs it.
 */
test('a driver that cannot raise a window still invokes and sets values', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'beecode-desktop-'));
  const audit = new AuditLog(join(dir, 'audit.jsonl'));
  const policy = new PolicyEngine(defaultPolicy(), [dir]);
  const actions: Array<Record<string, unknown>> = [];
  const viewText = (view: number): string => {
    const windows = { '100': { title: 'notes - Notepad', bounds: { x: 0, y: 0, width: 800, height: 600 } } };
    return [
      'Showing the frontmost window of this app.',
      `Windows: ${JSON.stringify(windows)}`,
      `Current view ${view} · window 100`,
      '- Window "notes - Notepad"',
      '  - [0] Document "Text editor" [value="hello"] actions=[set_value,text]',
      '  - [1] Button "Save" actions=[select]',
    ].join('\n');
  };
  const client: CuaMcpClient = {
    info: { version: '0.84.1' },
    connect: async () => undefined,
    listTools: async () => [{ name: 'apps' }, { name: 'computer' }],
    close: async () => undefined,
    callTool: async (name, args) => {
      if (name === 'apps' && typeof args.select === 'number') {
        return { text: `Selected pid ${args.select}.`, isError: false };
      }
      if (name === 'apps') {
        const apps = [{ app: 'Notepad.exe', pid: 42, title: 'notes - Notepad', windows: 1 }];
        return { text: `Apps with visible windows, frontmost first: ${JSON.stringify(apps)}.`, isError: false };
      }
      // An action answers with a receipt and a fresh view, exactly like the real driver.
      if (Array.isArray(args.actions)) {
        actions.push(args);
        return {
          text: viewText(2),
          isError: false,
          meta: { 'ai.cua/live': { view: 2, window: 100 } },
        };
      }
      return { text: viewText(1), isError: false, meta: { 'ai.cua/live': { view: 1, window: 100 } } };
    },
  };
  const controller = new DesktopController(policy, audit, {
    allowInput: true,
    driver: 'cua',
    cuaDriver: { client },
  });
  try {
    const invoked = await controller.invoke({ app: 'notepad' }, { controlType: 'Button', name: 'Save' });
    assert.equal(invoked.window.handle, 'cua:42:100');
    assert.deepEqual(actions.at(-1)?.actions, [{ click: { row: 1 } }]);

    const set = await controller.setValue({ app: 'notepad' }, { controlType: 'Document' }, 'goodbye');
    assert.equal(set.window.handle, 'cua:42:100');
    assert.deepEqual(actions.at(-1)?.actions, [{ set: { row: 0, value: 'goodbye' } }]);

    const entries = await audit.recent(10);
    assert.ok(entries.some((e) => e.action === 'invoke' && e.outcome === 'allowed'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
