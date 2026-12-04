/**
 * The LLM access portal (`enter.ne1.dev` and friends) is the one place beeCode reads a key
 * from without the user typing it — so the exchange has to be exactly right:
 *
 *   - the password never appears in a message or a log line,
 *   - it travels as RSA-OAEP/SHA-256 ciphertext whenever the portal publishes a login key,
 *   - the session cookie from `POST /api/session` is replayed on every read, and
 *   - a portal that answers nothing usable produces an actionable error, not a blank model
 *     list and not a preset without an endpoint.
 *
 * These tests pin all four against a fake portal rather than the live one.
 */
import assert from 'node:assert/strict';
import { constants, generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { test } from 'node:test';
import { PortalError, portalExpiry, portalOrigin, portalPreset, readPortalAccess } from './portal';
import type { LlmPortalConfig } from '../../shared/protocol';

const ORIGIN = 'https://portal.test';

/** A recorded call: the fake portal keeps them so a test can assert on the wire format. */
interface Call {
  url: string;
  method: string;
  body?: Record<string, unknown>;
  cookie?: string;
}

function fakePortal(
  routes: Record<string, () => Response | Promise<Response>>,
): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(url).pathname;
    const headers = new Headers(init?.headers);
    const cookie = headers.get('cookie') ?? undefined;
    const method = init?.method ?? 'GET';
    const body =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ url, method, body, cookie });
    const route = routes[path];
    if (!route) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    return route();
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

test('portal: signs in, reuses the session cookie and returns key, endpoint and models', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const { fetchImpl, calls } = fakePortal({
    '/api/login-key': () => json({ publicKeyPem: publicKey }),
    '/api/session': () =>
      json({ ok: true, email: 'you@beesuite.app' }, 200, { 'set-cookie': 'sid=s3cret; Path=/; HttpOnly' }),
    '/api/me': () =>
      json({
        email: 'you@beesuite.app',
        name: 'Your Name',
        endpoint: 'https://api.ne1.dev/v1',
        access: { tierName: 'pro', models: ['gpt-4o', 'claude-4'] },
      }),
    '/api/me/models': () => json({ models: [{ model: 'gpt-4o' }, { model: 'claude-4' }] }),
    '/api/me/key': () =>
      json({ key: 'sk-issued', endpoint: 'https://api.ne1.dev/v1', expiresAt: null }),
  });

  const access = await readPortalAccess({
    origin: ORIGIN,
    email: 'you@beesuite.app',
    password: 'hunter2',
    fetchImpl,
  });

  assert.equal(access.key, 'sk-issued');
  assert.equal(access.endpoint, 'https://api.ne1.dev/v1');
  assert.deepEqual(access.models, ['gpt-4o', 'claude-4']);
  assert.equal(access.name, 'Your Name');
  assert.equal(access.tierName, 'pro');
  assert.equal(access.keyExpiresAt, undefined);

  // The password is encrypted, and the ciphertext really is RSA-OAEP/SHA-256 of it.
  const signIn = calls.find((call) => call.url.endsWith('/api/session'));
  assert.equal(signIn?.method, 'POST');
  assert.equal(signIn?.body?.email, 'you@beesuite.app');
  assert.equal(signIn?.body?.password, undefined, 'the plaintext password must not be sent');
  const cipher = Buffer.from(String(signIn?.body?.passwordCipher ?? ''), 'base64');
  const plain = privateDecrypt(
    { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    cipher,
  );
  assert.equal(plain.toString('utf8'), 'hunter2');

  // Every read carries the cookie the sign-in issued.
  for (const path of ['/api/me', '/api/me/models', '/api/me/key']) {
    const call = calls.find((entry) => entry.url.endsWith(path));
    assert.equal(call?.cookie, 'sid=s3cret', `${path} must replay the session cookie`);
  }
});

test('portal: falls back to the plain password when no login key is published', async () => {
  const { fetchImpl, calls } = fakePortal({
    '/api/session': () => json({ ok: true }, 200, { 'set-cookie': 'sid=abc; Path=/' }),
    '/api/me': () => json({ endpoint: 'https://api.ne1.dev/v1', access: { models: ['gpt-4o'] } }),
    '/api/me/key': () => json({ key: 'sk-1', endpoint: 'https://api.ne1.dev/v1' }),
  });

  const access = await readPortalAccess({
    origin: ORIGIN,
    email: 'you@beesuite.app',
    password: 'hunter2',
    fetchImpl,
  });

  assert.equal(access.key, 'sk-1');
  // `/api/login-key` 404s here, which is the documented "older portal" case.
  const signIn = calls.find((call) => call.url.endsWith('/api/session'));
  assert.equal(signIn?.body?.password, 'hunter2');
  assert.equal(signIn?.body?.passwordCipher, undefined);
});

