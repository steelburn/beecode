import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LOGIN_PROVIDER_IDS } from '../shared/protocol';
import { LOGIN_PROVIDERS, ProviderLogin, readCode } from './providerLogin';
import type { LoginFetch } from './providerLogin';

interface Call {
  url: string;
  method: string;
  body: string;
}

type Reply = { status?: number; body?: unknown; throws?: string };

/** Replays the scripted replies in order and records every request it was handed. */
function fakeFetch(replies: Reply[]) {
  const calls: Call[] = [];
  const fetch: LoginFetch = async (url, init) => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body ?? '' });
    const reply = replies.shift();
    if (!reply) throw new Error(`unexpected request: ${init?.method ?? 'GET'} ${url}`);
    if (reply.throws) throw new Error(reply.throws);
    const status = reply.status ?? 200;
    return {
      ok: status < 400,
      status,
      text: async () => (typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body)),
    };
  };
  return { fetch, calls };
}

/**
 * A login over a scratch file. Nothing here may read or write the real `llm-logins.json`:
 * a test that signed in for real would leave a credential on the machine running it.
 */
/** A port nothing else is on — the listener binds it instead of the real callback port. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/**
 * A login over a scratch file. Nothing here may read or write the real `llm-logins.json`:
 * a test that signed in for real would leave a credential on the machine running it. Port 0
 * keeps the callback listener off the machine's real port — `freePort()` opts back in.
 */
