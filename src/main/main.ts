import { DesktopOutline } from './desktopOutline';
import { DesktopPresence } from './desktopPresence';
import { captureGpuInfo } from './gpuInfo';
import { app, BrowserWindow, dialog, globalShortcut, Menu, nativeImage, nativeTheme, net, Notification, protocol, session, shell, Tray } from 'electron';
import { USER_THEME_DIR } from '../shared/themes';
import { UPDATE_CHECK_INTERVAL_MS, UPDATE_REPO, formatUpdateSize, updateNotice } from '../shared/update';
import { UpdateChecker, githubJsonFetcher } from './updateCheck';
import { UpdateDownloader } from './updateDownload';
import { installLogTimestamps } from './appLog';
import type { RunNotice } from './runNotify';
import { ThemeRegistry } from './themeRegistry';
import { WindowTheme } from './windowTheme';
import { stat } from 'node:fs/promises';
import { appendFileSync, createReadStream, existsSync } from 'node:fs';
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { basename, extname, join, relative, resolve, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BrowserExecParams, BrowserState, DesktopMarkerParams } from '../shared/browser';
import { defaultConfig } from '../shared/defaults';
import type { BrowserConfig, ServiceEvent } from '../shared/protocol';
import { beeCodeHome, paths } from '../shared/tools';
import { MEDIA_TYPES, contentRange, parseRange } from './mediaRange';
import { BrowserHost } from './browser/host';
import { DesktopMarker } from './desktopMarker';
import { closeBrowserChoice, closeBrowserPrompt } from './browser/closePrompt';
import { pipeServiceEvents, registerIpc } from './ipc';
import { SLATE_LIVE_SCHEME_PRIVILEGES, SlateLiveHost, serveSlateLive } from './slate/host';
import type { SlateLiveDocument } from '../shared/slateSandbox';
import { WorkspaceTerminal } from './terminal';
import { createPluginHostBridge, type PluginHostBridge } from './pluginHost';
import { ServiceSupervisor } from './serviceSupervisor';
import { walletEnv } from './walletKey';
import { WhatsNew } from './whatsNew';
import { Onboarding } from './onboarding';

const isDev = process.env.NODE_ENV === 'development';
/**
 * `electron . --smoke` is the offline boot gate. It drives a real renderer, so the window
 * has to exist and paint — but it must never *appear*. A window that pops up over the
 * user's editors, takes the focus away from them, or stays parked on top when a probe hangs
 * is a bug in the gate, not an acceptable side effect of running it.
 */
const isSmoke = process.argv.includes('--smoke');
/**
 * `--capture-docs` drives the window for the README screenshots. Like the smoke gate it must
 * not stop on a dialog, so first-run setup reports itself done there too — a screenshot of a
 * grey wizard backdrop helps nobody.
 */
const isCapture = process.argv.some((arg) => arg.startsWith('--capture-docs'));
/**
 * The harness is not app code: it is its own bundle, `dist/smoke.js`, required by path at
 * runtime and only when `--smoke` is on the command line — no probe string, fixture or
 * assertion is part of `dist/main.js`, the one file that boots the app for every user.
 * `openSmokeRun()` then points the run at throwaway dirs, before anything reads
 * BEECODE_HOME or the workspace override just below.
 */
const smoke = isSmoke
  ? (require(join(__dirname, 'smoke.js')) as typeof import('./smoke'))
  : null;
const smokeRun = smoke?.openSmokeRun() ?? null;
/** Far enough off every monitor that a painted smoke window is never seen. */
const SMOKE_ORIGIN = -32000;
/**
 * The only workspace override is the environment. It is deliberately NOT `process.cwd()`:
 * in a packaged app that is the installation directory, and beeCode must never adopt it
 * silently. With no override the renderer shows the workspace setup step until the user
 * picks a folder (`workspace.set`).
 */
const workspace = process.env.BEECODE_WORKSPACE ?? '';
const distDir = __dirname;
const rendererDir = join(distDir, 'renderer');

// A privileged custom scheme gives the renderer a real, secure origin so the strict
// CSP ('self') in index.html actually applies — something file:// can never provide.
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  // A live slate is served from memory over its own privileged scheme, so it has a real
  // origin for its CSP to apply to and no filesystem reachability.
  SLATE_LIVE_SCHEME_PRIVILEGES,
]);

let mainWindow: BrowserWindow | null = null;

/** The palette catalogue: the shipped themes plus what the user dropped in their folder. */
const themeRegistry = new ThemeRegistry({ dir: join(beeCodeHome(), USER_THEME_DIR) });

