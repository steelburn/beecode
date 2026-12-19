import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MicrosoftSignIn,
  explainFailure,
  microsoftAdminConsentUrl,
  MS_SIGNIN_CLIENT_ID,
  MS_SIGNIN_SCOPE,
  MS_SIGNIN_TENANT,
  type FetchLike,
} from './microsoftSignIn';

interface Call {
  url: string;
  method?: string;
  body?: string;
}

/** A fetch that replays the scripted bodies in order and records every request. */
function fakeFetch(responses: Array<{ status?: number; body: unknown }>): {
  fetch: FetchLike;
  calls: Call[];
} {
  const calls: Call[] = [];
  let index = 0;
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, method: init?.method, body: init?.body });
    const response = responses[Math.min(index++, responses.length - 1)] ?? { body: '' };
    const status = response.status ?? 200;
    const body = typeof response.body === 'string' ? response.body : JSON.stringify(response.body);
    return { ok: status >= 200 && status < 300, status, text: async () => body };
  };
  return { fetch, calls };
}

const DEVICE_CODE = {
  device_code: 'device-123',
  user_code: 'ABCD-1234',
  verification_uri: 'https://microsoft.com/devicelogin',
  expires_in: 900,
  interval: 5,
  message: 'To sign in, use a web browser…',
};

/** A GUID — the shape of an Entra app registration's Application (client) ID. */
const TEST_APP_ID = '11111111-2222-3333-4444-555555555555';

test('start asks Microsoft for a device code and hands back only the code to type', async () => {
  const { fetch, calls } = fakeFetch([{ body: DEVICE_CODE }]);
  const signIn = new MicrosoftSignIn({ fetch });
  const prompt = await signIn.start();

  assert.match(calls[0]!.url, /^https:\/\/login\.microsoftonline\.com\/organizations\/oauth2\/v2\.0\/devicecode$/);
  assert.equal(calls[0]!.method, 'POST');
  assert.match(calls[0]!.body ?? '', /client_id=/);
  assert.match(calls[0]!.body ?? '', /offline_access/);
  assert.equal(prompt.userCode, 'ABCD-1234');
  assert.equal(prompt.verificationUri, 'https://microsoft.com/devicelogin');
  assert.equal(prompt.expiresIn, 900);
  // The device code itself never leaves the service — the user only ever sees the short code.
  assert.equal(prompt.flowId.length > 0, true);
  assert.doesNotMatch(JSON.stringify(prompt), /device-123/);
});

test('poll waits while Microsoft says authorization_pending, then returns the tokens', async () => {
  const { fetch, calls } = fakeFetch([
    { body: DEVICE_CODE },
    { status: 400, body: { error: 'authorization_pending' } },
    {
      body: {
        access_token: 'graph-token',
        refresh_token: 'refresh-token',
        expires_in: 3600,
      },
    },
  ]);
  const signIn = new MicrosoftSignIn({ fetch });
  const prompt = await signIn.start();

  assert.deepEqual(await signIn.poll(prompt.flowId), { status: 'pending' });
  assert.match(calls[1]!.url, /oauth2\/v2\.0\/token$/);
  assert.match(calls[1]!.body ?? '', /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code/);
  assert.match(calls[1]!.body ?? '', /device_code=device-123/);

  const result = await signIn.poll(prompt.flowId);
  assert.deepEqual(result, {
    status: 'done',
    token: 'graph-token',
    refreshToken: 'refresh-token',
    expiresIn: 3600,
    tenantId: MS_SIGNIN_TENANT,
    clientId: MS_SIGNIN_CLIENT_ID,
    scope: MS_SIGNIN_SCOPE,
  });
  // A finished flow cannot be polled again.
  assert.equal((await signIn.poll(prompt.flowId)).status, 'error');
});