function scratchLogin(
  t: { after(fn: () => void): void },
  replies: Reply[],
  now?: () => number,
  listenPort = 0,
) {
  const dir = mkdtempSync(join(tmpdir(), 'beecode-login-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'llm-logins.json');
  const { fetch, calls } = fakeFetch(replies);
  const login = new ProviderLogin({ fetch, file, now, listenPort });
  return { login, calls, file };
}

/** What Claude's token endpoint answers to a finished PKCE sign-in. */
const claudeTokens: Reply = {
  body: {
    access_token: 'sk-ant-oat01-first',
    refresh_token: 'sk-ant-ort01-first',
    expires_in: 3600,
  },
};

test('every shipped sign-in is listed, signed out, with the preset defaults it implies', (t) => {
  const { login } = scratchLogin(t, []);
  const listed = login.list();

  assert.deepEqual(
    listed.map((entry) => entry.id),
    [...LOGIN_PROVIDER_IDS]
  );
  for (const entry of listed) {
    const spec = LOGIN_PROVIDERS[entry.id];
    assert.equal(entry.signedIn, false, `${entry.id} starts signed out`);
    assert.equal(entry.account, undefined);
    assert.equal(entry.expiresAt, undefined);
    assert.equal(entry.label, spec.label);
    assert.equal(entry.provider, spec.provider);
    assert.match(entry.hint, /\S/, `${entry.id} needs a line on what signing in gets you`);
    assert.equal(entry.defaults.model, spec.defaults.model);
  }
});

test('the device sign-in hands over a code and stores the Copilot token, not the GitHub one', async (t) => {
  const { login, calls, file } = scratchLogin(t, [
    {
      body: {
        device_code: 'dev-1',
        user_code: 'ABCD-1234',
        verification_uri: 'https://github.com/login/device',
        interval: 5,
        expires_in: 900,
      },
    },
    { body: { error: 'authorization_pending' } },
    { body: { error: 'slow_down' } },
    { body: { access_token: 'gho_github_token', token_type: 'bearer' } },
    { body: { login: 'octocat' } },
    { body: { token: 'copilot-session-1', expires_in: 1500 } },
  ]);

  const prompt = await login.start('github-copilot');
  assert.equal(prompt.provider, 'github-copilot');
  assert.equal(prompt.url, 'https://github.com/login/device');
  assert.equal(prompt.userCode, 'ABCD-1234');
  assert.equal(prompt.needsCode, undefined, 'a device sign-in does not end with a pasted code');

  // A pending poll is not a failure: the browser step may still be open.
  assert.deepEqual(await login.poll(prompt.flowId), { status: 'pending' });
  assert.deepEqual(await login.poll(prompt.flowId), { status: 'pending' });

  assert.deepEqual(await login.poll(prompt.flowId), {
    status: 'done',
    provider: 'github-copilot',
    account: 'octocat',
  });
  assert.equal(await login.ensureFresh('github-copilot'), 'copilot-session-1');

  const [deviceCall, firstPoll, , tokenCall, userCall, copilotCall] = calls;
  assert.equal(deviceCall?.url, 'https://github.com/login/device/code');
  assert.equal(firstPoll?.url, 'https://github.com/login/oauth/access_token');
  assert.equal(
    new URLSearchParams(firstPoll?.body).get('grant_type'),
    'urn:ietf:params:oauth:grant-type:device_code'
  );
  assert.equal(new URLSearchParams(tokenCall?.body).get('device_code'), 'dev-1');
  assert.equal(userCall?.url, 'https://api.github.com/user');
  assert.equal(copilotCall?.url, 'https://api.github.com/copilot_internal/v2/token');
  assert.equal(copilotCall?.method, 'GET');

  const listed = login.list().find((entry) => entry.id === 'github-copilot');
  assert.equal(listed?.signedIn, true);
  assert.equal(listed?.account, 'octocat');

  const stored = JSON.parse(readFileSync(file, 'utf8')).providers['github-copilot'];
  assert.equal(stored.accessToken, 'copilot-session-1');
  assert.equal(
    stored.refreshToken,
    'gho_github_token',
    'the GitHub token is what mints the next Copilot token'
  );
});

test('a device poll that cannot reach GitHub keeps the sign-in alive', async (t) => {
  const { login } = scratchLogin(t, [
    { body: { device_code: 'dev-1', user_code: 'ABCD-1234', expires_in: 900 } },
    { throws: 'socket hang up' },
  ]);

  const prompt = await login.start('github-copilot');
  assert.deepEqual(await login.poll(prompt.flowId), { status: 'pending' });
  assert.equal(login.list().find((entry) => entry.id === 'github-copilot')?.signedIn, false);
});

test('a sign-in declined in the browser fails with a sentence, not a stack trace', async (t) => {
  const { login } = scratchLogin(t, [
    { body: { device_code: 'dev-1', user_code: 'ABCD-1234', expires_in: 900 } },
    { body: { error: 'access_denied' } },
  ]);

  const prompt = await login.start('github-copilot');
  assert.deepEqual(await login.poll(prompt.flowId), {
    status: 'failed',
    error: 'the sign-in was declined in the browser',
  });
  // The flow is gone, so a stale renderer timer that keeps polling learns nothing new.
  assert.equal((await login.poll(prompt.flowId)).status, 'failed');
});

test('the Claude sign-in sends a PKCE challenge and exchanges the code the user pastes', async (t) => {
  const { login, calls, file } = scratchLogin(t, [claudeTokens]);

  const prompt = await login.start('anthropic');
  assert.equal(prompt.needsCode, true, 'a PKCE sign-in ends with a code to paste back');
  assert.equal(prompt.userCode, undefined);

  const authorize = new URL(prompt.url);
  assert.equal(authorize.origin + authorize.pathname, 'https://claude.ai/oauth/authorize');
  assert.equal(authorize.searchParams.get('response_type'), 'code');
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(authorize.searchParams.get('code_challenge'));
  assert.ok(authorize.searchParams.get('state'));
  assert.ok(authorize.searchParams.get('client_id'));

  // There is nothing to poll in a PKCE flow — the code arrives from the user.
  assert.deepEqual(await login.poll(prompt.flowId), { status: 'pending' });

  const done = await login.complete(
    prompt.flowId,
    '  https://console.anthropic.com/oauth/code/callback?code=abc123&state=xyz  '
  );
  assert.equal(done.status, 'done');
  assert.equal(done.provider, 'anthropic');

  const exchange = JSON.parse(calls[0]?.body ?? '{}');
  assert.equal(exchange.code, 'abc123', 'the whole callback URL is accepted; only the code is sent');
  assert.equal(exchange.grant_type, 'authorization_code');
  assert.equal(exchange.state, authorize.searchParams.get('state'));
  // The verifier that was actually sent must hash to the challenge the browser saw.
  assert.equal(
    createHash('sha256').update(exchange.code_verifier).digest('base64url'),
    authorize.searchParams.get('code_challenge')
  );

  assert.equal(await login.ensureFresh('anthropic'), 'sk-ant-oat01-first');
  const stored = JSON.parse(readFileSync(file, 'utf8')).providers.anthropic;
  assert.equal(stored.refreshToken, 'sk-ant-ort01-first');
  assert.ok(stored.expiresAt > 0, 'a token with a lifetime is recorded with it');
});

test('OpenRouter returns a plain key: it never expires and never refreshes', async (t) => {
  const { login, calls } = scratchLogin(t, [{ body: { key: 'sk-or-v1-key' } }]);

  const prompt = await login.start('openrouter');
  assert.equal(prompt.needsCode, true);
  const done = await login.complete(prompt.flowId, 'or-code-9');
  assert.equal(done.status, 'done');

  const exchange = JSON.parse(calls[0]?.body ?? '{}');
  assert.equal(exchange.code, 'or-code-9');
  assert.ok(exchange.code_verifier);

  // OpenRouter validates the method on the exchange as well as on /auth: without it the key
  // endpoint refuses even a fresh code with "Invalid code_challenge_method". The verifier it
  // is validated against must be the one the /auth URL's challenge was derived from.
  assert.equal(exchange.code_challenge_method, 'S256');
  const authorize = new URL(prompt.url);
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(
    createHash('sha256').update(exchange.code_verifier).digest('base64url'),
    authorize.searchParams.get('code_challenge')
  );

  // No expiry, so the key is handed back as-is and no refresh request is ever made.
  assert.equal(calls.length, 1);
  assert.equal(await login.ensureFresh('openrouter'), 'sk-or-v1-key');
  assert.equal(login.list().find((entry) => entry.id === 'openrouter')?.expiresAt, undefined);
});

test('a token due to expire is renewed before a request uses it', async (t) => {
  let clock = 1_700_000_000_000;
  const { login, calls, file } = scratchLogin(
    t,
    [
      claudeTokens,
      {
        body: {
          access_token: 'sk-ant-oat01-second',
          refresh_token: 'sk-ant-ort01-second',
          expires_in: 3600,
        },
      },
    ],
    () => clock
  );

  const prompt = await login.start('anthropic');
  await login.complete(prompt.flowId, 'abc123');
  assert.equal(await login.ensureFresh('anthropic'), 'sk-ant-oat01-first');
  assert.equal(calls.length, 1, 'a token still good is used without a round trip');

  clock += 3600 * 1000;
  assert.equal(await login.ensureFresh('anthropic'), 'sk-ant-oat01-second');

  const refresh = JSON.parse(calls[1]?.body ?? '{}');
  assert.equal(refresh.grant_type, 'refresh_token');
  assert.equal(refresh.refresh_token, 'sk-ant-ort01-first');
  // A rotated refresh token has to be kept, or the next renewal would be refused.
  assert.equal(
    JSON.parse(readFileSync(file, 'utf8')).providers.anthropic.refreshToken,
    'sk-ant-ort01-second'
  );
});

test('Copilot renewal mints a new session token from the stored GitHub token', async (t) => {
  let clock = 1_700_000_000_000;
  const { login, calls, file } = scratchLogin(
    t,
    [
      { body: { device_code: 'dev-1', user_code: 'ABCD-1234', expires_in: 900 } },
      { body: { access_token: 'gho_github_token' } },
      { body: { login: 'octocat' } },
      // Copilot dates its session token in UNIX seconds, unlike the OAuth replies above it.
      { body: { token: 'copilot-session-1', expires_at: 1_700_001_500 } },
      // Renewal re-runs the mint, so the account lookup comes round again with it.
      { body: { login: 'octocat' } },
      { body: { token: 'copilot-session-2', expires_at: 1_700_003_000 } },
    ],
    () => clock
  );

  const prompt = await login.start('github-copilot');
  await login.poll(prompt.flowId);
  assert.equal(await login.ensureFresh('github-copilot'), 'copilot-session-1');

  clock += 1500 * 1000;
  assert.equal(await login.ensureFresh('github-copilot'), 'copilot-session-2');

  const last = calls[calls.length - 1];
  assert.equal(last?.url, 'https://api.github.com/copilot_internal/v2/token');
  assert.equal(last?.method, 'GET', 'a renewed Copilot token is minted, not refreshed over OAuth');
  assert.equal(calls.length, 6, 'no OAuth refresh request is ever sent for Copilot');
  // The GitHub token is reused, not re-earned: the user is not asked to sign in again.
  assert.equal(
    JSON.parse(readFileSync(file, 'utf8')).providers['github-copilot'].refreshToken,
    'gho_github_token'
  );
});

test('a stored credential survives a restart', async (t) => {
  const { login, file } = scratchLogin(t, [claudeTokens]);
  const prompt = await login.start('anthropic');
  await login.complete(prompt.flowId, 'abc123');

  // A second login over the same file is what the next app start looks like.
  const over = new ProviderLogin({ fetch: fakeFetch([]).fetch, file });
  const listed = over.list().find((entry) => entry.id === 'anthropic');
  assert.equal(listed?.signedIn, true);
  assert.ok(listed && listed.expiresAt && listed.expiresAt > 0);
  assert.equal(await over.ensureFresh('anthropic'), 'sk-ant-oat01-first');
});

test('a credential file that is junk or holds unknown sign-ins leaves everything signed out', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beecode-login-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'llm-logins.json');
  writeFileSync(file, '{ this is not json', 'utf8');

  const login = new ProviderLogin({ fetch: fakeFetch([]).fetch, file });
  assert.equal(login.list().some((entry) => entry.signedIn), false);

  // Entries this build does not know, or that carry no token, are dropped rather than trusted.
  writeFileSync(
    file,
    JSON.stringify({
      providers: {
        'some-future-provider': { accessToken: 'x', refreshToken: 'y', expiresAt: 0 },
        anthropic: { accessToken: '', refreshToken: 'y', expiresAt: 0 },
      },
    }),
    'utf8'
  );
  const stale = new ProviderLogin({ fetch: fakeFetch([]).fetch, file });
  assert.equal(stale.list().some((entry) => entry.signedIn), false);
});

