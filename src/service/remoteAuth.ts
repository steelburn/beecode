import type { WalletStore } from './wallet';
import type { WalletEntry } from './wallet';

/**
 * Turns a Safe Wallet entry into the credentials a remote request needs.
 *
 * The mirror itself stays dumb: it is handed headers, query parameters and (for Graph) a bearer
 * token. Everything that can involve a round trip — refreshing a JWT, signing in for a two-step
 * remote, asking Microsoft identity for a Graph token — happens here, and the result is cached
 * in the wallet entry so the next sync reuses it instead of signing in again.
 */

/** The slice of `fetch` this module needs; injectable so tests stay offline. */
export type AuthFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface RemoteAuth {
  /** Headers added to every request the mirror makes. */
  headers: Record<string, string>;
  /** Query parameters appended to every request URL (an API key can live in the query). */
  query: Record<string, string>;
  /** The bearer token, when one was obtained — the SharePoint mirror needs it for Graph. */
  token?: string;
  /**
   * An ssh key pair — the one credential a mirror cannot send as a header or a query parameter.
   * The git mirror writes it to a private temp file for the length of the clone.
   */
  ssh?: { privateKey: string; passphrase?: string };
}

const DEFAULT_API_KEY_HEADER = 'x-api-key';
const DEFAULT_GRAPH_SCOPE = 'https://graph.microsoft.com/.default';
const GRAPH_TOKEN_URL = 'https://login.microsoftonline.com';

export interface AuthOptions {
  wallet: WalletStore;
  fetch?: AuthFetch;
  now?: () => number;
}

/** The options with both seams filled in, which is what the helpers below take. */
type ResolvedAuthOptions = AuthOptions & { fetch: AuthFetch; now: () => number };

/** Resolve the credentials of one wallet entry. Throws with a readable reason when it cannot. */
export async function resolveRemoteAuth(entry: WalletEntry, options: AuthOptions): Promise<RemoteAuth> {
  const resolved: ResolvedAuthOptions = {
    wallet: options.wallet,
    fetch: options.fetch ?? (globalThis.fetch as unknown as AuthFetch),
    now: options.now ?? (() => Date.now()),
  };
  switch (entry.kind) {
    case 'basic':
      return basicAuth(entry);
    case 'apikey':
      return apiKeyAuth(entry);
    case 'jwt':
      return jwtAuth(entry, resolved);
    case 'twoStep':
      return twoStepAuth(entry, resolved);
    case 'ssh':
      return sshAuth(entry);
    case 'sharepoint':
      return sharePointAuth(entry, resolved);
  }
}

/**
 * An ssh entry carries key material, not a header.
 *
 * The key is validated here rather than at use time: a paste that lost its BEGIN line, or a
 * passphrase typed into the key field, would otherwise surface as an opaque `Permission denied`
 * from ssh after a round trip to the host.
 */
function sshAuth(entry: WalletEntry): RemoteAuth {
  const privateKey = (entry.secrets.privateKey ?? '').trim();
  if (!privateKey) throw new Error(`Safe Wallet entry "${entry.label}" has no private key`);
  if (!/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(privateKey)) {
    throw new Error(`Safe Wallet entry "${entry.label}" does not hold a PEM or OpenSSH private key`);
  }
  const passphrase = (entry.secrets.passphrase ?? '').trim();
  return {
    headers: {},
    query: {},
    ssh: passphrase ? { privateKey, passphrase } : { privateKey },
  };
}

function basicAuth(entry: WalletEntry): RemoteAuth {
  const username = entry.secrets.username ?? '';
  const password = entry.secrets.password ?? '';
  if (!username && !password) {
    throw new Error(`Safe Wallet entry "${entry.label}" has no user name or password`);
  }
  const pair = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
  return { headers: { Authorization: `Basic ${pair}` }, query: {} };
}

function apiKeyAuth(entry: WalletEntry): RemoteAuth {
  const key = entry.secrets.key ?? '';
  if (!key) throw new Error(`Safe Wallet entry "${entry.label}" has no API key`);
  const target = (entry.settings.header || DEFAULT_API_KEY_HEADER).trim();
  // `query:<name>` puts the key in the URL — the only option some APIs leave.
  if (/^query:/i.test(target)) {
    const name = target.slice(6).trim() || 'key';
    return { headers: {}, query: { [name]: key } };
  }
  return { headers: { [target]: key }, query: {} };
}

