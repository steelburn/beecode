import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { LOGIN_PROVIDER_IDS } from '../shared/protocol';
import type {
  LoginPollResult,
  LoginPrompt,
  LoginProviderId,
  LoginProviderInfo,
  ProviderId,
} from '../shared/protocol';
import { paths } from '../shared/tools';
import { LoginCallbackListener, callbackPort, type LoginCallbackHit } from './loginCallback';

/**
 * Provider sign-in: use a subscription instead of an API key.
 *
 * Two OAuth shapes cover the providers people actually hold accounts with:
 *
 *  - **device code** (RFC 8628) — the service shows a short code, the user types it on the
 *    provider's own page and the service polls until the account is confirmed. No local port
 *    has to be reachable and nothing has to be pasted back.
 *  - **PKCE** — the browser finishes on a loopback callback nothing is listening on, so the
 *    code sits in the address bar (or on the page) and the user pastes it back. No client
 *    secret is involved either way.
 *
 * What comes out is a bearer credential the service keeps: `llm-logins.json` is 0600,
 * `login.list` reports only who signed in, and `resolveApiKey` hands the token straight to the
 * chat client, so a token never enters `config.json` and never reaches the renderer.
 *
 * Sign-in tokens for a *subscription* are not API keys. Anthropic's endpoint only honours them
 * alongside the `oauth-2025-04-20` beta header and the Claude Code system prompt, and GitHub
 * only honours a short-lived Copilot token minted from the GitHub token — both are handled
 * where the request is built (`llm/client.ts`) and when the token is stored (`activate` here).
 * Each provider's terms are its own business: signing in here uses the account the way that
 * provider's own client would.
 */

/** How long an unfinished sign-in is kept before the user has to start over. */
const FLOW_TTL_MS = 15 * 60_000;
/** Renew a token this long before it stops working, so no request races the expiry. */
const REFRESH_SKEW_MS = 60_000;

export type LoginFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** One stored credential. Never serialised anywhere the renderer can see. */
export interface LoginTokens {
  accessToken: string;
  /** What renews the access token without the browser; absent when nothing can. */
  refreshToken?: string;
  /** Epoch ms, or 0 when the credential does not expire (an API key the flow handed out). */
  expiresAt: number;
  /** Who signed in, when the provider tells us. */
  account?: string;
}

interface LoginSpec {
  id: LoginProviderId;
  label: string;
  hint: string;
  /** The provider a preset needs in order to use this credential. */
  provider: ProviderId;
  /** What a new preset using this sign-in starts from. */
  defaults: { baseUrl?: string; model: string };
  kind: 'device' | 'pkce';
  /** Where the user signs in. */
  authorizeUrl: string;
  /** Where an authorization code, or a refresh token, becomes a credential. */
  tokenUrl: string;
  clientId?: () => string;
  scope?: string;
  redirectUri?: string;
  /** Device flow: where a code is requested. */
  deviceCodeUrl?: string;
  /** PKCE flow: the query the authorize page wants. Providers disagree on every name here. */
  authorizeParams?: (input: {
    redirectUri: string;
    challenge: string;
    state: string;
    clientId?: string;
    scope?: string;
  }) => Record<string, string>;
}

/**
 * The client ids are public ones — an OAuth client id is not a secret, and a desktop app
 * cannot hide one. Anthropic's and GitHub's are the ids their own command line clients use;
 * override them with `BEECODE_ANTHROPIC_CLIENT_ID` / `BEECODE_GITHUB_CLIENT_ID` if a provider
 * ever rotates or revokes them.
 */
const ANTHROPIC_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const GITHUB_COPILOT_CLIENT_ID = 'Iv1.b507a08c87ecfe98';