/**
 * The colour-scheme choice, as the host remembers it.
 *
 * The renderer owns the choice — it is the one that paints the page — but it cannot reach
 * the window that exists before the page does. So the choice is mirrored to a file and read
 * back here, before the first window is created: that is what stops a light desktop opening
 * a dark window and flashing for the whole first paint. Module scope, because `showWindow()`
 * can recreate the window at any time after boot.
 */
const windowTheme = new WindowTheme({
  statePath: join(beeCodeHome(), 'window-theme.json'),
  systemPrefersDark: () => nativeTheme.shouldUseDarkColors,
  palettes: () => themeRegistry.snapshot,
});

/** The sandboxed page a *live* slate runs in — the only web contents a slate owns. */
let slateLiveHost: SlateLiveHost | null = null;
let tray: Tray | null = null;
let updates: UpdateChecker;
let downloads: UpdateDownloader;
let quitting = false;
/** Passed by the login item, so a reboot does not put a window in front of the user. */
const HIDDEN_FLAG = '--hidden';
let startHidden = true;
let supervisor: ServiceSupervisor;
let browserHost: BrowserHost | null = null;
let pluginHostBridge: PluginHostBridge | null = null;
/** Mirrors config.browser so the host can read it synchronously when it opens a tab. */
let browserConfig: BrowserConfig = defaultConfig().browser;

/**
 * Workspace the browser's cookie partition belongs to. Kept next to the config mirror so
 * the host can read it synchronously; a change resets the tabs into a fresh partition.
 */
let browserWorkspace = workspace;
/**
 * Sessions the service reports as working right now.
 *
 * The browser host asks this before flushing an inactive workspace's tabs to disk: waking a
 * tab reloads its url, and a reload mid-run would throw away the page an agent is filling in.
 */
const busySessions = new Set<string>();
/** Statuses that mean "this session may still touch its page". */
const SESSION_BUSY: ReadonlySet<string> = new Set(['thinking', 'running-tool', 'awaiting-approval']);

/**
 * The workspace terminal: the one place that spawns a shell. It is created with the app so
 * the renderer can read its state immediately, and it re-confines itself whenever the
 * configured workspace root changes.
 */
const terminal = new WorkspaceTerminal({
  root: workspace,
  onChange: (state) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('beecode:terminal-update', state);
    }
  },
});

// This process's stdout *is* the app log, so stamp every line before the first one is written
// (including the single-instance refusal just below).
installLogTimestamps();

app.setName('beeCode');

if (!app.requestSingleInstanceLock()) {
  // Silent exit here is confusing when a packaged build is already running, so say so.
  console.error('[beecode] another instance is already running - exiting this one');
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  void app.whenReady().then(bootstrap);
}

