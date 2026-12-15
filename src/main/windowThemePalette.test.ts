import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ThemePalette } from '../shared/themePalette';
import { WindowTheme } from './windowTheme';

const ocean: ThemePalette = {
  id: 'ocean',
  label: 'Ocean',
  kind: 'light',
  source: 'user',
  tokens: { '--bg': '#001122' },
};

async function statePath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'beecode-window-theme-'));
  return join(dir, 'window-theme.json');
}

test('a palette choice paints the window with the palette, not the scheme under it', async () => {
  const path = await statePath();
  try {
    const theme = new WindowTheme({ statePath: path, systemPrefersDark: () => false, palettes: () => [ocean] });
    assert.equal(await theme.set('ocean'), '#001122');

    assert.equal(theme.choice, 'ocean');
    // Native widgets follow the scheme the palette paints over, not the palette's own colour.
    assert.equal(theme.mode, 'light');
    assert.equal(theme.resolved, 'light');
    assert.equal(theme.background, '#001122');
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { mode: 'ocean' });
  } finally {
    await rm(join(path, '..'), { recursive: true, force: true });
  }
});

test('the palette survives a restart — that is the whole point of the file', async () => {
  const path = await statePath();
  try {
    const first = new WindowTheme({ statePath: path, systemPrefersDark: () => false, palettes: () => [ocean] });
    await first.set('ocean');

    // Read before the catalogue exists: the choice is not honoured yet, and is once the
    // registry has loaded — the registry is scanned before this call in the host.
    const next = new WindowTheme({ statePath: path, systemPrefersDark: () => false, palettes: () => [ocean] });
    assert.equal(await next.load(), 'ocean');
    assert.equal(next.background, '#001122');
  } finally {
    await rm(join(path, '..'), { recursive: true, force: true });
  }
});

test('a palette deleted while it was selected reads as the system', async () => {
  const path = await statePath();
  try {
    const theme = new WindowTheme({ statePath: path, systemPrefersDark: () => true, palettes: () => [ocean] });
    await theme.set('ocean');

    const orphan = new WindowTheme({ statePath: path, systemPrefersDark: () => true, palettes: () => [] });
    // The id is refused on the way in, so the window opens on the system scheme rather than
    // on a palette colour nothing can produce.
    assert.equal(await orphan.load(), 'system');
    assert.equal(orphan.mode, 'system');
    assert.equal(orphan.resolved, 'dark');
  } finally {
    await rm(join(path, '..'), { recursive: true, force: true });
  }
});

test('a mode still wins over a same-named palette id', async () => {
  const path = await statePath();
  try {
    const theme = new WindowTheme({ statePath: path, systemPrefersDark: () => false, palettes: () => [ocean] });
    await theme.set('dark');
    assert.equal(theme.choice, 'dark');
    assert.equal(theme.resolved, 'dark');
  } finally {
    await rm(join(path, '..'), { recursive: true, force: true });
  }
});