export const LOGIN_PROVIDERS: Record<LoginProviderId, LoginSpec> = {
  anthropic: {
    id: 'anthropic',
    label: 'Claude (Pro or Max)',
    hint: 'Sign in to claude.ai and use your subscription instead of an API key.',
    provider: 'anthropic',
    defaults: { model: 'claude-sonnet-4-5' },
    kind: 'pkce',
    authorizeUrl: 'https://claude.ai/oauth/authorize',
    tokenUrl: 'https://console.anthropic.com/v1/oauth/token',
    clientId: () => process.env.BEECODE_ANTHROPIC_CLIENT_ID?.trim() || ANTHROPIC_CLIENT_ID,
    scope: 'org:create_api_key user:profile user:inference',
    redirectUri: 'http://localhost:54545/callback',
    authorizeParams: ({ redirectUri, challenge, state, clientId, scope }) => ({
      code: 'true',
      client_id: clientId ?? ANTHROPIC_CLIENT_ID,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: scope ?? '',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
    }),
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    hint: 'Sign in to OpenRouter and let it mint a key for beeCode — nothing to copy out of a dashboard.',
    provider: 'openai-compatible',
    defaults: { baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-4.5' },
    kind: 'pkce',
    authorizeUrl: 'https://openrouter.ai/auth',
    tokenUrl: 'https://openrouter.ai/api/v1/auth/keys',
    redirectUri: 'http://localhost',
    // OpenRouter needs no client id at all: the PKCE challenge *is* the request.
    authorizeParams: ({ redirectUri, challenge }) => ({
      callback_url: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }),
  },
  'github-copilot': {
    id: 'github-copilot',
    label: 'GitHub Copilot',
    hint: 'Sign in with GitHub and use your Copilot subscription instead of an API key.',
    provider: 'openai-compatible',
    defaults: { baseUrl: 'https://api.githubcopilot.com', model: 'gpt-4o' },
    kind: 'device',
    authorizeUrl: 'https://github.com/login/device',
    deviceCodeUrl: 'https://github.com/login/device/code',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    clientId: () => process.env.BEECODE_GITHUB_CLIENT_ID?.trim() || GITHUB_COPILOT_CLIENT_ID,
    scope: 'read:user',
  },
};

/** A sign-in name off the wire, rejected loudly rather than silently doing nothing. */
export function asLoginProvider(value: string): LoginProviderId {
  if ((LOGIN_PROVIDER_IDS as readonly string[]).includes(value)) return value as LoginProviderId;
  throw new Error(`unknown sign-in "${value}" — one of ${LOGIN_PROVIDER_IDS.join(', ')}`);
}

/** GitHub wants to know which editor is asking before it hands out a Copilot token. */
const EDITOR_VERSION = 'beeCode/1.0';

interface PkceFlow {
  kind: 'pkce';
  provider: LoginProviderId;
  verifier: string;
  state: string;
  redirectUri: string;
  expiresAt: number;
}

interface DeviceFlow {
  kind: 'device';
  provider: LoginProviderId;
  deviceCode: string;
  expiresAt: number;
  /** The interval GitHub asked us to mind, in ms. */
  intervalMs: number;
  /** Nothing to poll yet — keeps the renderer's timer honest when the browser step is slow. */
  lastPoll?: number;
}

type Flow = PkceFlow | DeviceFlow;

/**
 * `llm-logins.json` — one credential per sign-in, 0600, and cleaned of anything a build does
 * not recognise so a stale file can never resurrect a removed provider.
 */
export class LoginStore {
  private data: Record<string, LoginTokens> = {};

  constructor(private readonly file: string = paths().logins) {
    this.read();
  }

  get(provider: LoginProviderId): LoginTokens | undefined {
    return this.data[provider];
  }

  set(provider: LoginProviderId, tokens: LoginTokens): void {
    this.data[provider] = tokens;
    this.write();
  }

  delete(provider: LoginProviderId): void {
    if (!(provider in this.data)) return;
    delete this.data[provider];
    this.write();
  }

  all(): Record<string, LoginTokens> {
    return { ...this.data };
  }

  private read(): void {
    if (!existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as {
        providers?: Record<string, LoginTokens>;
      };
      for (const [id, tokens] of Object.entries(parsed.providers ?? {})) {
        if (!(id in LOGIN_PROVIDERS)) continue;
        if (!tokens || typeof tokens.accessToken !== 'string' || !tokens.accessToken) continue;
        this.data[id] = {
          accessToken: tokens.accessToken,
          refreshToken: typeof tokens.refreshToken === 'string' ? tokens.refreshToken : undefined,
          expiresAt: typeof tokens.expiresAt === 'number' ? tokens.expiresAt : 0,
          account: typeof tokens.account === 'string' ? tokens.account : undefined,
        };
      }
    } catch {
      // A corrupt file is not worth failing a launch over: the user signs in again.
      this.data = {};
    }
  }

  private write(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify({ providers: this.data }, null, 2), 'utf8');
    try {
      chmodSync(this.file, 0o600);
    } catch {
      /* ignore — Windows relies on the per-user profile ACL */
    }
  }
}

