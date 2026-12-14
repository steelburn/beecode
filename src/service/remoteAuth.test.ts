import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveRemoteAuth, type AuthFetch } from './remoteAuth';
import { WalletStore } from './wallet';

/** A wallet in a temp directory plus the fetch the resolver is allowed to use. */
function sandbox(): { wallet: WalletStore; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'beecode-auth-'));
  const wallet = new WalletStore({
    file: join(dir, 'wallet.json'),
    keyFile: join(dir, 'wallet.key'),
    warn: () => undefined,
  });
  return { wallet, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

interface Call {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

/** A fetch that answers every request with the scripted responses and records what it saw. */
function fakeFetch(responses: Array<{ status?: number; body: string; headers?: Record<string, string> }>): {
  fetch: AuthFetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  let index = 0;
  const fetch: AuthFetch = async (url, init) => {
    calls.push({ url, method: init?.method, headers: init?.headers, body: init?.body });
    const response = responses[Math.min(index++, responses.length - 1)] ?? { body: '' };
    const headers = response.headers ?? {};
    return {
      status: response.status ?? 200,
      headers: { get: (name: string) => headers[name] ?? headers[name.toLowerCase()] ?? null },
      text: async () => response.body,
    };
  };
  return { fetch, calls };
}

/** A JWT whose `exp` is in the past when `seconds` is negative, in the future when positive. */
function jwt(seconds: number): string {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds })).toString(
    'base64url',
  );
  return `eyJhbGciOiJub25lIn0.${payload}.sig`;
}

test('an ssh entry hands over the key pair, and refuses a value that is not a key', async () => {
  const { wallet, cleanup } = sandbox();
  try {
    const key = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaA==\n-----END OPENSSH PRIVATE KEY-----';
    const saved = wallet.save({
      label: 'Deploy key',
      kind: 'ssh',
      settings: {},
      secrets: { privateKey: key, passphrase: 'correct horse' },
    });
    const auth = await resolveRemoteAuth(wallet.load(saved.id)!, { wallet });
    assert.equal(auth.ssh?.privateKey, key);
    assert.equal(auth.ssh?.passphrase, 'correct horse');
    assert.deepEqual(auth.headers, {}, 'a key produces no header — the git mirror writes it to a file');

    const noPassphrase = wallet.save({
      label: 'Bare key',
      kind: 'ssh',
      settings: {},
      secrets: { privateKey: key, passphrase: '' },
    });
    const bare = await resolveRemoteAuth(wallet.load(noPassphrase.id)!, { wallet });
    assert.equal('passphrase' in (bare.ssh ?? {}), false, 'an empty passphrase is no passphrase');

    const wrong = wallet.save({ label: 'Pasted wrong', kind: 'ssh', settings: {}, secrets: { privateKey: 'hunter2' } });
    await assert.rejects(
      () => resolveRemoteAuth(wallet.load(wrong.id)!, { wallet }),
      /does not hold a PEM or OpenSSH private key/,
    );

    const empty = wallet.save({ label: 'Empty', kind: 'ssh', settings: {}, secrets: { privateKey: '   ' } });
    await assert.rejects(() => resolveRemoteAuth(wallet.load(empty.id)!, { wallet }), /has no private key/);
  } finally {
    cleanup();
  }
});

test('basic auth becomes an Authorization header', async () => {
  const { wallet, cleanup } = sandbox();
  try {
    const view = wallet.save({
      label: 'Docs',
      kind: 'basic',
      secrets: { username: 'alice', password: 'hunter2' },
    });
    const auth = await resolveRemoteAuth(wallet.load(view.id)!, { wallet });
    assert.equal(auth.headers.Authorization, `Basic ${Buffer.from('alice:hunter2').toString('base64')}`);
    assert.deepEqual(auth.query, {});
  } finally {
    cleanup();
  }
});

test('basic auth with no credentials reports the entry, not a blank header', async () => {
  const { wallet, cleanup } = sandbox();
  try {
    const view = wallet.save({ label: 'Empty', kind: 'basic', secrets: {} });
    await assert.rejects(
      () => resolveRemoteAuth(wallet.load(view.id)!, { wallet }),
      /"Empty" has no user name or password/,
    );
  } finally {
    cleanup();
  }
});

