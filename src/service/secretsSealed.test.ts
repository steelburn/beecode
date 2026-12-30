import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { SecretsState } from '../shared/protocol';
import { SecretsStore } from './secrets';
import { SEALED_PREFIX } from './sealing';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'beecode-sealed-'));

const KEY_A = Buffer.alloc(32, 3).toString('base64');
const KEY_B = Buffer.alloc(32, 9).toString('base64');

interface Home {
  dir: string;
  file: string;
  keyFile: string;
  warnings: string[];
  store: (options?: { keyFile?: string; now?: () => number }) => SecretsStore;
}

/** A temp home with its own key file — never the developer's `~/.beecode/wallet.key`. */
function freshHome(key: string | null = KEY_A): Home {
  const dir = tmp();
  const file = join(dir, 'secrets.json');
  const keyFile = join(dir, 'wallet.key');
  if (key !== null) writeFileSync(keyFile, `${key}\n`, 'utf8');
  const warnings: string[] = [];
  return {
    dir,
    file,
    keyFile,
    warnings,
    store: (options = {}) =>
      new SecretsStore(file, {
        keyFile: options.keyFile ?? keyFile,
        ...(options.now ? { now: options.now } : {}),
        warn: (line) => warnings.push(line),
      }),
  };
}

function withoutHostKey<T>(fn: () => T): T {
  const previous = process.env.BEECODE_WALLET_KEY;
  delete process.env.BEECODE_WALLET_KEY;
  try {
    return fn();
  } finally {
    if (previous !== undefined) process.env.BEECODE_WALLET_KEY = previous;
  }
}

test('sealed at rest: the file holds no readable key material and the value still resolves', () => {
  const home = freshHome();
  try {
    const store = home.store();
    assert.equal(store.set('p1', 'sk-live-plaintext'), true);
    const raw = readFileSync(home.file, 'utf8');
    assert.equal(raw.includes('sk-live-plaintext'), false, 'the typed key is not on disk in the clear');
    assert.equal(/sk-/.test(raw), false);
    const onDisk = JSON.parse(raw) as Record<string, string>;
    assert.ok(onDisk.p1.startsWith(SEALED_PREFIX), 'the value is self-describing');
    assert.equal(onDisk.p1.split(':').length, 5, 'enc:v1:<iv>:<tag>:<ciphertext>');

    // get()/has() answer with the plaintext, never with the sealed form.
    assert.equal(store.get('p1'), 'sk-live-plaintext');
    assert.equal(home.store().get('p1'), 'sk-live-plaintext', 'a fresh store opens it with the same key');
    assert.deepEqual(store.state(), { sealed: true } satisfies SecretsState);
  } finally {
    rmSync(home.dir, { recursive: true, force: true });
  }
});

test('sealed at rest: every value gets its own IV', () => {
  const home = freshHome();
  try {
    const store = home.store();
    store.set('a', 'sk-same');
    store.set('b', 'sk-same');
    const onDisk = JSON.parse(readFileSync(home.file, 'utf8')) as Record<string, string>;
    const ivOf = (sealed: string): string => sealed.slice(SEALED_PREFIX.length).split(':')[0];
    assert.notEqual(ivOf(onDisk.a), ivOf(onDisk.b), 'the same plaintext seals to different bytes');
    assert.notEqual(onDisk.a, onDisk.b);
  } finally {
    rmSync(home.dir, { recursive: true, force: true });
  }
});

test('migration: a 0.4.4 plain-text file is sealed in one pass and kept as .plain.bak', {
  skip: process.platform === 'win32' ? 'the 0600 check needs POSIX modes; the profile ACL is the control there' : false,
}, () => {
  const home = freshHome();
  try {
    const legacy = `${JSON.stringify({ p1: 'sk-legacy-one', p2: 'sk-legacy-two' }, null, 2)}\n`;
    writeFileSync(home.file, legacy, 'utf8');

    const store = home.store();
    assert.equal(store.get('p1'), 'sk-legacy-one', 'the keys still resolve after migration');
    assert.equal(store.get('p2'), 'sk-legacy-two');

    const raw = readFileSync(home.file, 'utf8');
    assert.equal(raw.includes('sk-legacy'), false, 'the file is sealed');
    const backup = `${home.file}.plain.bak`;
    assert.equal(readFileSync(backup, 'utf8'), legacy, 'the plain-text original is kept byte for byte');
    assert.equal(statSync(backup).mode & 0o777, 0o600, 'the copy is 0600');
    assert.ok(
      home.warnings.some((line) => line.includes(backup)),
      'the log names the copy so the user can delete it',
    );

    // The next start finds the file sealed and drops the plain-text copy.
    home.warnings.length = 0;
    const second = home.store();
    assert.equal(second.get('p1'), 'sk-legacy-one');
    assert.equal(existsSync(backup), false, 'the backup does not outlive the next start');
    assert.ok(home.warnings.some((line) => line.includes(backup)));
  } finally {
    rmSync(home.dir, { recursive: true, force: true });
  }
});

