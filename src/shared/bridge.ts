import type { AnnotationEvent } from './browserAnnotation';
import type { BrowserPanelApi } from './browser';
import type { SlateLiveBounds, SlateLiveState } from './slateSandbox';
import type { TerminalApi } from './terminal';
import type { WhatsNewView } from './changelog';
import type { OnboardingState } from './onboarding';
import type { UpdateDownloadState, UpdateStatus } from './update';
import type { ThemePalette } from './themePalette';
import type {
  BeeCodeConfig,
  PolicyDocument,
  RpcMethod,
  RpcRequests,
  ServiceEvent,
  ServiceHealth,
} from './protocol';

export interface AppInfo {
  name: string;
  version: string;
  electron: string;
  chrome: string;
  node: string;
  platform: NodeJS.Platform;
  /** `process.arch` of the host, so About can say which build of Electron is running. */
  arch: string;
  workspace: string;
  home: string;
  servicePid?: number;
}

/** Options for the native folder picker behind `pickDirectory`. */
export interface DirectoryPickerOptions {
  title?: string;
  /** Folder the dialog opens in; defaults to the app workspace. */
  defaultPath?: string;
}

/**
 * One application found on this computer, for the picker in the permission editor. The
 * name is what the user recognises (the Start Menu entry); the executable is the only
 * thing the policy can actually match on.
 */
export interface InstalledApp {
  /** Name shown in the list, e.g. "Microsoft Excel". */
  name: string;
  /** Program file name the policy matches, e.g. `excel.exe` (lower-cased). */
  exe: string;
  /** Full path of the program file, kept apart from the name only as a tooltip. */
  path?: string;
}

/** Options for the native save dialog behind `saveFile`. */
export interface SaveFileOptions {
  /** File name the dialog opens with — the tab already knows a sensible one. */
  suggestedName: string;
  /** UTF-8 text written to the chosen path. */
  content: string;
  /** Dialog title; defaults to `Save file`. */
  title?: string;
}

/** What `saveFile` did. A cancelled dialog is not an error. */
export interface SaveFileResult {
  saved: boolean;
  /** The path that was written, when `saved` is true. */
  path?: string;
}

/** Options for the native file picker behind `pickFiles`. */
export interface FilePickerOptions {
  title?: string;
  /** Folder the dialog opens in; defaults to the app workspace. */
  defaultPath?: string;
  /** Allow more than one file; defaults to true. */
  multiple?: boolean;
  /** Extension filter without dots, e.g. `['zip']`; omitted means every file. */
  extensions?: string[];
}

/** One file (or folder) copied into the workspace by a drag-and-drop. */
export interface CopiedFile {
  /** Absolute source path. */
  from: string;
  /** Destination path relative to the workspace root. */
  to: string;
  /** Set when an identical file was already in the target and no copy was made. */
  reused?: boolean;
}

/**
 * What an attach attempt resolved to: the paths the composer shows as chips, and what it
 * had to do to make them readable.
 */
export interface AttachmentImport {
  /** Paths to attach, in the order they came in — an outside file by its copy inside. */
  attachments: string[];
  /** Files brought into the workspace so the agent may read them. */
  copied: { from: string; to: string; reused: boolean }[];
  /** Paths left as they came, and why they may still be refused. */
  problems: { path: string; error: string }[];
}

/**
 * A file the clipboard carried as bytes rather than as a path — a screenshot, or an image
 * copied out of a browser. The renderer reads the bytes; the main process is what puts them
 * on disk, because it is the side with a file system.
 */
export interface PastedFile {
  /** The name the clipboard gave it, if any — a screenshot often has none. */
  name: string;
  /** Wire mime of the bytes (`image/png`), which decides the extension when there is no name. */
  mime: string;
  /** Raw base64, no `data:` prefix — the same shape `PromptImage` uses. */
  base64: string;
}

/** Best-effort result of copying dropped paths into the workspace. */
export interface CopyIntoWorkspaceResult {
  copied: CopiedFile[];
  /** Paths deliberately left alone, e.g. a file that already lives in the target. */
  skipped: string[];
  /** Per-path failures: one bad path never aborts the rest of the drop. */
  errors: Array<{ path: string; error: string }>;
}

