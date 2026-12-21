/**
 * The loopback listener that catches a PKCE sign-in's redirect.
 *
 * A PKCE provider sends the browser back to `http://localhost:<port>/…?code=…&state=…`.
 * Without a listener that lands on a dead port: the user is left staring at a connection
 * error and has to copy the code out of the address bar. With one, the service hears the
 * callback the moment the browser gets it, finishes the sign-in itself and the settings
 * page — which polls anyway — flips to "signed in" without a click.
 *
 * The port comes from the redirect URI the provider was sent, so nothing can drift between
 * what the browser is told to call and what is listening. Only loopback is bound: the
 * callback carries a live authorization code.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/** What the browser delivered back to us. `code` on success, `error` on a refusal. */
export interface LoginCallbackHit {
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
}

type CallbackHandler = (hit: LoginCallbackHit) => void;

/** One flow waiting for its callback. */
interface Waiting {
  /** The state the flow was armed with — the only thing telling two flows apart. */
  state: string;
  /** The provider may echo no state back (OpenRouter sends none), so don't match on it. */
  stateless: boolean;
  handler: CallbackHandler;
}

/** The port a redirect URI names, or the scheme default when it names none. */
export function callbackPort(redirectUri: string): number {
  try {
    const url = new URL(redirectUri);
    if (url.port) return Number(url.port);
    return url.protocol === 'https:' ? 443 : 80;
  } catch {
    return 0;
  }
}

export class LoginCallbackListener {
  /** One server per port asked for — two providers name two different localhost ports. */
  private readonly servers = new Map<number, Server>();
  /** Flows waiting for their callback. */
  private readonly waiting: Waiting[] = [];

  /** Whether the redirect URI's port is being listened on. */
  listening(port: number): boolean {
    return this.servers.has(port);
  }

  /**
   * Bind the redirect URI's port, once. False when it is taken — the sign-in then falls back
   * to the pasted code, which is why this never throws.
   */
  async listen(port: number): Promise<boolean> {
    if (this.servers.has(port)) return true;
    if (port <= 0) return false;
    const server = createServer((request, response) => this.serve(request, response));
    // `localhost` can resolve to either loopback address, and a browser that picks the one
    // not bound would show a connection error — so try both before giving up.
    const bound = await new Promise<boolean>((resolve) => {
      server.once('error', () => {
        server.listen(port, '::1', () => resolve(true)).once('error', () => resolve(false));
      });
      server.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (!bound) {
      server.close();
      return false;
    }
    // A sign-in listener must never be the thing that keeps the service process alive.
    server.unref();
    this.servers.set(port, server);
    return true;
  }

  /**
   * Arm the listener for one flow: its `state` is what tells two flows apart. `stateless`
   * says the provider echoed none back, so the flow has to be recognised without it.
   */
  expect(state: string, handler: CallbackHandler, stateless = false): void {
    this.waiting.push({ state, stateless, handler });
  }

  /** A flow that ended without a callback — completed, cancelled or expired. */
  forget(state: string): void {
    const index = this.waiting.findIndex((entry) => entry.state === state);
    if (index >= 0) this.waiting.splice(index, 1);
  }

  /** Stop listening. Only the tests call this: the service keeps its ports for its lifetime. */
  close(): void {
    for (const server of this.servers.values()) server.close();
    this.servers.clear();
    this.waiting.length = 0;
  }

  /**
   * Which flow a callback belongs to: the state it echoed, or — for a provider that echoes
   * none — the only flow that could have produced it. Nothing matched means a stale link.
   */
  private claim(state: string | undefined): CallbackHandler | undefined {
    const index = state
      ? this.waiting.findIndex((entry) => entry.state === state)
      : this.soleStateless();
    if (index < 0) return undefined;
    const [entry] = this.waiting.splice(index, 1);
    return entry.handler;
  }

  /** The one flow a stateless callback can belong to, or -1 when it is not clear which. */
  private soleStateless(): number {
    if (this.waiting.length === 1) return 0;
    const stateless = this.waiting.flatMap((entry, index) => (entry.stateless ? [index] : []));
    return stateless.length === 1 ? stateless[0] : -1;
  }

  private serve(request: IncomingMessage, response: ServerResponse): void {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const hit: LoginCallbackHit = {
      code: url.searchParams.get('code') ?? undefined,
      state: url.searchParams.get('state') ?? undefined,
      error: url.searchParams.get('error') ?? undefined,
      errorDescription: url.searchParams.get('error_description') ?? undefined,
    };
    // Browsers also ask for /favicon.ico here; nothing to say to that.
    if (!hit.code && !hit.error) {
      reply(response, 404, page('Nothing here', 'This address only answers a sign-in redirect.'));
      return;
    }
    const handler = this.claim(hit.state);
    if (!handler) {
      reply(
        response,
        400,
        page(
          'This sign-in link has expired',
          'Start the sign-in again from beeCode — the link it hands out only works once.',
        ),
      );
      return;
    }
    handler(hit);
    if (hit.error) {
      reply(
        response,
        200,
        page(
          'Sign-in not finished',
          'The provider did not complete it. Close this tab and try again from beeCode.',
        ),
      );
      return;
    }
    reply(
      response,
      200,
      page('Signed in to beeCode', 'You can close this tab and go back to beeCode.'),
    );
  }
}

/** The one page the browser shows: no scripts, no requests, nothing to click. */
function page(title: string, body: string): string {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    `<title>${title}</title><meta name="viewport" content="width=device-width,initial-scale=1">` +
    '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;' +
    'background:#1b1d23;color:#e6e8ef;font:15px/1.6 system-ui,-apple-system,Segoe UI,sans-serif}' +
    'main{max-width:32rem;padding:2rem 2.5rem;text-align:center}' +
    'h1{margin:0 0 .5rem;font-size:1.1rem;font-weight:600}p{margin:0;opacity:.75}</style>' +
    `</head><body><main><h1>${title}</h1><p>${body}</p></main></body></html>`
  );
}

function reply(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'close',
  });
  response.end(body);
}