test('migration: with no sealing key the plain-text file is left exactly as it was', () => {
  const home = freshHome(null);
  try {
    const raw = `${JSON.stringify({ p1: 'sk-legacy' }, null, 2)}\n`;
    writeFileSync(home.file, raw, 'utf8');

    const state = withoutHostKey(() => {
      const store = home.store();
      assert.equal(store.get('p1'), 'sk-legacy', 'a legacy value is still readable');
      assert.equal(store.set('p2', 'sk-new'), false, 'but nothing is written without a key to seal it with');
      assert.equal(readFileSync(home.file, 'utf8'), raw, 'the file is untouched');
      assert.equal(existsSync(`${home.file}.plain.bak`), false, 'and no backup is made for a migration that did not run');
      assert.equal(existsSync(home.keyFile), false, 'no key file is minted while entries are on disk');
      return store.state();
    });
    assert.equal(state.sealed, false);
    assert.match(state.reason ?? '', /wallet key is unavailable/);
    assert.match(state.reason ?? '', /1 value\(s\) are still plain text/);
  } finally {
    rmSync(home.dir, { recursive: true, force: true });
  }
});

test('first run: with nothing on disk the store mints its own key file and saves', () => {
  const home = freshHome(null);
  try {
    withoutHostKey(() => {
      const store = home.store();
      assert.equal(store.set('p1', 'sk-first'), true);
      assert.equal(existsSync(home.keyFile), true, 'the wallet key file is created, as the wallet does');
      assert.equal(store.get('p1'), 'sk-first');
      assert.equal(store.prune(['other']), true);
      assert.equal(store.has('p1'), false);
    });
  } finally {
    rmSync(home.dir, { recursive: true, force: true });
  }
});

test('an entry that will not open is skipped, reported, and written back untouched', () => {
  const home = freshHome(KEY_A);
  try {
    // A value sealed under another key: the shape is right, the key is not.
    const foreignDir = join(home.dir, 'foreign');
    const foreignKey = join(home.dir, 'foreign.key');
    writeFileSync(foreignKey, `${KEY_B}\n`, 'utf8');
    const foreign = new SecretsStore(join(home.dir, 'foreign.json'), { keyFile: foreignKey });
    foreign.set('broken', 'sk-broken');
    const foreignSealed = JSON.parse(readFileSync(join(home.dir, 'foreign.json'), 'utf8')) as Record<string, string>;

    const store = home.store();
    store.set('good', 'sk-good');
    const mine = JSON.parse(readFileSync(home.file, 'utf8')) as Record<string, string>;
    writeFileSync(home.file, `${JSON.stringify({ ...mine, broken: foreignSealed.broken }, null, 2)}\n`, 'utf8');

    home.warnings.length = 0;
    const reopened = home.store();
    assert.equal(reopened.get('good'), 'sk-good', 'one unreadable entry does not sink the others');
    assert.equal(reopened.has('broken'), false, 'the unreadable one is skipped, not an empty string');
    assert.ok(
      home.warnings.some((line) => line.includes('broken') && line.includes('could not be opened')),
      'it is reported',
    );

    reopened.set('third', 'sk-third');
    const after = JSON.parse(readFileSync(home.file, 'utf8')) as Record<string, string>;
    assert.equal(after.broken, foreignSealed.broken, 'the sealed bytes are not destroyed by a later save');
    assert.deepEqual(Object.keys(after).sort(), ['broken', 'good', 'third']);
  } finally {
    rmSync(home.dir, { recursive: true, force: true });
  }
});

test('a truncated file is quarantined byte for byte, and nothing is written after that read', () => {
  const home = freshHome();
  try {
    const truncated = '{"p1": "enc:v1:abc';
    writeFileSync(home.file, truncated, 'utf8');

    const store = home.store({ now: () => 1700000000000 });
    const quarantine = `${home.file}.corrupt-1700000000000`;
    assert.equal(store.has('p1'), false);
    assert.equal(existsSync(quarantine), true, 'the unreadable file is moved out of the way');
    assert.equal(readFileSync(quarantine, 'utf8'), truncated, 'the copy is byte-identical');
    assert.ok(home.warnings.some((line) => line.includes(quarantine)), 'the log names the quarantine path');

    assert.equal(store.set('p1', 'sk-new'), false, 'set() refuses and says so');
    assert.equal(store.prune([]), false, 'prune() refuses too: a bad read must not empty the store');
    assert.equal(existsSync(home.file), false, 'nothing was written in place of the quarantined file');
    assert.equal(readFileSync(quarantine, 'utf8'), truncated, 'and the quarantined bytes are still untouched');

    const state = store.state();
    assert.equal(state.sealed, false);
    assert.equal(state.quarantine, quarantine);
    assert.match(state.reason ?? '', /could not be read/);
  } finally {
    rmSync(home.dir, { recursive: true, force: true });
  }
});

test('quarantine copies are capped: the newest stay, older ones are removed', () => {
  const home = freshHome();
  try {
    for (const epoch of [100, 200, 300, 400]) writeFileSync(`${home.file}.corrupt-${epoch}`, '{}', 'utf8');
    writeFileSync(home.file, '{oops', 'utf8');
    // The read happens on first use, so ask the store something to make it look at the file.
    home.store({ now: () => 500 }).state();
    const copies = readdirSync(home.dir).filter((name) => name.includes('.corrupt-')).sort();
    assert.deepEqual(copies, ['secrets.json.corrupt-300', 'secrets.json.corrupt-400', 'secrets.json.corrupt-500']);
  } finally {
    rmSync(home.dir, { recursive: true, force: true });
  }
});