test('poll reports a declined sign-in and an expired code in words a non-technical user understands', async () => {
  const declined = fakeFetch([{ body: DEVICE_CODE }, { status: 400, body: { error: 'access_denied' } }]);
  const signIn = new MicrosoftSignIn({ fetch: declined.fetch });
  const first = await signIn.start();
  const denied = await signIn.poll(first.flowId);
  assert.equal(denied.status, 'error');
  assert.match(denied.status === 'error' ? denied.error : '', /declined/);

  const expired = fakeFetch([{ body: DEVICE_CODE }, { status: 400, body: { error: 'expired_token' } }]);
  const second = new MicrosoftSignIn({ fetch: expired.fetch });
  const prompt = await second.start();
  const timeouts = await second.poll(prompt.flowId);
  assert.match(timeouts.status === 'error' ? timeouts.error : '', /start it again/);
});

test('poll gives up on a code that went stale before it was ever polled', async () => {
  const { fetch } = fakeFetch([{ body: DEVICE_CODE }]);
  let clock = 1_000_000;
  const signIn = new MicrosoftSignIn({ fetch, now: () => clock });
  const prompt = await signIn.start();
  clock += 901_000;
  const result = await signIn.poll(prompt.flowId);
  assert.equal(result.status, 'error');
  assert.match(result.status === 'error' ? result.error : '', /expired/);
});

test('poll refuses a token with no refresh token, since the entry would die within the hour', async () => {
  const { fetch } = fakeFetch([
    { body: DEVICE_CODE },
    { body: { access_token: 'graph-token', expires_in: 3600 } },
  ]);
  const signIn = new MicrosoftSignIn({ fetch });
  const prompt = await signIn.start();
  const result = await signIn.poll(prompt.flowId);
  assert.equal(result.status, 'error');
  assert.match(result.status === 'error' ? result.error : '', /offline_access/);
});

test('start surfaces a refused sign-in instead of hanging on a code the user cannot type', async () => {
  const { fetch } = fakeFetch([
    { status: 400, body: { error: 'invalid_client', error_description: 'AADSTS700016: app not found\nTrace…' } },
  ]);
  const signIn = new MicrosoftSignIn({ fetch });
  await assert.rejects(() => signIn.start(), /Microsoft refused to start the sign-in \(400\): AADSTS700016: app not found/);
});

test('a consent refusal names the administrator step and hands back the approval page', () => {
  const refused = explainFailure(
    JSON.stringify({
      error: 'invalid_grant',
      error_description:
        'AADSTS65001: The user or administrator has not consented to use the application.\r\n' +
        'Trace ID: 11111111-1111-1111-1111-111111111111\r\n' +
        'Correlation ID: 22222222-2222-2222-2222-222222222222\r\n' +
        'Timestamp: 2026-12-15 16:39:29Z',
    }),
    'app-1234'
  );
  assert.match(refused.error, /administrator to approve beeCode/);
  assert.doesNotMatch(refused.error, /Trace ID|Correlation ID/);
  assert.equal(
    refused.adminConsentUrl,
    `https://login.microsoftonline.com/organizations/v2.0/adminconsent?client_id=app-1234&scope=${encodeURIComponent(MS_SIGNIN_SCOPE)}`
  );

  // A single-tenant sign-in keeps its own tenant in the approval link.
  assert.equal(microsoftAdminConsentUrl('app-1234', 'contoso'), `https://login.microsoftonline.com/contoso/v2.0/adminconsent?client_id=app-1234&scope=${encodeURIComponent(MS_SIGNIN_SCOPE)}`); assert.match(decodeURIComponent(microsoftAdminConsentUrl('app-1234')), /[?&]scope=[^&]*Sites\.Read\.All/);
});

test('the first-party preauthorization refusal points at the app registration id field', () => {
  const refused = explainFailure(
    'AADSTS65002: Consent between first party application and first party resource must be configured via preauthorization',
    'app-1234'
  );
  assert.match(refused.error, /app registration id/i);
  assert.match(refused.error, /AADSTS65002/);
  assert.equal(refused.adminConsentUrl, undefined);
});

test('an unknown refusal keeps Microsoft wording, drops the trace ids and states the status', () => {
  const refused = explainFailure(
    JSON.stringify({ error_description: 'AADSTS7000215: Invalid client secret. Trace ID: xyz Correlation ID: abc' }),
    'app-1234',
    'organizations',
    401
  );
  assert.match(refused.error, /AADSTS7000215/);
  assert.doesNotMatch(refused.error, /Trace ID|Correlation ID/);
  assert.equal(explainFailure('', 'app-1234', undefined, 503).error, 'the sign-in failed (503)');
});

