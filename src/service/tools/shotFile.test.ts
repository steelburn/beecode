import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { defaultPolicy } from '../../shared/defaults';
import { PolicyEngine } from '../policy';
import { saveShot, screenshotsDir, shotFileName, shotPath, shotVerdict } from './shotFile';

/** A `save` string carries the host separator: a trailing `\` marks a folder on Windows only. */
const sep = process.platform === 'win32' ? '\\' : '/';

/** 1x1 transparent PNG — enough to prove the bytes survive the round trip. */
const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF/1M3JQwAAAABJRU5ErkJggg==';

const CLOCK = new Date(2026, 4, 12, 15, 30, 0);

async function harness() {
  const dir = await mkdtemp(join(tmpdir(), 'beecode-shots-'));
  return { dir, cleanup: async () => rm(dir, { recursive: true, force: true }) };
}

test('the generated name is timestamped, slugged and Windows-legal', () => {
  const name = shotFileName({ source: 'desktop', label: 'Notepad — Untitled 1', cwd: '.', now: CLOCK });
  assert.equal(name, '2026-05-12-153000-desktop-notepad-untitled-1.png');
  assert.ok(!name.includes(':'), 'no colon may leak into a file name');
});

test('a shot with no target lands in the beeCode screenshots folder', () => {
  const path = shotPath({ source: 'browser', cwd: 'C:\\work', now: CLOCK });
  assert.equal(path, join(screenshotsDir(), shotFileName({ source: 'browser', cwd: 'C:\\work', now: CLOCK })));
});

test('a save without a .png extension is a folder, a .png save is the file', () => {
  const now = CLOCK;
  // `cwd` must be absolute on the host: a drive letter means nothing on POSIX.
  const root = process.platform === 'win32' ? 'D:\\repo' : '/repo';
  const dir = shotPath({ source: 'desktop', label: 'notepad', cwd: root, save: 'shots', now });
  assert.equal(dir, join(root, 'shots', shotFileName({ source: 'desktop', label: 'notepad', cwd: root, now })));
  const trailing = shotPath({ source: 'desktop', label: 'notepad', cwd: root, save: `shots${sep}`, now });
  assert.equal(trailing, dir);
  const file = shotPath({ source: 'desktop', cwd: root, save: `shots${sep}page.png`, now });
  assert.equal(file, join(root, 'shots', 'page.png'));
});

test('the default folder needs no approval, an outside target does', async () => {
  const { dir, cleanup } = await harness();
  try {
    const policy = new PolicyEngine(defaultPolicy(), [dir]);
    const inside = shotVerdict({ source: 'desktop', cwd: dir, policy, workspaceRoots: [dir] });
    assert.equal(inside.allowed, true);
    assert.equal(inside.requiresApproval, false);

    const away = shotVerdict({ source: 'desktop', cwd: dir, save: `..${sep}elsewhere${sep}shot.png`, policy, workspaceRoots: [dir] });
    assert.equal(away.allowed, false, 'a save outside the allowed roots must be refused');
    assert.match(away.reason, /outside/);
  } finally {
    await cleanup();
  }
});

test('saving writes the decoded PNG and reports its size', async () => {
  const { dir, cleanup } = await harness();
  try {
    const policy = new PolicyEngine(defaultPolicy(), [dir]);
    const saved = await saveShot({
      data: TINY_PNG,
      save: 'shots/web.png',
      cwd: dir,
      source: 'browser',
      policy,
      workspaceRoots: [dir],
    });
    assert.equal(saved.ok, true);
    if (!saved.ok) return;
    assert.equal(saved.path, join(dir, 'shots', 'web.png'));
    const bytes = await readFile(saved.path);
    assert.equal(bytes.length, saved.bytes);
    assert.equal(bytes.toString('base64'), TINY_PNG);
    assert.equal((await stat(saved.path)).isFile(), true);
  } finally {
    await cleanup();
  }
});

test('a data URL is accepted and a refused target is reported, not thrown', async () => {
  const { dir, cleanup } = await harness();
  try {
    const policy = new PolicyEngine(defaultPolicy(), [dir]);
    const saved = await saveShot({
      data: `data:image/png;base64,${TINY_PNG}`,
      save: 'page.png',
      cwd: dir,
      source: 'browser',
      policy,
      workspaceRoots: [dir],
    });
    assert.equal(saved.ok, true);

    const denied = await saveShot({
      data: TINY_PNG,
      save: '..\\nope\\page.png',
      cwd: dir,
      source: 'browser',
      policy,
      workspaceRoots: [dir],
    });
    assert.equal(denied.ok, false);
    if (denied.ok) return;
    assert.match(denied.error, /cannot save to/);
  } finally {
    await cleanup();
  }
});
