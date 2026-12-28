/**
 * The live slate host — the only place in beeCode where a slate's own scripts run.
 *
 * A Tier A slate is inert: its HTML is sanitised and the app's CSP forbids every
 * connection. A live slate (Tier B) is a real page, so it gets a real page's isolation:
 *
 *   - the document is served from memory over `slate://live/<session>/<id>/v<N>`, never
 *     from disk, so it has a proper origin but no filesystem reachability;
 *   - the slate's allowlist is baked into the response as a `content-security-policy`
 *     *header*, not a meta tag the document could rewrite or drop;
 *   - a per-slate in-memory partition, `sandbox: true` and **no preload**, so the page has
 *     no path to the bridge, the chat UI or the user's cookies;
 *   - permission requests, downloads, popups, webviews and redirects are all denied, and
 *     the only URL that may load or navigate is the exact hosted version.
 *
 * The bytes come from the service (`slate.read`), not from the filesystem: the store's path
 * guard stays the single source of truth for what a slate is and which version is current.
 */

import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  protocol,
  session,
  shell,
  WebContentsView,
  type BrowserWindow,
  type Session,
  type WebContents,
} from 'electron';
import { slateRuntimeAllowed } from './liveRuntime';
import {
  SLATE_LIVE_FILE_SESSION,
  SLATE_LIVE_FILE_VERSION,
  SLATE_LIVE_HOST,
  SLATE_LIVE_LIMITS,
  SLATE_LIVE_PARTITION_PREFIX,
  SLATE_LIVE_SCHEME,
  normaliseSlateOrigin,
  parseSlateLiveRuntimeUrl,
  parseSlateLiveSubmitUrl,
  parseSlateLiveUrl,
  slateLiveCsp,
  slateLiveUrl,
  type SlateLiveBounds,
  type SlateLiveCommand,
  type SlateLiveDocument,
  type SlateLiveState,
  type SlateLiveTarget,
} from '../../shared/slateSandbox';
import { SLATE_SUBMIT_LIMITS, type SlateSubmission, type SlateSubmitError, type SlateSubmitSchema } from '../../shared/slateSubmit';
import { attachStage, detachStage, stageCovered, stageRect } from '../nativeStage';
import { UI_RUNTIME_TEXT } from '../../shared/uiRuntimeBundle';
import { LiveNavigation } from './liveNav';
import { annotateSource, cancelAnnotateSource } from '../browser/annotator';
import { cropMarks } from '../browser/annotationShots';
import type { AnnotationDraft, AnnotationEvent } from '../../shared/browserAnnotation';

/**
 * The isolated world the annotator runs in.
 *
 * A slate's own scripts run in the main world, so they can neither reach the overlay nor restyle
 * it: the marking UI is invisible to the page being marked, exactly as it is in the browser dock.
 */
const SLATE_ANNOTATE_WORLD_ID = 1004;

export interface SlateLiveHostDeps {
  /** Read one version through the service — never from disk. */
  readSlate(params: {
    sessionId: string;
    id: string;
    version?: number;
    cwd?: string;
  }): Promise<SlateLiveDocument | undefined>;
  getWindow(): BrowserWindow | null;
  /** Called after every state change so the renderer can follow it. */
  onState?(state: SlateLiveState): void;
  /**
   * A finished mark: the areas the user drew on the live page, with their crops, or `ended` when
   * the mark went away without one. The same shape the browser dock gets.
   */
  onAnnotation?(event: AnnotationEvent): void;
  /** Something worth knowing that the user should not have to guess about. */
  log?(level: 'info' | 'warn' | 'error', message: string): void;
  /**
   * Hand one form post to the sink. It goes through the service, so the store stays the
   * only thing that decides where a slate lives and which version is current.
   */
  recordSubmission(params: {
    sessionId: string;
    id: string;
    version: number;
    submissionId: string;
    /** The page's `{ fields }` object, exactly as posted. */
    payload: unknown;
    cwd?: string;
  }): Promise<
    | { ok: true; submission: SlateSubmission; total: number }
    | { ok: false; errors: SlateSubmitError[] }
  >;
}

