import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { BrowserAnnotationEvent, BrowserState } from '../shared/browser';
import type {
  AttachmentImport,
  BeeCodeBridge,
  CopyIntoWorkspaceResult,
  FilePickerOptions,
  PastedFile,
  ServiceStatusPayload,
} from '../shared/bridge';
import type { TerminalState } from '../shared/terminal';
import type { AnnotationEvent } from '../shared/browserAnnotation';
import type { SlateLiveState } from '../shared/slateSandbox';
import type { UpdateDownloadState, UpdateStatus } from '../shared/update';
import type { RpcMethod, RpcRequests, ServiceEvent } from '../shared/protocol';

/**
 * Preload bridge. Runs sandboxed with contextIsolation: the page gets exactly the
 * functions below and nothing else — no `require`, no `process`, no direct IPC.
 */
const bridge: BeeCodeBridge = {
  appInfo: () => ipcRenderer.invoke('beecode:app-info'),

  themeMode: (choice) => ipcRenderer.invoke('beecode:theme-mode', choice),

  themes: () => ipcRenderer.invoke('beecode:themes'),

  serviceStatus: () => ipcRenderer.invoke('beecode:service-status'),

  restartService: () => ipcRenderer.invoke('beecode:restart-service'),

  invoke: <M extends RpcMethod>(method: M, params: RpcRequests[M]['params']) =>
    ipcRenderer
      .invoke('beecode:invoke', { method, params })
      .catch((error: unknown) => {
        throw new Error(ipcMessage(error));
      }),

  getPolicy: () => ipcRenderer.invoke('beecode:policy-get'),

  savePolicy: (policy) => ipcRenderer.invoke('beecode:policy-set', policy),

  getConfig: () => ipcRenderer.invoke('beecode:config-get'),

  saveConfig: (config) => ipcRenderer.invoke('beecode:config-set', config),

  openDevTools: () => ipcRenderer.invoke('beecode:devtools-open'),

  pickDirectory: (options) => ipcRenderer.invoke('beecode:pick-directory', options),

  saveFile: (options) => ipcRenderer.invoke('beecode:save-file', options),


  pickFiles: (options?: FilePickerOptions) => ipcRenderer.invoke('beecode:pick-files', options),
  listInstalledApps: () => ipcRenderer.invoke('beecode:list-installed-apps'),
  pickExecutable: (options?: { title?: string }) =>
    ipcRenderer.invoke('beecode:pick-executable', options),

  copyIntoWorkspace: (paths: string[], targetDir?: string): Promise<CopyIntoWorkspaceResult> =>
    ipcRenderer.invoke('beecode:copy-to-workspace', { paths, targetDir }),

  attachFiles: (paths: string[], readableRoots?: string[]): Promise<AttachmentImport> =>
    ipcRenderer.invoke('beecode:attach-files', { paths, readableRoots }),

  // Bytes the clipboard carried instead of a path: the main process owns the file system,
  // so it is the side that writes them down.
  savePastedFiles: (files: PastedFile[]): Promise<string[]> =>
    ipcRenderer.invoke('beecode:save-pasted-files', files),

  revealPath: (path: string): Promise<void> => ipcRenderer.invoke('beecode:reveal-path', path),

  // Runs in the isolated preload world, so the File objects handed over by the page
  // still resolve to real paths; the renderer itself has no such API.
  pathsForFiles: (files: File[]) =>
    files
      .map((file) => {
        try {
          return webUtils.getPathForFile(file);
        } catch {
          return "";
        }
      })
      .filter((path) => path.length > 0),

  openExternal: (url: string) => ipcRenderer.invoke('beecode:open-external', url),

  writeClipboardText: (text: string) => ipcRenderer.invoke('beecode:clipboard-write-text', text),
  writeClipboardImage: (dataUrl: string) => ipcRenderer.invoke('beecode:clipboard-write-image', dataUrl),

  onEvent: (listener: (event: ServiceEvent) => void) => {
    const handler = (_e: unknown, event: ServiceEvent) => listener(event);
    ipcRenderer.on('beecode:event', handler);
    return () => ipcRenderer.removeListener('beecode:event', handler);
  },

  onServiceStatus: (listener: (status: ServiceStatusPayload) => void) => {
    const handler = (_e: unknown, status: ServiceStatusPayload) => listener(status);
    ipcRenderer.on('beecode:service-status', handler);
    return () => ipcRenderer.removeListener('beecode:service-status', handler);
  },

  // The browser view is not in this document: it is a WebContentsView the main process
  // positions over the rectangle the renderer reports. Commands and geometry go one way,
  // state comes back the other.
  browser: {
    onAnnotation: (listener) => {
      const handler = (_e: unknown, event: BrowserAnnotationEvent) => listener(event);
      ipcRenderer.on('beecode:browser-annotation', handler);
      return () => ipcRenderer.removeListener('beecode:browser-annotation', handler);
    },
    setBounds: (bounds) => ipcRenderer.send('beecode:browser-command', { kind: 'set-bounds', bounds }),

    command: (command) => ipcRenderer.send('beecode:browser-command', command),

    onState: (listener: (state: BrowserState) => void) => {
      const handler = (_e: unknown, state: BrowserState) => listener(state);
      ipcRenderer.on('beecode:browser-state', handler);
      return () => ipcRenderer.removeListener('beecode:browser-state', handler);
    },
  },

  // A live slate is a sandboxed page, not part of this document: the renderer asks for
  // it, keeps its rectangle current, and reads back whether it is actually on screen.
  slateLive: {
    show: (request) => ipcRenderer.send('beecode:slate-live', { kind: 'show', ...request }),

    // A document tab's own .html file: the same host and the same sandbox, given the text
    // instead of the path so the page cannot reach the folder it came from.
    showFile: (request) => ipcRenderer.send('beecode:slate-live', { kind: 'showFile', ...request }),

    setBounds: (bounds) => ipcRenderer.send('beecode:slate-live', { kind: 'bounds', bounds }),

    hide: () => ipcRenderer.send('beecode:slate-live', { kind: 'hide' }),

    // The page in the user's own browser, over a loopback address the host hands out.
    external: () => ipcRenderer.send('beecode:slate-live', { kind: 'external' }),

    // Mark an area of the live page and say what is wrong with it; the crops come back on
    // `onAnnotation`, never as a return value.
    annotate: (enabled) => ipcRenderer.send('beecode:slate-live', { kind: 'annotate', enabled }),

    onState: (listener: (state: SlateLiveState) => void) => {
      const handler = (_e: unknown, state: SlateLiveState) => listener(state);
      ipcRenderer.on('beecode:slate-live-state', handler);
      return () => ipcRenderer.removeListener('beecode:slate-live-state', handler);
    },

    onAnnotation: (listener: (event: AnnotationEvent) => void) => {
      const handler = (_e: unknown, event: AnnotationEvent) => listener(event);
      ipcRenderer.on('beecode:slate-live-annotation', handler);
      return () => ipcRenderer.removeListener('beecode:slate-live-annotation', handler);
    },
  },

  // Is there a newer published installer? The question is asked in the main process — this
  // document's CSP has no connect-src, and opening the download needs the shell.
  // First-run setup: the wizard is renderer code and this is only the before/after flag it
  // reads on start and writes when it ends. It lives in the main process because the answer
  // has to survive a wiped profile and a reinstall of the renderer bundle.
  onboarding: {
    state: () => ipcRenderer.invoke('beecode:onboarding-state'),

    complete: () => ipcRenderer.invoke('beecode:onboarding-complete'),

    skip: () => ipcRenderer.invoke('beecode:onboarding-skip'),

    reset: () => ipcRenderer.invoke('beecode:onboarding-reset'),
  },

  updates: {
    status: () => ipcRenderer.invoke('beecode:update-check', false),

    check: () => ipcRenderer.invoke('beecode:update-check', true),

    download: () => ipcRenderer.invoke('beecode:update-download'),

    downloadState: () => ipcRenderer.invoke('beecode:update-download-status'),

    install: () => ipcRenderer.invoke('beecode:update-install'),

    onDownload: (listener: (state: UpdateDownloadState) => void) => {
      const handler = (_e: unknown, state: UpdateDownloadState) => listener(state);
      ipcRenderer.on('beecode:update-download', handler);
      return () => ipcRenderer.removeListener('beecode:update-download', handler);
    },

    onStatus: (listener: (status: UpdateStatus) => void) => {
      const handler = (_e: unknown, status: UpdateStatus) => listener(status);
      ipcRenderer.on('beecode:update-status', handler);
      return () => ipcRenderer.removeListener('beecode:update-status', handler);
    },

    // The changelog ships with the app, so this reads a file the main process owns rather
    // than anything the renderer could point somewhere else.
    whatsNew: () => ipcRenderer.invoke('beecode:whats-new'),

    markWhatsNewSeen: (version: string) => ipcRenderer.invoke('beecode:whats-new-seen', version),
  },

  // The terminal is a main-process command runner: fire a command, then follow the state
  // it pushes back. Nothing is spawned from here — the renderer is sandboxed.
  terminal: {
    state: () => ipcRenderer.invoke('beecode:terminal-state'),

    run: (command: string) => ipcRenderer.invoke('beecode:terminal-run', command),

    cancel: () => ipcRenderer.invoke('beecode:terminal-cancel'),

    clear: () => ipcRenderer.invoke('beecode:terminal-clear'),

    onState: (listener: (state: TerminalState) => void) => {
      const handler = (_e: unknown, state: TerminalState) => listener(state);
      ipcRenderer.on('beecode:terminal-update', handler);
      return () => ipcRenderer.removeListener('beecode:terminal-update', handler);
    },
  },
};

contextBridge.exposeInMainWorld('beeCode', bridge);

/**
 * Electron prefixes everything a main-process handler throws with
 * `Error invoking remote method 'beecode:invoke': Error: `. The renderer prints that text
 * verbatim under a field or in the note of a card, so the wrapper comes off once, here, and
 * every surface that shows an error gets the sentence the service meant.
 */
function ipcMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const stripped = raw
    .replace(/^Error invoking remote method '[^']*':\s*/, '')
    .replace(/^(?:Error:\s*)+/, '')
    .trim();
  return stripped || raw;
}
