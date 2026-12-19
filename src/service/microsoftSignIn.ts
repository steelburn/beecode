import { randomUUID } from 'node:crypto';

import type { MicrosoftSignInPrompt } from '../shared/protocol';

/**
 * Assisted Microsoft 365 sign-in: the OAuth 2.0 **device code** flow.
 *
 * Attaching a SharePoint library used to mean filling a Safe Wallet entry by hand — mode, tenant
 * id, client id, scope and some secret. Nobody outside IT can do that, and the secret usually
 * expired within the hour anyway. Here the user is shown one short code, types it on Microsoft's
 * own page, and the refresh token the flow returns goes straight into the wallet. Nothing about
 * OAuth ever reaches them.
 *
 * The module is deliberately transport-shaped: no wallet, no knowledge source, no config. It
 * starts a flow, remembers the `device_code` under a flow id, and polls the token endpoint until
 * Microsoft says yes.
 */

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string }
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/**
 * The client id the flow runs as when the caller supplies none. A public client (no secret) that
 * has device code enabled — beeCode has no app registration of its own yet, so the Azure CLI's
 * well-known public client is the default. It is a *first-party* client, and Microsoft refuses
 * Graph scopes for it (AADSTS65002), so the SharePoint form asks the user for their own app
 * registration id instead; `BEECODE_MS_CLIENT_ID` remains the way to bake one in.
 */
export const MS_SIGNIN_CLIENT_ID =
  (process.env.BEECODE_MS_CLIENT_ID ?? '').trim() || '04b07795-8ddb-461a-bbee-02f9e1bf7b46';

/** Any work or school account; the tenant is discovered from the sign-in itself. */
export const MS_SIGNIN_TENANT = 'organizations';

/**
 * `offline_access` is what makes a refresh token come back, so the entry keeps working after the
 * access token expires. `Sites.Read.All` + `Files.Read.All` are the delegated Graph scopes the
 * SharePoint mirror reads with.
 */
export const MS_SIGNIN_SCOPE =
  'openid profile offline_access https://graph.microsoft.com/Sites.Read.All https://graph.microsoft.com/Files.Read.All';

const AUTHORITY = 'https://login.microsoftonline.com';
const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

export type MicrosoftSignInResult =
  | { status: 'pending' }
  | { status: 'slow_down' }
  | {
      status: 'done';
      token: string;
      refreshToken: string;
      expiresIn?: number;
      /** The account that signed in, when the token named one. */
      account?: { displayName?: string; username?: string };
      /** The tenant/client/scope the sign-in ran as, recorded on the wallet entry. */
      tenantId: string;
      clientId: string;
      scope: string;
    }
  | { status: 'error'; error: string; adminConsentUrl?: string };

interface Flow {
  deviceCode: string;
  tenantId: string;
  clientId: string;
  scope: string;
  /** Epoch ms after which the device code is dead and the flow is forgotten. */
  expiresAt: number;
}

export interface MicrosoftSignInOptions {
  fetch?: FetchLike;
  now?: () => number;
  clientId?: string;
  tenantId?: string;
  scope?: string;
}

export class MicrosoftSignIn {
  #flows = new Map<string, Flow>();
  #fetch: FetchLike;
  #now: () => number;

  constructor(options: MicrosoftSignInOptions = {}) {
    this.#fetch = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.#now = options.now ?? (() => Date.now());
  }