interface Hosted {
  url: string;
  text: string;
  origins: string[];
  /** Set when the page came from a plain file rather than a slate version. */
  filePath?: string;
  sessionId: string;
  id: string;
  version: number;
  /** The form this version declared; absent means no submit endpoint exists. */
  submit?: SlateSubmitSchema;
  /** Where the store should look when the session is not one the service knows. */
  cwd?: string;
}

export class SlateLiveHost {
  private view: WebContentsView | null = null;
  private hosted: Hosted | null = null;
  /** The document the external browser was given, which outlives the app's own view of it. */
  private externalDoc: Hosted | null = null;
  /** The loopback port that copy is served from, and the token that is the only way in. */
  private loopback: { server: Server; port: number; token: string } | null = null;
  private attached = false;
  /** An overlay covers the pane: the page is off the window, but still loaded. */
  private covered = false;
  private bounds: SlateLiveBounds = { x: 0, y: 0, width: 1, height: 1 };
  private state: SlateLiveState = { visible: false };
  /** The mark in progress, so a teardown can end it instead of leaving it hanging. */
  private annotation: { cancel(): void } | null = null;
  /** Which page the view is being sent to, and on whose behalf: see `LiveNavigation`. */
  private nav = new LiveNavigation();
  /** Partitions already hardened — `setPermissionRequestHandler` is per session, once. */
  private readonly hardened = new Set<string>();

  constructor(private readonly deps: SlateLiveHostDeps) {}

  getState(): SlateLiveState {
    return { ...this.state };
  }

  /**
   * What the window is painting right now: the last real rectangle, whether the view is on the
   * window, and whether an overlay is holding it off. Read-only — the boot smoke samples it.
   */
  boundsNow(): SlateLiveBounds & { attached: boolean; covered: boolean } {
    return { ...this.bounds, attached: this.attached, covered: this.covered };
  }

  /**
   * The one write path a slate has: its own form posting back to its own origin.
   *
   * It answers the page and nothing else — `{ ok: true, n }` or `{ ok: false, errors }` —
   * and only for the version that is actually hosted, so a page cannot post against a
   * schema the user never saw. Same origin means no token, no port and no CSRF surface:
   * nothing but this page can reach this URL.
   */
  private async handleSubmit(
    target: SlateLiveTarget,
    request: Request,
    headers: Record<string, string>,
    hosted: Hosted | null = this.hosted,
  ): Promise<Response> {
    const matches =
      hosted !== null &&
      target.sessionId === hosted.sessionId &&
      target.id === hosted.id &&
      target.version === hosted.version;
    if (!matches || !hosted?.submit) {
      return this.json(
        { ok: false, errors: [{ field: '', message: 'no live slate is hosted at this address' }] },
        404,
        headers,
      );
    }
    if (request.method !== 'POST') {
      return this.json(
        { ok: false, errors: [{ field: '', message: 'submit with POST' }] },
        405,
        headers,
      );
    }
    const declared = Number(request.headers.get('content-length') ?? 0);
    if (declared > SLATE_SUBMIT_LIMITS.bytes) {
      return this.json(
        { ok: false, errors: [{ field: '', message: 'the submission is too large' }] },
        413,
        headers,
      );
    }

    let parsed: { submissionId?: unknown; payload?: unknown };
    try {
      const body = await request.text();
      if (Buffer.byteLength(body, 'utf8') > SLATE_SUBMIT_LIMITS.bytes) {
        return this.json(
          { ok: false, errors: [{ field: '', message: 'the submission is too large' }] },
          413,
          headers,
        );
      }
      const raw = JSON.parse(body) as { submissionId?: unknown; fields?: unknown };
      parsed = { submissionId: raw?.submissionId, payload: { fields: raw?.fields } };
    } catch {
      return this.json(
        { ok: false, errors: [{ field: '', message: 'the submission is not JSON' }] },
        400,
        headers,
      );
    }

    const submissionId = typeof parsed.submissionId === 'string' ? parsed.submissionId : '';
    if (!submissionId) {
      return this.json(
        { ok: false, errors: [{ field: '', message: 'the submission needs an id' }] },
        400,
        headers,
      );
    }

    let result: Awaited<ReturnType<SlateLiveHostDeps['recordSubmission']>>;
    try {
      result = await this.deps.recordSubmission({
        sessionId: target.sessionId,
        id: target.id,
        version: target.version,
        submissionId,
        payload: parsed.payload,
        ...(hosted.cwd ? { cwd: hosted.cwd } : {}),
      });
    } catch (error) {
      return this.json(
        { ok: false, errors: [{ field: '', message: messageOf(error) }] },
        500,
        headers,
      );
    }
    if (!result.ok) return this.json({ ok: false, errors: result.errors }, 422, headers);
    return this.json({ ok: true, n: result.submission.n }, 200, headers);
  }