async function jwtAuth(entry: WalletEntry, options: ResolvedAuthOptions): Promise<RemoteAuth> {
  const cached = options.wallet.session(entry.id)?.values.token;
  let token = cached || entry.secrets.token || '';
  if (!token || expired(token, options.now())) {
    token = (await refreshJwt(entry, options)) || token;
  }
  if (!token) throw new Error(`Safe Wallet entry "${entry.label}" has no token`);
  return { headers: { Authorization: `Bearer ${token}` }, query: {}, token };
}

/**
 * Ask the token endpoint for a new access token. `settings.tokenUrl` + a stored `refreshToken`
 * are what make a JWT entry self-renewing; without them the stored token is used as typed.
 */
async function refreshJwt(entry: WalletEntry, options: ResolvedAuthOptions): Promise<string> {
  const tokenUrl = entry.settings.tokenUrl?.trim();
  const refreshToken = entry.secrets.refreshToken?.trim();
  if (!tokenUrl || !refreshToken) return '';
  const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken });
  if (entry.settings.clientId) form.set('client_id', entry.settings.clientId);
  if (entry.settings.scope) form.set('scope', entry.settings.scope);
  if (entry.secrets.clientSecret) form.set('client_secret', entry.secrets.clientSecret);
  return requestToken(entry, options, tokenUrl, form, 'access_token', 'refresh_token');
}