export interface ServiceStatusPayload {
  supervisor: 'starting' | 'ready' | 'restarting' | 'stopped' | 'failed';
  health?: ServiceHealth;
  error?: string;
}

/** Methods the renderer is allowed to call. Everything else stays main-process only. */
export const RENDERER_METHODS: RpcMethod[] = [
  'app.hello',
  'service.health',
  'service.shutdown',
  'session.list',
  'session.create',
  'session.fork',
  'session.get',
  'session.touch',
  'session.delete',
  'session.prompt',
  'session.abort',
  'session.setMode',
  'session.setModel',
  'session.setCwd',
  'workspace.state',
  'workspace.set',
  'workspace.forget',
  'knowledge.add',
  'knowledge.addSource',
  'knowledge.remove',
  'knowledge.rename',
  'knowledge.mkdir',
  'knowledge.copy',
  'knowledge.sync',
  'wallet.list',
  'wallet.save',
  'wallet.remove',
  'wallet.test',
  // The assisted Microsoft 365 sign-in the SharePoint source form drives: the renderer starts the
  // flow, shows the code, and polls it — the OAuth details never leave the service.
  'sharepoint.signInStart',
  'sharepoint.signInPoll',
  'fs.list',
  'fs.read',
  'goal.set',
  'goal.clear',
  'todo.list',
  'agents.detect',
  'agents.save',
  'approval.respond',
  'policy.get',
  'policy.set',
  'config.get',
  'config.set',
  'models.list',
  'models.catalog',
  // Provider sign-in: the renderer starts a flow, shows the page and the code, and polls it —
  // what comes back is a credential and it stays in the service (service/providerLogin.ts).
  'login.list',
  'login.start',
  'login.poll',
  'login.complete',
  'login.cancel',
  'login.signOut',
  // The LLM access portal: read the key, endpoint and model list from a remote sign-in.
  'portal.status',
  'portal.sync',
  'audit.list',
  'audit.verify',
  'housekeeping.get',
  'housekeeping.run',
  'housekeeping.apply',
  'housekeeping.dismiss',
  'housekeeping.undismiss',
  'housekeeping.archive',
  'housekeeping.restore',
  'agents.list',
  'subagent.list',
  'subagent.cancel',
  'tools.list',
  'memory.list',
  'memory.reveal',
  'memory.acceptProposal',
  'memory.discardProposal',
  'mcp.list',
  'mcp.reload',
  'mcp.add',
  'mcp.verify',
  'mcp.fromSnippet',
  'mcp.remove',
  'skill.list',
  'skill.reload',
  'skill.install',
  'skill.remove',
  'skill.promote',
  'skill.read',
  'skill.author',
  'gallery.list',
  'gallery.detail',
  'gallery.install',
  'slate.list',
  'slate.read',
  'slate.remove',
  'slate.promote',
  'slate.package',
  'slate.diff',
  'slate.live',
  'plugin.list',
  'plugin.reload',
  'plugin.setEnabled',
  'plugin.install',
  'scheduler.list',
  'scheduler.remove',
  'scheduler.run',
  'scheduler.save',
  // Voice mode (docs/voice-mode.md): the composer microphone transcribes, the speaker plays a
  // reply. Both ride the media pipeline, so they are ordinary service calls.
  'media.voice',
  'media.voiceGallery',
  'media.voicePreview',
  // Media playback and the local toolchain (docs/media-playback.md).
  'media.library',
  'media.remove',
  'media.toolchain',
  'media.asr',
  'media.toolchain.install',
  'media.toolchain.remove',
  'media.transcribe',
  'media.speak',
  // The external `cua-driver` behind the `cua` desktop driver: the status Settings shows and
  // the install / update / reinstall / remove that upstream's installer runs — the output of
  // which streams to that card on `desktop.cua.progress`
  // (service/desktop/cuaRuntime.ts).
  'desktop.cua',
  'desktop.cua.run',
];

