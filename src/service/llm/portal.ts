import { constants, publicEncrypt } from 'node:crypto';
import type { LlmPortalConfig, ModelPreset } from '../../shared/protocol';

/**
 * LLM access portals — `https://enter.ne.dev` is the one beeCode ships pointed at — are
 * self-service front ends for a LiteLLM proxy: sign in with the org credentials, read the
 * key, the OpenAI-compatible endpoint and the models the account may use.
 *
 * This module is the whole protocol in one place. It talks to the documented JSON API
 * (`<origin>/api/docs-json`) and does not decide anything about config, secrets or the
 * preset list — the service folds the answer in, so the credentials never travel further
 * than this file.
 *
 * Only three calls matter:
 *
 *   POST /api/session          sign in, hand back the session cookie
 *   GET  /api/me/key           the issued key (`sk-…`) plus the endpoint it belongs to
 *   GET  /api/me/models        the models the account may pick from
 *
 * The password is sent as RSA-OAEP ciphertext when the portal publishes a login key
 * (`GET /api/login-key`) and in the clear over TLS otherwise — that is the portal's own
 * documented fallback, not a shortcut.
 */

/** Origin beeCode defaults to; a config may point at another portal. */
export const DEFAULT_PORTAL_ORIGIN = 'https://enter.ne1.dev';

/**
 * Secrets-store key the portal password is filed under. It deliberately does not look like
 * a preset id so a config edit that prunes unused keys never deletes it by accident.
 */
export const PORTAL_PASSWORD_SECRET = '__llm-portal-password';

const REQUEST_TIMEOUT_MS = 20_000;
const LOGIN_TIMEOUT_MS = 15_000;

/** What a successful sign-in produced. Never logged, never persisted outside secrets.json. */
export interface PortalAccess {
  email: string;
  name?: string;
  /** OpenAI-compatible base URL (`https://api.ne1.dev/v1`). */
  endpoint: string;
  /** The issued key. Goes straight to the secrets store. */
  key: string;
  /** Epoch ms the key expires, when the portal reports one. */
  keyExpiresAt?: number;
  /** Models the account may use, in the portal's order. */
  models: string[];
  /** Plan name, shown in Settings next to the account. */
  tierName?: string;
}

export interface PortalSyncInput {
  origin: string;
  email: string;
  password: string;
  /** Injectable for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /** Overall budget, so a hanging portal cannot stall a service start. */
  timeoutMs?: number;
}

/** One portal error, phrased for the user: the portal's own message when it gave one. */
export class PortalError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'PortalError';
  }
}