async function bootstrap(): Promise<void> {
  protocol.handle('app', async (request) => {
    const url = new URL(request.url);
    // The document pane's viewers (pictures, PDFs) load the file itself, not its bytes.
    if (url.pathname === '/file') return serveWorkspaceFile(request);
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
    const file = resolve(rendererDir, rel);
    const inside = !relative(rendererDir, file).startsWith('..') && !isAbsolute(relative(rendererDir, file));
    if (!inside) return new Response('forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });

  supervisor = new ServiceSupervisor({
    entry: join(distDir, 'service.js'),
    workspace,
    // The Safe Wallet seals every stored credential with this key; the key itself is wrapped
    // by the OS keychain (src/main/walletKey.ts) and only ever travels in the child env.
    env: await walletEnv(),
    log: (level, message) => {
      if (level === 'error') console.error('[service]', message);
      else if (level === 'warn') console.warn('[service]', message);
      else if (isDev) console.log('[service]', message);
    },
  });

  // The host is created before the IPC handlers so the renderer can drive the panel as
  // soon as it mounts, and it answers the service's host requests (the agent's browser tools).
  browserHost = createBrowserHost();
  // Mirror the service's session status so the host knows when a page is still being worked on.
  supervisor.on('event', (event) => {
    const serviceEvent = event as ServiceEvent | undefined;
    if (serviceEvent?.type !== 'session.status') {
      desktopPresence.handle(serviceEvent, busySessions.size > 0);
      return;
    }
    const { sessionId, status } = serviceEvent.payload;
    if (SESSION_BUSY.has(status)) busySessions.add(sessionId);
    else busySessions.delete(sessionId);
    desktopPresence.handle(serviceEvent, busySessions.size > 0);
  });
  // A service that stops or crashes reports no final status, so take the outline down here.
  supervisor.on('status', (status) => {
    if (status !== 'ready') desktopPresence.reset();
  });
  // Kept in a local too: the module-level binding is a mutable let, so it does not narrow
  // inside the callback below.
  const bridge = createPluginHostBridge();
  pluginHostBridge = bridge;
  // One marker window, reused for every click, so a marker never costs a window build.
  const marker = new DesktopMarker();
  app.once('before-quit', () => marker.dispose());
  supervisor.setHostHandler(async (method, params) => {
    // The desktop marker needs no browser, so it is answered before the browser guard below.
    if (method === 'desktop/marker') return await marker.show(params as DesktopMarkerParams);
    if (!browserHost) throw new Error('the internal browser is not available');
    if (method === 'pdf/open' || method === 'pdf/render') return bridge.exec(method, params);
    if (method === 'browser/exec') return browserHost.exec(params as BrowserExecParams);
    throw new Error(`unsupported host request: ${method}`);
  });

  // The document itself is fetched through the service, so the store's path guard stays
  // the single source of truth for what a slate is and which version is current.
  slateLiveHost = new SlateLiveHost({
    readSlate: async ({ sessionId, id, version, cwd }) => {
      const read = await supervisor.request('slate.read', {
        sessionId,
        id,
        ...(typeof version === 'number' ? { version } : {}),
        ...(cwd ? { cwd } : {}),
      });
      const doc: SlateLiveDocument = {
        text: read.content,
        version: read.version.n,
        origins: read.origins ?? [],
        live: read.live === true,
        ...(read.version.submit ? { submit: read.version.submit } : {}),
      };
      return doc;
    },
    // A form post travels the same route as the document it came from: through the
    // service, so the store stays the only judge of where a slate lives.
    recordSubmission: (params) =>
      supervisor.request('slate.submit', {
        sessionId: params.sessionId,
        id: params.id,
        version: params.version,
        submissionId: params.submissionId,
        payload: params.payload,
        ...(params.cwd ? { cwd: params.cwd } : {}),
      }),
    getWindow: () => mainWindow,
    onState: (state) => {
      const win = mainWindow;
      if (win && !win.isDestroyed()) win.webContents.send('beecode:slate-live-state', state);
    },
    // Marked-area feedback: the same landing as the browser dock, so the renderer turns both
    // into one message with the crops attached.
    onAnnotation: (event) => {
      const win = mainWindow;
      if (win && !win.isDestroyed()) win.webContents.send('beecode:slate-live-annotation', event);
    },
    log: (level, message) => {
      const line = level === 'info' ? console.log : level === 'warn' ? console.warn : console.error;
      line(message);
      // A live page that will not attach is otherwise only a blank pane: keep it in the log
      // the app already names in its own errors, so the next report can be read off disk.
      try {
        appendFileSync(
          join(beeCodeHome(), 'logs', 'service.log'),
          `[${new Date().toISOString()}] ${level.toUpperCase()} ${message}\n`,
          'utf8'
        );
      } catch {
        // No log directory yet: the console line above is all there is.
      }
    },
  });
  serveSlateLive(slateLiveHost);

  // The service's child process, Node boot and registry build are the long pole of a launch,
  // and none of the host wiring below — the update checker, the download store, the tray, the
  // window — needs it to be un-spawned. Kicked off here; awaited once the window exists.
  // The GPU is only visible from here, and the ASR capability probe (docs/asr-tiering.md)
  // reads it out of gpu.json. It has to be on disk before the service answers its first
  // transcription, or a slower machine would cache 'no GPU' for the life of the install.
  await captureGpuInfo((infoType) => app.getGPUInfo(infoType));
  const serviceBoot = supervisor.start();
  // The await is further down: a rejection in between must not surface as unhandled.
  void serviceBoot.catch(() => {});

  // One checker per run. It holds the status the badge renders and answers a repeated
  // question from what it last read; the request itself goes out over Electron's own network
  // stack, so a system proxy is honoured and the renderer needs no `connect-src`.
  updates = new UpdateChecker({
    currentVersion: app.getVersion(),
    fetchJson: githubJsonFetcher(
      (url, init) => net.fetch(url, init),
      `beeCode/${app.getVersion()} (+https://github.com/${UPDATE_REPO})`,
    ),
    onChange: (status) => {
      const win = mainWindow;
      if (win && !win.isDestroyed()) win.webContents.send('beecode:update-status', status);
    },
  });

  // The changelog of the build that is running, and the version this install last saw. A smoke
  // run reads both but never announces: the gate drives a real window and nothing may cover it.
  const whatsNew = new WhatsNew({
    changelogPath: join(distDir, 'CHANGELOG.md'),
    statePath: join(beeCodeHome(), 'ui-state.json'),
    currentVersion: app.getVersion(),
    quiet: isSmoke,
  });

  // Whether first-run setup already happened. Quiet when the app is being driven rather than
  // used: the smoke gate clicks through a real window and a screenshot run must not capture a
  // wizard backdrop, so both report setup as done. Its own file, so a hand-edited config cannot
  // claim setup was finished.
  const onboarding = new Onboarding({
    statePath: join(beeCodeHome(), 'onboarding.json'),
    currentVersion: app.getVersion(),
    quiet: isSmoke || isCapture,
  });

  // Decided before any window exists: the surface a BrowserWindow paints comes from here,
  // and native chrome — title bar, dialogs, scrollbars — follows `themeSource`, not tokens.
  await windowTheme.load();
  nativeTheme.themeSource = windowTheme.mode;

  // The download is the app's own job: the renderer is sandboxed and its document has no
  // connect-src, and the installer has to survive the window that asked for it. Every change
  // is pushed back so the badge can show progress; when the file is complete the installer
  // is started and the app quits rather than making the installer fight a running copy.
  downloads = new UpdateDownloader({
    dir: () => join(app.getPath('userData'), 'updates'),
    open: async (url) => {
      const response = await net.fetch(url);
      if (!response.ok || !response.body) throw new Error(`the download answered ${response.status}`);
      return response.body;
    },
    launch: (file) => {
      // Detached: the installer owns its own lifetime, and it must outlive this process.
      const child = spawn(file, [], { detached: true, stdio: 'ignore' });
      child.unref();
    },
    // An AppImage update replaces the running file instead of running an installer; a run
    // from an already-extracted folder (or a dev checkout) has no AppImage to replace.
    appImage: () => process.env.APPIMAGE || undefined,
    quit: () => app.quit(),
    openExternal: (url) => void shell.openExternal(url),
    onChange: (state) => {
      const win = mainWindow;
      if (win && !win.isDestroyed()) win.webContents.send('beecode:update-download', state);
    },
  });

  registerIpc({
    supervisor,
    getWindow: () => mainWindow,
    workspace,
    workspaceRoot: () => browserWorkspace || workspace,
    browseRoots,
    notify: showRunNotification,
    terminal,
    updates,
    downloads,
    whatsNew,
    onboarding,
    theme: windowTheme,
    themes: themeRegistry,
    browserCommand: (command) => browserHost?.command(command),
    slateLive: (command) => {
      const host = slateLiveHost;
      if (!host) return Promise.resolve({ visible: false, error: 'the live slate host is not ready' });
      return host.run(command);
    },
    configChanged: () => {
      void refreshBrowserConfig();
    },
    // A workspace switch reaches the service through `beecode:invoke`, so the browser has to be
    // told here: the download folder and the cookie partition both follow the workspace, and a
    // tab born in the previous one would otherwise keep answering "no workspace".
    workspaceChanged: () => {
      void refreshBrowserConfig();
    },
    restartService: async () => {
        await supervisor.stop();
      const ok = await supervisor.start();
      if (ok) await refreshBrowserConfig();
      return { ok };
    },
  });
  pipeServiceEvents({
    supervisor,
    getWindow: () => mainWindow,
    workspace,
    workspaceRoot: () => browserWorkspace || workspace,
    browseRoots,
    notify: showRunNotification,
    browserCommand: (command) => browserHost?.command(command),
    terminal,
    updates,
    downloads,
    whatsNew,
    theme: windowTheme,
    themes: themeRegistry,
    restartService: async () => ({ ok: false }),
  });

  createWindow();
  // No tray in a smoke run: the tray icon outlives the check, and a hung probe would leave
  // an icon behind that has to be hunted down instead of a window that can be closed.
  if (!isSmoke) createTray();
  scheduleUpdateChecks();

  // The background service starts independently of the window — closing the UI keeps
  // the agent runtime alive so long-running tasks and subagents are not interrupted.
  // Awaited, not re-started: `start()` spawns a fresh child on every call, so the boot
  // kicked off at the top of bootstrap is the one this gate waits on.
  const ok = await serviceBoot;
  if (ok) await refreshBrowserConfig();
  if (!ok) console.error('[main] agent service failed to start — see ~/.beecode/logs/service.log');

  if (isSmoke) {
    if (!smoke || !smokeRun) {
      // The harness is a separate bundle a packaged app does not carry: say so instead of
      // booting a normal window and letting the launcher time out with no report.
      console.error('[smoke] harness missing (dist/smoke.js) — run `npm run build` first');
      app.exit(1);
      return;
    }
    // A probe that throws used to leave the window open: the gate then hung for its full
    // 240 s timeout and wrote no report at all. runSmokeCheck cleans the throwaway dirs and
    // returns 1 in that case, so the exit code below is always the gate's verdict.
    const code = await smoke.runSmokeCheck(
      ok,
      {
        window: () => mainWindow,
        browserHost,
        terminal,
        supervisor,
        slateLiveHost: () => slateLiveHost,
        workspace: {
          get value(): string {
            return browserWorkspace;
          },
          set value(next: string) {
            browserWorkspace = next;
          },
        },
        setQuitting: () => {
          quitting = true;
        },
      },
      smokeRun,
    );
    app.exit(code);
    return;
  }

  // `--capture-docs[=<dir>]` regenerates the README screenshots (src/main/docsCapture.ts).
  const captureArg = process.argv.find((arg) => arg.startsWith('--capture-docs'));
  if (captureArg) {
    const outDir = captureArg.includes('=')
      ? resolve(captureArg.slice(captureArg.indexOf('=') + 1))
      : resolve(process.cwd(), 'docs', 'images');
    const { runDocsCapture } = await import('./docsCapture');
    const report =
      mainWindow && browserHost
        ? await runDocsCapture({ window: mainWindow, browser: browserHost, outDir })
        : { ok: false, images: [], hovered: false, errors: ['no window or browser host'] };
    console.log(`[docs] ${JSON.stringify(report, null, 2)}`);
    app.exit(report.ok ? 0 : 1);
    return;
  }

  globalShortcut.register('CommandOrControl+Alt+B', () => {
    if (mainWindow?.isVisible()) mainWindow.hide();
    else showWindow();
  });

  app.on('activate', () => showWindow());
}

/** Extensions a viewer may load straight from disk, with the type it must be served as. */
const VIEWABLE_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  // Audio and video: the renderer's players (docs/media-playback.md).
  ...MEDIA_TYPES,
};

let viewerRootCache: { at: number; roots: string[] } | undefined;
let browseRootCache: { at: number; roots: string[] } | undefined;

/**
 * Folders the renderer may still read and reveal when they are not the app workspace: the
 * folder each session was created in. The Files tab follows the session, and that folder can
 * be any folder the user picked as its working directory — so the host asks the service,
 * which owns the session store, rather than trusting a path the renderer sends.
 */
async function browseRoots(): Promise<string[]> {
  if (browseRootCache && Date.now() - browseRootCache.at < 1000) return browseRootCache.roots;
  const listed = await supervisor.request('workspace.browseRoots', {}).catch(() => undefined);
  const roots = (listed?.roots ?? [])
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry) => entry.length > 0);
  browseRootCache = { at: Date.now(), roots };
  return roots;
}

