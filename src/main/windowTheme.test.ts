import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WindowTheme } from './windowTheme';

/** A beeCode home of our own, so tests never touch the real one. */
async function withHome(run: (statePath: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'beecode-theme-'));
  try {
    await run(join(dir, 'window-theme.json'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('a first launch paints what the desktop asks for', async () => {
  await withHome(async (statePath) => {
    const light = new WindowTheme({ statePath, systemPrefersDark: () => false });
    assert.equal(await light.load(), 'system');
    assert.equal(light.resolved, 'light');
    assert.equal(light.background, '#ffffff');

    const dark = new WindowTheme({ statePath, systemPrefersDark: () => true });
    assert.equal(await dark.load(), 'system');
    assert.equal(dark.background, '#0d1016');
  });
});

test('the choice outlives the process that made it', async () => {
  await withHome(async (statePath) => {
    const before = new WindowTheme({ statePath, systemPrefersDark: () => false });
    assert.equal(await before.set('dark'), '#0d1016');
    assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')), { mode: 'dark' });

    // Next launch: the same file, a desktop that says light, and the window still opens dark.
    const after = new WindowTheme({ statePath, systemPrefersDark: () => false });
    assert.equal(await after.load(), 'dark');
    assert.equal(after.background, '#0d1016');
  });
});

test('a light choice on a dark desktop is not overruled by the system', async () => {
  await withHome(async (statePath) => {
    const theme = new WindowTheme({ statePath, systemPrefersDark: () => true });
    await theme.load();
    assert.equal(theme.background, '#0d1016');
    assert.equal(await theme.set('light'), '#ffffff');
    assert.equal(theme.resolved, 'light');
  });
});

test('a broken or hand-edited state file falls back to the system', async () => {
  await withHome(async (statePath) => {
    await writeFile(statePath, '{ this is not json', 'utf8');
    const theme = new WindowTheme({ statePath, systemPrefersDark: () => false });
    assert.equal(await theme.load(), 'system');
    assert.equal(theme.background, '#ffffff');

    await writeFile(statePath, JSON.stringify({ mode: 'purple' }), 'utf8');
    const unknown = new WindowTheme({ statePath, systemPrefersDark: () => true });
    assert.equal(await unknown.load(), 'system');
    assert.equal(unknown.background, '#0d1016');
  });
});

test('an unknown mode from the renderer is ignored, not persisted', async () => {
  await withHome(async (statePath) => {
    const theme = new WindowTheme({ statePath, systemPrefersDark: () => true });
    await theme.load();
    assert.equal(await theme.set('purple'), '#0d1016');
    assert.equal(theme.mode, 'system');
    assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')), { mode: 'system' });
  });
});