export class ProviderLogin {
  private readonly fetch: LoginFetch;
  private readonly now: () => number;
  private readonly store: LoginStore;
  private readonly tokens = new Map<LoginProviderId, LoginTokens>();
  private readonly flows = new Map<string, Flow>();
  /** Flows that already ended, so a poll landing just after one still hears how it went. */
  private readonly settled = new Map<string, { at: number; result: LoginPollResult }>();
  /** Catches the PKCE redirect, so the code never has to be copied out of the address bar. */
  private readonly callback = new LoginCallbackListener();

  /**
   * Port the callback listener binds. The real one is the redirect URI's; the tests point it
   * at a free port so they neither need port 80 nor fight the running app for it.
   */
  private readonly listenPort?: number;

  constructor(
    options: { fetch?: LoginFetch; now?: () => number; file?: string; listenPort?: number } = {},
  ) {
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.listenPort = options.listenPort;
    this.now = options.now ?? (() => Date.now());
    this.store = new LoginStore(options.file);
    for (const [id, tokens] of Object.entries(this.store.all())) {
      this.tokens.set(id as LoginProviderId, tokens);
    }
  }

  /** Every sign-in this build ships, with who is signed in to each. Safe to render. */
  list(): LoginProviderInfo[] {
    return (Object.keys(LOGIN_PROVIDERS) as LoginProviderId[]).map((id) => {
      const spec = LOGIN_PROVIDERS[id];
      const tokens = this.tokens.get(id);
      return {
        id,
        label: spec.label,
        provider: spec.provider,
        hint: spec.hint,
        signedIn: Boolean(tokens),
        account: tokens?.account,
        expiresAt: tokens && tokens.expiresAt > 0 ? tokens.expiresAt : undefined,
        defaults: spec.defaults,
      };
    });
  }

  /** The credential for a sign-in, expired or not. `ensureFresh` is what renews it. */
  token(provider: LoginProviderId): string | undefined {
    return this.tokens.get(provider)?.accessToken;
  }

  /**
   * The credential to send with a request, renewing it first when it is due. Throws with an
   * actionable sentence when there is nothing to send — that text reaches the transcript.
   */
  async ensureFresh(provider: LoginProviderId): Promise<string> {
    const spec = LOGIN_PROVIDERS[provider];
    const tokens = this.tokens.get(provider);
    if (!tokens) {
      throw new Error(`not signed in to ${spec.label} — sign in from Settings → Models`);
    }
    if (!tokens.expiresAt || this.now() < tokens.expiresAt - REFRESH_SKEW_MS) {
      return tokens.accessToken;
    }
    const next = await this.refresh(provider, tokens);
    return next.accessToken;
  }

  /** Begin a sign-in and describe what the user has to do in their browser. */
  async start(provider: LoginProviderId): Promise<LoginPrompt> {
    const spec = LOGIN_PROVIDERS[provider];
    const flowId = randomUUID();
    const expiresAt = this.now() + FLOW_TTL_MS;

    if (spec.kind === 'device') {
      const answer = await this.postForm(spec.deviceCodeUrl ?? spec.authorizeUrl, {
        client_id: spec.clientId!(),
        scope: spec.scope ?? '',
      });
      const data = await readBody(answer);
      const deviceCode = String(data.device_code ?? '');
      const userCode = String(data.user_code ?? '');
      if (!deviceCode || !userCode) {
        throw new Error(this.explain(spec.label, answer.status, data, 'did not hand out a sign-in code'));
      }
      const seconds = Number(data.expires_in) || Math.round(FLOW_TTL_MS / 1000);
      this.flows.set(flowId, {
        kind: 'device',
        provider,
        deviceCode,
        intervalMs: Math.max(5, Number(data.interval) || 5) * 1000,
        expiresAt: this.now() + seconds * 1000,
      });
      return {
        flowId,
        provider,
        url: String(data.verification_uri || data.verification_url || spec.authorizeUrl),
        userCode,
      };
    }

    const verifier = base64url(randomBytes(32));
    const challenge = base64url(createHash('sha256').update(verifier).digest());
    const state = base64url(randomBytes(16));
    const redirectUri = spec.redirectUri ?? 'http://localhost';
    const params = (
      spec.authorizeParams ?? (() => ({}))
    )({
      redirectUri,
      challenge,
      state,
      clientId: spec.clientId?.(),
      scope: spec.scope,
    });
    this.flows.set(flowId, { kind: 'pkce', provider, verifier, state, redirectUri, expiresAt });
    // The provider sends the browser to the redirect URI: listen there, so the callback is
    // caught in the service instead of dying on a closed port and being copied out by hand.
    const listening = await this.callback.listen(this.listenPort ?? callbackPort(redirectUri));
    if (listening) {
      // OpenRouter echoes no state, so its callback is recognised by being the only one waiting.
      this.callback.expect(state, (hit) => void this.landed(flowId, hit), !('state' in params));
    }
    return {
      flowId,
      provider,
      url: withQuery(spec.authorizeUrl, params),
      needsCode: true,
      auto: listening,
    };
  }

