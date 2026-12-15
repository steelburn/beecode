import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BUILTIN_PALETTES } from '../shared/themes';
import { ThemeRegistry } from './themeRegistry';

function folder(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'beecode-themes-'));
}

const theme = (id: string, label: string): string =>
  JSON.stringify({ id, label, kind: 'dark', tokens: { '--bg': '#001122' } });

test('a theme in the user folder joins the shipped ones', async () => {
  const dir = await folder();
  try {
    await writeFile(join(dir, 'ocean.json'), theme('ocean', 'Ocean'), 'utf8');
    const registry = new ThemeRegistry({ dir });
    const list = await registry.list();

    assert.equal(list.length, BUILTIN_PALETTES.length + 1);
    assert.equal(list[list.length - 1]?.id, 'ocean');
    assert.equal(list[list.length - 1]?.source, 'user');
    assert.deepEqual(registry.errors, []);
    assert.equal((await registry.get('ocean'))?.label, 'Ocean');
    assert.equal((await registry.get('midnight'))?.id, 'midnight');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('one bad file costs its own theme and nothing else', async () => {
  const dir = await folder();
  try {
    await writeFile(join(dir, 'broken.json'), '{ not json', 'utf8');
    await writeFile(join(dir, 'clash.json'), theme('midnight', 'Mine'), 'utf8');
    await writeFile(join(dir, 'fine.json'), theme('ocean', 'Ocean'), 'utf8');
    await writeFile(join(dir, 'notes.txt'), 'ignored', 'utf8');
    const registry = new ThemeRegistry({ dir });
    const list = await registry.list();

    assert.equal(list.length, BUILTIN_PALETTES.length + 1);
    assert.equal(registry.errors.length, 2);
    const report = registry.errors.join('\n');
    assert.match(report, /broken\.json: not valid JSON/);
    assert.match(report, /clash\.json: "midnight" is already in use/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a fresh install has no theme folder and nothing to report', async () => {
  const registry = new ThemeRegistry({ dir: join(tmpdir(), 'beecode-no-such-theme-folder') });
  assert.deepEqual(await registry.list(), [...BUILTIN_PALETTES]);
  assert.deepEqual(registry.errors, []);
});

test('the snapshot is the shipped palettes until the folder has been read', async () => {
  const dir = await folder();
  try {
    await writeFile(join(dir, 'ocean.json'), theme('ocean', 'Ocean'), 'utf8');
    const registry = new ThemeRegistry({ dir });
    assert.equal(registry.snapshot.length, BUILTIN_PALETTES.length);
    await registry.list();
    assert.equal(registry.snapshot.length, BUILTIN_PALETTES.length + 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a reload picks up a theme added while the app runs', async () => {
  const dir = await folder();
  try {
    const registry = new ThemeRegistry({ dir });
    assert.equal((await registry.list()).length, BUILTIN_PALETTES.length);
    await writeFile(join(dir, 'ocean.json'), theme('ocean', 'Ocean'), 'utf8');
    assert.equal((await registry.reload()).length, BUILTIN_PALETTES.length + 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