/**
 * Roots the viewers may read from: the workspace plus every read-only knowledge folder.
 * The service owns both settings; knowledge folders are read-only by policy, so serving
 * a picture or a PDF out of one widens nothing.
 */
async function viewerRoots(): Promise<string[]> {
  if (viewerRootCache && Date.now() - viewerRootCache.at < 1000) return viewerRootCache.roots;
  const config = await supervisor.request('config.get', {}).catch(() => undefined);
  const root = (config?.workspace.root ?? '').trim() || workspace;
  const knowledge = (config?.workspace.knowledge ?? []).map((folder) => folder.path);
  // The media folder the tools write to, plus a media output folder the user configured:
  // the library lists both, so the players must be able to play both (docs/media-playback.md).
  const output = (config?.media?.outputDir ?? '').trim();
  const media = [paths().media, output ? resolve(root || process.cwd(), output) : ''];
  // Plus every folder a session browses: the Files tab follows the session, which may sit
  // outside the app workspace (see browseRoots).
  const roots = [root, ...knowledge, ...media, ...(await browseRoots())]
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  viewerRootCache = { at: Date.now(), roots };
  return roots;
}

/**
 * Serve one workspace file to the renderer.
 *
 * A picture needs bytes for its <img> and Chromium's PDF viewer needs a real navigation,
 * so neither can travel through the text preview RPC. The route is deliberately narrow —
 * inside the workspace root or a knowledge folder only, and only for the types a viewer asks
 * for — so it cannot turn into a general file reader the renderer could abuse.
 */