/**
 * The renderer's whole world: a typed RPC proxy plus event subscriptions.
 * `contextIsolation` is on and there is no Node integration in the window, so this
 * contextBridge surface is the only capability the UI has.
 */
/**
 * The live slate surface. Every call is fire-and-forget: the host is the only thing that
 * knows whether the page actually attached, so the answer arrives through `onState`.
 */
export interface SlateLiveApi {
  /**
   * Run a plain workspace HTML file in the same sandbox. The document is handed over as text,
   * so the page is served from memory and never reaches the folder it came from.
   */
  showFile(request: {
    path: string;
    text: string;
    origins?: string[];
    bounds: SlateLiveBounds;
  }): void;
  show(request: {
    sessionId: string;
    id: string;
    version?: number;
    cwd?: string;
    bounds: SlateLiveBounds;
  }): void;
  setBounds(bounds: SlateLiveBounds): void;
  hide(): void;
  /**
   * The same page in the user's own browser. No other browser resolves `slate://`, so the host
   * serves the document again on a loopback port behind a token and opens that address.
   */
  external(): void;
  /**
   * Put the live page into annotation mode: the user drags rectangles over it and says what is
   * wrong with each. The crops arrive on `onAnnotation`, never as a return value.
   */
  annotate(enabled: boolean): void;
  onState(listener: (state: SlateLiveState) => void): () => void;
  onAnnotation(listener: (event: AnnotationEvent) => void): () => void;
}

/**
 * First-run setup as the main process sees it: whether it already happened, and the three ways
 * that answer changes. The wizard itself is renderer code; this only carries the flag.
 */
export interface OnboardingApi {
  /** Read on start — `complete: false` is what opens the wizard. */
  state(): Promise<OnboardingState>;
  /** The user reached the last page and pressed the button. */
  complete(): Promise<OnboardingState>;
  /** The user closed the wizard: do not ask again, but remember it was not finished. */
  skip(): Promise<OnboardingState>;
  /** Settings → "Run setup again". */
  reset(): Promise<OnboardingState>;
}

export interface UpdateApi {
  /**
   * The last status the main process holds, without asking GitHub: the renderer asks once on
   * boot so a check that ran before the window was ready is not lost.
   */
  status(): Promise<UpdateStatus>;
  /** Ask now, ignoring the interval — what a person clicking "check for updates" means. */
  check(): Promise<UpdateStatus>;
  /**
   * Fetch the published installer in the background and run it. The main process streams the
   * asset into its own folder, reports progress over `onDownload`, then starts the installer
   * and quits — an installer cannot replace a copy of itself that is still running.
   */
  download(): Promise<UpdateDownloadState>;
  /** The download state the main process holds — for a window that opened mid-download. */
  downloadState(): Promise<UpdateDownloadState>;
  /** Run an installer that is already on disk (the retry after a failed launch). */
  install(): Promise<UpdateDownloadState>;
  /** The download progressed, finished, or failed. Returns an unsubscribe function. */
  onDownload(callback: (state: UpdateDownloadState) => void): () => void;
  /** A background check finished — the badge appears without the user doing anything. */
  onStatus(callback: (status: UpdateStatus) => void): void;
  /**
   * The changelog of the build that is running: the sections since the version this app last
   * ran, and the complete log behind them. `show` is true once per install or update, and
   * stays true until the version is acknowledged.
   */
  whatsNew(): Promise<WhatsNewView>;
  /** Remember that this version's changes have been put in front of the user. */
  markWhatsNewSeen(version: string): Promise<{ ok: boolean }>;
}

