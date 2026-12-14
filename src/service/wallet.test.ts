import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WalletStore } from './wallet';

/** A wallet in its own temp directory, so no test touches the real profile. */
function store(warnings: string[] = [], now?: () => number): { wallet: WalletStore; file: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'beecode-wallet-'));
  const file = join(dir, 'wallet.json');
  const keyFile = join(dir, 'wallet.key');
  const wallet = new WalletStore({
    file,
    keyFile,
    now,
    warn: (message) => warnings.push(message),
  });
  return { wallet, file, dir };
}

test('a saved entry never shows its secret value', () => {
  const { wallet, dir } = store();
  try {
    const view = wallet.save({
      label: 'Docs WebDAV',
      kind: 'basic',
      secrets: { username: 'alice', password: 'hunter2' },
    });
    assert.equal(view.label, 'Docs WebDAV');
    assert.equal(view.kind, 'basic');
    assert.deepEqual(view.secretNames.sort(), ['password', 'username']);
    assert.equal(JSON.stringify(wallet.list()).includes('hunter2'), false);
    // The service side still gets the real value.
    assert.equal(wallet.load(view.id)?.secrets.password, 'hunter2');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the file on disk holds ciphertext, not the secret', () => {
  const { wallet, file, dir } = store();
  try {
    wallet.save({ label: 'API', kind: 'apikey', secrets: { key: 'sk-live-123456' } });
    const raw = readFileSync(file, 'utf8');
    assert.equal(raw.includes('sk-live-123456'), false);
    assert.match(raw, /"sealed":/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a secret left undefined on save keeps the stored value', () => {
  const { wallet, dir } = store();
  try {
    const first = wallet.save({
      label: 'SharePoint',
      kind: 'twoStep',
      settings: { signInUrl: 'https://example.test/login' },
      secrets: { username: 'alice', password: 'hunter2' },
    });
    const second = wallet.save({
      id: first.id,
      label: 'SharePoint (renamed)',
      kind: 'twoStep',
      settings: { signInUrl: 'https://example.test/login' },
      secrets: { password: undefined },
    });
    assert.equal(second.id, first.id);
    assert.equal(second.label, 'SharePoint (renamed)');
    assert.equal(wallet.load(first.id)?.secrets.password, 'hunter2');
    assert.equal(wallet.list().length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('changing a secret drops the cached session', () => {
  const { wallet, dir } = store();
  try {
    const view = wallet.save({ label: 'Portal', kind: 'twoStep', secrets: { username: 'a', password: 'b' } });
    wallet.setSession(view.id, { token: 'tok-1' }, new Date(Date.now() + 60_000).toISOString());
    assert.equal(wallet.list()[0]?.session, true);
    assert.equal(wallet.session(view.id)?.values.token, 'tok-1');

    wallet.save({ id: view.id, label: 'Portal', kind: 'twoStep', secrets: { password: 'new-password' } });
    assert.equal(wallet.session(view.id), undefined);
    assert.equal(wallet.list()[0]?.session, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an expired session is not returned', () => {
  let clock = 1_000_000;
  const { wallet, dir } = store([], () => clock);
  try {
    const view = wallet.save({ label: 'Portal', kind: 'twoStep', secrets: { username: 'a', password: 'b' } });
    // The store keeps a 30s skew margin, so the token has to outlive that to count as valid.
    wallet.setSession(view.id, { cookie: 'FedAuth=1' }, new Date(clock + 120_000).toISOString());
    assert.equal(wallet.session(view.id)?.values.cookie, 'FedAuth=1');
    clock += 120_000;
    assert.equal(wallet.session(view.id), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('entries survive a restart, sessions included', () => {
  const { wallet, file, dir } = store();
  try {
    const view = wallet.save({
      label: 'Graph',
      kind: 'sharepoint',
      settings: { mode: 'app' },
      secrets: { clientSecret: 'shhh' },
    });
    wallet.setSession(view.id, { token: 'graph-token' }, new Date(Date.now() + 3_600_000).toISOString());

    const reopened = new WalletStore({ file, keyFile: join(dir, 'wallet.key'), warn: () => undefined });
    assert.equal(reopened.list().length, 1);
    assert.equal(reopened.load(view.id)?.secrets.clientSecret, 'shhh');
    assert.equal(reopened.session(view.id)?.values.token, 'graph-token');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an entry needs a label and remove() refuses an unknown id', () => {
  const { wallet, dir } = store();
  try {
    assert.throws(() => wallet.save({ label: '   ', kind: 'basic' }), /needs a label/);
    const view = wallet.save({ label: 'Docs', kind: 'basic', secrets: { password: 'x' } });
    assert.equal(wallet.list().length, 1);
    wallet.remove(view.id);
    assert.equal(wallet.list().length, 0);
    assert.throws(() => wallet.remove(view.id), /no Safe Wallet entry/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a corrupt wallet file starts empty and warns instead of throwing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'beecode-wallet-'));
  try {
    const file = join(dir, 'wallet.json');
    writeFileSync(file, '{ not json', 'utf8');
    const warnings: string[] = [];
    const wallet = new WalletStore({ file, keyFile: join(dir, 'wallet.key'), warn: (m) => warnings.push(m) });
    assert.deepEqual(wallet.list(), []);
    assert.ok(warnings.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