async function serveWorkspaceFile(request: Request): Promise<Response> {
  const input = new URL(request.url).searchParams.get('path');
  if (!input) return new Response('missing path', { status: 400 });
  const file = resolve(input);
  const type = VIEWABLE_TYPES[extname(file).toLowerCase()];
  if (!type) return new Response('unsupported type', { status: 403 });
  const roots = await viewerRoots();
  if (roots.length === 0) return new Response('no workspace', { status: 409 });
  const allowed = roots.some((root) => {
    const inside = relative(resolve(root), file);
    return inside.length > 0 && !inside.startsWith('..') && !isAbsolute(inside);
  });
  if (!allowed) return new Response('forbidden', { status: 403 });

  // A clip is fetched with `Range` so a player can seek (src/main/mediaRange.ts): the slice
  // is read straight from disk, since a streamed body is the one thing `net.fetch` on a
  // file URL cannot slice.
  if (type.startsWith('audio/') || type.startsWith('video/')) {
    const size = await stat(file).catch(() => undefined);
    if (!size?.isFile()) return new Response('not found', { status: 404 });
    const range = parseRange(request.headers.get('range'), size.size);
    if (range === 'invalid') {
      return new Response('range not satisfiable', {
        status: 416,
        headers: { 'Content-Range': `bytes */${size.size}` },
      });
    }
    const headers: Record<string, string> = {
      'Content-Type': type,
      'Cache-Control': 'no-cache',
      'Accept-Ranges': 'bytes',
    };
    const stream = range
      ? createReadStream(file, { start: range.start, end: range.end })
      : createReadStream(file);
    const body = Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
    if (!range) return new Response(body, { status: 200, headers: { ...headers, 'Content-Length': String(size.size) } });
    return new Response(body, {
      status: 206,
      headers: {
        ...headers,
        'Content-Length': String(range.end - range.start + 1),
        'Content-Range': contentRange(range, size.size),
      },
    });
  }

  const source = await net.fetch(pathToFileURL(file).toString());
  if (!source.ok) return source;
  return new Response(source.body, {
    status: source.status,
    headers: { 'Content-Type': type, 'Cache-Control': 'no-cache' },
  });
}