  /**
   * Ask Microsoft for a device code. The caller shows the code and then polls `poll` in a loop —
   * the flow is not a request/response pair, the user is in another window while it completes.
   */
  async start(options: Omit<MicrosoftSignInOptions, 'fetch' | 'now'> = {}): Promise<MicrosoftSignInPrompt> {
    const tenantId = (options.tenantId ?? '').trim() || MS_SIGNIN_TENANT;
    const clientId = (options.clientId ?? '').trim() || MS_SIGNIN_CLIENT_ID;
    if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(clientId)) {
      throw new Error(
        'the app registration id is not a valid id — it is the Application (client) ID shown on the ' +
          'Overview page of the app registration your Microsoft 365 administrator created',
      );
    }
    const scope = (options.scope ?? '').trim() || MS_SIGNIN_SCOPE;
    const body = new URLSearchParams({ client_id: clientId, scope }).toString();
    const response = await this.#fetch(`${AUTHORITY}/${encodeURIComponent(tenantId)}/oauth2/v2.0/devicecode`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`Microsoft refused to start the sign-in (${response.status}): ${describe(text)}`);
    }
    const json = parse(text, 'device code response');
    const deviceCode = str(json.device_code);
    const userCode = str(json.user_code);
    if (!deviceCode || !userCode) throw new Error('Microsoft returned no device code to show');
    const expiresIn = num(json.expires_in) || 900;
    const flowId = randomUUID();
    this.#flows.set(flowId, {
      deviceCode,
      tenantId,
      clientId,
      scope,
      expiresAt: this.#now() + expiresIn * 1000,
    });
    return {
      flowId,
      userCode,
      verificationUri: str(json.verification_uri) || 'https://microsoft.com/devicelogin',
      expiresIn,
      tenantId,
      clientId,
      scope,
    };
  }

  /**
   * One poll of the token endpoint. `pending` means the user has not finished yet — keep going.
   * A finished flow is forgotten: the prompt cannot be replayed, and its code is dead anyway.
   */
  async poll(flowId: string): Promise<MicrosoftSignInResult> {
    const flow = this.#flows.get(flowId);
    if (!flow) return { status: 'error', error: 'the sign-in expired — start it again' };
    if (this.#now() > flow.expiresAt) {
      this.#flows.delete(flowId);
      return { status: 'error', error: 'the sign-in code expired before it was used — start it again' };
    }
    const body = new URLSearchParams({
      grant_type: DEVICE_CODE_GRANT,
      client_id: flow.clientId,
      device_code: flow.deviceCode,
    }).toString();
    const response = await this.#fetch(`${AUTHORITY}/${encodeURIComponent(flow.tenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
    });
    const text = await response.text();
    const json = parse(text, 'token response');
    if (response.ok) {
      const token = str(json.access_token);
      const refreshToken = str(json.refresh_token);
      if (!token) return { status: 'error', error: 'Microsoft returned no access token' };
      this.#flows.delete(flowId);
      if (!refreshToken) {
        return {
          status: 'error',
          error: 'Microsoft returned no refresh token — the app needs the offline_access scope',
        };
      }
      return {
        status: 'done',
        token,
        refreshToken,
        expiresIn: num(json.expires_in) || undefined,
        tenantId: flow.tenantId,
        clientId: flow.clientId,
        scope: flow.scope,
        ...accountFromTokens(str(json.id_token) || undefined, token),
      };
    }
    const code = str(json.error);
    if (code === 'authorization_pending') return { status: 'pending' };
    if (code === 'slow_down') return { status: 'slow_down' };
    this.#flows.delete(flowId);
    if (code === 'expired_token') return { status: 'error', error: 'the sign-in code expired — start it again' };
    if (code === 'authorization_declined' || code === 'access_denied') {
      return { status: 'error', error: 'the sign-in was declined' };
    }
    return {
      status: 'error',
      ...explainFailure(text, flow.clientId, flow.tenantId, response.status),
    };
  }

  /** Drop every pending flow — used when the service shuts down or a user cancels. */
  forget(flowId?: string): void {
    if (flowId) this.#flows.delete(flowId);
    else this.#flows.clear();
  }
}

/**
 * Who signed in, read out of the tokens Microsoft just handed us.
 *
 * The tokens arrived over TLS from the authority, so the claims are read rather than
 * verified: they name the author of the user's documents, and never gate access. The
 * id_token carries `name` (the display name); a Graph access token only carries the UPN,
 * which is still better than the OS login for a document byline.
 */
function accountFromTokens(
  idToken: string | undefined,
  accessToken: string | undefined,
): { account?: { displayName?: string; username?: string } } {
  for (const token of [idToken, accessToken]) {
    const claims = jwtClaims(token);
    if (!claims) continue;
    const displayName = str(claims.name).trim() || undefined;
    const username =
      str(claims.preferred_username).trim() || str(claims.upn).trim() || str(claims.unique_name).trim() || undefined;
    if (displayName || username) {
      return { account: { ...(displayName ? { displayName } : {}), ...(username ? { username } : {}) } };
    }
  }
  return {};
}