test('the credential file is private to the user', async (t) => {
  const { login, file } = scratchLogin(t, [claudeTokens]);
  const prompt = await login.start('anthropic');
  await login.complete(prompt.flowId, 'abc123');

  if (process.platform === 'win32') return; // Windows relies on the per-user profile ACL
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('signing out forgets the credential in memory and on disk', async (t) => {
  const { login, file } = scratchLogin(t, [claudeTokens]);
  const prompt = await login.start('anthropic');
  await login.complete(prompt.flowId, 'abc123');
  assert.equal(login.token('anthropic'), 'sk-ant-oat01-first');

  login.signOut('anthropic');
  assert.equal(login.token('anthropic'), undefined);
  assert.equal(login.list().find((entry) => entry.id === 'anthropic')?.signedIn, false);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).providers.anthropic, undefined);
  await assert.rejects(() => login.ensureFresh('anthropic'), /not signed in to Claude/);
});

test('a sign-in that is never finished times out instead of lingering', async (t) => {
  let clock = 1_700_000_000_000;
  const { login } = scratchLogin(
    t,
    [{ body: { device_code: 'dev-1', user_code: 'ABCD-1234', expires_in: 900 } }],
    () => clock
  );

  const prompt = await login.start('github-copilot');
  clock += 16 * 60_000;
  assert.deepEqual(await login.poll(prompt.flowId), {
    status: 'failed',
    error: 'the sign-in timed out — start again',
  });
});