  private json(body: unknown, status: number, headers: Record<string, string>): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { ...headers, 'content-type': 'application/json; charset=utf-8' },
    });
  }

  /**
   * Answer one `slate://` request. Anything that is not the exact hosted version gets a
   * 404 with no body: the host serves what it was asked to show, not what a URL asks for.
   */
  handleRequest(request: Request): Response | Promise<Response> {
    return this.answer(request, this.hosted);
  }

  /**
   * Answer one request against one document.
   *
   * The app's own view and the external browser's copy are the same page, so they are the same
   * answer: same CSP, same allowlist, same submit endpoint — only the document differs, and the
   * browser's copy outlives the view the app had of it.
   */
  /**
   * The submit runtime a form-bearing page asks for by relative name.
   *
   * Served over the same origin as the page that wants it, and only while that page is the
   * one being hosted: a document that declared no form has nothing to run, so the path stays
   * dead for every other slate.
   */
  private handleRuntime(
    target: { sessionId: string; id: string },
    request: Request,
    headers: Record<string, string>,
    hosted: Hosted | null,
  ): Response {
    if (!slateRuntimeAllowed(target, request.method, hosted)) {
      return new Response('no submit runtime is served here', { status: 404, headers });
    }
    return new Response(UI_RUNTIME_TEXT, {
      status: 200,
      headers: { ...headers, 'content-type': 'text/javascript; charset=utf-8' },
    });
  }

  private answer(request: Request, hosted: Hosted | null): Response | Promise<Response> {
    const headers: Record<string, string> = {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    };
    const submitTarget = parseSlateLiveSubmitUrl(request.url);
    if (submitTarget) return this.handleSubmit(submitTarget, request, headers, hosted);
    const runtimeTarget = parseSlateLiveRuntimeUrl(request.url);
    if (runtimeTarget) return this.handleRuntime(runtimeTarget, request, headers, hosted);
    const target = parseSlateLiveUrl(request.url);
    const matches =
      target !== undefined &&
      hosted !== null &&
      target.sessionId === hosted.sessionId &&
      target.id === hosted.id &&
      target.version === hosted.version;
    if (request.method !== 'GET' || !matches || !hosted) {
      return new Response('no live slate is hosted at this address', { status: 404, headers });
    }
    return new Response(hosted.text, {
      status: 200,
      headers: {
        ...headers,
        'content-type': 'text/html; charset=utf-8',
        // The allowlist as a response header: the document cannot widen or remove it.
        'content-security-policy': slateLiveCsp(hosted.origins, { submit: Boolean(hosted.submit) }),
        'referrer-policy': 'no-referrer',
      },
    });
  }

  /** Run one command from the renderer. Never throws: a refusal becomes `state.error`. */
  async run(command: SlateLiveCommand): Promise<SlateLiveState> {
    switch (command.kind) {
      case 'show':
        return this.show(command);
      case 'showFile':
        return this.showFile(command);
      case 'bounds':
        this.setBounds(command.bounds);
        return this.getState();
      case 'annotate':
        this.setAnnotation(command.enabled);
        return this.getState();
      case 'external':
        return this.openExternal();
      case 'hide':
        return this.hide();
    }
  }

  async show(command: Extract<SlateLiveCommand, { kind: 'show' }>): Promise<SlateLiveState> {
    // A mark is drawn on one page: loading another replaces what the user was pointing at.
    this.cancelAnnotation();
    this.claimRunBounds(command.bounds);
    const target = { sessionId: command.sessionId, id: command.id };

    let doc: SlateLiveDocument | undefined;
    try {
      doc = await this.deps.readSlate({
        ...target,
        version: command.version,
        ...(command.cwd ? { cwd: command.cwd } : {}),
      });
    } catch (error) {
      return this.fail(command.id, `this slate could not be read: ${messageOf(error)}`);
    }
    if (!doc) return this.fail(command.id, 'this slate does not exist');
    // Belt and braces: the store already refuses a non-html live slate, and the consent
    // switch already withdrew these origins. Checked here because this is where it costs.
    if (!doc.live) return this.fail(command.id, 'this slate has no execution permission');
    // No such check on the origins themselves: a slate that reaches nothing is the most
    // common live slate — an interactive page that builds its DOM and keeps its state in the
    // document. What it may reach is decided by the CSP baked into the response above, so an
    // empty allowlist means the code runs and every connection is refused. Refusing to attach
    // it would have made the self-contained slate the only one that could not run.

    const url = slateLiveUrl(command.sessionId, command.id, doc.version);
    this.hosted = {
      url,
      text: doc.text,
      origins: doc.origins,
      ...target,
      version: doc.version,
      ...(doc.submit ? { submit: doc.submit } : {}),
      ...(command.cwd ? { cwd: command.cwd } : {}),
    };

    const view = this.ensureView(command.id);
    if (!view) return this.fail(command.id, 'there is no window to show this slate in');
    this.attach();
    this.state = {
      visible: this.attached,
      ...target,
      slateId: command.id,
      version: doc.version,
      url,
      origins: [...doc.origins],
    };
    this.publish();
    const seq = this.nav.begin(url);
    // This page is already on its way: it is the page that was asked for, and the navigation
    // in flight is the answer to this ask too.
    if (seq === null) return this.getState();

    try {
      await view.webContents.loadURL(url);
    } catch (error) {
      // A newer ask took the view over: this abort is not the answer to show.
      if (!this.nav.isCurrent(seq)) return this.getState();
      // A CSP refusal of the document itself shows up here; the page is not on screen.
      this.state = { ...this.state, visible: false, error: messageOf(error) };
      this.deps.log?.('error', `[slate] live page did not load: ${messageOf(error)}`);
      this.publish();
    } finally {
      this.nav.settle(seq, url);
    }
    return this.getState();
  }

  /**
   * Run a document tab's own HTML file.
   *
   * The page is served from memory on the same route as a slate version: it gets an origin,
   * no filesystem reachability, no preload and the same CSP. That last part is the honest
   * caveat — a file that loads a sibling `style.css`, `app.js` or an image will look
   * unstyled or half-empty here even though a browser shows it finished, because those files
   * are exactly what serving from memory refuses. What the page *may* reach is the allowlist
   * the user typed for this one run; empty means it can talk only to itself.
   */
  private async showFile(
    command: Extract<SlateLiveCommand, { kind: 'showFile' }>,
  ): Promise<SlateLiveState> {
    this.cancelAnnotation();
    this.claimRunBounds(command.bounds);
    const text = command.text;
    const id = slateFileLiveId(command.path, text);
    const target = { sessionId: SLATE_LIVE_FILE_SESSION, id, version: SLATE_LIVE_FILE_VERSION };
    if (!text.trim()) return this.fail(id, 'this file is empty — there is no page to run');
    if (text.length > SLATE_LIVE_LIMITS.textBytes) {
      return this.fail(id, 'this file is too large to run live');
    }
    let origins: string[];
    try {
      origins = (command.origins ?? []).map((origin) => normaliseSlateOrigin(origin));
    } catch (error) {
      return this.fail(id, messageOf(error));
    }
    if (origins.length > SLATE_LIVE_LIMITS.origins) {
      return this.fail(id, `a page may fetch from at most ${SLATE_LIVE_LIMITS.origins} origins`);
    }
    const url = slateLiveUrl(target.sessionId, id, target.version);
    this.hosted = { url, text, origins, ...target, filePath: command.path };

    const view = this.ensureView(id);
    if (!view) return this.fail(id, 'there is no window to show this page in');
    this.attach();
    this.state = {
      visible: this.attached,
      ...target,
      slateId: id,
      url,
      origins: [...origins],
      filePath: command.path,
    };
    this.publish();
    const seq = this.nav.begin(url);
    // Already on its way: this ask is answered by the navigation in flight.
    if (seq === null) return this.getState();

    try {
      await view.webContents.loadURL(url);
    } catch (error) {
      // A newer ask took the view over: this abort is not the answer to show.
      if (!this.nav.isCurrent(seq)) return this.getState();
      // A load that fails after the view is up is a page error, not a host crash: the body of
      // the document itself shows up here; the page is not on screen.
      this.state = { ...this.state, visible: false, error: messageOf(error) };
      this.deps.log?.('error', `[slate] live page did not load: ${messageOf(error)}`);
      this.publish();
    } finally {
      this.nav.settle(seq, url);
    }
    return this.getState();
  }

  hide(): SlateLiveState {
    this.cancelAnnotation();
    this.nav.abandon();
    this.detach();
    this.covered = false;
    this.hosted = null;
    this.state = { visible: false };
    this.publish();
    return this.getState();
  }

  /**
   * The hosted page's address for the user's own browser.
   *
   * `slate://` is this app's private scheme — no other browser resolves it — so the same
   * document is served again on a loopback port, behind a token in the path and with the CSP
   * it carries here: the browser gets the page under the same isolation, not a looser copy.
   * The copy outlives the app's own view of it (Stop, another tab) and dies with the app.
   */
  async externalUrl(): Promise<string> {
    const hosted = this.hosted;
    if (!hosted) throw new Error('there is no live page to open');
    this.externalDoc = hosted;
    const { port, token } = await this.loopbackServer();
    const url = new URL(hosted.url);
    return `http://127.0.0.1:${port}/${token}/${url.host}${url.pathname}`;
  }

  /**
   * Hand the live page to the browser the user already has. From then on the page is the
   * browser's business: this app keeps no handle on it, and Stop here does not close it.
   */
  async openExternal(): Promise<SlateLiveState> {
    try {
      await shell.openExternal(await this.externalUrl());
    } catch (error) {
      // A browser that would not start is no reason to take the live view away with it.
      this.deps.log?.('warn', `live slate could not be opened externally: ${messageOf(error)}`);
    }
    return this.getState();
  }

  /**
   * The loopback server the external browser reads from, started on first use.
   *
   * Bound to `127.0.0.1` on an ephemeral port, with the token in every path: a local process
   * that finds the port still has nothing, and what is behind the token is only the page this
   * app is already hosting — memory, no filesystem reach, the same allowlist.
   */
  private async loopbackServer(): Promise<{ port: number; token: string }> {
    if (this.loopback) return this.loopback;
    const token = randomBytes(16).toString('hex');
    const server = createServer((request, response) => {
      void this.answerLoopback(request, response, token);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    // Unref'd: the port is a convenience for the browser, not a reason to keep the app alive.
    server.unref();
    this.loopback = { server, port, token };
    return this.loopback;
  }

  /** One request from the external browser, answered as the page the app is hosting. */
  private async answerLoopback(
    request: IncomingMessage,
    response: ServerResponse,
    token: string,
  ): Promise<void> {
    const hosted = this.externalDoc;
    const path = (request.url ?? '/').split('?')[0];
    const parts = path.split('/').filter((part) => part.length > 0);
    // The token is the entire access check, and the document is the only thing behind it.
    if (!hosted || parts[0] !== token) {
      response.writeHead(404, { 'cache-control': 'no-store' });
      response.end();
      return;
    }
    const method = (request.method ?? 'GET').toUpperCase();
    try {
      // A copied buffer, so the body is ArrayBuffer-backed and reads as a form body here.
      const posted = method === 'POST' ? await readRequestBody(request) : undefined;
      const body = posted ? new Uint8Array(posted.byteLength) : undefined;
      if (posted && body) body.set(posted);
      const answer = await this.answer(
        new Request(`${SLATE_LIVE_SCHEME}://${parts.slice(1).join('/')}`, {
          method,
          ...(body ? { body } : {}),
        }),
        hosted,
      );
      response.writeHead(answer.status, Object.fromEntries(answer.headers.entries()));
      response.end(Buffer.from(await answer.arrayBuffer()));
    } catch {
      // The page is the browser's, not ours: a failure to answer is a 500 with no detail.
      response.writeHead(500, { 'cache-control': 'no-store' });
      response.end();
    }
  }

  /**
   * Take a run's own rectangle as the truth about whether the page may be on the window.
   *
   * `setBounds` decides "covered" from what the renderer reports, and a pane the user switched
   * away from keeps reporting an empty rectangle — its word for an overlay, which is why the
   * live page stands down while a dialog is open. That verdict outlived the pane: coming back
   * and pressing Run again found the host still believing something covered the page, so
   * `attach()` returned early and the run answered `visible: false` with no error, for good.
   * A run arrives with the rectangle of the surface that asked for it, so the verdict is taken
   * from that instead of from a report about a screen the user has already left.
   */
  private claimRunBounds(bounds: SlateLiveBounds): void {
    this.bounds = normaliseBounds(bounds);
    this.covered = stageCovered(this.bounds);
  }

  /**
   * Place the page — or take it off the window while something else is painted over it.
   *
   * The renderer reports a zero rectangle while an overlay (the Settings dialog, any modal)
   * covers the pane, and the view is native: it paints above the DOM, so leaving it attached
   * would put the page on top of the dialog. Detaching is the only way to let the dialog
   * through, and `hosted` is untouched, so the page is back exactly as it was once the
   * overlay closes.
   */
  setBounds(bounds: SlateLiveBounds): void {
    if (stageCovered(bounds)) {
      this.covered = true;
      this.detach();
      return;
    }
    this.covered = false;
    this.bounds = normaliseBounds(bounds);
    if (this.hosted) this.attach();
  }

  /** The window is closing: drop the view and forget the document. */
  dispose(): void {
    this.detach();
    const view = this.view;
    this.view = null;
    this.hosted = null;
    // The browser copy goes with the app: nothing should answer on that port afterwards.
    const loopback = this.loopback;
    this.loopback = null;
    this.externalDoc = null;
    if (loopback) {
      try {
        loopback.server.close();
      } catch {
        // It was never listening.
      }
    }
    this.state = { visible: false };
    if (view) {
      try {
        view.webContents.close();
      } catch {
        // Already gone with the window.
      }
    }
  }

  private fail(slateId: string, error: string): SlateLiveState {
    this.deps.log?.('error', `[slate] live page refused for ${slateId}: ${error}`);
    // A refusal replaces whatever was on its way: nothing is waited on any more, and the
    // address stays free for the next ask instead of looking like it is still loading.
    this.nav.abandon();
    this.detach();
    this.hosted = null;
    this.state = { visible: false, slateId, error };
    this.publish();
    return this.getState();
  }

  /* ---------------------------------------------------------------- annotations */

  /**
   * Marked-area feedback on the live page.
   *
   * A live slate is a page the user is looking at, so "this number is wrong" is worth pointing
   * at here exactly as it is in the internal browser. The page script is the browser dock's own,
   * injected into an isolated world; the crops come back through `onAnnotation`.
   *
   * `annotating` lives in the published state so the bar's button follows the page itself: an Esc
   * inside the page ends the mark, and the host says so.
   */
  private setAnnotation(enabled: boolean): void {
    if (!enabled) {
      const running = this.annotation !== null;
      this.cancelAnnotation();
      if (running) return; // the pending run reports its own `ended`
      this.setAnnotating(false);
      this.deps.onAnnotation?.({ kind: 'ended' });
      return;
    }
    this.cancelAnnotation();
    const view = this.view;
    if (!view || view.webContents.isDestroyed() || !this.attached || !this.state.visible) {
      // Nothing on screen to mark: answer at once rather than arming a button over nothing.
      this.deps.onAnnotation?.({ kind: 'ended' });
      return;
    }
    this.setAnnotating(true);
    void this.runAnnotation(view.webContents)
      .then((event) => {
        this.setAnnotating(false);
        this.deps.onAnnotation?.(event);
      })
      .catch(() => {
        this.setAnnotating(false);
        this.deps.onAnnotation?.({ kind: 'ended' });
      });
  }

  /** Drop the overlay and let the pending run answer. Safe to call when nothing is armed. */
  private cancelAnnotation(): void {
    const running = this.annotation;
    this.annotation = null;
    if (!running) return;
    running.cancel();
  }

  /**
   * Run one mark to its end. Never rejects: a lost overlay is an event, not an error.
   */
  private runAnnotation(contents: WebContents): Promise<AnnotationEvent> {
    return new Promise<AnnotationEvent>((resolve) => {
      let settled = false;
      const finish = (event: AnnotationEvent): void => {
        if (settled) return;
        settled = true;
        contents.off('did-start-navigation', onNavigate);
        if (this.annotation === runner) this.annotation = null;
        resolve(event);
      };
      // A page that navigates out from under the drag destroys the overlay mid-await and the
      // evaluation never settles: treat that as an abandoned mark rather than a pending one.
      const onNavigate = (): void => finish({ kind: 'ended' });
      contents.on('did-start-navigation', onNavigate);
      const runner = {
        cancel: () => {
          void this.runAnnotator(contents, cancelAnnotateSource()).catch(() => undefined);
          finish({ kind: 'ended' });
        },
      };
      this.annotation = runner;
      void this.runAnnotator<AnnotationDraft>(contents, annotateSource())
        .then((draft) => this.captureAnnotation(contents, draft))
        .then(finish)
        .catch((error) => {
          this.deps.log?.('warn', `[slate] annotation failed: ${messageOf(error)}`);
          finish({ kind: 'ended' });
        });
    });
  }

  /**
   * Evaluate page-side annotation code in its own world.
   *
   * `body` is written as a function body — the page scripts `return` their result — so it goes
   * inside a function rather than standing on its own. `userGesture` is on because the overlay
   * reads a real drag and draws a text input, and a page with no bridge and no agent world gets
   * its isolated world created here, once.
   */
  private async runAnnotator<T>(contents: WebContents, body: string): Promise<T> {
    return (await contents.executeJavaScriptInIsolatedWorld(
      SLATE_ANNOTATE_WORLD_ID,
      [{ code: `(function(){${body}})();` }],
      true,
    )) as T;
  }

  /**
   * Crop every marked area and turn the draft into one event.
   *
   * The page keeps its overlay up until this returns — dimming dropped, number badges kept — so
   * every crop carries the number the prompt refers to. A failed crop still sends the comment.
   */
  private async captureAnnotation(
    contents: WebContents,
    draft: AnnotationDraft,
  ): Promise<AnnotationEvent> {
    if (!draft.ok) return { kind: 'ended' };
    // A slate page rarely titles itself in a way a prompt can use, so name the surface when it
    // does not: the model should know what it is looking at.
    const marked = { ...draft, title: draft.title.trim() || this.annotationTitle() };
    const annotations = await cropMarks(contents, marked, {
      zoom: contents.getZoomFactor() || 1,
      origin: 'slate',
      ...(this.deps.log ? { log: this.deps.log } : {}),
    });
    // The overlay was kept for the crops; take it down now.
    void this.runAnnotator(contents, cancelAnnotateSource()).catch(() => undefined);
    return annotations.length ? { kind: 'ready', annotations } : { kind: 'ended' };
  }

  /** What to call the page in the prompt when it does not title itself. */
  private annotationTitle(): string {
    const state = this.state;
    if (state.filePath) return state.filePath.split(/[\\/]/).pop() ?? state.filePath;
    if (state.slateId) return `slate ${state.slateId} v${state.version}`;
    return state.url ?? '';
  }

  private setAnnotating(annotating: boolean): void {
    if ((this.state.annotating ?? false) === annotating) return;
    this.state = { ...this.state, annotating };
    this.publish();
  }

  private publish(): void {
    this.deps.onState?.(this.getState());
  }

  private attach(): void {
    const win = this.deps.getWindow();
    const view = this.view;
    if (!win || win.isDestroyed() || !view) return;
    // A covered page stays off the window until the overlay clears, otherwise adding it back
    // would put it on top of the dialog.
    if (this.covered) return;
    this.attached = attachStage(win, view);
    view.setBounds(this.bounds);
  }

  private detach(): void {
    const win = this.deps.getWindow();
    const view = this.view;
    if (view && win) detachStage(win, view);
    this.attached = false;
  }

  /**
   * One view, reused across slates: showing a second slate reloads the same sandboxed
   * page rather than leaving an old one alive somewhere off-screen.
   */
  private ensureView(slateId: string): WebContentsView | null {
    const win = this.deps.getWindow();
    if (!win || win.isDestroyed()) return null;
    const ses = this.harden(slateId);

    if (this.view && !this.view.webContents.isDestroyed()) {
      return this.view;
    }

    // A view that had to be made is a view that loaded nothing: no ask is on its way into
    // it, so the address must not look like it is already loading.
    this.nav.abandon();

    const view = new WebContentsView({
      webPreferences: {
        session: ses,
        // No preload, therefore no bridge: the page cannot even see `window.beeCode`.
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        webviewTag: false,
        spellcheck: false,
        devTools: false,
      },
    });
    view.setBackgroundColor('#00000000');
    view.setBounds(this.bounds);

    const wc = view.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (event, url) => {
      // `loadURL` of the hosted version is initiated here, so it does not reach this
      // handler; anything the page itself tries (including in-page links) is refused.
      if (!this.isHostedUrl(url)) event.preventDefault();
    });
    wc.on('will-redirect', (event, url) => {
      if (!this.isHostedUrl(url)) event.preventDefault();
    });
    wc.on('will-attach-webview', (event) => event.preventDefault());
    wc.on('render-process-gone', () => {
      this.state = { ...this.state, visible: false, error: 'the slate page stopped responding' };
      this.publish();
    });

    this.view = view;
    return view;
  }

  private isHostedUrl(url: string): boolean {
    const hosted = this.hosted;
    const target = parseSlateLiveUrl(url);
    return (
      target !== undefined &&
      hosted !== null &&
      target.sessionId === hosted.sessionId &&
      target.id === hosted.id &&
      target.version === hosted.version
    );
  }

  /**
   * A slate gets its own in-memory partition, hardened before a single byte is loaded:
   * every permission denied, every download refused.
   */
  private harden(slateId: string): Session {
    const partition = `${SLATE_LIVE_PARTITION_PREFIX}${slateId}`;
    const ses = session.fromPartition(partition, { cache: false });
    if (this.hardened.has(partition)) return ses;
    this.hardened.add(partition);

    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    ses.on('will-download', (event) => event.preventDefault());
    // No service workers or shared workers: a slate runs while it is on screen, and no
    // longer, so it must not be able to leave something running behind it.
    ses.setPreloads([]);
    // The scheme has to be handled by THIS session, not only by the default one. The live
    // view runs in its own partition, and `protocol.handle` from the electron module only
    // registers on the default session: without this line the navigation to
    // `slate://live/...` dies as ERR_FAILED (-2) before the handler is ever called, so the
    // page is never served — a blank pane that looks exactly like a slate with no scripts.
    ses.protocol.handle(SLATE_LIVE_SCHEME, (request) => this.handleRequest(request));
    return ses;
  }
}