  /**
   * Device flow: ask the provider whether the user has confirmed yet. PKCE flows have nothing
   * to poll, so they report `pending` until `complete` carries the pasted code.
   */
  async poll(flowId: string): Promise<LoginPollResult> {
    const flow = this.flows.get(flowId);
    if (!flow) return this.settledResult(flowId);
    if (this.now() >= flow.expiresAt) {
      this.flows.delete(flowId);
      return { status: 'failed', error: 'the sign-in timed out — start again' };
    }
    if (flow.kind === 'pkce') return { status: 'pending' };

    const spec = LOGIN_PROVIDERS[flow.provider];
    let answer: { ok: boolean; status: number; text(): Promise<string> };
    try {
      answer = await this.postForm(spec.tokenUrl, {
        client_id: spec.clientId!(),
        device_code: flow.deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      });
    } catch {
      // A dropped poll is not a failed sign-in: the browser step may still be open.
      return { status: 'pending' };
    }
    const data = await readBody(answer);
    if (data.error === 'authorization_pending' || data.error === 'slow_down') {
      return { status: 'pending' };
    }
    if (data.error) {
      if (data.error === 'access_denied') {
        this.flows.delete(flowId);
        return { status: 'failed', error: 'the sign-in was declined in the browser' };
      }
      this.flows.delete(flowId);
      return {
        status: 'failed',
        error: this.explain(spec.label, answer.status, data, 'refused the sign-in'),
      };
    }
    const issued = String(data.access_token ?? '');
    if (!issued) {
      return { status: 'failed', error: this.explain(spec.label, answer.status, data, 'sent no token') };
    }
    try {
      const tokens = await this.activate(flow.provider, issued);
      this.remember(flow.provider, tokens);
      return this.settle(flowId, {
        status: 'done',
        provider: flow.provider,
        account: tokens.account,
      });
    } catch (error) {
      this.flows.delete(flowId);
      return { status: 'failed', error: message(error) };
    }
  }

  /**
   * PKCE flow: finish with the code the callback put in the address bar. The whole callback
   * URL is accepted as well as the bare code, because that is what a user can copy.
   */
  async complete(flowId: string, pasted: string): Promise<LoginPollResult> {
    const flow = this.flows.get(flowId);
    if (!flow || flow.kind !== 'pkce') {
      return { status: 'failed', error: 'this sign-in is no longer active — start again' };
    }
    if (this.now() >= flow.expiresAt) {
      this.flows.delete(flowId);
      return { status: 'failed', error: 'the sign-in timed out — start again' };
    }
    const spec = LOGIN_PROVIDERS[flow.provider];
    const code = readCode(pasted);
    if (!code) {
      return { status: 'failed', error: 'there is no code in that — paste the code or the whole redirect URL' };
    }
    try {
      const tokens =
        flow.provider === 'openrouter'
          ? await this.exchangeOpenRouter(spec, flow, code)
          : await this.exchangeAnthropic(spec, flow, code);
      this.remember(flow.provider, tokens);
      return this.settle(flowId, {
        status: 'done',
        provider: flow.provider,
        account: tokens.account,
      });
    } catch (error) {
      // The flow stays alive: a bad paste is retryable with the same challenge.
      return { status: 'failed', error: message(error) };
    }
  }

  cancel(flowId: string): boolean {
    const flow = this.flows.get(flowId);
    if (flow?.kind === 'pkce') this.callback.forget(flow.state);
    return this.flows.delete(flowId);
  }

  /** Forget a stored credential. */
  signOut(provider: LoginProviderId): void {
    this.tokens.delete(provider);
    this.store.delete(provider);
  }

  /* ------------------------------------------------------------------- internals */