test('a flow that was cancelled or never existed reports itself as gone', async (t) => {
  const { login } = scratchLogin(t, [{ body: { device_code: 'dev-1', user_code: 'ABCD-1234' } }]);
  const prompt = await login.start('github-copilot');

  assert.equal(login.cancel(prompt.flowId), true);
  assert.equal(login.cancel(prompt.flowId), false, 'cancelling twice is harmless');
  assert.deepEqual(await login.poll(prompt.flowId), {
    status: 'failed',
    error: 'this sign-in is no longer active — start again',
  });
  assert.equal((await login.poll('no-such-flow')).status, 'failed');
  assert.equal((await login.complete('no-such-flow', 'abc')).status, 'failed');
});

test('a provider that refuses the code is reported as a sentence, not a trace id', async (t) => {
  const { login } = scratchLogin(t, [
    { status: 400, body: { error: { message: 'invalid code_verifier (request_id: abc)' } } },
  ]);

  const prompt = await login.start('anthropic');
  const done = await login.complete(prompt.flowId, 'abc123');

  assert.equal(done.status, 'failed');
  assert.match(done.error ?? '', /^Claude /, 'the sentence names the provider and what to do');
  assert.match(done.error ?? '', /invalid code_verifier/);
  assert.doesNotMatch(done.error ?? '', /request_id/i);
});

test('a pasted callback URL, a code#state pair and a bare code all yield the code', () => {
  assert.equal(readCode('https://claude.ai/oauth/code/callback?code=abc123&state=zzz'), 'abc123');
  assert.equal(readCode('  https://claude.ai/oauth/code/callback?state=zzz&code=abc123  '), 'abc123');
  assert.equal(readCode('abc123#zzz'), 'abc123');
  assert.equal(readCode('https://openrouter.ai/auth?code=or-code-9'), 'or-code-9');
  assert.equal(readCode('  abc123  '), 'abc123');
});