export interface BeeCodeBridge {
  appInfo(): Promise<AppInfo>;
  /**
   * Mirror the colour-scheme choice into the host, which paints the window *before* this page
   * exists — the next launch then opens in this scheme instead of flashing the default. The
   * choice is a mode or the id of a palette; the host answers with the one it kept.
   */
  themeMode(choice: string): Promise<string>;
  /**
   * The palette catalogue: the themes the app ships plus whatever the user put in their
   * theme folder. Asked for once at boot; the host caches the answer.
   */
  themes(): Promise<ThemePalette[]>;
  serviceStatus(): Promise<ServiceStatusPayload>;
  restartService(): Promise<{ ok: boolean }>;
  /** Toggle the Chromium developer tools (Console) for the app window. */
  openDevTools(): Promise<{ ok: boolean }>;
  invoke<M extends RpcMethod>(method: M, params: RpcRequests[M]['params']): Promise<RpcRequests[M]['result']>;
  getPolicy(): Promise<PolicyDocument>;
  savePolicy(policy: PolicyDocument): Promise<PolicyDocument>;
  getConfig(): Promise<BeeCodeConfig>;
  saveConfig(config: BeeCodeConfig): Promise<BeeCodeConfig>;
  pickDirectory(options?: DirectoryPickerOptions): Promise<string | undefined>;
  /**
   * Applications with a Start Menu entry, so nobody has to type an `.exe` name from
   * memory. Empty when the platform has no such catalogue.
   */
  listInstalledApps(): Promise<InstalledApp[]>;
  /** Native "choose a program" dialog; resolves to the picked path, or undefined if cancelled. */
  pickExecutable(options?: { title?: string }): Promise<string | undefined>;

  /**
   * Write text to a path the user picks in the native save dialog — the Download action
   * on a document tab. Cancelling resolves `{ saved: false }`.
   */
  saveFile(options: SaveFileOptions): Promise<SaveFileResult>;
  openExternal(url: string): Promise<void>;
  /** Put text on the clipboard through the main process — the path that works under WSL. */
  writeClipboardText(text: string): Promise<void>;
  /**
   * Put an image on the clipboard, given as a `data:` URL the renderer already holds. Resolves
   * false when main could not decode it as an image.
   */
  writeClipboardImage(dataUrl: string): Promise<boolean>;
  onEvent(listener: (event: ServiceEvent) => void): () => void;
  onServiceStatus(listener: (status: ServiceStatusPayload) => void): () => void;
  /**
   * The internal browser panel. The page itself is a sandboxed view owned by the main
   * process, so the renderer only reserves space for it and mirrors its state.
   */
  browser: BrowserPanelApi;

  /**
   * A live slate: a sandboxed page the main process serves from memory under the slate's
   * own allowlist. One at a time; the renderer reports the rectangle to fill.
   */
  slateLive: SlateLiveApi;

  /**
   * The workspace terminal. Unlike the browser view it lives entirely in the main process
   * and streams its scrollback back over IPC; the renderer only renders it.
   */
  updates: UpdateApi;

  onboarding: OnboardingApi;

  terminal: TerminalApi;

  /**
   * Native multi-select file picker for chat attachments. Returns absolute paths;
   * the renderer never learns anything else about the file system from this call.
   */
  pickFiles(options?: FilePickerOptions): Promise<string[]>;

  /**
   * Copy paths dropped onto the UI into the workspace (or one of its folders). The
   * copy happens in the main process: the renderer has no file-system access.
   */
  copyIntoWorkspace(paths: string[], targetDir?: string): Promise<CopyIntoWorkspaceResult>;
  /**
   * Attach files to the prompt: an outside file is copied into the workspace first, so
   * the turn does not open on a policy refusal. `readableRoots` are the extra places the
   * agent may read anyway (knowledge shelves, the session folder).
   */
  attachFiles(paths: string[], readableRoots?: string[]): Promise<AttachmentImport>;

  /**
   * Absolute paths of the dropped files. `File.path` is gone from the renderer, so the
   * preload resolves the paths with `webUtils.getPathForFile`.
   */
  pathsForFiles(files: File[]): string[];

  /**
   * Write pasted bytes — a screenshot has no path at all — into a scratch folder and answer
   * with the paths they landed on, ready for `attachFiles`. Nothing is attached yet.
   */
  savePastedFiles(files: PastedFile[]): Promise<string[]>;

  /**
   * Show a workspace path in the OS file manager: a folder opens there, a file is revealed
   * with its folder around it. The main process resolves nothing — the path is checked
   * against the open workspace and handed to the shell.
   */
  revealPath(path: string): Promise<void>;
}