function createWindow(): void {
  // Voice mode needs the microphone, and nothing else in the app does (docs/voice-mode.md).
  // The handler narrows exactly one permission — audio capture is granted to beeCode's own
  // origin and refused everywhere else — while the rest keep Electron's default. The browser
  // dock and the slates run in their own partitions with their own deny-all handlers.
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => {
    callback(permission !== 'media' || contents.getURL().startsWith('app://beecode'));
  });
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 980,
    minHeight: 620,
    show: false,
    // A smoke run paints off screen with no taskbar button: it still needs a display
    // surface, it does not need to be in the user's way.
    ...(isSmoke ? { x: SMOKE_ORIGIN, y: SMOKE_ORIGIN, skipTaskbar: true } : {}),
    backgroundColor: windowTheme.background,
    // The version rides in the title bar, so a bug report can name the build on screen.
    title: `beeCode ${app.getVersion()}`,
    autoHideMenuBar: true,
    icon: iconPath(),
    webPreferences: {
      preload: join(distDir, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Chromium's own PDF viewer is a plugin: without this the document pane can only
      // fall back to the extracted text of a PDF.
      plugins: true,
      spellcheck: false,
      // DevTools stay available so Developer mode can open the Console; the renderer only
      // exposes the action (button + Ctrl+Shift+I) when config.features.developerMode is on.
      devTools: true,
    },
  });

  // `showInactive` in a smoke run: no activation, no focus theft from whatever the user is
  // typing in, and no window at the front of the z-order.
  // A login start stays in the tray. Only the first window: opening it later must show it.
  const stayHidden =
    startHidden &&
    (process.argv.includes(HIDDEN_FLAG) ||
      (process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin));
  startHidden = false;
  mainWindow.once('ready-to-show', () => {
    if (isSmoke) mainWindow?.showInactive();
    else if (!stayHidden) mainWindow?.show();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('console-message', (event) => {
    if (isDev || event.level === 'error') console.log('[renderer]', event.message);
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('app://')) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    }
  });

  // Closing the window hides it to the tray; the service keeps running in the background.
  mainWindow.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  void mainWindow.loadURL('app://beecode/index.html');
}

/**
 * Reach the user while beeCode is not the window in front.
 *
 * The smoke run has no user and no notification daemon, so it stays silent; a click brings the
 * window back instead of leaving the user hunting for it.
 */
function showRunNotification(notice: RunNotice): void {
  if (isSmoke || !Notification.isSupported()) return;
  if (process.platform !== 'linux') {
    postRunNotification(notice);
    return;
  }
  void linuxNotificationServiceAvailable().then((available) => {
    if (available) postRunNotification(notice);
  });
}

