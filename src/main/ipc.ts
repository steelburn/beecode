import { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, nativeImage, nativeTheme, shell } from 'electron';
import { readdir, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { changesWorkspace, type BrowserPanelCommand } from '../shared/browser';
import type { SlateLiveCommand, SlateLiveState } from '../shared/slateSandbox';
import type { ThemeRegistry } from './themeRegistry';
import type { WindowTheme } from './windowTheme';
import {
  RENDERER_METHODS,
  type AppInfo,
  type InstalledApp,
  type FilePickerOptions,
  type SaveFileOptions,
  type SaveFileResult,
  type ServiceStatusPayload,
} from '../shared/bridge';
import type { BeeCodeConfig, PolicyDocument, RpcMethod, RpcRequests, ServiceEvent } from '../shared/protocol';
import { beeCodeHome } from '../shared/tools';
import type { ServiceSupervisor } from './serviceSupervisor';
import type { WorkspaceTerminal } from './terminal';
import { mayReveal, revealRoots } from './revealTargets';
import { RunNotifier, type RunNotice } from './runNotify';
import { copyIntoWorkspace, importAttachments } from './workspaceFiles';
import { coercePastedFiles, savePastedFiles } from './pastedFiles';
import type { UpdateChecker } from './updateCheck';
import type { UpdateDownloader } from './updateDownload';
import type { WhatsNew } from './whatsNew';
import type { Onboarding } from './onboarding';

export interface IpcDeps {
  supervisor: ServiceSupervisor;
  /** The one workspace terminal the renderer drives; it owns the child process. */
  terminal: WorkspaceTerminal;
  getWindow: () => BrowserWindow | null;
  /** The workspace folder this run started with; `workspaceRoot` is the live one. */
  workspace: string;
  /**
   * Folders the renderer may reveal beyond the workspace root: the folder each session was
   * created in. The Files tab follows the session, and that folder is not always the app
   * workspace, so the host asks the service rather than trusting a renderer path.
   */
  browseRoots: () => Promise<string[]>;
  /**
   * The workspace root right now. The user can pick or move the folder after launch, and every
   * path check has to follow it — otherwise reveal and copy refuse paths that are plainly inside.
   */
  workspaceRoot?: () => string;
  /** Raise a notice through the OS; the main process owns the Electron `Notification`. */
  notify?: (notice: RunNotice) => void;
  restartService: () => Promise<{ ok: boolean }>;
  /**
   * The one update checker for this run. It holds the status the renderer renders, so a
   * manual check and the background one cannot disagree about what is published.
   */
  updates: UpdateChecker;
  /**
   * The background installer download. It owns the file on disk and the launch that follows,
   * so the renderer only ever sees the state it pushes back.
   */
  downloads: UpdateDownloader;
  /** The bundled changelog and the version this user last saw. */
  whatsNew: WhatsNew;
  /** Whether first-run setup already happened. */
  onboarding: Onboarding;
  /**
   * The colour-scheme choice, mirrored from the renderer. The host needs it on disk because
   * the window it paints exists before the page that chose the scheme.
   */
  theme: WindowTheme;
  /** The palette catalogue the renderer picks its choice from. */
  themes: ThemeRegistry;
  /** Panel geometry and chrome commands for the internal browser view. */
  browserCommand: (command: BrowserPanelCommand) => void;
  /**
   * The live slate view: a sandboxed page shown on request. The renderer never holds a
   * handle to it, only the rectangle to fill and the state pushed back.
   */
  slateLive: (command: SlateLiveCommand) => Promise<SlateLiveState>;
  /** Called with the new config after a successful save, so the host can re-read the sandbox settings. */
  configChanged?: (config: BeeCodeConfig) => void;
  /**
   * The workspace folder moved. `workspace.set` / `workspace.forget` reach the service over
   * `beecode:invoke` instead of `config.set`, so this is the only way the main process hears
   * about them — and the internal browser's download folder and cookie partition follow the
   * workspace.
   */
  workspaceChanged?: () => void;
}

const allowed = new Set<string>(RENDERER_METHODS);

/* ------------------------------------------------ installed applications */

/**
 * The Start Menu scan is deliberately incremental and never load-bearing: one shortcut on
 * a dead network path must not keep the picker empty, so every entry that has been read is
 * published immediately and the caller only ever waits a bounded time.
 */
let installedAppsCache: { at: number; apps: InstalledApp[] } | undefined;
let installedAppsScan: Promise<void> | undefined;
const INSTALLED_APPS_TTL_MS = 5 * 60_000;
const INSTALLED_APPS_WALK_BUDGET_MS = 2500;
const INSTALLED_APPS_WAIT_MS = 3000;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Every application with a Start Menu shortcut, as `{ name, exe, path }`.
 *
 * The picker exists so nobody has to spell `excel.exe` from memory: the shortcut name is
 * the name the user knows, and the shortcut target is the program file a policy rule has
 * to name. Windows-only (`shell.readShortcutLink`); elsewhere the list stays empty and the
 * editor falls back to browsing for the program file.
 */
function scanInstalledApps(): Promise<void> {
  if (installedAppsScan) return installedAppsScan;
  installedAppsScan = (async () => {
    if (process.platform !== 'win32') {
      installedAppsCache = { at: Date.now(), apps: [] };
      return;
    }
    const roots = [process.env.ProgramData, process.env.APPDATA]
      .filter((base): base is string => Boolean(base))
      .map((base) => join(base, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
    const shortcuts: string[] = [];
    await Promise.race([
      (async () => {
        for (const root of roots) await collectShortcuts(root, shortcuts, 0);
      })(),
      delay(INSTALLED_APPS_WALK_BUDGET_MS),
    ]);

    const found = new Map<string, InstalledApp>();
    const publish = (): void => {
      installedAppsCache = {
        at: Date.now(),
        apps: [...found.values()].sort((a, b) => a.name.localeCompare(b.name)),
      };
    };
    for (const shortcut of shortcuts) {
      let target = '';
      try {
        target = shell.readShortcutLink(shortcut).target ?? '';
      } catch {
        // A broken or remote shortcut is simply not a program we can offer.
        continue;
      }
      if (!/\.exe$/i.test(target)) continue;
      const exe = basename(target).toLowerCase();
      // Nobody wants beeCode to click "setup" or "uninstall".
      if (/^(unins|uninstall|setup|update|updater)/i.test(exe)) continue;
      if (found.has(exe)) continue;
      found.set(exe, { name: basename(shortcut, '.lnk'), exe, path: target });
      publish();
    }
    publish();
  })().finally(() => {
    installedAppsScan = undefined;
  });
  return installedAppsScan;
}

/** Depth-limited walk: Start Menu trees are shallow, and a junction must not hang us. */
async function collectShortcuts(dir: string, out: string[], depth: number): Promise<void> {
  if (depth > 4) return;
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      // Reparse points can target an offline share; a shortcut list does not need them.
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await collectShortcuts(full, out, depth + 1);
      else if (/\.lnk$/i.test(entry.name)) out.push(full);
    }
  } catch {
    return;
  }
}

/** The cached catalogue, waiting at most `INSTALLED_APPS_WAIT_MS` for a cold scan. */
async function installedApps(): Promise<InstalledApp[]> {
  if (!installedAppsCache || Date.now() - installedAppsCache.at > INSTALLED_APPS_TTL_MS) {
    await Promise.race([scanInstalledApps(), delay(INSTALLED_APPS_WAIT_MS)]);
  }
  return installedAppsCache?.apps ?? [];
}

/**
 * IPC surface between the sandboxed renderer and the main process.
 * Every channel is explicit and the RPC proxy is allow-listed, so the UI cannot reach
 * service methods that are not meant for it.
 */
export function registerIpc(deps: IpcDeps): void {
  /** The live workspace root: what the renderer has open now, not what it had at launch. */
  const root = (): string => deps.workspaceRoot?.() || deps.workspace;

  ipcMain.handle('beecode:devtools-open', () => {
    const win = deps.getWindow() ?? BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    if (!win) return { ok: false };
    if (win.webContents.isDevToolsOpened()) win.webContents.closeDevTools();
    else win.webContents.openDevTools({ mode: 'detach' });
    return { ok: true };
  });

  ipcMain.handle('beecode:app-info', (): AppInfo => ({
    name: 'beeCode',
    version: app.getVersion(),
    electron: process.versions.electron ?? '',
    chrome: process.versions.chrome ?? '',
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    workspace: root(),
    home: beeCodeHome(),
    servicePid: deps.supervisor.pid,
  }));

  ipcMain.handle('beecode:service-status', async (): Promise<ServiceStatusPayload> => {
    const status: ServiceStatusPayload = { supervisor: deps.supervisor.status };
    if (deps.supervisor.status === 'ready') {
      try {
        status.health = await deps.supervisor.request('service.health', {});
      } catch (err) {
        status.error = err instanceof Error ? err.message : String(err);
      }
    }
    return status;
  });

  ipcMain.handle('beecode:restart-service', () => deps.restartService());

  // Fire-and-forget: the renderer reports where the browser surface sits and which tab the
  // user picked. State flows back on 'beecode:browser-state'.
  // A live slate runs a stranger's script, so only the app's top-level frame may drive it
  // — never a frame a page could embed. The answer arrives on 'beecode:slate-live-state'.
  ipcMain.on('beecode:slate-live', (event, command: SlateLiveCommand) => {
    if (event.senderFrame?.parent) return;
    if (!command || typeof command.kind !== 'string') return;
    void deps.slateLive(command).catch(() => undefined);
  });

  ipcMain.on('beecode:browser-command', (_event, command: BrowserPanelCommand) => {
    if (!command || typeof command.kind !== 'string') return;
    deps.browserCommand(command);
  });

  ipcMain.handle(
    'beecode:invoke',
    async (_event, payload: { method: RpcMethod; params: RpcRequests[RpcMethod]['params'] }) => {
      if (!payload || typeof payload.method !== 'string' || !allowed.has(payload.method)) {
        throw new Error(`renderer may not call "${String(payload?.method)}"`);
      }
      const result = await deps.supervisor.request(payload.method, payload.params as never);
      // Only after the service accepted it: a refused folder leaves the workspace untouched.
      if (changesWorkspace(payload.method)) deps.workspaceChanged?.();
      return result;
    },
  );

  // The renderer decides the scheme; the host owns the window. Recording the choice both
  // repaints the surface behind the page now and decides the one painted on the next launch.
  // The choice is a mode (`system`, `light`, `dark`) or the id of a palette: an id the
  // catalogue no longer holds reads as `system`, so a deleted theme is not a stuck window.
  ipcMain.handle('beecode:theme-mode', async (_event, choice: unknown) => {
    const background = await deps.theme.set(choice);
    nativeTheme.themeSource = deps.theme.mode;
    const win = deps.getWindow();
    if (win && !win.isDestroyed()) win.setBackgroundColor(background);
    return deps.theme.choice;
  });

  // The palette catalogue: the shipped themes plus the user's. Cheap — the registry caches,
  // and the renderer asks once at boot.
  ipcMain.handle('beecode:themes', () => deps.themes.list());

  ipcMain.handle('beecode:policy-get', () => deps.supervisor.request('policy.get', {}));

  ipcMain.handle('beecode:policy-set', (_event, policy: PolicyDocument) =>
    deps.supervisor.request('policy.set', { policy }),
  );

  ipcMain.handle('beecode:config-get', () => deps.supervisor.request('config.get', {}));

  ipcMain.handle('beecode:config-set', async (_event, config: BeeCodeConfig) => {
    const result = await deps.supervisor.request('config.set', { config });
    deps.configChanged?.(config);
    return result;
  });

  ipcMain.handle('beecode:pick-directory', async (_event, options?: { title?: string; defaultPath?: string }) => {
    const win = deps.getWindow();
    const dialogOptions = {
      title: options?.title ?? 'Choose a working directory',
      defaultPath: options?.defaultPath || root() || undefined,
      properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>,
    };
    const result = win ? await dialog.showOpenDialog(win, dialogOptions) : await dialog.showOpenDialog(dialogOptions);
    return result.canceled ? undefined : result.filePaths[0];
  });

  /**
   * Save dialog + write, for the Download action on a document tab. The renderer sends the
   * text it already has on screen and the user picks the destination, so nothing lands
   * anywhere they did not choose.
   */
  ipcMain.handle(
    'beecode:save-file',
    async (_event, options: SaveFileOptions): Promise<SaveFileResult> => {
      if (!options || typeof options.content !== 'string' || !options.suggestedName) {
        throw new Error('saveFile needs a suggestedName and content');
      }
      const owner = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      const dialogOptions = {
        title: options.title ?? 'Save file',
        defaultPath: options.suggestedName,
      };
      const { canceled, filePath } = owner
        ? await dialog.showSaveDialog(owner, dialogOptions)
        : await dialog.showSaveDialog(dialogOptions);
      if (canceled || !filePath) return { saved: false };
      await writeFile(filePath, options.content, 'utf8');
      return { saved: true, path: filePath };
    },
  );

  ipcMain.handle('beecode:list-installed-apps', () => installedApps());

  ipcMain.handle('beecode:pick-executable', async (_event, options?: { title?: string }) => {
    const filters =
      process.platform === 'win32'
        ? [{ name: 'Programs', extensions: ['exe'] }]
        : process.platform === 'darwin'
          ? [{ name: 'Applications', extensions: ['app'] }]
          : [];
    const dialogOptions: Electron.OpenDialogOptions = {
      title: options?.title ?? 'Choose the program to allow',
      properties: ['openFile'],
      ...(filters.length ? { filters } : {}),
      ...(process.platform === 'win32' ? { defaultPath: process.env.ProgramFiles ?? '' } : {}),
    };
    const win = BrowserWindow.getFocusedWindow();
    const result = win
      ? await dialog.showOpenDialog(win, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);
    return result.canceled ? undefined : result.filePaths[0];
  });

  // Is there a newer published installer? `force` is the difference between the background
  // check (which honours the six-hour interval) and a person clicking "check now".
  ipcMain.handle('beecode:update-check', async (_event, force?: boolean) =>
    deps.updates.check(force === true),
  );

  // Nothing here comes from the renderer: the release is the one this process fetched, so a
  // compromised renderer can neither point the download at another host nor run an installer
  // it chose itself. The download continues after the invoke has answered — progress arrives
  // over `beecode:update-download`.
  ipcMain.handle('beecode:update-download', async () => {
    const status = deps.updates.status;
    if (status.state !== 'available') return deps.downloads.status();
    return deps.downloads.start(status.release);
  });

  // A window that opened after the download began asks for the state it missed.
  ipcMain.handle('beecode:update-download-status', async () => deps.downloads.status());

  // Launch an installer that is already on disk, after a launch that failed.
  ipcMain.handle('beecode:update-install', async () => deps.downloads.install());

  // "What's new": the bundled changelog, cut at the version this install last ran. Both halves
  // are read here — the renderer gets no path it could swap for a different file.
  ipcMain.handle('beecode:whats-new', async () => deps.whatsNew.view());

  ipcMain.handle('beecode:whats-new-seen', async (_event, version?: string) =>
    deps.whatsNew.acknowledge(typeof version === 'string' ? version : undefined),
  );

  // First-run setup. Only the flag is kept here: the wizard is renderer code, but the answer
  // has to outlive the profile and the bundle that showed it.
  ipcMain.handle('beecode:onboarding-state', async () => deps.onboarding.state());

  ipcMain.handle('beecode:onboarding-complete', async () => deps.onboarding.complete());

  ipcMain.handle('beecode:onboarding-skip', async () => deps.onboarding.skip());

  ipcMain.handle('beecode:onboarding-reset', async () => deps.onboarding.reset());

  // Electron's own clipboard: works where the renderer's navigator.clipboard is refused (WSL).
  // Since Electron 44 the module mirrors the W3C API, so every write is a Promise.
  ipcMain.handle('beecode:clipboard-write-text', async (_event, text: string) => {
    if (typeof text !== 'string') throw new Error('clipboard text must be a string');
    await clipboard.writeText(text);
  });

  // The image twin of the text handler above: the renderer hands over a data URL it already
  // holds (a chat image, a screenshot), and main owns the clipboard write. Electron 44 dropped
  // `writeImage`, so the picture goes in as a PNG blob inside a ClipboardItem.
  ipcMain.handle('beecode:clipboard-write-image', async (_event, dataUrl: string) => {
    if (typeof dataUrl !== 'string') throw new Error('clipboard image must be a data URL');
    const image = nativeImage.createFromDataURL(dataUrl);
    if (image.isEmpty()) return false;
    const png = new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' });
    await clipboard.write([new ClipboardItem({ 'image/png': png })]);
    return true;
  });

  ipcMain.handle('beecode:open-external', async (_event, url: string) => {
    // Only http(s) — never let the page hand us a file:// or custom-scheme URI.
    if (!/^https?:\/\//i.test(url)) throw new Error('only http(s) links can be opened');
    await shell.openExternal(url);
  });
}

/** Forward service events to the renderer, dropping them when the window is gone. */
export function pipeServiceEvents(deps: Omit<IpcDeps, 'slateLive' | 'onboarding'>): void {
  /** The live workspace root: reveal and copy are checked against what is open right now. */
  const root = (): string => deps.workspaceRoot?.() || deps.workspace;

  // A run that stops working while beeCode is behind another window has to reach the user: the
  // in-app notice sits in a window they are not looking at.
  const notifier = new RunNotifier({
    isBackground: () => {
      const win = deps.getWindow();
      if (!win || win.isDestroyed()) return true;
      return !win.isVisible() || win.isMinimized() || !win.isFocused();
    },
    show: (notice) => deps.notify?.(notice),
  });

  deps.supervisor.on('event', (event) => {
    const win = deps.getWindow();
    if (win && !win.isDestroyed()) win.webContents.send('beecode:event', event);

    const serviceEvent = event as ServiceEvent | undefined;
    if (serviceEvent?.type === 'session.status') {
      notifier.observe(serviceEvent.payload.sessionId, serviceEvent.payload.status);
    }
    if (serviceEvent?.type === 'session.entry') {
      const { id, role, text } = serviceEvent.payload.entry;
      notifier.observeReply(id, role, text);
    }
  });

  // Terminal: one command at a time, always started inside the workspace root. Output is
  // pushed back over `beecode:terminal-update` rather than returned here, because a command
  // keeps producing lines long after the invoke has answered.
  // Multi-select file picker for chat attachments: the renderer only ever sees paths.
  ipcMain.handle('beecode:pick-files', async (_event, options?: FilePickerOptions) => {
    const win = deps.getWindow();
    const dialogOptions = {
      title: options?.title ?? 'Attach files to the prompt',
      filters: options?.extensions?.length
        ? [{ name: 'Supported', extensions: options.extensions }]
        : undefined,
      defaultPath: options?.defaultPath || root() || undefined,
      properties: (options?.multiple === false
        ? ['openFile']
        : ['openFile', 'multiSelections']) as Array<'openFile' | 'multiSelections'>,
    };
    const result = win
      ? await dialog.showOpenDialog(win, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);
    return result.canceled ? [] : result.filePaths;
  });

  // "Open in Explorer": the renderer names a path (the workspace root, a file it is showing,
  // or the memory notes folder) and the main process decides whether it may be shown. A path
  // outside the allowed roots is refused rather than opened, so a stale renderer cannot turn
  // this into an arbitrary file-manager launch.
  ipcMain.handle('beecode:reveal-path', async (_event, target: unknown): Promise<void> => {
    const workspace = root();
    const wanted = typeof target === 'string' && target.trim() ? target : workspace;
    const path = resolve(wanted);
    // The roots come from the host: the live workspace plus beeCode's own memory folder,
    // which is where user-scope notes live (outside every workspace by design), and the
    // folders the sessions browse (a session's folder can be another folder entirely).
    const sessionRoots = await deps.browseRoots().catch(() => [] as string[]);
    const roots = [...revealRoots(workspace), ...sessionRoots];
    if (!mayReveal(path, roots)) {
      throw new Error('that path is outside the workspace');
    }
    const info = await stat(path).catch(() => undefined);
    if (!info) throw new Error('that path has gone');
    // A folder is opened so its contents are visible; a file is revealed with its folder
    // around it, which is what "show me where this is" means for a file.
    if (!info.isDirectory()) {
      shell.showItemInFolder(path);
      return;
    }
    const failure = await shell.openPath(path);
    if (failure) throw new Error(failure);
  });

  // Chat attachments: a file from outside the workspace is copied in here, so the turn
  // opens with it in reach instead of on a policy refusal the model has to heal.
  ipcMain.handle(
    'beecode:attach-files',
    async (_event, payload: { paths?: unknown; readableRoots?: unknown }) =>
      importAttachments(
        Array.isArray(payload?.paths)
          ? payload.paths.filter((entry): entry is string => typeof entry === 'string')
          : [],
        root(),
        Array.isArray(payload?.readableRoots)
          ? payload.readableRoots.filter((entry): entry is string => typeof entry === 'string')
          : [],
      ),
  );

  // A paste of bytes (a screenshot has no path): written to a scratch folder here, so the
  // renderer can then attach it the same way a picked or dropped file is attached.
  ipcMain.handle('beecode:save-pasted-files', (_event, payload: unknown) =>
    savePastedFiles(coercePastedFiles(payload)),
  );

  // Drag-and-drop of files onto the window: copied here, where the file system is.
  ipcMain.handle('beecode:copy-to-workspace', (_event, payload: { paths?: unknown; targetDir?: unknown }) =>
    copyIntoWorkspace(
      Array.isArray(payload?.paths)
        ? payload.paths.filter((entry): entry is string => typeof entry === 'string')
        : [],
      root(),
      typeof payload?.targetDir === 'string' ? payload.targetDir : undefined,
    ),
  );

  ipcMain.handle('beecode:terminal-state', () => deps.terminal.state);
  ipcMain.handle('beecode:terminal-run', (_event, line: unknown) =>
    deps.terminal.run(typeof line === 'string' ? line : ''),
  );
  ipcMain.handle('beecode:terminal-cancel', () => deps.terminal.cancel());
  ipcMain.handle('beecode:terminal-clear', () => deps.terminal.clear());

  deps.supervisor.on('status', (status: string) => {
    const win = deps.getWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('beecode:service-status', { supervisor: status });
    }
  });
}