  /**
   * The browser came back: finish the sign-in that asked for it. What the exchange says is
   * kept for the poll that is already running, so the settings page reports it either way.
   */
  private async landed(flowId: string, hit: LoginCallbackHit): Promise<void> {
    if (hit.error) {
      this.settle(flowId, {
        status: 'failed',
        error:
          hit.error === 'access_denied'
            ? 'the sign-in was cancelled in the browser'
            : `${hit.error}${hit.errorDescription ? ` — ${hit.errorDescription}` : ''}`,
      });
      return;
    }
    if (!hit.code) return;
    await this.complete(flowId, hit.code).catch(() => undefined);
  }

  /** End a flow and keep its outcome, so a poll that lands right after it still hears it. */
  private settle(flowId: string, result: LoginPollResult): LoginPollResult {
    const flow = this.flows.get(flowId);
    if (flow?.kind === 'pkce') this.callback.forget(flow.state);
    this.flows.delete(flowId);
    const now = this.now();
    for (const [id, done] of this.settled) {
      if (now - done.at > FLOW_TTL_MS) this.settled.delete(id);
    }
    this.settled.set(flowId, { at: now, result });
    return result;
  }

  /** The outcome of a flow that has ended, for as long as a poll could still be asking. */
  private settledResult(flowId: string): LoginPollResult {
    const done = this.settled.get(flowId);
    if (done && this.now() - done.at <= FLOW_TTL_MS) return done.result;
    return { status: 'failed', error: 'this sign-in is no longer active — start again' };
  }

  private remember(provider: LoginProviderId, tokens: LoginTokens): void {
    this.tokens.set(provider, tokens);
    this.store.set(provider, tokens);
  }

  private async exchangeAnthropic(spec: LoginSpec, flow: PkceFlow, code: string): Promise<LoginTokens> {
    const answer = await this.postJson(spec.tokenUrl, {
      grant_type: 'authorization_code',
      code,
      client_id: spec.clientId!(),
      redirect_uri: flow.redirectUri,
      code_verifier: flow.verifier,
      state: flow.state,
    });
    const data = await readBody(answer);
    const accessToken = String(data.access_token ?? '');
    if (!accessToken) {
      throw new Error(this.explain(spec.label, answer.status, data, 'refused the code'));
    }
    return {
      accessToken,
      refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : undefined,
      expiresAt: this.expiryFrom(data.expires_in),
      account: accountLabel(data),
    };
  }

  /** OpenRouter answers with an API key rather than a token: it never expires, never refreshes. */
  private async exchangeOpenRouter(spec: LoginSpec, flow: PkceFlow, code: string): Promise<LoginTokens> {
    // OpenRouter checks the method on the exchange too, not just on /auth: without it the key
    // endpoint answers "Invalid code_challenge_method" and a perfectly good code is refused.
    const answer = await this.postJson(spec.tokenUrl, {
      code,
      code_verifier: flow.verifier,
      code_challenge_method: 'S256',
    });
    const data = await readBody(answer);
    const key = String(data.key ?? '');
    if (!key) throw new Error(this.explain(spec.label, answer.status, data, 'refused the code'));
    return { accessToken: key, expiresAt: 0, account: data.user_id ? 'OpenRouter account' : undefined };
  }

  /**
   * Turn a fresh flow token into the credential the API actually takes. Only Copilot needs
   * this: the GitHub token opens GitHub's API, not the Copilot endpoint, so a short-lived
   * Copilot token is minted from it — and can be minted again when it expires.
   */
  private async activate(provider: LoginProviderId, issued: string): Promise<LoginTokens> {
    if (provider !== 'github-copilot') {
      return { accessToken: issued, expiresAt: 0, account: undefined };
    }
    const headers = {
      Authorization: `Bearer ${issued}`,
      Accept: 'application/json',
      'Editor-Version': EDITOR_VERSION,
    };
    // Best effort: the login names the account so Settings can say whose Copilot this is.
    let account: string | undefined;
    try {
      const me = await readBody(await this.get('https://api.github.com/user', headers));
      account = typeof me.login === 'string' ? me.login : undefined;
    } catch {
      /* the token still works without a name to show */
    }
    const answer = await this.get('https://api.github.com/copilot_internal/v2/token', headers);
    const data = await readBody(answer);
    const token = String(data.token ?? '');
    if (!token) {
      throw new Error(
        this.explain('GitHub Copilot', answer.status, data, 'would not issue a Copilot token — does this account have Copilot?'),
      );
    }
    const expires = Number(data.expires_at);
    return {
      accessToken: token,
      // The GitHub token is what mints the next one, so it is kept as the refresh token.
      refreshToken: issued,
      expiresAt: Number.isFinite(expires) && expires > 0 ? expires * 1000 : this.now() + 30 * 60_000,
      account,
    };
  }

