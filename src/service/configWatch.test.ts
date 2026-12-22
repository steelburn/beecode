import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { watchConfigFile } from './configWatch';

/**
 * The watch exists for one outcome: a document written to `config.json` from outside the app
 * produces exactly one report of its contents, and a document that is still being written does
 * not. Anything else — how many raw events the platform sends, how fast it sends them — is not
 * part of the contract.
 */

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (check: () => boolean, ms = 4000): Promise<void> => {
  const until = Date.now() + ms;
  while (!check() && Date.now() < until) await sleep(25);
  if (!check()) throw new Error('condition not met in time');
};

interface Doc {
  desktop?: { driver?: string };
}

async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'beecode-configwatch-'));
}

test('a document written from outside the app is reported once it has settled', async () => {
  const dir = await scratch();
  const file = join(dir, 'config.json');
  await writeFile(file, JSON.stringify({ desktop: { driver: 'windows' } }));
  const seen: Doc[] = [];
  const dispose = watchConfigFile<Doc>(file, (raw) => {
    seen.push(raw);
  });
  try {
    await writeFile(file, JSON.stringify({ desktop: { driver: 'cua' } }));
    await waitFor(() => seen.length > 0);
    assert.equal(seen.at(-1)?.desktop?.driver, 'cua');
  } finally {
    dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a half-written document is skipped and the finished one is reported', async () => {
  const dir = await scratch();
  const file = join(dir, 'config.json');
  await writeFile(file, JSON.stringify({ desktop: { driver: 'windows' } }));
  const seen: Doc[] = [];
  const dispose = watchConfigFile<Doc>(file, (raw) => {
    seen.push(raw);
  });
  try {
    // Truncated JSON is what a writer that has not closed the file yet looks like.
    await writeFile(file, '{ "desktop": { "dri');
    await sleep(400);
    assert.equal(seen.length, 0, 'an unfinished document must not be reported');
    await writeFile(file, JSON.stringify({ desktop: { driver: 'cua' } }));
    await waitFor(() => seen.length > 0);
    assert.equal(seen.at(-1)?.desktop?.driver, 'cua');
  } finally {
    dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a burst of writes is reported once, with the last contents', async () => {
  const dir = await scratch();
  const file = join(dir, 'config.json');
  await writeFile(file, JSON.stringify({ desktop: { driver: 'windows' } }));
  const seen: Doc[] = [];
  const dispose = watchConfigFile<Doc>(file, (raw) => {
    seen.push(raw);
  });
  try {
    await writeFile(file, JSON.stringify({ desktop: { driver: 'cua' } }));
    await writeFile(file, JSON.stringify({ desktop: { driver: 'mock' } }));
    await writeFile(file, JSON.stringify({ desktop: { driver: 'cua' } }));
    await sleep(600);
    assert.equal(seen.length, 1, 'one burst is one report');
    assert.equal(seen[0]?.desktop?.driver, 'cua');
  } finally {
    dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('nothing is reported after the disposer ran', async () => {
  const dir = await scratch();
  const file = join(dir, 'config.json');
  await writeFile(file, JSON.stringify({ desktop: { driver: 'windows' } }));
  const seen: Doc[] = [];
  const dispose = watchConfigFile<Doc>(file, (raw) => {
    seen.push(raw);
  });
  dispose();
  try {
    await writeFile(file, JSON.stringify({ desktop: { driver: 'cua' } }));
    await sleep(500);
    assert.equal(seen.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a path that cannot be watched reports itself instead of throwing', async () => {
  const dir = await scratch();
  try {
    const messages: string[] = [];
    const dispose = watchConfigFile<Doc>(
      join(dir, 'missing', 'config.json'),
      () => undefined,
      (message) => messages.push(message),
    );
    assert.equal(messages.length, 1);
    assert.match(messages[0] ?? '', /config file watch unavailable/);
    dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