async function twoStepAuth(entry: WalletEntry, options: ResolvedAuthOptions): Promise<RemoteAuth> {
  const session = options.wallet.session(entry.id);
  if (session?.values.token || session?.values.cookie) return credentialHeaders(session.values);

  const loginUrl = entry.settings.loginUrl?.trim();
  if (!loginUrl) throw new Error(`Safe Wallet entry "${entry.label}" needs a sign-in URL`);
  const form = new URLSearchParams({
    [entry.settings.usernameField?.trim() || 'username']: entry.secrets.username ?? '',
    [entry.settings.passwordField?.trim() || 'password']: entry.secrets.password ?? '',
  });
  for (const extra of entry.settings.formFields?.split('&') ?? []) {
    const [name, ...rest] = extra.split('=');
    if (name?.trim()) form.set(name.trim(), rest.join('=').trim());
  }
  const response = await options.fetch(loginUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json, text/plain, */*',
    },
    body: form.toString(),
  });
  const text = await response.text();
  if (response.status >= 400) {
    throw new Error(`the sign-in endpoint refused the credentials (${response.status})`);
  }
  const values: Record<string, string> = {};
  const token = readField(text, entry.settings.tokenField?.trim() || 'token')
    ?? bearerOf(response.headers.get('authorization'));
  if (token) values.token = token;
  const cookie = cookiesOf(response.headers.get('set-cookie'));
  if (cookie) values.cookie = cookie;
  if (!values.token && !values.cookie) {
    throw new Error('the sign-in endpoint returned neither a token nor a cookie');
  }
  options.wallet.setSession(entry.id, values, sessionExpiry(entry, values.token, options.now()));
  return credentialHeaders(values);
}

async function sharePointAuth(entry: WalletEntry, options: ResolvedAuthOptions): Promise<RemoteAuth> {
  const mode = (entry.settings.mode || 'graph').trim();
  if (mode === 'shareLink') {
    // A sharing link carries its own access; nothing to add.
    return { headers: {}, query: {} };
  }
  if (mode === 'cookie') {
    // SharePoint Online WebDAV and document downloads answer to the session cookies.
    const cookies = [
      entry.secrets.fedauth ? `FedAuth=${entry.secrets.fedauth}` : '',
      entry.secrets.rtfa ? `rtFa=${entry.secrets.rtfa}` : '',
      entry.secrets.cookie ?? '',
    ]
      .filter(Boolean)
      .join('; ');
    if (!cookies) throw new Error(`Safe Wallet entry "${entry.label}" has no SharePoint cookies`);
    return { headers: { Cookie: cookies }, query: {} };
  }
  const token = await graphToken(entry, options);
  return { headers: { Authorization: `Bearer ${token}` }, query: {}, token };
}

/**
 * A Microsoft Graph token: app-only (`clientSecret`), delegated (`refreshToken`) or a token
 * typed in by hand. The token is cached until its own `expires_in` runs out.
 */
export async function graphToken(entry: WalletEntry, options: AuthOptions): Promise<string> {
  const now = options.now ?? (() => Date.now());
  const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as AuthFetch);
  const resolved: ResolvedAuthOptions = { wallet: options.wallet, fetch: fetchImpl, now };
  const cached = options.wallet.session(entry.id)?.values.token;
  if (cached && !expired(cached, now())) return cached;
  const secret = entry.secrets.clientSecret?.trim();
  const refreshToken = entry.secrets.refreshToken?.trim();
  if (!entry.settings.clientId && !refreshToken) {
    // A pasted token is the last resort: it works until it expires.
    const pasted = entry.secrets.token?.trim();
    if (pasted) return pasted;
    throw new Error(`Safe Wallet entry "${entry.label}" needs a client id, a refresh token or a token`);
  }
  const tenant = entry.settings.tenantId?.trim() || 'organizations';
  const form = new URLSearchParams({ scope: entry.settings.scope?.trim() || DEFAULT_GRAPH_SCOPE });
  if (entry.settings.clientId) form.set('client_id', entry.settings.clientId);
  if (refreshToken) {
    form.set('grant_type', 'refresh_token');
    form.set('refresh_token', refreshToken);
    if (secret) form.set('client_secret', secret);
  } else {
    form.set('grant_type', 'client_credentials');
    form.set('client_secret', secret ?? '');
  }
  const token = await requestToken(
    entry,
    resolved,
    `${GRAPH_TOKEN_URL}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
    form,
    'access_token',
  );
  if (!token) throw new Error('Microsoft identity did not return an access token');
  return token;
}

/** POST a token request and cache whatever access token comes back. */
async function requestToken(
  entry: WalletEntry,
  options: ResolvedAuthOptions,
  url: string,
  form: URLSearchParams,
  field: string,
  refreshField?: string,
): Promise<string> {
  const response = await options.fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  });
  const text = await response.text();
  if (response.status >= 400) {
    throw new Error(`the token endpoint refused the request (${response.status}): ${firstLine(text)}`);
  }
  const token = readField(text, field);
  if (!token) return '';
  const values: Record<string, string> = { token };
  if (refreshField) {
    const rotated = readField(text, refreshField);
    if (rotated) values.refresh = rotated;
  }
  options.wallet.setSession(entry.id, values, sessionExpiry(entry, token, options.now()));
  return token;
}

/** When the cached token stops working: the server's `expires_in`, else the JWT's own `exp`. */
function sessionExpiry(entry: WalletEntry, token: string | undefined, now: number): string | undefined {
  const seconds = Number(entry.settings.ttlSeconds ?? '');
  if (Number.isFinite(seconds) && seconds > 0) return new Date(now + seconds * 1000).toISOString();
  const until = token ? jwtExpiry(token) : undefined;
  return until ? new Date(until).toISOString() : undefined;
}

function credentialHeaders(values: Record<string, string>): RemoteAuth {
  if (values.token) return { headers: { Authorization: `Bearer ${values.token}` }, query: {}, token: values.token };
  return { headers: { Cookie: values.cookie }, query: {} };
}

/** Milliseconds since the epoch a JWT stops being valid, read without verifying it. */
export function jwtExpiry(token: string): number | undefined {
  const parts = token.split('.');
  if (parts.length < 2) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: number };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** True when a token is a JWT that has expired (an opaque token is taken as still good). */
function expired(token: string, now: number): boolean {
  const until = jwtExpiry(token);
  return until !== undefined && until - 30_000 <= now;
}

/** Read `a.b.c` out of a JSON body, or the whole body when it is not JSON. */
function readField(text: string, path: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return path ? undefined : text.trim() || undefined;
  }
  let cursor: unknown = parsed;
  for (const part of path.split('.')) {
    if (cursor && typeof cursor === 'object' && part in (cursor as Record<string, unknown>)) {
      cursor = (cursor as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return typeof cursor === 'string' && cursor.trim() ? cursor.trim() : undefined;
}

function bearerOf(header: string | null): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || undefined;
}

/** `Set-Cookie` lines reduced to the `name=value` pairs a `Cookie` header wants. */
function cookiesOf(header: string | null): string | undefined {
  if (!header) return undefined;
  const pairs = header
    .split(/\r?\n/)
    .map((line) => line.split(';')[0]?.trim() ?? '')
    .filter(Boolean);
  return pairs.length ? pairs.join('; ') : undefined;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/)[0]?.slice(0, 200) ?? '';
}