function normaliseBounds(bounds: SlateLiveBounds): SlateLiveBounds {
  // Whole, non-negative pixels, with zeros preserved: a covered page keeps reporting its
  // real rectangle, and the covered flag — not a 1x1 clamp — decides attachment.
  return stageRect(bounds);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Wire the `slate://` scheme to a host. Called once, after `app.whenReady()`, because
 * `protocol.handle` refuses to register earlier.
 */
export function serveSlateLive(host: SlateLiveHost): void {
  protocol.handle(SLATE_LIVE_SCHEME, (request) => host.handleRequest(request));
}

/** The privileges the scheme needs, and deliberately nothing more. */
export const SLATE_LIVE_SCHEME_PRIVILEGES = {
  scheme: SLATE_LIVE_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    // The fetch API is on because a page has to reach its own origin to post a form; CORS
    // and service workers stay off, and `connect-src` is still the only way out — `'self'`
    // is added there for slates that declared a form, and for nothing else.
    supportFetchAPI: true,
    corsEnabled: false,
    allowServiceWorkers: false,
    bypassCSP: false,
  },
} as const;

/** The whole body of a replayed request, read before the page's own request is built. */
function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

/**
 * The id a plain file's page is served under.
 *
 * Derived from the path *and* the bytes, so the URL carries no folder and an edited file is a
 * different page: every run shows what the user just looked at, never an earlier version of it.
 */
function slateFileLiveId(path: string, text: string): string {
  return createHash('sha256')
    .update(path)
    .update('\n')
    .update(text)
    .digest('hex')
    .slice(0, 32);
}

export { SLATE_LIVE_HOST };