function postRunNotification(notice: RunNotice): void {
  const note = new Notification({ title: notice.title, body: notice.body });
  note.on('click', () => {
    const win = mainWindow;
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  note.show();
}

let linuxNotificationProbe: Promise<boolean> | undefined;

/**
 * On Linux, Electron's notification path logs D-Bus errors and drops the notice when no
 * `org.freedesktop.Notifications` service exists. Probe the session bus once (cached) and skip
 * notifications unless that service is running or can be activated. Any probe failure counts as
 * unavailable.
 */
function linuxNotificationServiceAvailable(): Promise<boolean> {
  linuxNotificationProbe ??= new Promise<boolean>((resolve) => {
    if (!process.env.DBUS_SESSION_BUS_ADDRESS) return resolve(false);
    const service = 'org.freedesktop.Notifications';
    const gdbus = (...args: string[]) =>
      runCapture(spawn('gdbus', [
        'call', '--session',
        '--dest', 'org.freedesktop.DBus',
        '--object-path', '/org/freedesktop/DBus',
        '--method', ...args,
      ], { stdio: ['ignore', 'pipe', 'ignore'] }));
    void (async () => {
      const owned = await gdbus('org.freedesktop.DBus.NameHasOwner', service);
      if (owned?.includes('true')) return resolve(true);
      const activatable = await gdbus('org.freedesktop.DBus.ListActivatableNames');
      resolve(!!activatable?.includes(service));
    })();
  });
  return linuxNotificationProbe;
}

/** Resolve with the child's stdout on exit 0, or undefined on failure or a missing binary. */
function runCapture(child: ReturnType<typeof spawn>): Promise<string | undefined> {
  return new Promise((done) => {
    let out = '';
    child.stdout?.on('data', (chunk) => { out += String(chunk); });
    child.on('error', () => done(undefined));
    child.on('close', (code) => done(code === 0 ? out : undefined));
  });
}

/** Push browser panel state (open tabs, active tab, cursor) to the renderer. */
function sendBrowserState(state: BrowserState): void {
  const win = mainWindow;
  if (win && !win.isDestroyed()) win.webContents.send('beecode:browser-state', state);
}

/**
 * The internal browser is a main-process object: the service asks for actions over the
 * host channel and this is what answers them.
 */
function createBrowserHost(): BrowserHost {
  return new BrowserHost({
    getWindow: () => mainWindow,
    config: () => browserConfig,
    workspaceRoot: () => browserWorkspace,
    onState: sendBrowserState,
    // Hibernation waits for the session that opened a page to stop working, so a flush never
    // reloads the page out from under a run that is still filling it in.
    sessionBusy: (sessionId) => busySessions.has(sessionId),
    // The renderer turns a mark into a prompt; main only carries it across.
    onAnnotation: (event) => {
      const win = mainWindow;
      if (win && !win.isDestroyed()) win.webContents.send('beecode:browser-annotation', event);
    },
    // The tab-strip ✕ asks through a real dialog; the wording and the button-index to
    // decision mapping live in `closePrompt.ts`, so they stay testable without a window.
    askCloseBrowser: async (pages) => {
      const options = closeBrowserPrompt(pages);
      const win = mainWindow;
      const result = win && !win.isDestroyed()
        ? await dialog.showMessageBox(win, options)
        : await dialog.showMessageBox(options);
      return closeBrowserChoice(result.response);
    },
    log: (level, message) => console.log(`[${level}]`, message),
  });
}

async function refreshBrowserConfig(): Promise<void> {
  try {
    const config = await supervisor.request('config.get', {});
    if (config?.browser) browserConfig = { ...browserConfig, ...config.browser };
    if (config?.workspace) {
      const next = config.workspace.root?.trim() || workspace;
      // The terminal is confined to the same root the browser partitions by.
      terminal.setRoot(next);
      if (next !== browserWorkspace) {
        browserWorkspace = next;
        browserHost?.resetWorkspace();
      }
    }
  } catch {
    /* the defaults keep the browser usable while the service is starting */
  }
}

/**
 * Notice a newly published installer without being asked. It runs only in a packaged build —
 * a dev tree's version is not what users install — and `BEECODE_UPDATE_CHECK=force` turns it
 * on when the check itself is what is being exercised. Neither timer is allowed to keep the
 * app alive: an unanswered request must not outlive the window it was fetched for.
 */
function scheduleUpdateChecks(): void {
  if (!app.isPackaged && process.env.BEECODE_UPDATE_CHECK !== 'force') return;
  // The smoke run is an offline gate; a check that leaves the machine would be a flaky one.
  if (isSmoke) return;
  const later = (ms: number) => {
    (setTimeout(() => void updates.check(), ms) as unknown as { unref?: () => void }).unref?.();
  };
  // Late enough that the first screen and the service start are not competing with it.
  later(5000);
  const every = () => later(UPDATE_CHECK_INTERVAL_MS);
  (setInterval(every, UPDATE_CHECK_INTERVAL_MS) as unknown as { unref?: () => void }).unref?.();
}

/** A dialog that works with the window hidden — the tray can be used that way. */
async function notifyUpdate(title: string, detail: string, buttons: string[]): Promise<number> {
  const options = {
    type: 'info' as const,
    title: 'beeCode',
    message: title,
    detail,
    buttons,
    defaultId: 0,
    cancelId: buttons.length - 1,
    noLink: true,
  };
  const win = mainWindow;
  const result = win && !win.isDestroyed()
    ? await dialog.showMessageBox(win, options)
    : await dialog.showMessageBox(options);
  return result.response;
}

/**
 * "Check for updates" from the tray. A check the app schedules itself stays silent — nobody
 * asked it to interrupt — but this one was asked for, so both answers are spoken: an update
 * with a Download button, and "up to date" / the reason the check failed.
 */
async function checkForUpdatesFromMenu(): Promise<void> {
  const status = await updates.check(true);
  if (status.state === 'available') {
    const size = formatUpdateSize(status.release.asset?.size ?? 0);
    const detail = [
      `You are running ${status.version}.`,
      size ? `The published installer is ${size}.` : 'The release carries no installer yet.',
      '',
      'Downloading fetches the installer and checks it against the digest the release published before running it.',
    ].join('\n');
    if ((await notifyUpdate(`beeCode ${status.release.version} is available`, detail, ['Download', 'Later'])) === 0) {
      downloads.start(status.release);
    }
    return;
  }
  if (status.state === 'current') {
    await notifyUpdate(
      `beeCode ${status.version} is up to date`,
      `The latest published release is ${status.latest}.`,
      ['OK'],
    );
    return;
  }
  await notifyUpdate('Could not check for updates', updateNotice(status) ?? 'The check failed.', ['OK']);
}

const desktopOutline = new DesktopOutline();
const TRAY_TOOLTIP = 'beeCode — agentic desktop';

/** Tells the user when, and roughly what, the agent is doing on their desktop. */
const desktopPresence = new DesktopPresence({
  outline: (visible) => (visible ? desktopOutline.show() : desktopOutline.hide()),
  tooltip: (message) => tray?.setToolTip(message ? `beeCode: ${message}` : TRAY_TOOLTIP),
  notify: (message) => {
    // No tray (smoke runs, quitting) means no pop-ups either.
    if (!tray || tray.isDestroyed()) return;
    if (process.platform === 'win32') {
      tray.removeBalloon();
      tray.displayBalloon({ title: 'beeCode', content: message, noSound: true, respectQuietTime: true });
    } else if (Notification.isSupported()) {
      new Notification({ title: 'beeCode', body: message, silent: true }).show();
    }
  },
});

function createTray(): void {
  const image = nativeImage.createFromPath(iconPath());
  tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image.resize({ width: 16, height: 16 }));
  tray.setToolTip('beeCode — agentic desktop');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open beeCode', click: () => showWindow() },
      // Scheduled runs need the app running after a reboot. Electron has no login items on
      // Linux, and an unpackaged build would register the bare Electron binary.
      ...(app.isPackaged && process.platform !== 'linux'
        ? [
            {
              label: 'Start at login',
              type: 'checkbox' as const,
              checked: app.getLoginItemSettings({ args: [HIDDEN_FLAG] }).openAtLogin,
              click: (item: Electron.MenuItem) =>
                app.setLoginItemSettings({ openAtLogin: item.checked, args: [HIDDEN_FLAG] }),
            },
          ]
        : []),
      { label: 'Check for updates…', click: () => void checkForUpdatesFromMenu() },
      { label: 'Hide window', click: () => mainWindow?.hide() },
      { type: 'separator' },
      {
        label: 'Restart agent service',
        click: () => {
          void supervisor.stop().then(() => supervisor.start());
        },
      },
      {
        label: 'Open permissions folder',
        click: () => void shell.openPath(beeCodeHome()),
      },
      { type: 'separator' },
      {
        label: 'Quit beeCode',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
  tray.on('click', () => (mainWindow?.isVisible() ? mainWindow.hide() : showWindow()));
}

/**
 * The icon sits at `resources/icon.png` in the app root — beside `package.json` in a checkout
 * (where `__dirname` is `dist/`) and inside the packaged `app.asar`. Looking only under
 * `__dirname` produced an empty image, so the window and the tray silently fell back to the
 * executable's own icon.
 */
function iconPath(): string {
  const beside = join(distDir, 'resources', 'icon.png');
  if (existsSync(beside)) return beside;
  return join(app.getAppPath(), 'resources', 'icon.png');
}

/**
 * Headless-ish end-to-end check (`electron . --smoke`): boots the service, loads the
 * renderer and asserts the UI actually reached the service, then exits. Used to verify a
 * packaged build without a human clicking around.
 */

function showWindow(): void {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

app.on('before-quit', (event) => {
  if (quitting) return;
  quitting = true;
  event.preventDefault();
  void (async () => {
    globalShortcut.unregisterAll();
    browserHost?.dispose();
    pluginHostBridge?.closeViewers();
    terminal.dispose();
    await supervisor?.stop();
    desktopPresence.reset();
    tray?.destroy();
    app.exit(0);
  })();
});

app.on('window-all-closed', () => {
  // Tray-resident app: the window closing must not end the process on any platform.
});