  private async refresh(provider: LoginProviderId, tokens: LoginTokens): Promise<LoginTokens> {
    const spec = LOGIN_PROVIDERS[provider];
    if (!tokens.refreshToken) {
      throw new Error(`${spec.label} sign-in expired and cannot be renewed — sign in again from Settings → Models`);
    }
    if (provider === 'github-copilot') {
      const next = await this.activate(provider, tokens.refreshToken);
      // Keep the name we already knew: the mint response does not repeat it.
      const merged = { ...next, account: next.account ?? tokens.account };
      this.remember(provider, merged);
      return merged;
    }
    const answer = await this.postJson(spec.tokenUrl, {
      grant_type: 'refresh_token',
      refresh_token: tokens.refreshToken,
      client_id: spec.clientId!(),
    });
    const data = await readBody(answer);
    const accessToken = String(data.access_token ?? '');
    if (!accessToken) {
      throw new Error(`${spec.label} sign-in expired and could not be renewed — sign in again from Settings → Models`);
    }
    const next: LoginTokens = {
      accessToken,
      // A refresh response may rotate the refresh token; when it does not, the old one holds.
      refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : tokens.refreshToken,
      expiresAt: this.expiryFrom(data.expires_in),
      account: accountLabel(data) ?? tokens.account,
    };
    this.remember(provider, next);
    return next;
  }

  private expiryFrom(expiresIn: unknown): number {
    const seconds = Number(expiresIn);
    return Number.isFinite(seconds) && seconds > 0 ? this.now() + seconds * 1000 : 0;
  }

  /** Turns a provider's error body into a sentence that names what the user can do about it. */
  private explain(label: string, status: number, data: Record<string, unknown>, fallback: string): string {
    const detail =
      stringField(data.error_description) ??
      stringField(data.error) ??
      stringField((data.error as Record<string, unknown> | undefined)?.message) ??
      stringField(data.message);
    const tail = detail ? `${fallback}: ${tidy(detail)}` : `${fallback} (HTTP ${status})`;
    return `${label} ${tail}`;
  }

  private async postForm(url: string, fields: Record<string, string>) {
    return this.fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams(fields).toString(),
    });
  }

  private async postJson(url: string, value: Record<string, string>) {
    return this.fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(value),
    });
  }

  private async get(url: string, headers: Record<string, string>) {
    return this.fetch(url, { method: 'GET', headers });
  }
}

/* ------------------------------------------------------------------ small helpers */

function base64url(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function withQuery(url: string, params: Record<string, string>): string {
  const query = new URLSearchParams(params).toString();
  if (!query) return url;
  return `${url}${url.includes('?') ? '&' : '?'}${query}`;
}

/**
 * A provider answers with JSON — or, on a bad day, with an HTML error page. An unparseable
 * body becomes `{}` so the caller's "no token in it" branch runs and the user gets a sentence
 * instead of a JSON syntax error.
 */
async function readBody(response: { text(): Promise<string> }): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(await response.text());
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The code out of whatever the user pasted: a callback URL, `code#state`, or the bare code. */
export function readCode(pasted: string): string {
  const text = pasted.trim();
  if (!text) return '';
  if (text.includes('code=')) {
    try {
      const query = text.startsWith('http') ? new URL(text).searchParams : new URL(`http://x/?${text.split('?')[1] ?? text}`).searchParams;
      return (query.get('code') ?? '').split('#')[0];
    } catch {
      /* fall through to the bare-code reading */
    }
  }
  // The console prints `code#state`; the code is everything before the hash.
  // Anything still shaped like an address is a callback that carried no code at all; handing it
  // back as if it were one would send the whole address bar to the token endpoint.
  if (text.includes('://') || text.includes('?')) return '';
  return text.split('#')[0].replace(/^code=/, '');
}

function accountLabel(data: Record<string, unknown>): string | undefined {
  const account = data.account;
  if (typeof account === 'object' && account !== null) {
    return stringField((account as Record<string, unknown>).email_address);
  }
  return stringField(data.email) ?? stringField(data.login);
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Strips the request ids providers append so the user sees the sentence, not the trace. */
function tidy(detail: string): string {
  return detail.replace(/\s*\(?\s*(?:request_id|req_id|trace[ _]id)\s*:[^)]*\)?/gi, '').trim();
}