test('an API key lands in a header by default, or in the query when asked', async () => {
  const { wallet, cleanup } = sandbox();
  try {
    const plain = wallet.save({ label: 'Keyed', kind: 'apikey', secrets: { key: 'sk-1' } });
    const header = await resolveRemoteAuth(wallet.load(plain.id)!, { wallet });
    assert.equal(header.headers['x-api-key'], 'sk-1');

    const named = wallet.save({
      label: 'Keyed header',
      kind: 'apikey',
      settings: { header: 'Authorization' },
      secrets: { key: 'sk-2' },
    });
    const custom = await resolveRemoteAuth(wallet.load(named.id)!, { wallet });
    assert.equal(custom.headers.Authorization, 'sk-2');

    const inQuery = wallet.save({
      label: 'Keyed query',
      kind: 'apikey',
      settings: { header: 'query:api_key' },
      secrets: { key: 'sk-3' },
    });
    const query = await resolveRemoteAuth(wallet.load(inQuery.id)!, { wallet });
    assert.deepEqual(query.query, { api_key: 'sk-3' });
    assert.equal(query.headers.Authorization, undefined);
  } finally {
    cleanup();
  }
});

test('a JWT that has not expired is used as it is, with no round trip', async () => {
  const { wallet, cleanup } = sandbox();
  try {
    const token = jwt(3_600);
    const view = wallet.save({ label: 'Token', kind: 'jwt', secrets: { token } });
    const { fetch, calls } = fakeFetch([{ body: '{}' }]);
    const auth = await resolveRemoteAuth(wallet.load(view.id)!, { wallet, fetch });
    assert.equal(auth.token, token);
    assert.equal(auth.headers.Authorization, `Bearer ${token}`);
    assert.equal(calls.length, 0);
  } finally {
    cleanup();
  }
});

test('an expired JWT is renewed through the token URL and cached', async () => {
  const { wallet, cleanup } = sandbox();
  try {
    const fresh = jwt(7_200);
    const view = wallet.save({
      label: 'Token',
      kind: 'jwt',
      settings: { tokenUrl: 'https://auth.example.test/token' },
      secrets: { token: jwt(-60), refreshToken: 'refresh-1' },
    });
    const { fetch, calls } = fakeFetch([{ body: JSON.stringify({ access_token: fresh }) }]);
    const auth = await resolveRemoteAuth(wallet.load(view.id)!, { wallet, fetch });
    assert.equal(auth.token, fresh);
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.body ?? '', /grant_type=refresh_token/);
    assert.match(calls[0]!.body ?? '', /refresh_token=refresh-1/);
    // The new token is cached, so the next sync does not sign in again.
    assert.equal(wallet.session(view.id)?.values.token, fresh);

    const again = await resolveRemoteAuth(wallet.load(view.id)!, { wallet, fetch });
    assert.equal(again.token, fresh);
    assert.equal(calls.length, 1);
  } finally {
    cleanup();
  }
});

test('two-step auth signs in once, then reuses the token it was given', async () => {
  const { wallet, cleanup } = sandbox();
  try {
    const view = wallet.save({
      label: 'Portal',
      kind: 'twoStep',
      settings: { loginUrl: 'https://portal.example.test/login', ttlSeconds: '600' },
      secrets: { username: 'alice', password: 'hunter2' },
    });
    const { fetch, calls } = fakeFetch([{ body: JSON.stringify({ token: 'session-token' }) }]);
    const auth = await resolveRemoteAuth(wallet.load(view.id)!, { wallet, fetch });
    assert.equal(auth.headers.Authorization, 'Bearer session-token');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.method, 'POST');
    assert.match(calls[0]!.body ?? '', /username=alice/);
    assert.match(calls[0]!.body ?? '', /password=hunter2/);

    const again = await resolveRemoteAuth(wallet.load(view.id)!, { wallet, fetch });
    assert.equal(again.headers.Authorization, 'Bearer session-token');
    assert.equal(calls.length, 1, 'the cached session must not be re-negotiated');
  } finally {
    cleanup();
  }
});

test('two-step auth keeps a cookie when that is what the sign-in returns', async () => {
  const { wallet, cleanup } = sandbox();
  try {
    const view = wallet.save({
      label: 'Portal',
      kind: 'twoStep',
      settings: { loginUrl: 'https://portal.example.test/login' },
      secrets: { username: 'alice', password: 'hunter2' },
    });
    const { fetch } = fakeFetch([
      {
        status: 303,
        body: '',
        headers: { 'set-cookie': 'SESSION=abc123; Path=/; HttpOnly' },
      },
    ]);
    const auth = await resolveRemoteAuth(wallet.load(view.id)!, { wallet, fetch });
    assert.equal(auth.headers.Cookie, 'SESSION=abc123');
    assert.equal(wallet.session(view.id)?.values.cookie, 'SESSION=abc123');
  } finally {
    cleanup();
  }
});