function jwtClaims(token: string | undefined): Record<string, unknown> | null {
  const payload = token?.split('.')[1];
  if (!payload) return null;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function parse(text: string, what: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text) as unknown;
    if (value && typeof value === 'object') return value as Record<string, unknown>;
  } catch {
    /* fall through to the shared error below */
  }
  throw new Error(`unexpected ${what}: ${describe(text)}`);
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** The readable part of an OAuth error: `error_description` (or `error`), on one line. */
function describe(text: string): string {
  try {
    const json = JSON.parse(text) as { error?: string; error_description?: string };
    const detail = (json.error_description || json.error || '').split(/\r?\n/)[0] ?? '';
    if (detail) return detail.slice(0, 200);
  } catch {
    /* not JSON — hand back the raw body */
  }
  return (text.split(/\r?\n/)[0] ?? '').slice(0, 200);
}

/** The page an administrator opens once to approve beeCode for the whole organisation. The v2
 * adminconsent endpoint rejects a request without a scope (AADSTS900144, verified live), so the
 * Graph scopes the build asks for travel with the link. */
export function microsoftAdminConsentUrl(clientId: string, tenantId?: string): string {
  const tenant = tenantId && tenantId !== 'organizations' ? tenantId : 'organizations';
  return `${AUTHORITY}/${encodeURIComponent(tenant)}/v2.0/adminconsent?client_id=${encodeURIComponent(clientId)}&scope=${encodeURIComponent(MS_SIGNIN_SCOPE)}`;
}

/**
 * What the token endpoint refused, in words a non-technical user can act on.
 *
 * Three AADSTS families happen here and only one of them is the user's to solve: the tenant
 * wants an administrator to approve the app (`65001`, `90094`, `90095` — we hand back the
 * approval link), the tenant's conditional access refuses a device code sign-in outright
 * (`53003`, `53000`, `53001`, `50005` — only their administrator can allow it), or the app
 * itself is not allowed to ask for these permissions (`65002` — the flow ran as beeCode's built-in
 * public client instead of the organisation's own app registration; the fix is the app
 * registration id field in the sign-in form). Everything else keeps Microsoft's own text, AADSTS
 * code intact — an unknown code is better than a wrong explanation.
 */
export function explainFailure(
  text: string,
  clientId: string,
  tenantId?: string,
  status?: number
): { error: string; adminConsentUrl?: string } {
  const detail = describe(text);
  const code = /AADSTS\d+/.exec(detail)?.[0] ?? '';
  if (code === 'AADSTS65002') {
    return {
      error:
        'Microsoft refused this sign-in: this build signs in as an application Microsoft does ' +
        'not authorise to read SharePoint. Paste the app registration id your Microsoft 365 ' +
        'administrator created into the field above and try again (AADSTS65002)',
    };
  }
  if (code === 'AADSTS65001' || code === 'AADSTS90094' || code === 'AADSTS90095') {
    return {
      error:
        'Your organisation needs a Microsoft 365 administrator to approve beeCode before it ' +
        'can read SharePoint — send them the approval link',
      adminConsentUrl: microsoftAdminConsentUrl(clientId, tenantId),
    };
  }
  if (code === 'AADSTS53003' || code === 'AADSTS53000' || code === 'AADSTS53001' || code === 'AADSTS50005') {
    return {
      error:
        'Your organisation blocks this kind of Microsoft sign-in — ask your Microsoft 365 ' +
        'administrator to allow beeCode to sign in with a code (' + code + ')',
    };
  }
  return { error: tidy(detail) || `the sign-in failed${status ? ` (${status})` : ''}` };
}

/** Drop the trace and correlation ids Microsoft appends — they mean nothing to the user. */
function tidy(detail: string): string {
  return detail.replace(/\s*(Trace ID|Correlation ID|Timestamp):.*$/i, '').trim();
}