/** An LLM portal URL with no trailing slash, or the default when the input is junk. */
export function portalOrigin(raw: string | undefined): string {
  const value = (raw ?? '').trim().replace(/\/+$/, '');
  if (!value) return DEFAULT_PORTAL_ORIGIN;
  try {
    const url = new URL(value.includes('://') ? value : `https://${value}`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return DEFAULT_PORTAL_ORIGIN;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return DEFAULT_PORTAL_ORIGIN;
  }
}

/**
 * Signs in and reads the key, endpoint and model list.
 *
 * Throws a {@link PortalError} whose message says what to fix (wrong password, no key
 * provisioned, portal unreachable). It never includes the password or the key.
 */
export async function readPortalAccess(input: PortalSyncInput): Promise<PortalAccess> {
  const origin = portalOrigin(input.origin);
  const email = input.email.trim();
  const password = input.password;
  if (!email) throw new PortalError('the portal needs the e-mail address of your account');
  if (!password) throw new PortalError('the portal needs your password');

  const fetcher = input.fetchImpl ?? fetch;
  const deadline = AbortSignal.timeout(input.timeoutMs ?? REQUEST_TIMEOUT_MS);

  const session = await signIn({ origin, email, password, fetcher, deadline });

  const profile = await readProfile(fetcher, `${origin}/api/me`, session, deadline);
  const models = await readModels(fetcher, origin, session, deadline, profile);
  const issued = await readKey(fetcher, origin, session, deadline);

  const endpoint = issued?.endpoint ?? profile.endpoint;
  if (!issued?.key) {
    throw new PortalError(
      `the portal did not return an API key — open ${origin} and provision access for ${email} once, then sync again`,
    );
  }
  if (!endpoint) throw new PortalError('the portal returned a key but no endpoint to use it against');

  return {
    email,
    name: typeof profile.name === 'string' && profile.name.trim() ? profile.name.trim() : undefined,
    endpoint,
    key: issued.key,
    keyExpiresAt: issued.expiresAt,
    models,
    tierName: profile.tierName,
  };
}

/* --------------------------------------------------------------- login */

interface SessionCookie {
  cookie: string;
}

async function signIn(input: {
  origin: string;
  email: string;
  password: string;
  fetcher: typeof fetch;
  deadline: AbortSignal;
}): Promise<SessionCookie> {
  const publicKeyPem = await readLoginKey(input);
  const body: Record<string, unknown> = { email: input.email };
  if (publicKeyPem) {
    try {
      body.passwordCipher = encryptPassword(publicKeyPem, input.password);
    } catch {
      // A key the portal published but we cannot use: the documented plain login is the
      // fallback, and TLS still protects the hop.
      body.password = input.password;
    }
  } else {
    body.password = input.password;
  }

  let response: Response;
  try {
    response = await input.fetcher(`${input.origin}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal: input.deadline,
    });
  } catch (error) {
    throw new PortalError(`could not reach the portal at ${input.origin} (${describe(error)})`);
  }

  if (!response.ok) throw await failure(response, 'signing in');
  const cookie = cookiesFrom(response);
  if (!cookie) throw new PortalError('the portal accepted the sign-in but set no session cookie');
  return { cookie };
}

/** `GET /api/login-key` is optional: an older portal does not publish one. */
async function readLoginKey(input: {
  origin: string;
  fetcher: typeof fetch;
  deadline: AbortSignal;
}): Promise<string | undefined> {
  try {
    const response = await input.fetcher(`${input.origin}/api/login-key`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as Record<string, unknown>;
    const pem = body?.publicKeyPem;
    return typeof pem === 'string' && pem.includes('BEGIN PUBLIC KEY') ? pem : undefined;
  } catch {
    return undefined;
  }
}

/** Base64 RSA-OAEP/SHA-256 ciphertext, which is what `passwordCipher` expects. */
export function encryptPassword(publicKeyPem: string, password: string): string {
  return publicEncrypt(
    { key: publicKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from(password, 'utf8'),
  ).toString('base64');
}

/* --------------------------------------------------------------- reads */

interface PortalProfile {
  endpoint?: string;
  name?: string;
  tierName?: string;
  models: string[];
}

async function readProfile(
  fetcher: typeof fetch,
  url: string,
  session: SessionCookie,
  deadline: AbortSignal,
): Promise<PortalProfile> {
  const body = await readJson(fetcher, url, session, deadline, 'profile');
  const access = isRecord(body.access) ? body.access : {};
  const endpoint = typeof body.endpoint === 'string' ? body.endpoint : undefined;
  return {
    endpoint,
    name: typeof body.name === 'string' ? body.name : undefined,
    tierName: typeof access.tierName === 'string' ? access.tierName : undefined,
    models: modelNames(access.models),
  };
}

async function readModels(
  fetcher: typeof fetch,
  origin: string,
  session: SessionCookie,
  deadline: AbortSignal,
  profile: PortalProfile,
): Promise<string[]> {
  try {
    const body = await readJson(fetcher, `${origin}/api/me/models`, session, deadline, 'models');
    const models = modelNames(body.models);
    if (models.length) return models;
  } catch {
    // The dedicated list is the nicer source but the profile already carries the access
    // list, so a portal that only answers `/api/me` still works.
  }
  return profile.models;
}

interface IssuedKey {
  key?: string;
  endpoint?: string;
  expiresAt?: number;
}

async function readKey(
  fetcher: typeof fetch,
  origin: string,
  session: SessionCookie,
  deadline: AbortSignal,
): Promise<IssuedKey> {
  let response: Response;
  try {
    response = await fetcher(`${origin}/api/me/key`, {
      headers: { accept: 'application/json', cookie: session.cookie },
      signal: deadline,
    });
  } catch (error) {
    throw new PortalError(`could not read the key from the portal (${describe(error)})`);
  }
  // 404 is the documented "no key stored for this account yet" — the caller turns that into
  // an actionable message instead of an error from here.
  if (response.status === 404) return {};
  if (!response.ok) throw await failure(response, 'reading the API key');

  const body = (await response.json()) as Record<string, unknown>;
  const key = typeof body.key === 'string' ? body.key.trim() : '';
  const endpoint =
    typeof body.endpoint === 'string' && body.endpoint.trim()
      ? body.endpoint.trim()
      : typeof body.proxyBaseUrl === 'string' && body.proxyBaseUrl.trim()
        ? `${body.proxyBaseUrl.trim().replace(/\/+$/, '')}/v1`
        : undefined;
  const expires = portalExpiry(body.expiresAt);
  return { key: key || undefined, endpoint, expiresAt: expires };
}

/* --------------------------------------------------------------- helpers */

/**
 * The model preset a portal access lands on: OpenAI-compatible, the endpoint the portal
 * issued, and the configured model when the portal still offers it.
 */
export function portalPreset(config: LlmPortalConfig, access: PortalAccess): ModelPreset {
  const models = access.models;
  const wanted = config.model?.trim();
  const model = wanted && models.includes(wanted) ? wanted : models[0];
  if (!model) throw new PortalError('the portal did not report any model this account may use');
  const origin = portalOrigin(config.origin);
  let host = origin;
  try {
    host = new URL(origin).host;
  } catch {
    /* keep the raw origin in the label */
  }
  return {
    id: config.presetId,
    label: `LLM portal (${host})`,
    provider: 'openai-compatible',
    model,
    baseUrl: access.endpoint.replace(/\/+$/, ''),
  };
}

/** Epoch ms from whatever the portal calls an expiry (milliseconds or an ISO string). */
export function portalExpiry(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // Seconds are what a proxy usually reports; anything below ~2001 in ms must be seconds.
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

async function readJson(
  fetcher: typeof fetch,
  url: string,
  session: SessionCookie,
  deadline: AbortSignal,
  what: string,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetcher(url, {
      headers: { accept: 'application/json', cookie: session.cookie },
      signal: deadline,
    });
  } catch (error) {
    throw new PortalError(`could not reach the portal (${describe(error)})`);
  }
  if (!response.ok) throw await failure(response, `reading the ${what}`);
  const body: unknown = await response.json().catch(() => undefined);
  return isRecord(body) ? body : {};
}

/** Turns a failed response into a message the user can act on. */
async function failure(response: Response, doing: string): Promise<PortalError> {
  const body: unknown = await response.json().catch(() => undefined);
  const detail =
    isRecord(body) && typeof body.error === 'string' && body.error.trim() ? `: ${body.error.trim()}` : '';
  if (response.status === 401 || response.status === 403) {
    return new PortalError(`the portal rejected the sign-in${detail || ' — check the e-mail and password'}`, response.status);
  }
  if (response.status === 404) return new PortalError(`the portal has no such endpoint (${doing})`, 404);
  return new PortalError(`the portal failed while ${doing} (HTTP ${response.status})${detail}`, response.status);
}

function cookiesFrom(response: Response): string {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const list =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : [headers.get('set-cookie') ?? ''];
  return list
    .map((entry) => entry.split(';', 1)[0]?.trim() ?? '')
    .filter(Boolean)
    .join('; ');
}

/** Model names from either `["gpt-4o"]` or `[{ "model": "gpt-4o" }]`. */
function modelNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const names: string[] = [];
  for (const entry of raw) {
    const name =
      typeof entry === 'string'
        ? entry
        : isRecord(entry) && typeof entry.model === 'string'
          ? entry.model
          : undefined;
    const trimmed = name?.trim();
    if (trimmed && !names.includes(trimmed)) names.push(trimmed);
  }
  return names;
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') return 'timed out';
    return error.message;
  }
  return String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