test('portal: a failing model list falls back to the profile access list', async () => {
  const { fetchImpl } = fakePortal({
    '/api/session': () => json({ ok: true }, 200, { 'set-cookie': 'sid=abc; Path=/' }),
    '/api/me': () =>
      json({ endpoint: 'https://api.ne1.dev/v1', access: { models: ['gpt-4o', 'gpt-4o-mini'] } }),
    '/api/me/models': () => json({ error: 'boom' }, 500),
    '/api/me/key': () => json({ key: 'sk-1', endpoint: 'https://api.ne1.dev/v1' }),
  });

  const access = await readPortalAccess({
    origin: ORIGIN,
    email: 'you@beesuite.app',
    password: 'hunter2',
    fetchImpl,
  });
  assert.deepEqual(access.models, ['gpt-4o', 'gpt-4o-mini']);
});

test('portal: a rejected sign-in says so instead of leaking the password', async () => {
  const { fetchImpl } = fakePortal({
    '/api/session': () => json({ error: 'Invalid credentials' }, 401),
  });

  await assert.rejects(
    readPortalAccess({ origin: ORIGIN, email: 'you@beesuite.app', password: 'hunter2', fetchImpl }),
    (error: unknown) => {
      assert.ok(error instanceof PortalError);
      assert.equal(error.status, 401);
      assert.match(error.message, /rejected the sign-in/);
      assert.doesNotMatch(error.message, /hunter2/);
      return true;
    },
  );
});

test('portal: no provisioned key produces an actionable message', async () => {
  const { fetchImpl } = fakePortal({
    '/api/session': () => json({ ok: true }, 200, { 'set-cookie': 'sid=abc; Path=/' }),
    '/api/me': () => json({ endpoint: 'https://api.ne1.dev/v1', access: { models: ['gpt-4o'] } }),
    '/api/me/key': () => json({ error: 'No key found — sign in again' }, 404),
  });

  await assert.rejects(
    readPortalAccess({ origin: ORIGIN, email: 'you@beesuite.app', password: 'hunter2', fetchImpl }),
    (error: unknown) => {
      assert.ok(error instanceof PortalError);
      assert.match(error.message, /provision access/);
      return true;
    },
  );
});

test('portal: empty credentials are refused before any request is made', async () => {
  const { fetchImpl, calls } = fakePortal({});
  await assert.rejects(
    readPortalAccess({ origin: ORIGIN, email: '  ', password: 'hunter2', fetchImpl }),
    /e-mail/,
  );
  await assert.rejects(
    readPortalAccess({ origin: ORIGIN, email: 'you@beesuite.app', password: '', fetchImpl }),
    /password/,
  );
  assert.equal(calls.length, 0);
});

test('portal origin: junk falls back to the known default, paths survive', () => {
  assert.equal(portalOrigin('https://enter.ne1.dev/'), 'https://enter.ne1.dev');
  assert.equal(portalOrigin('enter.ne1.dev'), 'https://enter.ne1.dev');
  assert.equal(portalOrigin('https://host.test:8443/portal/'), 'https://host.test:8443/portal');
  assert.equal(portalOrigin('ftp://host.test'), 'https://enter.ne1.dev');
  assert.equal(portalOrigin(''), 'https://enter.ne1.dev');
  assert.equal(portalOrigin(undefined), 'https://enter.ne1.dev');
});

test('portal preset: the configured model wins when the portal still offers it', () => {
  const config: LlmPortalConfig = {
    enabled: true,
    origin: 'https://enter.ne1.dev',
    email: 'you@beesuite.app',
    presetId: 'portal',
    model: 'claude-4',
  };
  const access = {
    email: 'you@beesuite.app',
    endpoint: 'https://api.ne1.dev/v1/',
    key: 'sk-1',
    models: ['gpt-4o', 'claude-4'],
  };

  const preset = portalPreset(config, access);
  assert.deepEqual(
    { ...preset },
    {
      id: 'portal',
      label: 'LLM portal (enter.ne1.dev)',
      provider: 'openai-compatible',
      model: 'claude-4',
      baseUrl: 'https://api.ne1.dev/v1',
      // The key is not part of the preset: it lives in secrets.json, keyed by preset id.
    },
  );
  assert.equal(portalPreset({ ...config, model: 'retired-model' }, access).model, 'gpt-4o');
});

test('portal preset: an account with no models is an error, not an empty preset', () => {
  assert.throws(
    () =>
      portalPreset(
        { enabled: true, origin: ORIGIN, email: 'a@b.c', presetId: 'portal' },
        { email: 'a@b.c', endpoint: 'https://api.test/v1', key: 'sk-1', models: [] },
      ),
    /any model/,
  );
});

test('portal expiry: seconds, milliseconds and ISO strings all become epoch ms', () => {
  const iso = '2026-08-01T00:00:00.000Z';
  assert.equal(portalExpiry(Math.round(Date.parse(iso) / 1000)), Date.parse(iso));
  assert.equal(portalExpiry(Date.parse(iso)), Date.parse(iso));
  assert.equal(portalExpiry(iso), Date.parse(iso));
  assert.equal(portalExpiry(null), undefined);
  assert.equal(portalExpiry(''), undefined);
  assert.equal(portalExpiry('not a date'), undefined);
});