test('a paste with no code in it is refused, and the flow stays open', async (t) => {
  const { login, calls } = scratchLogin(t, [claudeTokens]);
  const prompt = await login.start('anthropic');
  const done = await login.complete(
    prompt.flowId,
    'https://claude.ai/oauth/code/callback?state=only'
  );

  assert.equal(done.status, 'failed');
  assert.match(done.error ?? '', /no code/i);
  assert.equal(calls.length, 0, 'nothing is sent to the provider for a paste with no code in it');
  // The user can paste the right thing without starting the whole sign-in over.
  assert.equal((await login.poll(prompt.flowId)).status, 'pending');
});

test('the browser callback finishes the sign-in on its own — nothing to copy out of the URL', async (t) => {
  const port = await freePort();
  const { login, calls } = scratchLogin(t, [{ body: { key: 'sk-or-v1-key' } }], undefined, port);

  const prompt = await login.start('openrouter');
  assert.equal(prompt.auto, true, 'the listener holds the redirect URI port, so no paste is needed');
  assert.equal(
    new URL(prompt.url).searchParams.get('callback_url'),
    'http://localhost',
    'the browser is sent to the very address the listener holds',
  );

  // What the browser gets for finishing on openrouter.ai.
  const answer = await fetch(`http://127.0.0.1:${port}/?code=or-code-9`);
  assert.equal(answer.status, 200);
  assert.match(await answer.text(), /Signed in to beeCode/, 'the tab says it worked');

  let result = await login.poll(prompt.flowId);
  for (let tries = 0; result.status === 'pending' && tries < 100; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    result = await login.poll(prompt.flowId);
  }
  assert.equal(result.status, 'done');
  assert.equal(result.provider, 'openrouter');
  assert.equal(await login.ensureFresh('openrouter'), 'sk-or-v1-key');
  assert.equal(calls.length, 1, 'the service did the exchange itself, once');
});

test('the outcome outlives the flow, so the poll already in flight still sees it', async (t) => {
  const port = await freePort();
  const { login } = scratchLogin(t, [{ body: { key: 'sk-or-v1-key' } }], undefined, port);
  const prompt = await login.start('openrouter');

  await fetch(`http://127.0.0.1:${port}/?code=or-code-9`);
  for (let tries = 0; tries < 100; tries += 1) {
    if ((await login.poll(prompt.flowId)).status === 'done') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const again = await login.poll(prompt.flowId);
  assert.equal(again.status, 'done', 'a second poll is told the same thing, not "no longer active"');
});

test('a callback no flow is waiting for is refused and leaves the sign-in pending', async (t) => {
  const port = await freePort();
  const { login, calls } = scratchLogin(t, [claudeTokens], undefined, port);
  const prompt = await login.start('anthropic');

  const answer = await fetch(`http://127.0.0.1:${port}/callback?code=abc123&state=not-this-flow`);
  assert.equal(answer.status, 400);
  assert.match(await answer.text(), /expired/);
  assert.equal((await login.poll(prompt.flowId)).status, 'pending');
  assert.equal(calls.length, 0, 'a stranger\'s code never reaches the token endpoint');
  login.cancel(prompt.flowId);
});

test('the browser saying no ends the sign-in with a sentence instead of waiting forever', async (t) => {
  const port = await freePort();
  const { login } = scratchLogin(t, [], undefined, port);
  const prompt = await login.start('openrouter');

  const answer = await fetch(`http://127.0.0.1:${port}/?error=access_denied`);
  assert.equal(answer.status, 200, 'the tab still gets a page it can read');

  const result = await login.poll(prompt.flowId);
  assert.equal(result.status, 'failed');
  assert.match(result.error ?? '', /cancelled in the browser/);
});

test('with no port to listen on the sign-in still ends in a pasted code', async (t) => {
  const { login } = scratchLogin(t, [{ body: { key: 'sk-or-v1-key' } }]);
  const prompt = await login.start('openrouter');

  assert.equal(prompt.auto, false, 'nothing is listening, so the page must not promise a callback');
  assert.equal(prompt.needsCode, true, 'the paste box stays as the way to finish');
  assert.equal((await login.complete(prompt.flowId, 'or-code-9')).status, 'done');
});