test('poll passes the approval link through when the tenant demands an administrator', async () => {
  const { fetch } = fakeFetch([
    { body: DEVICE_CODE },
    {
      status: 400,
      body: { error: 'invalid_grant', error_description: 'AADSTS90094: The grant requires admin permission' },
    },
  ]);
  const signIn = new MicrosoftSignIn({ fetch });
  const prompt = await signIn.start({ clientId: TEST_APP_ID, tenantId: 'contoso' });
  const result = await signIn.poll(prompt.flowId);
  assert.equal(result.status, 'error');
  assert.match(result.status === 'error' ? result.adminConsentUrl ?? '' : '', /contoso\/v2\.0\/adminconsent/);
});

test('start runs as the app registration id the user typed into the form', async () => {
  const { fetch, calls } = fakeFetch([{ body: DEVICE_CODE }]);
  const signIn = new MicrosoftSignIn({ fetch });
  const prompt = await signIn.start({ clientId: TEST_APP_ID, tenantId: 'contoso' });
  assert.equal(prompt.clientId, TEST_APP_ID);
  assert.match(calls[0]?.body ?? '', new RegExp('client_id=' + TEST_APP_ID));
});

test('start refuses an app registration id that is not an id, before calling Microsoft', async () => {
  const { fetch, calls } = fakeFetch([{ body: DEVICE_CODE }]);
  const signIn = new MicrosoftSignIn({ fetch });
  await assert.rejects(() => signIn.start({ clientId: 'my app' }), /app registration id/);
  assert.equal(calls.length, 0);
});

test('an empty app registration id still falls back to the built-in client', async () => {
  const { fetch, calls } = fakeFetch([{ body: DEVICE_CODE }]);
  const signIn = new MicrosoftSignIn({ fetch });
  const prompt = await signIn.start({ clientId: '   ' });
  assert.equal(prompt.clientId, MS_SIGNIN_CLIENT_ID);
  assert.match(calls[0]?.body ?? '', new RegExp('client_id=' + MS_SIGNIN_CLIENT_ID));
});

/** An unsigned JWT: only the claims matter to the reader. */
function jwt(claims: Record<string, unknown>): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(claims)}.`;
}

test('a finished sign-in hands back the account that becomes the document author', async () => {
  const { fetch } = fakeFetch([
    { body: DEVICE_CODE },
    {
      body: {
        access_token: 'graph-token',
        refresh_token: 'refresh-token',
        expires_in: 3600,
        id_token: jwt({ name: 'Rita Jansen', preferred_username: 'rita@example.com' }),
      },
    },
  ]);
  const signIn = new MicrosoftSignIn({ fetch });
  const prompt = await signIn.start();
  const result = await signIn.poll(prompt.flowId);

  assert.equal(result.status, 'done');
  if (result.status !== 'done') return;
  assert.deepEqual(result.account, {
    displayName: 'Rita Jansen',
    username: 'rita@example.com',
  });
});

test('a sign-in without a display name falls back to the address', async () => {
  const { fetch } = fakeFetch([
    { body: DEVICE_CODE },
    {
      body: {
        access_token: 'graph-token',
        refresh_token: 'refresh-token',
        expires_in: 3600,
        id_token: jwt({ upn: 'rita@example.com' }),
      },
    },
  ]);
  const signIn = new MicrosoftSignIn({ fetch });
  const prompt = await signIn.start();
  const result = await signIn.poll(prompt.flowId);

  assert.equal(result.status, 'done');
  if (result.status !== 'done') return;
  assert.equal(result.account?.username, 'rita@example.com');
  assert.equal(result.account?.displayName, undefined);
});

test('the sign-in scope asks for the profile, which is where the display name comes from', () => {
  assert.ok(MS_SIGNIN_SCOPE.includes('openid'));
  assert.ok(MS_SIGNIN_SCOPE.includes('profile'));
  assert.ok(MS_SIGNIN_SCOPE.includes('offline_access'));
});
