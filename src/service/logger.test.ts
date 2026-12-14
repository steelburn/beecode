import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readJsonFile, writeJsonFile } from './logger';

async function home(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'beecode-log-'));
}

test('writeJsonFile creates the folder, pretty-prints and leaves no temp file', async () => {
  const dir = await home();
  try {
    const file = join(dir, 'nested', 'config.json');
    await writeJsonFile(file, { portal: { enabled: true } });

    const text = await readFile(file, 'utf8');
    assert.equal(text, '{\n  "portal": {\n    "enabled": true\n  }\n}\n');
    assert.deepEqual(await readJsonFile<Record<string, unknown>>(file, {}), {
      portal: { enabled: true },
    });
    // The write goes through config.json.tmp; nothing may be left behind.
    assert.deepEqual(await readdir(join(dir, 'nested')), ['config.json']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a failed temp write leaves the existing json file untouched', async () => {
  const dir = await home();
  try {
    const file = join(dir, 'config.json');
    await writeFile(file, '{"keep":true}\n', 'utf8');
    // Block the temp path with a folder so the write fails before the target is opened.
    await mkdir(`${file}.tmp`, { recursive: true });

    await assert.rejects(() => writeJsonFile(file, { keep: false }));
    assert.equal(await readFile(file, 'utf8'), '{"keep":true}\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an unserialisable value never truncates the file', async () => {
  const dir = await home();
  try {
    const file = join(dir, 'config.json');
    await writeJsonFile(file, { keep: true });
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    await assert.rejects(() => writeJsonFile(file, circular));
    assert.deepEqual(await readJsonFile<Record<string, unknown>>(file, {}), { keep: true });
    assert.deepEqual(await readdir(dir), ['config.json']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