test('two-step auth without a sign-in URL says so', async () => {
  const { wallet, cleanup } = sandbox();
  try {
    const view = wallet.save({
      label: 'Portal',
      kind: 'twoStep',
      secrets: { username: 'alice', password: 'hunter2' },
    });
    await assert.rejects(
      () => resolveRemoteAuth(wallet.load(view.id)!, { wallet }),
      /needs a sign-in URL/,
    );
  } finally {
    cleanup();
  }
});

test('SharePoint cookie mode sends the FedAuth/rtFa pair', async () => {
  const { wallet, cleanup } = sandbox();
  try {
    const view = wallet.save({
      label: 'Library',
      kind: 'sharepoint',
      settings: { mode: 'cookie' },
      secrets: { fedauth: 'f1', rtfa: 'r1' },
    });
    const auth = await resolveRemoteAuth(wallet.load(view.id)!, { wallet });
    assert.equal(auth.headers.Cookie, 'FedAuth=f1; rtFa=r1');
  } finally {
    cleanup();
  }
});

test('SharePoint cookie mode with nothing stored fails instead of syncing anonymously', async () => {
  const { wallet, cleanup } = sandbox();
  try {
    const view = wallet.save({ label: 'Library', kind: 'sharepoint', settings: { mode: 'cookie' } });
    await assert.rejects(
      () => resolveRemoteAuth(wallet.load(view.id)!, { wallet }),
      /has no SharePoint cookie/,
    );
  } finally {
    cleanup();
  }
});

test('a SharePoint sharing link is read with no credentials at all', async () => {
  const { wallet, cleanup } = sandbox();
  try {
    const view = wallet.save({ label: 'Shared', kind: 'sharepoint', settings: { mode: 'shareLink' } });
    const auth = await resolveRemoteAuth(wallet.load(view.id)!, { wallet });
    assert.deepEqual(auth.headers, {});
    assert.deepEqual(auth.query, {});
    assert.equal(auth.token, undefined);
  } finally {
    cleanup();
  }
});

test('SharePoint app-only auth asks Microsoft identity for a Graph token once', async () => {
  const { wallet, cleanup } = sandbox();
  try {
    const view = wallet.save({
      label: 'Graph',
      kind: 'sharepoint',
      settings: { mode: 'graph', tenantId: 'contoso', clientId: 'app-1', ttlSeconds: '3600' },
      secrets: { clientSecret: 'shhh' },
    });
    const { fetch, calls } = fakeFetch([{ body: JSON.stringify({ access_token: 'graph-token' }) }]);
    const auth = await resolveRemoteAuth(wallet.load(view.id)!, { wallet, fetch });
    assert.equal(auth.token, 'graph-token');
    assert.equal(auth.headers.Authorization, 'Bearer graph-token');
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.url, /^https:\/\/login\.microsoftonline\.com\/contoso\/oauth2\/v2\.0\/token$/);
    assert.match(calls[0]!.body ?? '', /grant_type=client_credentials/);
    assert.match(calls[0]!.body ?? '', /scope=https%3A%2F%2Fgraph\.microsoft\.com%2F\.default/);

    const again = await resolveRemoteAuth(wallet.load(view.id)!, { wallet, fetch });
    assert.equal(again.token, 'graph-token');
    assert.equal(calls.length, 1, 'the Graph token must be cached in the entry');
  } finally {
    cleanup();
  }
});

test('a pasted Graph token is used as it is', async () => {
  const { wallet, cleanup } = sandbox();
  try {
    const token = jwt(3_600);
    const view = wallet.save({
      label: 'Graph',
      kind: 'sharepoint',
      settings: { mode: 'graph' },
      secrets: { token },
    });
    const { fetch, calls } = fakeFetch([{ body: '{}' }]);
    const auth = await resolveRemoteAuth(wallet.load(view.id)!, { wallet, fetch });
    assert.equal(auth.token, token);
    assert.equal(calls.length, 0);
  } finally {
    cleanup();
  }
});
