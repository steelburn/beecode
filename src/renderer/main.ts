import { diffConfig, dropHistory, recordChange, revertChanges } from './configHistory';
import { dropPolicyHistory, recordPolicyChange, restoredAccess, revertPolicy } from './policyHistory';
import type { BrowserAnnotation } from '../shared/browserAnnotation';
import { annotationsPromptText } from '../shared/browserAnnotation';
import type { AppInfo, AttachmentImport, BeeCodeBridge, ServiceStatusPayload } from '../shared/bridge';
import { clipboardFiles, partitionAttached, pastedPictures, splitPastedFiles } from './pasteFiles';
import type { PastedImage } from './pasteFiles';
import { attachmentLabel } from '../shared/attachmentPaths';
import type { WhatsNewView } from '../shared/changelog';
import { updateNotice, type UpdateDownloadState, type UpdateStatus } from '../shared/update';
import { paintUpdateBadge, renderUpdateSection } from './updateBadge';
import { REPO_URL, renderAbout } from './aboutPanel';
import { openMcpSetupWizard } from './mcpWizard';
import { bootPhase, bootPlaceholder, timeoutSurvives } from './bootPhase';
import { openSkillInstallWizard } from './skillWizard';
import {
  galleryProgress,
  renderGalleryCard,
  type GalleryCardCallbacks,
  type GalleryListQuery,
} from './galleryPanel';
import { mediaToolchainProgress } from './mediaToolchainPanel';
import { cuaDriverProgress } from './cuaDriverCard';
import type { CuaDriverOperation } from '../shared/protocol';
import {
  type ChatVerbosity,
  type ChatVerbosityControl,
  readChatVerbosity,
  toolCardVisible,
  writeChatVerbosity,
} from './chatVerbosity';
import { turnActivityClock, turnActivityLabel } from './turnActivity';
import { buildToolResultCard, toolEntryHasMedia } from './toolCard';
import { entryNeedsBody } from './transcriptEntry';
import { renderHelpCard } from './helpPanel';
import {
  closeWhatsNew,
  isWhatsNewOpen,
  paintWhatsNewDownload,
  presentWhatsNew,
  whatsNewForInstall,
  whatsNewForLog,
  whatsNewForRelease,
  type WhatsNewElements,
  type WhatsNewModel,
} from './whatsNew';
import { AGENT_MODES, MODE_LABELS, describeMode } from '../shared/modes';
import { manualModelPreset, manualModelProblem, modelReady } from '../shared/onboarding';
import type {
  AgentInfo,
  ApprovalRequest,
  LoginProviderId,
  MediaVoiceState,
  ArchivedGoal,
  AuditEntry,
  AuditVerifyResult,
  BeeCodeConfig,
  CliAgentEntry,
  PolicyDocument,
  Schedule,
  ScheduleInput,
  SessionGoal,
  ArchivedSession,
  SessionSnapshot,
  SessionStatus,
  SessionSummary,
  PluginInfo,
  SkillInfo,
  SkillInstallInput,
  McpServerStatus,
  MemoryListing,
  SubagentRunInfo,
  TodoItem,
  ToolInfo,
  TranscriptAction,
  TranscriptEntry,
  WorkspaceState,
  GalleryKind,
  GalleryItem,
  GallerySource,
  McpServerConfig,
  SlateDelta,
  SlateRef,
  SlateSummary,
  WalletEntryInput,
  WalletEntryView,
  WalletTestResult,
} from '../shared/protocol';
import { slateCardVersionLabel, slateRefOf } from './slateRef';
import { applySlateDelta, clearLiveSlates, liveSlateList, type LiveSlates } from './slateLive';
import { applyLiveSlates } from './slateGallery';
import { sameTabCounts, sessionTabCounts } from './sessionMarks';
import { decorateCopyables } from './copyables';
import { notify } from './notification';
import { statusRoute, type StatusLevel } from './status';
import {
  createdSlates,
  SLATE_NOTICE_MS,
  SLATE_PULSE_MS,
  slateCreatedNotice,
} from './slateNotice';
import type { SlateDiff } from '../shared/slateDiff';
import { slateDocFromPath, slateExportName } from './slateDoc';
import { copyText } from './clipboard';
import type { DocTab } from './docTabs';
import { GALLERY_TAB, HELP_TAB, VOICES_TAB, activeDoc, SLATE_TAB } from './docTabs';
import { readGalleryOpen, readGalleryReturn, writeGalleryOpen, writeGalleryReturn } from './galleryTab';
import { voiceGalleryPage } from './voicesPage';
import { readVoicesOpen, readVoicesReturn, writeVoicesOpen, writeVoicesReturn } from './voicesTab';
import { readHelpOpen, readHelpReturn, writeHelpOpen, writeHelpReturn } from './helpTab';
import { docLiveHoldsLive, fileDocLiveTarget, slateDocLiveTarget } from './slateDocLive';
import type { SlateLiveState } from '../shared/slateSandbox';
import { initColumns } from './columns';
import { fillPanelRail, railTabsFrom } from './panelRail';
import { createTail } from './tail';
import {
  createVoice,
  readConverseMode,
  readSpeakReplies,
  writeConverseMode,
  writeSpeakReplies,
  readVoiceName,
  writeVoiceName,
  voiceChoices,
  CONVERSE_PROMPT_SUFFIX,
  takeSpeakableSentences,
  type VoicePhase,
} from './voice';
import {
  clear,
  formatJsonForDisplay,
  h,
  releaseScroll,
  renderMarkdown,
  resetScroll,
  svgIcon,
  type IconNode,
} from './dom';
import { mountBrowserDock, type BrowserDock, type DockMode } from './browserDock';
import { STAGE_STRIP_ATTRIBUTE } from './nativeStage';
import { renderExplorer, type ExplorerState, type KnowledgeSourceForm } from './explorer';
import { renderMediaLibrary, type MediaLibraryCallbacks } from './mediaLibrary';
import { changeTouchesFolder, sameListing } from './fsChange';
import { labelForValue, modelGroups, modelValue, parseModelValue, type ModelGroup } from './modelOptions';
import { searchSelect, type SearchSelectHandle, type SearchSelectMount } from './searchSelect';
import {
  applyThemeChoice,
  readThemeChoice,
  themeChoiceIcon,
  themeChoiceLabel,
  writeThemeChoice,
} from './theme';
import { attachThemePicker } from './themePicker';
import {
  applyFontScale,
  readFontScale,
  writeFontScale,
  type FontScaleControl,
} from './fontScale';
import { themeChoices, type ThemePalette } from '../shared/themePalette';
import type { FsChange, MediaLibraryEntry, MediaLibraryState, ModelCatalog } from '../shared/protocol';
import type { HousekeepingConfig, HousekeepingState } from '../shared/protocol';
import { mountMainArea, releaseAutoLive, type MainArea } from './mainArea';
import { agentRevealSplits, browserNeedsTab, initSplit, type MainAreaMode, type Split } from './split';
import {
  BACKGROUND_GROUP_KEY,
  groupSessions,
  shortWorkspacePath,
  threadMatches,
  threadSessions,
  workspaceKey,
  workspaceLabel,
} from './sessionGroups';
import {
  BROWSER_TAB,
  CHAT_TAB,
  TERMINAL_TAB,
  activateTab,
  closeDoc,
  emptyDocTabs,
  openDoc,
  setDocView,
  type DocTabsState,
} from './docTabs';
import type { TerminalState } from '../shared/terminal';
import { renderTerminal } from './terminal';
import { renderHousekeeping, type HousekeepingCallbacks } from './housekeepingPanel';
import { archivedRowMeta, normalizeQuery, searchArchived, searchSessions } from './sessionSearch';
import type { FileView } from './preview';
import {
  clearAgentsDraft,
  appendRecentChanges,
  appendPermissionChanges,
  configRestores,
  clearSettingsDraft,
  rebaseSettingsDraft,
  renderActivity,
  renderIntegrations,
  renderSettings,
  renderMemory,
  renderSubagents,
  renderTools,
  renderWallet,
  type ConfigTab,
} from './panels';
import { renderPermissions } from './permissionsPanel';
import { renderScheduler } from './schedulePanel';
import { renderSlates } from './slatesPanel';
import { renderPlan, renderWorkspaceGate, type WorkspaceActions } from './plan';
import { openOnboardingWizard } from './onboardingWizard';
import { renderMicSettings, stopMicTest } from './micSettings';
import { SETTINGS_SECTION_LABELS, type SettingsEntry, type SettingsSectionId } from './settingsSearch';
import { revealSetting, settingsSearchBox, type SettingsSearchBox } from './settingsSearchBox';
import { renderAppearance, type ThemeControl } from './themeChoice';
import { VERBOSITY_DEFAULT, clampVerbosity } from '../shared/verbosity';

declare global {
  interface Window {
    beeCode: BeeCodeBridge;
    /** Smoke-check hook (see scripts/smoke.mjs): counts what a sample message rendered. */
    __renderMessageSample?: () => Record<string, number>;
    /** Smoke-check hook: opens the changelog dialog, reports what it painted, closes it. */
    __whatsNewSample?: () => Promise<Record<string, unknown>>;
    /** Smoke-check hook: the same dialog fed a fabricated release (the update entry point). */
    __whatsNewReleaseSample?: () => Promise<Record<string, unknown>>;
    /** Smoke-check hook: rolls the session rail up around two sample workspaces and reports it. */
    __renderRailSample?: () => Record<string, number>;
    /** Screenshot-capture hook (see src/main/docsCapture.ts): renders a demo transcript. */
    __renderDocsSample?: () => void;
  }
}

/**
 * One message that exercises every renderer feature the smoke run checks: headings, nested
 * lists, a table, inline code, a safe link, a chart fence, a mermaid diagram, an svg block
 * and a base64 png block.
 */
const RENDER_SAMPLE = [
  '## Renderer sample',
  '',
  'A **bold** and *italic* line with `code` and a [link](https://example.com).',
  '',
  '- first',
  '  - nested',
  '- second',
  '',
  '| tool | calls |',
  '| --- | ---: |',
  '| shell_run | 2 |',
  '',
  '```chart',
  '{"type":"bar","title":"Tool calls","labels":["shell","files"],"values":[2,5]}',
  '```',
  '',
  '```mermaid',
  'flowchart LR',
  '  A[Ask] --> B{Clear?}',
  '  B -->|yes| C[Done]',
  '```',
  '',
  '```svg',
  '<svg width="16" height="16" viewBox="0 0 16 16"><rect width="16" height="16" fill="#4a9" /></svg>',
  '```',
  '',
  '```png',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  '```',
].join('\n');

const api = window.beeCode;

window.__renderMessageSample = () => {
  const body = h('div', { class: 'body', html: renderMarkdown(RENDER_SAMPLE) });
  const holder = h('div', { class: 'msg assistant' }, body);
  document.body.append(holder);
  const counts = {
    headings: holder.querySelectorAll('.md-heading').length,
    listItems: holder.querySelectorAll('.md-list li').length,
    tableRows: holder.querySelectorAll('.md-table tbody tr').length,
    codeBlocks: holder.querySelectorAll('pre.md-pre').length,
    links: holder.querySelectorAll('a[rel="noreferrer noopener"]').length,
    charts: holder.querySelectorAll('.chart-block svg').length,
    diagrams: holder.querySelectorAll('.diagram-block svg.diagram-svg').length,
    media: holder.querySelectorAll('.media-block img.media-img').length,
  };
  holder.remove();
  return counts;
};

// Surface renderer crashes in the main-process log (and in the smoke report).
const rendererErrors: string[] = [];
(window as unknown as { __rendererErrors: string[] }).__rendererErrors = rendererErrors;

/**
 * Demo conversation for the README screenshots. It goes through the normal `buildEntry`
 * path, so the images show the real bubble, tool-call and markdown rendering.
 */
window.__renderDocsSample = () => {
  const at = new Date().toISOString();
  const entries: TranscriptEntry[] = [
    {
      id: 'docs-user',
      role: 'user',
      at,
      text:
        'Open the Northwind support board and raise a ticket for the invoice PDF that renders a ' +
        'blank second page. Priority high, and mention it is blocking the Contoso close.',
    },
    {
      id: 'docs-assistant',
      role: 'assistant',
      at,
      text: [
        'Working in the **internal browser** — your desktop stays untouched.',
        '',
        '1. Open *Northwind Support → Tickets*',
        '2. Read the open tickets to find the invoice one',
        '3. Press **Create ticket** and fill in the report',
        '',
        '| step | tool | effect |',
        '| --- | --- | --- |',
        '| 1 | `browser_open` | new sandboxed tab |',
        '| 2 | `browser_snapshot` | visible text + elements |',
        '| 3 | `browser_click` | press *Create ticket* |',
        '',
        'The cursor in the panel moves to each target before it is used, so you can watch the ' +
        'run instead of guessing what it touched.',
      ].join('\n'),
    },
    {
      id: 'docs-tool-open',
      role: 'tool',
      at,
      toolName: 'browser_open',
      toolCallId: 'docs-call-1',
      text: '{\n  "url": "http://127.0.0.1:49152/"\n}',
      toolResult: '{\n  "ok": true,\n  "tabId": "tab-1",\n  "title": "Northwind Support — Tickets"\n}',
    },
  ];
  for (const entry of entries) {
    try {
      els.transcript.append(buildEntry(entry));
    } catch {
      // A capture-only convenience: never let a demo entry break the real UI.
    }
  }
  els.transcript.scrollTop = 0;
  releaseScroll(els.transcript);
};
window.addEventListener('error', (event) => rendererErrors.push(String(event.message)));
window.addEventListener('unhandledrejection', (event) => rendererErrors.push(String((event as PromiseRejectionEvent).reason)));

/**
 * The right column is the session's own surface: what it may touch, who it delegated to, what
 * it did, and the workspace files it can reach. Everything app-wide — models, integrations,
 * scheduled runs — lives in the settings dialog, and the shell in its own tab.
 */
type PanelTab = 'subagents' | 'activity' | 'explorer' | 'slates' | 'media' | 'housekeeping';

/**
 * Settings dialog sections. The first group used to be a panel tab of its own; General then
 * held every app-wide card in one scroll, so the groups that carry a decision of their own —
 * the colour scheme, the models, the workspace, the desktop, the agents — got a nav item each.
 */
type SettingsSection =
  | 'general'
  | 'appearance'
  | 'voice'
  | 'models'
  | 'workspace'
  | 'desktop'
  | 'agents'
  | 'tools'
  | 'permissions'
  | 'integrations'
  | 'scheduled'
  | 'media'
  | 'about'
  // Developer mode only for now: paintSettingsNav hides the nav item without it.
  | 'wallet';

interface State {
  info?: AppInfo;
  /** Workspace terminal scrollback; undefined until the first fetch answers. */
  terminal?: TerminalState;
  status: ServiceStatusPayload['supervisor'];
  health?: ServiceStatusPayload['health'];
  sessions: SessionSummary[];
  /**
   * How much of a turn the Chat tab paints: tool cards hidden, collapsed or already open.
   * A window preference (localStorage), not a service config value.
   */
  chatVerbosity: ChatVerbosity;
  /** When the running turn started, so the live activity strip can count the seconds. */
  busySince?: number;
  /** The tool the running turn is inside — the strip's name for what is taking the time. */
  turnTool?: string;
  current?: SessionSnapshot;
  /** Goal + plan of the current session, mirrored from `session.goal` / `session.todos`. */
  goal?: SessionGoal;
  todos: TodoItem[];
  /** Goals the session already moved past, newest first — carried by the same goal event. */
  archived: ArchivedGoal[];
  /** Last directory the user picked; new sessions start there. */
  lastCwd?: string;
  /** Model chosen before the session exists; session.create consumes it. */
  draftModel?: { presetId: string; modelName?: string };
  entries: TranscriptEntry[];
  /** Absolute paths attached to the next prompt; cleared once it is sent. */
  attachments: string[];
  /**
   * Marked areas of the internal browser waiting for the next prompt. Each keeps its crop,
   * so the picture travels with the words instead of only a file path going to the model.
   */
  marks: BrowserAnnotation[];
  /**
   * Pictures pasted into the composer: the same bargain as a mark — the pixels go to the
   * model and the file they were saved as goes with them.
   */
  pastes: PastedImage[];
  approval?: ApprovalRequest;
  /** Pending `ask_user` question, shown above the composer until answered. */
  question?: PendingQuestion;
  policy?: PolicyDocument;
  config?: BeeCodeConfig;
  /** Workspace folder state — `configured: false` shows the setup gate. */
  workspace?: WorkspaceState;
  audit: AuditEntry[];
  /** Last walk of the audit chain (audit.verify): the panel prints it above the list. */
  auditVerify?: AuditVerifyResult;
  subagents: SubagentRunInfo[];
  /** Timed agent runs — the same list the `schedule` tool edits. */
  schedules: Schedule[];
  agents: AgentInfo[];
  /** Probed CLI catalogue (Settings → external agents); includes presets that are not configured. */
  detectedAgents: AgentInfo[];
  tools: ToolInfo[];
  /** What the Memory section shows; null until it has been read from the service. */
  memory: MemoryListing | null;
  mcpServers: McpServerStatus[];
  skills: SkillInfo[];
  /** Whether the two lists above have been read from the service at least once. */
  integrationsLoaded: boolean;
  plugins: PluginInfo[];
  /** Safe Wallet entries — shapes only; secret values never leave the service. */
  wallet: WalletEntryView[];
  /**
   * Status of every live session. A background session keeps running while another one is
   * on screen, so the list is painted from this map rather than from the current session.
   */
  statuses: Record<string, SessionStatus>;
  /** Sessions that produced output while the user was looking elsewhere. */
  unread: Set<string>;
  /**
   * Browser tabs per chat session. The tabs live in the main process, so the count is not
   * part of the session summary the service answers with — the dock's state carries it.
   */
  sessionTabs: Map<string, number>;
  /** Workspace explorer state; the listing itself comes from the service. */
  explorer: ExplorerState;
  /** Main-area tabs: the open documents and the active view switch of each. */
  docs: DocTabsState;
  /** What the sandboxed live view is doing, pushed by the main process. */
  slateLive: SlateLiveState;
  /** Slates of the current session, as the SLATE_TAB gallery lists them. */
  slates: SlateSummary[];
  /** The Media tab: what the service found in the media folders and the workspace. */
  media: MediaLibraryState;
  /** The session `slates` was read for, so the first read of a session creates nothing. */
  slatesFor?: string;
  /** A slate created moments ago, painted as new wherever it is listed. */
  slatePulse?: string;
  /** Slates still streaming in, keyed by the transcript entry writing them. */
  liveSlates: LiveSlates;
  /** Origins granted per file path, so the live bar of a document tab survives a repaint. */
  fileLiveOrigins: Record<string, string[]>;
  /** Set when `slate.list` failed, so the gallery can say why it is empty. */
  slateError?: string;
  panel: PanelTab;
  /** The housekeeping pass: its last report, and the one-line status the panel shows. */
  housekeeping?: HousekeepingState;
  housekeepingRunning?: boolean;
  housekeepingHint?: { text: string; tone: 'ok' | 'error' };
  /** App-wide configuration: it opens over the session instead of taking a panel tab. */
  settings: { open: boolean; section: SettingsSection };
  /** What the main process last read about published installers. */
  update: UpdateStatus;
  /** What the app's own installer download is doing — pushed by the main process. */
  download: UpdateDownloadState;
  ready: boolean;
}

interface PendingQuestion {
  question: string;
  options: string[];
}

const state: State = {
  status: 'starting',
  // No sandboxed page is attached until the host says one is.
  slateLive: { visible: false },
  sessions: [],
  chatVerbosity: readChatVerbosity(),
  entries: [],
  attachments: [],
  marks: [],
  pastes: [],
  todos: [],
  archived: [],
  audit: [],
  subagents: [],
  schedules: [],
  agents: [],
  detectedAgents: [],
  tools: [],
  memory: null,
  mcpServers: [],
  skills: [],
  integrationsLoaded: false,
  plugins: [],
  wallet: [],
  statuses: {},
  unread: new Set<string>(),
  sessionTabs: new Map(),
  explorer: {},
  docs: emptyDocTabs(),
  slates: [],
  media: { entries: [], truncated: false, roots: [] },
  liveSlates: {},
  fileLiveOrigins: {},
  panel: 'subagents',
  settings: { open: false, section: 'general' },
  /** Is there a newer published installer? Painted by `paintUpdates`. */
  update: { state: 'idle' } as UpdateStatus,
  download: { state: 'idle' } as UpdateDownloadState,
  ready: false,
};

const els = {
  app: document.getElementById('app') as HTMLElement,
  sessionList: document.getElementById('session-list') as HTMLElement,
  sessionSearch: document.getElementById('session-search') as HTMLInputElement,
  transcript: document.getElementById('transcript') as HTMLElement,
  tailPill: document.getElementById('tail-pill') as HTMLButtonElement,
  tailPillLabel: document.getElementById('tail-pill-label') as HTMLElement | null,
  chatCol: document.getElementById('chat-col') as HTMLElement,
  browserDock: document.getElementById('browser-dock') as HTMLElement,
  workspace: document.querySelector('.workspace') as HTMLElement,
  viewTabs: document.getElementById('view-tabs') as HTMLElement,
  docPane: document.getElementById('doc-pane') as HTMLElement,
  workBody: document.getElementById('work-body') as HTMLElement,
  splitGrip: document.getElementById('split-grip') as HTMLElement,
  toggleSplit: document.getElementById('toggle-split') as HTMLButtonElement,
  panelPin: document.getElementById('panel-pin') as HTMLButtonElement,
  approvalSlot: document.getElementById('approval-slot') as HTMLElement,
  questionSlot: document.getElementById('question-slot') as HTMLElement,
  goalSlot: document.getElementById('goal-slot') as HTMLElement,
  workspaceGate: document.getElementById('workspace-gate') as HTMLElement,
  title: document.getElementById('session-title') as HTMLElement,
  workspaceBtn: document.getElementById('workspace-btn') as HTMLButtonElement,
  workspacePath: document.getElementById('workspace-path') as HTMLElement,
  modeSelect: document.getElementById('mode-select') as HTMLSelectElement,
  modelSelect: document.getElementById('model-select') as SearchSelectMount,
  themeToggle: document.getElementById('theme-toggle') as HTMLButtonElement,
  input: document.getElementById('input') as HTMLTextAreaElement,
  composer: document.getElementById('composer') as HTMLFormElement,
  send: document.getElementById('send') as HTMLButtonElement,
  stop: document.getElementById('stop') as HTMLButtonElement,
  hint: document.getElementById('composer-hint') as HTMLElement,
  turnActivity: document.getElementById('turn-activity') as HTMLElement,
  turnActivityLabel: document.getElementById('turn-activity-label') as HTMLElement,
  turnActivityClock: document.getElementById('turn-activity-clock') as HTMLElement,
  attach: document.getElementById('attach') as HTMLButtonElement,
  composerExt: document.getElementById('composer-ext') as HTMLButtonElement,
  mic: document.getElementById('mic') as HTMLButtonElement,
  speak: document.getElementById('speak') as HTMLButtonElement,
  converse: document.getElementById('converse') as HTMLButtonElement,
  voicePick: document.getElementById('voice-pick') as HTMLSelectElement,
  voiceHear: document.getElementById('voice-hear') as HTMLButtonElement,
  voiceMore: document.getElementById('voice-more') as HTMLButtonElement,
  voiceMenu: document.getElementById('voice-menu') as HTMLElement,
  attachments: document.getElementById('composer-attachments') as HTMLElement,
  serviceDot: document.getElementById('service-dot') as HTMLElement,
  serviceText: document.getElementById('service-text') as HTMLElement,
  updateBadge: document.getElementById('update-badge') as HTMLButtonElement,
  whatsNew: {
    backdrop: document.getElementById('whats-new-modal') as HTMLElement,
    title: document.getElementById('whats-new-title') as HTMLElement,
    body: document.getElementById('whats-new-body') as HTMLElement,
    full: document.getElementById('whats-new-full') as HTMLButtonElement,
    download: document.getElementById('whats-new-download') as HTMLButtonElement,
    progress: document.getElementById('whats-new-progress') as HTMLElement,
    progressLabel: document.getElementById('whats-new-progress-label') as HTMLElement,
    progressTrack: document.getElementById('whats-new-progress-track') as HTMLElement,
    progressFill: document.getElementById('whats-new-progress-fill') as HTMLElement,
    close: document.getElementById('close-whats-new') as HTMLButtonElement,
  } satisfies WhatsNewElements,
  whatsNewCloseHead: document.getElementById('close-whats-new-head') as HTMLButtonElement,
  restart: document.getElementById('restart-service') as HTMLButtonElement,
  newSession: document.getElementById('new-session') as HTMLButtonElement,
  panel: document.getElementById('panel') as HTMLElement,
  panelBody: document.getElementById('panel-body') as HTMLElement,
  panelNotice: document.getElementById('panel-notice') as HTMLElement,
  panelNoticeText: document.getElementById('panel-notice-text') as HTMLElement,
  panelNoticeClose: document.getElementById('panel-notice-close') as HTMLButtonElement,
  settingsModal: document.getElementById('settings-modal') as HTMLElement,
  settingsNav: document.getElementById('settings-nav') as HTMLElement,
  settingsSearch: document.getElementById('settings-search') as HTMLInputElement,
  settingsSearchResults: document.getElementById('settings-search-results') as HTMLElement,
  settingsBody: document.getElementById('settings-body') as HTMLElement,
  openGallery: document.getElementById('open-gallery') as HTMLButtonElement,
  openVoices: document.getElementById('open-voices') as HTMLButtonElement,
  openHelp: document.getElementById('open-help') as HTMLButtonElement,
  openSettings: document.getElementById('open-settings') as HTMLButtonElement,
  closeSettings: document.getElementById('close-settings') as HTMLButtonElement,
  toggleTerminal: document.getElementById('toggle-terminal') as HTMLButtonElement,
  toggleBrowser: document.getElementById('toggle-browser') as HTMLButtonElement,
  toggleRail: document.getElementById('toggle-rail') as HTMLButtonElement,
  railHead: document.querySelector('.rail-head') as HTMLElement,
  topbarRail: document.querySelector('.topbar-rail') as HTMLElement,
  revealPanel: document.getElementById('reveal-panel') as HTMLElement,
  railResizer: document.getElementById('resizer-rail') as HTMLElement,
  panelResizer: document.getElementById('resizer-panel') as HTMLElement,
};

/* ------------------------------------------------- main-area tab handles */

/** Created in `boot()`, before the first render; every reader tolerates "not yet". */
let dock: BrowserDock | undefined;
let mainArea: MainArea | undefined;
let split: Split | undefined;
/** Whether the host currently has a browser panel on screen, so the tab list can offer it. */
let browserShown = false;
// Read from storage at load: the tab is a layout choice and outlives the window.
let galleryShown = readGalleryOpen();
/**
 * Whether the terminal panel exists in the main area. In memory only, exactly like the
 * browser tab: the topbar switch and Ctrl+` both bring it straight back.
 */
let terminalShown = false;
let voicesShown = readVoicesOpen();
let helpShown = readHelpOpen();
/**
 * Whether the TTS engine has a voice catalogue to browse. Only piper does: a python pack ships
 * its voices in one file and a hosted provider has none, so the Voices button stays hidden
 * until `media.voiceGallery` says the engine is one of them (docs/voice-mode.md).
 */
let voiceCatalogue = false;
/** The dock mode to restore when the user leaves the browser tab. */
let dockModeBeforeTab: DockMode = 'normal';

/* ---------------------------------------------------------------- theme */

/** The palette catalogue — the shipped themes plus the user's — read once at boot. */
let themePalettes: readonly ThemePalette[] = [];

async function loadThemePalettes(): Promise<void> {
  try {
    themePalettes = await window.beeCode.themes();
  } catch {
    /* the three modes still work without a catalogue */
  }
}

/**
 * The colour scheme is one attribute on <html>: the stylesheet is written against tokens and
 * `[data-theme='light']` re-points them, so no component knows which scheme is on — the rail,
 * the transcript, the panels and the modals all follow from that one rule. A palette adds a
 * second attribute and a few inline custom properties on top of that base.
 *
 * The choice is remembered per window and defaults to the system, so a light desktop opens a
 * light window without the user hunting for a setting first.
 */
function paintTheme(): void {
  const stored = readThemeChoice();
  const applied = applyThemeChoice(stored, themePalettes);
  // A choice nothing answers to — a theme file removed since it was picked — is replaced by
  // what actually took effect, so the store stops pointing at a theme that is gone.
  if (applied.choice !== stored) writeThemeChoice(applied.choice);
  // The page is painted; the window behind it is not. Mirroring the choice lets the host
  // repaint that surface now and remember it for the next launch.
  void window.beeCode.themeMode(applied.choice).catch(() => undefined);
  const label = themeChoiceLabel(applied.choice, themePalettes);
  els.themeToggle.textContent = themeChoiceIcon(applied.choice, themePalettes);
  els.themeToggle.dataset.theme = applied.kind;
  els.themeToggle.setAttribute('aria-label', `Colour scheme: ${label}`);
  els.themeToggle.title = `Colour scheme: ${label} — ${applied.kind} right now. Click for the list.`;
}

/**
 * The ◐ button opens the sample cards rather than cycling the catalogue. The list the panel
 * shows is the same one Settings → Appearance paints, out of the same control.
 */
function bindTheme(): void {
  attachThemePicker(els.themeToggle, themeControl, fontScaleControl, () => themePalettes);
  // An explicit choice outranks the OS, so only the "system" mode follows a live change.
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (readThemeChoice() === 'system') paintTheme();
  });
}

/**
 * The colour-scheme control Settings → Appearance and the setup wizard both paint. It offers
 * the list the ◐ panel shows and applies a scheme with the same write, so a scheme picked in
 * the wizard, in Settings or from a card cannot be told apart afterwards.
 */
/**
 * The chat-verbosity control Settings → Appearance paints. Pressing a level remembers it and
 * repaints the transcript at once — the same write-then-repaint the colour scheme does.
 */
const chatVerbosityControl: ChatVerbosityControl = {
  current: () => state.chatVerbosity,
  select: (level) => {
    state.chatVerbosity = level;
    writeChatVerbosity(level);
    renderTranscript();
    renderTurnActivity();
  },
};

const themeControl: ThemeControl = {
  options: () =>
    themeChoices(themePalettes).map((choice) => ({
      choice,
      label: themeChoiceLabel(choice, themePalettes),
    })),
  palettes: () => themePalettes,
  current: () => readThemeChoice(),
  apply: (choice) => {
    writeThemeChoice(choice);
    paintTheme();
  },
};

/**
 * Text size, the display preference beside the colour scheme. A live drag re-writes one
 * custom property on <html> and the whole type scale follows it; the stored scale is read
 * back at boot so the window opens at the size it was left at.
 */
const fontScaleControl: FontScaleControl = {
  current: () => readFontScale(),
  apply: (scale) => {
    writeFontScale(scale);
    applyFontScale(scale);
  },
};

/* ------------------------------------------------------------------ boot */

// Called by the final statement of this module, once every binding below exists: boot() mounts
// the main area, and a restored Gallery tab renders through callbacks declared further down.
async function boot(): Promise<void> {
  // A gallery tab the user left open comes back with the window, the tab strip and the topbar
  // switch included; the chat stays the landing view unless the gallery was the tab on screen.
  // The Help tab is restored the same way, and its own switch is painted with the gallery's.
  if (galleryShown && readGalleryReturn()) state.docs = activateTab(state.docs, GALLERY_TAB);
  if (voicesShown && readVoicesReturn()) state.docs = activateTab(state.docs, VOICES_TAB);
  if (helpShown && readHelpReturn()) state.docs = activateTab(state.docs, HELP_TAB);

  // Read the catalogue before the first paint, so a remembered palette does not flash its
  // base scheme first.
  await loadThemePalettes();
  paintTheme();
  // Before the first render, so nothing is ever painted at the wrong size and then moved.
  applyFontScale(readFontScale());
  bindUi();
  paintGalleryToggle();
  paintVoicesToggle();
  paintHelpToggle();
  paintTerminalToggle();
  bindTheme();
  // A parked chip is a workspace switch, so the dock needs the renderer’s own switch path:
  // without it the chip aims a tab at a workspace that never comes on screen.
  dock = mountBrowserDock(els.browserDock, api.browser, {
    openWorkspace: (path) => void applyWorkspace(path),
  });
  mainArea = mountMainArea(
    {
      workspace: els.workspace,
      strip: els.viewTabs,
      pane: els.docPane,
      onView: (mode) => split?.apply(mode),
    },
    {
      activate: activateMainTab,
      renderTerminal: (host: HTMLElement) => renderTerminalPanel(host),
      renderGallery: (host: HTMLElement) => {
        // The tab instance never offers to open itself.
        host.append(renderGalleryCard({ ...galleryCallbacks, openGallery: undefined }));
      },
      renderVoices: (host: HTMLElement) => {
        host.append(
          voiceGalleryPage({
            voiceGallery: () => api.invoke('media.voiceGallery', {}),
            voicePreview: (voice) => api.invoke('media.voicePreview', { voice }),
            voiceInstall: async (voice) => {
              const outcome = await api.invoke('media.toolchain.install', { id: 'piper', voice });
              await refreshVoice(); // the composer's picker reads the same toolchain
              return outcome;
            },
            // The same pick the composer's picker makes, so the two cannot disagree, and the
            // picker is repainted at once: a voice installed on this page is usable there.
            voicePick: (voice) => {
              pickVoice(voice);
              void refreshVoice();
            },
            voiceInUse: () => readVoiceName() || voiceLimits.voice
          }),
        );
      },
      renderHelp: (host: HTMLElement) => {
        host.append(renderHelpCard({ close: closeHelpTab }));
      },
      openSlate: (id, version) => void openSlate(id, version),
      diffSlate,
      removeSlate: (id) => void removeSlate(id),
      promoteSlate: (id, version) => void promoteSlate(id, version),
      packageSlate: (id, version) => void packageSlate(id, version),
      setSlateLive: async (id, enabled, origins, named) => {
        // A document tab names the session it belongs to; a tile in the Slates tab means the
        // session on screen.
        const sessionId = named ?? state.current?.id;
        if (!sessionId) return;
        // The agent can never widen this: only the user's own answer arrives here.
        await api.invoke('slate.live', { id, enabled, origins, sessionId });
        await loadSlates(sessionId);
      },
      runSlateLive: (id, version, bounds, named) => {
        const sessionId = named ?? state.current?.id;
        if (!sessionId) return;
        // The cwd is how the host finds the version on disk, so it only applies to the session
        // whose folder the renderer resolved this slate from.
        const cwd = sessionId === state.current?.id ? state.current?.cwd : undefined;
        api.slateLive.show({ sessionId, id, version, ...(cwd ? { cwd } : {}), bounds });
      },
      runFileLive: (path, text, origins, bounds) => {
        // The tab's own text, not its path: the host serves the page from memory, so it never
        // reaches the folder the file came from. The grant lasts only as long as the run, which
        // is why the origins are kept here — a repaint builds the bar again from scratch.
        state.fileLiveOrigins[path] = origins;
        api.slateLive.showFile({ path, text, origins, bounds });
      },
      boundsSlateLive: (bounds) => {
        if (state.slateLive.visible) api.slateLive.setBounds(bounds);
      },
      stopSlateLive: () => {
        api.slateLive.hide();
        state.slateLive = { visible: false };
        renderMainArea();
      },
      annotateSlateLive: (enabled) => api.slateLive.annotate(enabled),
      openSlateLiveExternal: () => api.slateLive.external(),
      close: closeDocTab,
      closeBrowser: () => api.browser.command({ kind: 'close-browser' }),
      closeGallery: closeGalleryTab,
      closeVoices: closeVoicesTab,
      closeHelp: closeHelpTab,
      closeTerminal: closeTerminalTab,
      setView: setDocTabView,
      copyDoc: (path) => void copyDocToClipboard(path),
      downloadDoc: (path) => void saveDocAs(path),
    },
  );
  renderMainArea();
  // The status the main process holds is the truth: the subscription is how a background
  // check reaches the badge without the renderer polling, and the first read covers a check
  // that finished before this window existed.
  api.updates.onStatus((status) => {
    state.update = status;
    paintUpdates();
  });
  // The download is the main process's own job: what arrives here is progress, and then the
  // app leaving so the installer can replace it. The first read covers a download that began
  // before this window was listening.
  api.updates.onDownload((download) => {
    state.download = download;
    paintUpdates();
  });
  void api.updates
    .downloadState()
    .then((download) => {
      state.download = download;
      paintUpdates();
    })
    .catch(() => undefined);
  // The badge is the update's own entry point: rather than firing a download at somebody who
  // only wondered what changed, it opens the release notes with the download one click away.
  els.whatsNewCloseHead.addEventListener('click', closeWhatsNewDialog);
  // Clicking the backdrop is the gesture people try first; the panel itself must not close on a
  // click that lands inside it, hence the target test rather than a listener on the backdrop.
  els.whatsNew.backdrop.addEventListener('click', (event) => {
    if (event.target === els.whatsNew.backdrop) closeWhatsNewDialog();
  });
  // The badge only exists while an installer can be fetched, so a click always means the
  // notes: the download is one button away from there, not the badge's own job.
  els.updateBadge.addEventListener('click', () => void openReleaseNotes());
  void api.updates
    .status()
    .then((status) => {
      state.update = status;
      paintUpdates();
    })
    .catch(() => undefined);
  // First run after an install or an update: say what changed since the version this app last
  // ran. The main process decides whether there is anything to announce, and marks it seen.
  void announceWhatsNew();

  // The same gesture on a running slate page: the crop lands in the composer beside a browser
  // mark, so the two are one kind of message.
  api.slateLive.onAnnotation((event) => {
    if (event.kind === 'ready') addMarks(event.annotations);
  });

  // A marked area of the internal browser becomes the next prompt: its comment goes into the
  // composer and its crop rides along as an image part.
  api.browser.onAnnotation((event) => {
    if (event.kind === 'ready') addMarks(event.annotations);
  });

  api.browser.onState((next) => {
    // Whether the dock was already up decides how much of the user's layout the page may move:
    // a page that arrives can claim its own column, a new tab in an open dock cannot.
    const arriving = next.visible && !browserShown;
    browserShown = next.visible;
    els.toggleBrowser.setAttribute('aria-pressed', String(browserShown));
    // A browser the host closed cannot stay the active tab: go back to the chat.
    if (!next.visible && state.docs.active === BROWSER_TAB) state.docs = activateTab(state.docs, CHAT_TAB);
    // A page that arrives has to be seen. The split is the default, so the chat view shows it in
    // the stage column beside the conversation; without the split — or while a document owns the
    // stage — the only place left for it is the Browser tab. Only an arrival claims that: the host
    // re-states the browser on every page event (a title change, a load cycle, a tab closing), and
    // such a repeat says nothing about the layout — it must not pull the user off the chat view.
    // The agent opening a page wants it *beside* the conversation that asked for it, so an
    // arriving page turns the split on first — even when the user folded the split away.
    // Otherwise the page takes the whole area and the chat slides behind the Browser tab, which is
    // the layout the split is there to replace. A tab opened into a dock that is already up keeps
    // the layout it finds, and so does a page the user opened themselves.
    if (agentRevealSplits(next.revealedBy, split?.state.on ?? true, arriving)) split?.set(true);
    const reveal = arriving && browserNeedsTab(split?.state.on ?? false, currentView());
    dock?.render(next);
    markSessionBrowsers(sessionTabCounts(next));
    if (reveal) activateMainTab(BROWSER_TAB);
    else renderMainArea();
  });
  // The host is the only thing that knows whether the sandboxed page actually attached, so
  // the gallery paints from its report rather than from the click that asked for it.
  api.slateLive.onState((next) => {
    state.slateLive = next;
    renderMainArea();
  });
  api.terminal.onState(applyTerminal);
  api.onEvent(handleEvent);
  api.onServiceStatus((payload) => {
    state.status = payload.supervisor;
    forgetServiceTimeout(payload.supervisor);
    renderStatus();
    paintBootState();
    if (payload.supervisor === 'ready' && !state.ready) void loadAll();
  });
  await api.appInfo().then((info) => {
    state.info = info;
    // The version rides in the title bar: Chromium adopts the document title over the
    // BrowserWindow's own, so it is written here too. The rail's brand line shows it in-app —
    // the title bar is only as visible as the window chrome around the app.
    document.title = info.version ? `beeCode ${info.version}` : 'beeCode';
    const chip = document.getElementById('app-version');
    if (chip) chip.textContent = `v${info.version}`;
  });
  await pollService();
}

/** The initial poll gave up waiting: the boot card says so instead of spinning forever. */
let serviceTimedOut = false;

/**
 * Drop the "the service never came up" verdict once it no longer describes reality: a retry,
 * a poll answer or a supervisor event that has moved past failed/stopped. Without this the
 * boot card and the composer placeholder keep reporting the failure the user just retried.
 */
function forgetServiceTimeout(supervisor: ServiceStatusPayload['supervisor']): void {
  serviceTimedOut = timeoutSurvives(serviceTimedOut, supervisor);
}

/** Identifies the newest watch: a retry makes an older one's timeout verdict stale. */
let serviceWatch = 0;

async function pollService(attempt = 0, watch = serviceWatch): Promise<void> {
  // attempt 0 is a fresh watch: first boot, or the user pressing ⟳.
  if (attempt === 0) {
    serviceTimedOut = false;
    watch = ++serviceWatch;
  }
  const status = await api.serviceStatus();
  state.status = status.supervisor;
  state.health = status.health;
  forgetServiceTimeout(status.supervisor);
  renderStatus();
  paintBootState();
  if (status.supervisor === 'ready') {
    await loadAll();
    // Setup is offered once the config is in: every page reads it.
    await maybeOpenSetup();
    return;
  }
  if (attempt < 40) {
    setTimeout(() => void pollService(attempt + 1, watch), 1000);
  } else if (watch === serviceWatch) {
    // A watch an earlier retry replaced must not announce a failure the new one is past.
    serviceTimedOut = true;
    if (status.error) setHint(`service error: ${status.error}`, 'error');
    paintBootState();
  }
}

/**
 * The load in flight. Two callers ask for it on the way up — the status event and the poll —
 * and the second one has to wait for the first instead of skipping it: `maybeOpenSetup`
 * reads the state this fills, so racing past it opened the wizard on a stale "no workspace"
 * and showed Continue disabled on a folder that was already configured.
 */
let loadingAll: Promise<void> | undefined;

/**
 * `agents.detect` and `agents.save` answer with the *CLI* catalogue only, while
 * `agents.list` — the list the Subagents panel is fed — also carries the internal runner.
 * Merge that entry back in, or ticking an agent in Settings makes the internal agent
 * disappear from the panel even though it is still available.
 */
function withInternalAgent(catalogue: AgentInfo[]): AgentInfo[] {
  return [...state.agents.filter((agent) => agent.kind === 'internal'), ...catalogue];
}

async function loadAll(): Promise<void> {
  loadingAll ??= readAll().finally(() => {
    loadingAll = undefined;
  });
  await loadingAll;
}

/**
 * The bulk load is split in two. The first half is what a window needs to be *usable* —
 * which sessions exist, how the agent is configured, what the policy allows, whether a
 * workspace is set — and it is the cheap half. Everything else (tool lists, MCP servers,
 * skills, plugins, the audit trail, the agent catalogue) is panel furniture and loads behind
 * the first usable frame: a launch must not wait on anything the user cannot see yet.
 */
async function readAll(): Promise<void> {
  // Voice mode reads the media gates, so it is re-asked with every reload.
  void refreshVoice();
  try {
    const [sessions, config, policy, workspace] = await Promise.all([
      api.invoke('session.list', {}),
      api.getConfig(),
      api.getPolicy(),
      api.invoke('workspace.state', {}),
    ]);
    state.config = config;
    state.policy = policy;
    adoptWorkspace(workspace);
    state.sessions = sessions;

    populateModels();
    renderSessions();
    paintWorkspaceGate();
    renderPanels();

    if (!workspace.configured) {
      // No workspace folder: the gate is the whole column and no session is started.
      // Nothing to restore: the plain welcome card replaces whatever the boot painted.
      renderTranscript(false);
      renderGoalPanel();
      state.ready = true;
      // The composer reads its disabled state and placeholder from the boot phase, so the
      // flip is what has to repaint it — nothing else runs after this in this branch.
      renderBusy();
      document.body.dataset.ready = 'true';
      return;
    }

    // The newest transcript is what the composer writes into, so it opens next — and the
    // panel furniture fills in alongside it rather than ahead of it.
    const furniture = loadPanels();
    if (!state.current) {
      if (sessions.length) await openSession(sessions[0]!.id);
      else await newSession();
    }
    state.ready = true;
    // Same flip as above: until this repaint the composer still shows the boot placeholder
    // even though the window is already usable.
    renderBusy();
    await furniture;
    // The bulk load is observable from outside: the smoke probes wait for it instead of
    // racing the load itself.
    document.body.dataset.ready = 'true';
  } catch (err) {
    setHint(`failed to load: ${(err as Error).message}`, 'error');
  }
}

/** The panel half of the bulk load (see `readAll`): everything a usable window does not need. */
async function loadPanels(): Promise<void> {
  // The chain walk rides along with the list: both read the same files.
  const auditVerify = api.invoke('audit.verify', {});
  const [audit, subagents, schedules, housekeeping, agents, tools, mcp, skills, plugins, wallet] = await Promise.all([
    api.invoke('audit.list', { limit: 80 }),
    api.invoke('subagent.list', {}),
    api.invoke('scheduler.list', {}),
    api.invoke('housekeeping.get', {}),
    api.invoke('agents.list', {}),
    api.invoke('tools.list', {}),
    api.invoke('mcp.list', {}),
    api.invoke('skill.list', {}),
    api.invoke('plugin.list', {}),
    api.invoke('wallet.list', {}),
  ]);
  state.audit = audit;
  state.auditVerify = await auditVerify;
  state.housekeeping = housekeeping;
  state.subagents = subagents;
  state.schedules = schedules.schedules;
  state.agents = agents;
  // The Settings agent card toggles *external CLI* agents, so it needs the probe
  // catalogue. This used to hold `agents.list` (the registered agent types), which has no
  // cli entries at all — the card therefore rendered nothing to enable or disable until
  // the user found the Detect button. Cheap by default: the probe runs when Settings opens.
  state.detectedAgents = (await api.invoke('agents.detect', { probe: false })).agents;
  state.tools = tools;
  state.mcpServers = mcp.servers;
  state.skills = skills.skills;
  state.integrationsLoaded = true;
  state.plugins = plugins.plugins;
  state.wallet = wallet.entries;
  renderPanels();
}

/* ------------------------------------------------------------------ ui bindings */

/** Size the prompt box to its content. scrollHeight counts the placeholder as well, so an
 *  empty box grows to the wrapped hint instead of painting its second line under the
 *  floating tool strip. The border is added back: scrollHeight leaves it out, and 2px
 *  short of the content is enough for the browser to raise a scrollbar inside the strip. */
function fitInput(): void {
  if (!els.input.clientWidth) return; // not laid out yet: the CSS min-height holds
  const borders = els.input.offsetHeight - els.input.clientHeight;
  els.input.style.height = 'auto';
  els.input.style.height = `${Math.min(220, els.input.scrollHeight + borders)}px`;
}

function bindUi(): void {
  // Before any paint: the options live in shared/modes, not in index.html.
  fillModeOptions();
  els.tailPill.addEventListener('click', () => tail.jumpToLatest());
  els.transcript.addEventListener('scroll', () => tail.watchTranscriptScroll(), { passive: true });
  // What lands inside the transcript grows it without resizing the box and without a scroll
  // event: the answer streaming into a bubble that is already there, the reader's own message,
  // a tool card filling in, a picture decoding after it arrived. The lock has to follow that
  // growth too, which is why the list is watched instead of only the appends the app knows of.
  new MutationObserver(() => tail.pinTailToContent()).observe(els.transcript, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  // A resize fires no scroll event, so the viewport losing a line to the composer (its hint
  // line appearing, the input wrapping) would otherwise leave the last line below the fold
  // with nothing to bring it back. While the view follows the tail, stay pinned to it.
  new ResizeObserver(() => {
    if (!tail.following() || tail.gliding() || tail.rebuilding()) return;
    if (!tail.atTail()) tail.scrollToBottom();
  }).observe(els.transcript);
  els.composer.addEventListener('submit', (event) => {
    event.preventDefault();
    void sendPrompt();
  });

  els.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      // Enter steers a running turn; Ctrl/Cmd+Enter always waits for it to finish.
      void sendPrompt(event.ctrlKey || event.metaKey ? 'queue' : 'auto');
    }
  });

  els.attach.addEventListener('click', () => {
    void pickAttachments();
  });

  els.composerExt.addEventListener('click', () => toggleComposerExtMenu());
  els.mic.addEventListener('click', () => void toggleVoiceInput());
  els.speak.addEventListener('click', () => toggleSpeakReplies());
  els.converse.addEventListener('click', () => toggleConversation());
  els.voiceMore.addEventListener('click', () => toggleVoiceMenu());
  els.voicePick.addEventListener('change', () => pickVoice(els.voicePick.value));
  // Hear the picked voice, not the remembered one: the select already holds the live choice
  // (pickVoice runs on change), so the audition and the label agree.
  els.voiceHear.addEventListener('click', () => {
    void voice.audition(els.voicePick.value || undefined);
  });
  bindDragAndDrop();
  bindPaste();

  els.input.addEventListener('input', fitInput);

  // The rail's search. It asks the same question of both halves of the store — the sessions in
  // the rail and the ones housekeeping zipped away — and clears back to the plain list.
  els.sessionSearch.addEventListener('input', () => {
    sessionQuery = els.sessionSearch.value;
    renderSessions();
  });
  els.sessionSearch.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !els.sessionSearch.value) return;
    els.sessionSearch.value = '';
    sessionQuery = '';
    renderSessions();
  });

  // The placeholder wraps with the box width, so refit when the chat column changes width
  // (window resize, side panel, split view). The column is observed, not the composer: the
  // fit resizes the composer, and observing it echoed the change straight back.
  let composerWidth = els.chatCol.clientWidth;
  new ResizeObserver(() => {
    if (els.chatCol.clientWidth === composerWidth) return;
    composerWidth = els.chatCol.clientWidth;
    // Deferred to the next frame: resizing the box inside the observer pass cascades into
    // the dock and split observers and the browser reports a ResizeObserver loop.
    requestAnimationFrame(fitInput);
  }).observe(els.chatCol);

  els.stop.addEventListener('click', () => {
    if (!state.current) return;
    void api.invoke('session.abort', { sessionId: state.current.id });
  });

  // Only an error notice waits for this click; an info or warn notice has already gone
  // (renderer/status.ts owns the lifetime).
  els.panelNoticeClose.addEventListener('click', () => clearPanelNotice());

  wireNewSessionButton(els.newSession);

  // One folder button for both questions: which folder the window is on, and which folder
  // the next session starts in. The menu asks which one before it does anything.
  els.workspaceBtn.addEventListener('click', () => toggleWorkspaceMenu());

  els.restart.addEventListener('click', async () => {
    setHint('restarting agent service…');
    state.ready = false;
    // The failure verdict belongs to the attempt that just ended: drop it before the new poll
    // answers, so the card switches to "restarting" on the click and not a second later.
    serviceTimedOut = false;
    paintBootState();
    await api.restartService();
    await pollService();
  });

  els.modeSelect.addEventListener('change', async () => {
    const mode = els.modeSelect.value as SessionSnapshot['mode'];
    rememberMode(mode);
    // A draft has no session to retune, but session.create reads rememberedMode(), so the
    // choice still reaches the session the first prompt creates.
    if (!state.current) return;
    syncModeHint();
    // A label cannot carry the difference between "asks first" and "does not ask", so
    // say it once, in the line that already explains what the app is doing.
    setHint(describeMode(mode));
    await api.invoke('session.setMode', { sessionId: state.current.id, mode });
    state.current.mode = mode;
  });

  // Reading a provider's real model list costs one probe each, so it happens when the picker
  // opens (and again after the TTL) rather than on every render. A provider can advertise
  // hundreds of models, which no native dropdown can show — hence the filter box. The topbar
  // sits above the internal browser page, whose WebContentsView paints over the DOM, so this
  // picker opens as a centred palette: the scrim covers the page, the dock detaches it for the
  // life of the palette, and the list stays readable.
  modelSelect = searchSelect({
    mount: els.modelSelect,
    list: modelPickerGroups,
    value: currentModelValue,
    label: modelFallbackLabel,
    title: modelPickerTitle,
    placeholder: 'No model — run setup',
    variant: 'palette',
    onOpen: () => void loadModelCatalog(),
    onPick: (value) => void pickModel(value),
  });

  /** Retune the session — or the draft for the next one — to the model just picked. */
  async function pickModel(value: string): Promise<void> {
    const choice = parseModelValue(value);
    if (!state.current) {
      // Nothing to retune yet: keep the pick for the session the first prompt creates.
      state.draftModel = choice;
      const picked = labelForValue(modelPickerGroups(), value);
      setHint(`${picked ?? choice.modelName ?? choice.presetId} will answer this new session.`);
      selectCurrentModel();
      return;
    }
    try {
      // The service re-runs the loop against the newly picked model and answers with the
      // summary, so the rail and the top bar agree without a second round trip.
      const summary = await api.invoke('session.setModel', {
        sessionId: state.current.id,
        model: choice.presetId,
        modelName: choice.modelName,
      });
      state.current.model = summary.model;
      state.current.modelName = summary.modelName;
      const label = labelForValue(modelPickerGroups(), value);
      setHint(`${label ?? choice.modelName ?? choice.presetId} is answering this session now.`);
      selectCurrentModel();
    } catch (error) {
      // The picker moved but the service did not: put the picker back where the session is.
      setHint(`Could not switch the model: ${(error as Error).message}`, 'error');
      selectCurrentModel();
    }
  }

  // Both side columns are dragged, collapsed and remembered by the columns module.
  initColumns({
    app: els.app,
    railResizer: els.railResizer,
    panelResizer: els.panelResizer,
    toggleRail: els.toggleRail,
    railHead: els.railHead,
    topbarRail: els.topbarRail,
    panel: els.panel,
    panelPin: els.panelPin,
    revealPanel: els.revealPanel,
  });

  split = initSplit(
    {
      workspace: els.workspace,
      body: els.workBody,
      grip: els.splitGrip,
      toggle: els.toggleSplit,
      dock: els.browserDock,
    },
    (next) => {
      // The split is what put the page beside the chat. Turned off there is one panel, so the page
      // has to become the Browser tab: folding it down into a band over the chat is exactly what
      // the tabbed layout is meant to replace.
      if (!next.on && browserShown && browserNeedsTab(false, currentView())) {
        activateMainTab(BROWSER_TAB);
      }
    },
  );

  /**
   * Open a panel tab. Shared by the panel's own tab strip and by the rail a collapsed panel
   * leaves behind, so a rail icon reopens exactly the page its tab would. Both strips mark the
   * tab they show by name, so the two of them can never disagree about which one is on.
   */
  function selectPanelTab(name: PanelTab): void {
    const previous = state.panel;
    state.panel = name;
    // A tab is a page of its own: opening a different one starts at the top, while a
    // repaint of the one on screen keeps the reader where they were (see clear()).
    if (state.panel !== previous) resetScroll(els.panelBody);
    // The panel lists the session's slates, so it re-reads them on every visit.
    if (state.panel === 'slates') {
      const open = state.current?.id;
      if (open) void loadSlates(open).then(() => renderPanels());
      else renderPanels();
    }
    for (const other of document.querySelectorAll('.panel-tabs .tab, .panel-rail-tab')) {
      other.classList.toggle('active', other.getAttribute('data-panel') === state.panel);
    }
    // A boot load that failed — a transient RPC, a service that was still starting — left
    // every panel empty while the composer kept working. Opening a tab is the user asking
    // for that data, so retry instead of showing an empty card until the next restart.
    if (!state.ready) void loadAll();
    renderPanels();
    // Re-opening a tab re-reads what it shows: the Files listing and the CLI catalogue
    // are snapshots, so a second click was the only way to ask for a fresh one and it
    // did nothing before this.
    if (state.panel === 'explorer') void openExplorer(state.explorer.path);
    // The agent writes clips while the app runs, so a listing read at boot is stale the
    // first time anyone looks at it: every visit re-scans.
    if (state.panel === 'media') void openMediaLibrary();
  }

  for (const tab of document.querySelectorAll<HTMLButtonElement>('.panel-tabs .tab')) {
    tab.addEventListener('click', () => selectPanelTab((tab.dataset.panel as PanelTab) ?? 'subagents'));
  }

  // The rail a collapsed panel leaves behind: one icon per panel tab, cloned from the tab
  // itself so the two cannot drift apart (see renderer/panelRail.ts). The click that reopens the
  // panel is the nav's own (columns.ts binds it), so an icon only has to say which tab to show.
  fillPanelRail(
    els.revealPanel,
    railTabsFrom(document.querySelectorAll<HTMLButtonElement>('.panel-tabs .tab')),
    (name) => selectPanelTab(name as PanelTab),
  );

  els.openGallery.addEventListener('click', () => toggleGalleryTab());
  els.openVoices.addEventListener('click', () => toggleVoicesTab());
  els.openHelp.addEventListener('click', () => toggleHelpTab());
  els.openSettings.addEventListener('click', () => setSettingsOpen(!state.settings.open));
  els.closeSettings.addEventListener('click', () => setSettingsOpen(false));
  // The backdrop is the dialog element itself, so only a click outside the card closes it.
  els.settingsModal.addEventListener('click', (event) => {
    if (event.target === els.settingsModal) setSettingsOpen(false);
  });
  for (const item of els.settingsNav.querySelectorAll<HTMLButtonElement>('.modal-nav-item')) {
    item.addEventListener('click', () => {
      const section = item.dataset.settings as SettingsSection | undefined;
      setSettingsOpen(true, section);
    });
  }

  // The nav's search box: it filters the catalogue and the dialog opens whichever section the
  // picked entry lives in (see gotoSettingsEntry).
  settingsSearch = settingsSearchBox({
    input: els.settingsSearch,
    results: els.settingsSearchResults,
    nav: els.settingsNav,
    onPick: gotoSettingsEntry,
    available: settingsSectionsOnOffer,
  });

  els.toggleTerminal.addEventListener('click', () => toggleTerminalTab());
  els.toggleBrowser.addEventListener('click', () => openBrowser());

  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'n') {
      event.preventDefault();
      // Same as the + button: point the session somewhere, or just start typing.
      startSessionDraft();
      return;
    }
    // Esc closes whatever the top layer is — the dialog first, then the terminal panel.
    if (event.key === 'Escape' && whatsNewOpen()) {
      event.preventDefault();
      closeWhatsNewDialog();
      return;
    }
    if (event.key === 'Escape') {
      if (state.settings.open) setSettingsOpen(false);
      else if (terminalShown && state.docs.active === TERMINAL_TAB) closeTerminalTab();
      return;
    }
    if (!(event.ctrlKey || event.metaKey)) return;
    if (event.shiftKey && event.key.toLowerCase() === 'i' && state.config?.features?.developerMode) {
      event.preventDefault();
      void api.openDevTools();
      return;
    }
    // Ctrl+, is the customary settings shortcut; the terminal panel gets the backtick beside it.
    if (event.key === ',') {
      event.preventDefault();
      setSettingsOpen(!state.settings.open);
    } else if (event.key === '`') {
      event.preventDefault();
      toggleTerminalTab();
    } else if (event.shiftKey && event.key.toLowerCase() === 's') {
      // Chat on the left, the document or the browser on the right.
      event.preventDefault();
      split?.toggle();
    } else if (event.shiftKey && event.key.toLowerCase() === 'g') {
      event.preventDefault();
      toggleGalleryTab();
    } else if (event.shiftKey && event.key.toLowerCase() === 'b') {
      // The browser's own shortcut, next to the terminal's Ctrl+`.
      event.preventDefault();
      openBrowser();
    } else if (event.shiftKey && event.key.toLowerCase() === 'h') {
      // Help is a tab, so its shortcut sits beside the gallery's.
      event.preventDefault();
      toggleHelpTab();
    }
  });
}

/* ---------------------------------------------------------------- actions */

/**
 * Wire the + button. A click starts a draft in the workspace on screen; holding the button
 * down (or a right click) asks which workspace the new session belongs to first.
 *
 * The hold opens its menu before the pointer comes up, and the release still sends a click
 * to the button — `held` is what keeps that click from also starting a draft.
 */
function wireNewSessionButton(button: HTMLButtonElement): void {
  const HOLD_MS = 450;
  let timer: number | undefined;
  let held = false;

  const cancel = (): void => {
    if (timer === undefined) return;
    window.clearTimeout(timer);
    timer = undefined;
  };

  button.addEventListener('click', () => {
    if (held) {
      held = false;
      return;
    }
    const menu = document.getElementById('new-session-menu');
    // A click while the list is up is the way back out of it.
    if (menu) {
      menu.remove();
      return;
    }
    startSessionDraft();
  });

  button.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    held = false;
    cancel();
    timer = window.setTimeout(() => {
      timer = undefined;
      held = true;
      openNewSessionMenu(button);
    }, HOLD_MS);
  });
  // Released, dragged off or cancelled: no hold happened, so the click keeps its meaning.
  button.addEventListener('pointerup', cancel);
  button.addEventListener('pointerleave', cancel);
  button.addEventListener('pointercancel', cancel);
  // A right click asks the same question without waiting the hold out.
  button.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    cancel();
    openNewSessionMenu(button);
  });
  // A hold has no keyboard, so the menu key reaches the same list.
  button.addEventListener('keydown', (event) => {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    event.preventDefault();
    cancel();
    openNewSessionMenu(button);
  });
}

async function newSession(): Promise<void> {
  // Nothing to start until there is a folder to work in: the gate is the only action.
  if (!state.workspace?.configured) {
    paintWorkspaceGate();
    return;
  }
  // A draft can point the session at another folder before it exists — the folder button's
  // menu seeds `lastCwd`; without one it starts in the workspace the window is open on.
  const cwd = state.lastCwd || state.workspace.root;
  const draft = state.draftModel;
  state.draftModel = undefined;
  const snapshot = await api.invoke('session.create', {
    cwd,
    mode: rememberedMode(),
    ...(draft ? { model: draft.presetId } : {}),
  });
  state.sessions = await api.invoke('session.list', {});
  await openSession(snapshot.id);
  if (draft?.modelName) {
    // The picker can point inside a preset; create only carries the preset itself.
    const summary = await api.invoke('session.setModel', {
      sessionId: snapshot.id,
      model: draft.presetId,
      modelName: draft.modelName,
    });
    const opened = state.current;
    if (opened) {
      opened.model = summary.model;
      opened.modelName = summary.modelName;
      selectCurrentModel();
    }
  }
  els.input.focus();
}

/**
 * Start a new session in `path`, making that folder the active workspace when it is not the
 * one the window is open on. The switch re-roots the explorer, the documents and the gate and
 * hands back a fresh session in the new folder; when it leaves the conversation on screen
 * alone (it was already rooted there, or the window was in a draft) the draft state is what
 * the user asked for instead.
 */
async function newSessionInWorkspace(path: string): Promise<void> {
  const before = state.current?.id;
  if (path !== state.workspace?.root) await applyWorkspace(path);
  if (!state.current || state.current.id === before) startSessionDraft();
}

/**
 * Put the window in "new session" state without creating the session yet.
 *
 * The + button lands here instead of opening a session immediately: which folder the new
 * session works in is a decision (the workspace on screen, a folder opened earlier, or a
 * folder for this session only) and the draft is where it can be made. Skipping it costs
 * nothing — the first prompt creates the session in the workspace the window is open on
 * (sendPrompt → newSession), which is exactly what the draft advertises.
 */
function startSessionDraft(): void {
  // Nothing to draft until there is a folder to work in: the gate is the only action.
  if (!state.workspace?.configured) {
    paintWorkspaceGate();
    return;
  }
  // The picker is what the user sees, so the draft carries its current value into the
  // session the first prompt creates (session.create takes a preset id, nothing more).
  const picked = currentModelValue();
  state.draftModel = picked ? parseModelValue(picked) : undefined;
  state.current = undefined;
  state.entries = [];
  state.goal = undefined;
  state.todos = [];
  state.archived = [];
  state.approval = undefined;
  clearQuestion();
  setAttachments([]);
  // "Just start typing" means the workspace on screen: a folder the last session was moved
  // to must not leak into the draft. The folder menu seeds `lastCwd` again on demand.
  state.lastCwd = undefined;
  // Slate state belongs to the session that produced it, so the gallery goes with it.
  state.slates = [];
  state.slatesFor = undefined;
  state.slatePulse = undefined;
  state.slateError = undefined;
  state.liveSlates = {};
  applyLiveSlates(els.docPane, []);
  if (state.panel === 'slates') renderPanels();
  // A draft is a fresh conversation: it starts locked to its latest entry too.
  tail.armTailLock();
  // The explorer follows the session; a draft shows the folder the session will start in.
  if (state.panel === 'explorer') void openExplorer(state.workspace.root);
  renderSessions();
  renderHeader();
  renderTranscript(false);
  renderApproval();
  renderQuestion();
  renderGoalPanel();
  renderBusy();
  els.input.focus();
  setHint(
    `New session in ${workspaceLabel(state.workspace.root)} — click the folder above to change the workspace, or just start typing.`,
  );
}

/**
 * Per-session working directory: pick a folder, move the session there and let the service
 * re-scope its file tools. Without a session the pick only seeds the next one.
 */
async function changeWorkingDirectory(): Promise<void> {
  const picked = await api.pickDirectory({
    title: 'Working directory for this session',
    defaultPath: state.current?.cwd ?? state.lastCwd ?? state.info?.workspace,
  });
  if (!picked) return;
  if (!state.current) {
    state.lastCwd = picked;
    // The folder row under the title is where the pending folder shows, so repaint it.
    renderHeader();
    els.input.focus();
    setHint(`New session will start in ${picked} — just start typing.`);
    return;
  }
  try {
    const summary = await api.invoke('session.setCwd', { sessionId: state.current.id, cwd: picked });
    state.current.cwd = summary.cwd;
    // The rail files the session by its workspace, which the service moves with the folder
    // when the pick leaves it — keep the loaded snapshot in step so the panels follow too.
    state.current.workspace = summary.workspace ?? summary.cwd;
    state.lastCwd = summary.cwd;
    state.sessions = await api.invoke('session.list', {});
    renderSessions();
    renderHeader();
    setHint(`Working directory: ${summary.cwd}`);
  } catch (err) {
    setHint(`Could not change the working directory: ${(err as Error).message}`, 'error');
  }
}

/**
 * Whether a path is that folder or lives under it, compared the way Windows compares paths.
 */
function isInsideFolder(root: string, path?: string): boolean {
  if (!path) return false;
  const norm = (value: string) => value.trim().toLowerCase().replace(/[\\/]+$/, '');
  const base = norm(root);
  const target = norm(path);
  return target === base || target.startsWith(`${base}\\`) || target.startsWith(`${base}/`);
}

async function openSession(sessionId: string): Promise<void> {
  const snapshot = await api.invoke('session.get', { sessionId });
  // Opening a session is what clears its "new output" flag; its transcript is re-read whole.
  state.unread.delete(sessionId);
  // The same click is the only honest "the user still wants this one" signal housekeeping
  // has, so it stamps openedAt. Best-effort: a session that vanished between the list and
  // the click must not break the open.
  void api.invoke('session.touch', { sessionId }).catch(() => undefined);
  state.statuses[sessionId] = snapshot.status;
  state.current = snapshot;
  state.lastCwd = snapshot.cwd;
  // The Files tab follows the session: one opened in another workspace lists *its* workspace,
  // not the folder the app was last pointed at. Navigation inside one workspace is kept.
  const sessionRoot = snapshot.workspace || snapshot.cwd;
  if (sessionRoot && !isInsideFolder(sessionRoot, state.explorer.path)) {
    state.explorer = { path: sessionRoot };
    if (state.panel === 'explorer') void openExplorer(sessionRoot);
  }
  state.entries = snapshot.entries;
  // A transcript loaded whole was not heard being spoken; the set belongs to one session.
  spokenEntries.clear();
  speechBuffers.clear();
  state.approval = snapshot.pendingApproval;
  state.question = undefined;
  // A restored session comes back with its plan; `restored` only tells the UI it came
  // from disk, the goal and items are the same ones the agent wrote.
  state.goal = snapshot.goal;
  state.todos = snapshot.todos ?? [];
  state.archived = snapshot.archivedGoals ?? [];
  void api
    .invoke('todo.list', { sessionId })
    .then(({ todos }) => {
      if (state.current?.id !== sessionId) return;
      state.todos = todos;
      renderGoalPanel();
    })
    .catch(() => undefined);
  els.modeSelect.value = snapshot.mode;
  syncModeHint();
  selectCurrentModel();
  // The rail refresh rides behind the transcript: re-listing the sessions is a directory
  // walk on the service, and the transcript is what the user is waiting to see.
  void api
    .invoke('session.list', {})
    .then((sessions) => {
      state.sessions = sessions;
      renderSessions();
    })
    .catch(() => undefined);
  renderHeader();
  // A conversation opens locked to its latest entries, whatever the reader had scrolled to in
  // the one they just left.
  tail.armTailLock();
  renderTranscript(true);
  renderApproval();
  renderQuestion();
  renderGoalPanel();
  renderBusy();
  // Slate state belongs to the session that produced it: the rows, the error and the live
  // tiles of the session we just left must not survive the switch, or the gallery and the
  // Slates panel keep listing slates that the open session cannot reach.
  state.slates = [];
  state.slatesFor = undefined;
  state.slatePulse = undefined;
  state.slateError = undefined;
  state.liveSlates = {};
  applyLiveSlates(els.docPane, []);
  renderMainArea();
  if (state.panel === 'slates') renderPanels();
  void loadSlates(sessionId).then(() => {
    if (state.panel === 'slates') renderPanels();
  });
}

/** Add paths to the pending prompt, ignoring the ones already attached. */
function setAttachments(paths: string[]): void {
  const seen = new Set<string>();
  state.attachments = paths.filter((path) => {
    const key = path.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  renderAttachments();
}

/**
 * Compare two versions of one slate. The service runs the diff (it has both texts),
 * so the UI only has to say which pair it wants.
 */
async function diffSlate(id: string, from: number, to: number): Promise<SlateDiff> {
  const sessionId = state.current?.id;
  if (!sessionId) throw new Error('open a session first');
  return api.invoke('slate.diff', { id, from, to, sessionId });
}

/** The pending end of the created-slate highlight. */
let slatePulseTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Say that a slate was created and mark it wherever it is listed. Creation is measured here,
 * not on the `slate.update` event: that event also fires for every later version of a slate.
 */
function announceCreatedSlates(created: SlateSummary[]): void {
  const newest = created[created.length - 1];
  if (!newest) return;
  pulseSlate(newest.id);
  const notice = slateCreatedNotice(created);
  if (!notice) return;
  notify({
    ...notice,
    timeout: SLATE_NOTICE_MS,
    action: { label: 'Show', run: () => revealSlate(newest.id) },
  });
}

/** Take the user to the slate: the gallery tab, scrolled to the tile that is still lit. */
function revealSlate(id: string): void {
  openGalleryTab();
  pulseSlate(id);
  for (const tile of document.querySelectorAll<HTMLElement>('.slate-tile')) {
    if (tile.dataset.slateId === id) {
      tile.scrollIntoView({ block: 'nearest' });
      break;
    }
  }
}

/** Highlight one slate for a few seconds; the timer drops it even if nothing re-renders. */
function pulseSlate(id: string): void {
  state.slatePulse = id;
  if (slatePulseTimer !== undefined) clearTimeout(slatePulseTimer);
  slatePulseTimer = setTimeout(() => {
    slatePulseTimer = undefined;
    state.slatePulse = undefined;
    applySlatePulse();
  }, SLATE_PULSE_MS);
  applySlatePulse();
}

/**
 * Paint the highlight after a render. The class sits on nodes the renderer rebuilds, so every
 * render that can replace a slate row or tile has to ask for it again. Slate tiles and the
 * sidebar rows both carry `data-slate-id`, so one pass covers the pane on screen and the one
 * that is not.
 */
function applySlatePulse(): void {
  const id = state.slatePulse;
  for (const node of document.querySelectorAll<HTMLElement>('[data-slate-id]')) {
    node.classList.toggle('slate-new', id !== undefined && node.dataset.slateId === id);
  }
}

/**
 * Mark the rail rows of the sessions that have a browser tab open.
 *
 * The count comes from the dock, not from `session.list`, so the rail is repainted here the
 * first time it moves — a page the agent opened, a tab the user closed, a workspace switch.
 */
function markSessionBrowsers(counts: Map<string, number>): void {
  if (sameTabCounts(state.sessionTabs, counts)) return;
  state.sessionTabs = counts;
  renderSessions();
}

/**
 * Keep the rail in step with the gallery: a session that has a slate is marked in its row.
 *
 * The count rides on the session summary, so this only needs repainting the rail when it moved
 * — the list itself is refetched with `session.list` on the next refresh.
 */
function markSessionSlates(sessionId: string, count: number): void {
  const known = state.sessions.find((session) => session.id === sessionId)?.slates ?? 0;
  if (known === count) return;
  state.sessions = state.sessions.map((session) =>
    session.id === sessionId ? { ...session, slates: count } : session,
  );
  renderSessions();
}

/**
 * The gallery lists what the store holds right now rather than accumulating events: a
 * slate created before this window opened has to appear too.
 *
 * `announce` is off for a refresh the user caused themselves — a promotion already says
 * what it did in the hint line, and a notice on top of it would be the second time.
 */
async function loadSlates(sessionId: string, announce = true): Promise<void> {
  try {
    const { slates } = await api.invoke('slate.list', { sessionId });
    if (state.current?.id !== sessionId) return;
    // A session read for the first time lists what it already holds: nothing was created.
    const created = state.slatesFor === sessionId ? createdSlates(state.slates, slates) : [];
    state.slates = slates;
    state.slatesFor = sessionId;
    markSessionSlates(sessionId, slates.length);
    state.slateError = undefined;
    if (announce && created.length > 0) announceCreatedSlates(created);
  } catch (error) {
    if (state.current?.id !== sessionId) return;
    state.slates = [];
    state.slatesFor = undefined;
    state.slateError = (error as Error).message;
  }
  renderMainArea();
}

/**
 * Open one slate version as a document tab. The service returns the version's file and
 * text, which is exactly what a tab holds, so there is no second read and no slate-only
 * viewer: the markdown and sandboxed-HTML renderers already exist.
 */
async function openSlate(id: string, version?: number): Promise<void> {
  const sessionId = state.current?.id;
  if (!sessionId) return;
  try {
    const slate = await api.invoke('slate.read', { id, sessionId, version });
    state.docs = openDoc(state.docs, {
      path: slate.path,
      name: slate.version.file,
      size: slate.version.bytes,
      truncated: false,
      binary: false,
      text: slate.content,
    });
    renderMainArea();
  } catch (error) {
    setPanelNotice(`Could not open the slate: ${(error as Error).message}`, 'error');
  }
}

/**
 * Promotion, from the UI: the slate stops being this session's draft and becomes an app of
 * the workspace. The list is re-read because the slate changes scope — and, if the app
 * store already held its id, its id too — while cards and tabs still key on it.
 */
async function promoteSlate(id: string, version: number): Promise<void> {
  const sessionId = state.current?.id;
  if (!sessionId) return;
  const title = state.slates.find((candidate) => candidate.id === id)?.title ?? id;
  try {
    const promoted = await api.invoke('slate.promote', { id, sessionId, version });
    setPanelNotice(
      `Promoted ${title} to a workspace app (${promoted.slate.id}) — every session can open it.`,
    );
    await loadSlates(sessionId, false);
    renderPanels();
    renderMainArea();
  } catch (error) {
    setPanelNotice(`Could not promote the slate: ${(error as Error).message}`, 'error');
  }
}

/**
 * Package one version into a deployable archive. The service writes the zip into the
 * workspace's export folder and answers with where it landed; the archive is the user's to
 * unzip, host or commit, and packaging leaves the slate untouched.
 */
async function packageSlate(id: string, version: number): Promise<void> {
  const sessionId = state.current?.id;
  if (!sessionId) return;
  const title = state.slates.find((candidate) => candidate.id === id)?.title ?? id;
  try {
    const packaged = await api.invoke('slate.package', { id, sessionId, version });
    setPanelNotice(
      `Packaged ${title} v${packaged.version} — ${packaged.files.length} files, ${Math.max(1, Math.round(packaged.bytes / 1024))} KB → ${packaged.path}`,
    );
  } catch (error) {
    setPanelNotice(`Could not package the slate: ${(error as Error).message}`, 'error');
  }
}

/** Delete a slate and close any tab that was showing one of its versions. */
async function removeSlate(id: string): Promise<void> {
  const sessionId = state.current?.id;
  if (!sessionId) return;
  const removed = state.slates.find((candidate) => candidate.id === id);
  try {
    const { slates } = await api.invoke('slate.remove', { id, sessionId });
    state.slates = slates;
    markSessionSlates(sessionId, slates.length);
    state.slateError = undefined;
    for (const version of removed?.versions ?? []) {
      releaseAutoLive(version.path);
      state.docs = closeDoc(state.docs, version.path);
    }
    renderMainArea();
  } catch (error) {
    setPanelNotice(`Could not remove the slate: ${(error as Error).message}`, 'error');
  }
}

function addAttachments(paths: string[]): void {
  if (!paths.length) return;
  setAttachments([...state.attachments, ...paths]);
  setHint(`${state.attachments.length} file${state.attachments.length === 1 ? '' : 's'} attached — Send to hand them to the agent.`);
}

function renderAttachments(): void {
  clear(els.attachments);
  els.attachments.classList.toggle(
    'hidden',
    state.attachments.length === 0 && state.marks.length === 0 && state.pastes.length === 0,
  );
  // A pasted picture reads as itself: its thumbnail, then the file it was saved as.
  for (const paste of state.pastes) {
    const chip = h('span', { class: 'attachment-chip', title: paste.path });
    chip.append(
      h('img', {
        class: 'attachment-thumb',
        src: `data:${paste.image.mime};base64,${paste.image.data}`,
        alt: paste.name,
      }),
    );
    chip.append(h('span', { class: 'attachment-name', text: paste.name }));
    chip.append(
      h('button', {
        class: 'attachment-remove',
        text: '✕',
        type: 'button',
        'aria-label': `Remove ${paste.name}`,
        on: { click: () => removePaste(paste) },
      }),
    );
    els.attachments.append(chip);
  }
  // Marked areas next: they carry a thumbnail too, so they read as the message being built.
  for (const mark of state.marks) {
    const size = `${Math.round(mark.rect.width)}×${Math.round(mark.rect.height)}`;
    const label =
      state.marks.length > 1 ? `mark ${state.marks.indexOf(mark) + 1} · ${size}` : `mark ${size}`;
    const chip = h('span', { class: 'attachment-chip', title: mark.path ?? mark.url });
    if (mark.image) {
      chip.append(
        h('img', {
          class: 'attachment-thumb',
          src: `data:${mark.image.mime};base64,${mark.image.data}`,
          alt: label,
        }),
      );
    }
    chip.append(h('span', { class: 'attachment-name', text: label }));
    chip.append(
      h('button', {
        class: 'attachment-remove',
        text: '✕',
        type: 'button',
        'aria-label': `Remove ${label}`,
        on: { click: () => removeMark(mark) },
      }),
    );
    els.attachments.append(chip);
  }
  for (const path of state.attachments) {
    const chip = h('span', { class: 'attachment-chip', title: path });
    chip.append(h('span', { class: 'attachment-name', text: attachmentLabel(path) }));
    chip.append(
      h('button', {
        class: 'attachment-remove',
        text: '✕',
        type: 'button',
        'aria-label': `Remove ${attachmentLabel(path)}`,
        on: { click: () => setAttachments(state.attachments.filter((entry) => entry !== path)) },
      }),
    );
    els.attachments.append(chip);
  }
}

/**
 * Take the marked areas of one send into the next prompt.
 *
 * A multi-mark send arrives as one event carrying every area in drawing order, so the
 * composer gets one numbered paragraph and one chip per mark. Nothing is sent from here:
 * the comment the user wrote is the point of the message and stays editable.
 */
function addMarks(annotations: BrowserAnnotation[]): void {
  if (annotations.length === 0) return;
  state.marks = [...state.marks, ...annotations];
  const text = annotationsPromptText(annotations);
  const existing = els.input.value.trim();
  els.input.value = existing ? `${existing}\n\n${text}` : text;
  fitInput();
  renderAttachments();
  els.input.focus();
  setHint('Marked area added — add a note or press Enter to send it.');
}

/** Drop one pasted picture from the next prompt; its file goes with it. */
function removePaste(paste: PastedImage): void {
  state.pastes = state.pastes.filter((entry) => entry !== paste);
  renderAttachments();
}

/** Drop every pasted picture — the prompt is going out without them. */
function clearPastes(): void {
  if (!state.pastes.length) return;
  state.pastes = [];
  renderAttachments();
}

/** Drop one marked area from the next prompt; the cropped picture goes with it. */
function removeMark(mark: BrowserAnnotation): void {
  state.marks = state.marks.filter((entry) => entry !== mark);
  renderAttachments();
}

function clearMarks(): void {
  if (!state.marks.length) return;
  state.marks = [];
  renderAttachments();
}

/** Everywhere the agent may read a file as it stands: workspace, shelves, session folder. */
function attachmentRoots(): string[] {
  const roots: string[] = [];
  const workspace = state.workspace;
  if (workspace?.root?.trim()) roots.push(workspace.root);
  for (const folder of workspace?.knowledge ?? []) if (folder.path?.trim()) roots.push(folder.path);
  if (state.current?.cwd?.trim()) roots.push(state.current.cwd);
  return roots;
}

/** What the attach had to do, in one line for the hint bar — empty when it did nothing. */
function attachmentNote(result: AttachmentImport): string {
  const names = (list: string[]) => list.map(attachmentLabel).join(', ');
  const fresh = result.copied.filter((entry) => !entry.reused).map((entry) => entry.from);
  const reused = result.copied.filter((entry) => entry.reused).map((entry) => entry.from);
  const parts: string[] = [];
  if (fresh.length) {
    parts.push(`Copied into the workspace so beeCode can read ${fresh.length === 1 ? 'it' : 'them'}: ${names(fresh)}`);
  }
  if (reused.length) parts.push(`Using the copy already in the workspace: ${names(reused)}`);
  if (result.problems.length) {
    const why = result.problems[0]?.error ?? 'unknown error';
    parts.push(`Left ${names(result.problems.map((problem) => problem.path))} where it is — beeCode may not be able to read it (${why})`);
  }
  return parts.length ? `${parts.join('. ')}.` : '';
}

/**
 * Attach the files of a pick or a drop, making each one readable first.
 *
 * The agent only reads inside the workspace (plus the knowledge shelves), so a file
 * picked from a download folder used to arrive as a refusal in the transcript — an error
 * card the model then had to talk its way out of. The main process copies it in instead
 * and the chip carries the copy, so the turn opens with the file in reach.
 */
async function attachPaths(paths: string[]): Promise<void> {
  if (!paths.length) {
    setHint('The dropped item did not resolve to a file path.');
    return;
  }
  try {
    const result = await api.attachFiles(paths, attachmentRoots());
    addAttachments(result.attachments);
    const note = attachmentNote(result);
    if (note) setHint(note, result.problems.length && !result.copied.length ? 'warn' : 'info');
  } catch (error) {
    // The attach must not be lost because the copy was: hand the paths over as they came.
    addAttachments(paths);
    setHint(`Could not bring that file into the workspace: ${(error as Error).message}`, 'warn');
  }
}

async function pickAttachments(): Promise<void> {
  const paths = await api.pickFiles({ title: 'Attach files to the prompt' });
  await attachPaths(paths);
  els.input.focus();
}

/* --------------------------------------------------------------- paste */

/**
 * Attach what the clipboard holds. A file copied in Explorer still knows its path; a
 * screenshot is bytes and no path at all, so the main process writes them into a scratch
 * folder first and the import takes it from there — the same route a drop travels.
 */
async function attachPastedFiles(clipboard: File[]): Promise<void> {
  try {
    const split = await splitPastedFiles(clipboard, (files) => api.pathsForFiles(files));
    const written = split.bytes.length ? await api.savePastedFiles(split.bytes) : [];
    const paths = [...split.paths, ...written];
    if (!paths.length) {
      setHint('That paste carried no file beeCode could read.');
      return;
    }
    let attached = paths;
    try {
      const result = await api.attachFiles(paths, attachmentRoots());
      attached = result.attachments;
      const note = attachmentNote(result);
      if (note) setHint(note, result.problems.length && !result.copied.length ? 'warn' : 'info');
    } catch {
      // The attach must not be lost because the copy was: what was pasted goes in as it is.
    }
    // A pasted picture brings its pixels; everything else is only a file.
    const { pastes, plain } = partitionAttached(
      paths,
      attached,
      pastedPictures(written, split.pictures),
      attachmentLabel,
    );
    addAttachments(plain);
    if (pastes.length) {
      state.pastes = [...state.pastes, ...pastes];
      renderAttachments();
      setHint(
        `${state.pastes.length} picture${state.pastes.length === 1 ? '' : 's'} pasted — Send to hand it to the agent.`,
      );
    }
  } catch (error) {
    setHint(`Could not attach the pasted file: ${(error as Error).message}`, 'error');
  }
}

/**
 * Pasting into the composer, the way dropping onto it already works: files and images on
 * the clipboard become attachments. Text keeps the box's own paste.
 */
function bindPaste(): void {
  window.addEventListener('paste', (event) => {
    const files = clipboardFiles(event.clipboardData);
    if (!files.length) return;
    // Another field pastes its own text (a search box, the wallet key): leave it alone.
    const target = event.target;
    if (target instanceof HTMLElement && target !== els.input && target.closest('input, textarea')) return;
    event.preventDefault();
    void attachPastedFiles(files);
  });
}

/* ------------------------------------------------------- drag and drop */

/** True only for a drag that carries files, so dragging a selection inside the window is ignored. */
function isFileDrag(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

/**
 * Files dropped on the composer are attached to the prompt; files dropped anywhere else are
 * copied into the workspace. Both routes need the main process — the renderer has no
 * file-system access. The counter keeps the highlight steady while the pointer crosses
 * child elements, each of which fires its own dragleave.
 */
function bindDragAndDrop(): void {
  let depth = 0;

  window.addEventListener('dragenter', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    depth += 1;
    document.body.classList.add('drag-files');
  });

  window.addEventListener('dragover', (event) => {
    if (!isFileDrag(event)) return;
    // Without preventDefault the browser never reports a drop at all.
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    const overComposer =
      event.target instanceof Element && Boolean(event.target.closest('.composer'));
    document.body.classList.toggle('drag-files-over-composer', overComposer);
  });

  window.addEventListener('dragleave', (event) => {
    if (!isFileDrag(event)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) {
      document.body.classList.remove('drag-files', 'drag-files-over-composer');
    }
  });

  window.addEventListener('drop', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    depth = 0;
    document.body.classList.remove('drag-files', 'drag-files-over-composer');
    const files = Array.from(event.dataTransfer?.files ?? []);
    const paths = files.length ? api.pathsForFiles(files) : [];
    if (!paths.length) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('.composer')) {
      void attachPaths(paths);
      return;
    }
    // A drop on the file panel lands in the folder it shows; anywhere else, in the root.
    const targetDir = target?.closest('#panel') ? state.explorer.path : undefined;
    void copyDroppedPaths(paths, targetDir);
  });
}

/** Copy dropped paths into the workspace and point the explorer at where they landed. */
async function copyDroppedPaths(paths: string[], targetDir?: string): Promise<void> {
  if (!state.workspace?.configured) {
    setHint('Choose a workspace folder first — beeCode will not copy files into an unset directory.');
    return;
  }
  try {
    const result = await api.copyIntoWorkspace(paths, targetDir);
    const copied = result.copied.length;
    const parts = [
      `${copied} file${copied === 1 ? '' : 's'} copied into the workspace`,
    ];
    if (result.skipped.length) parts.push(`${result.skipped.length} already there`);
    if (result.errors.length) {
      parts.push(`${result.errors.length} could not be copied: ${result.errors[0]?.error ?? 'unknown error'}`);
    }
    setHint(parts.join(' · '));
    if (state.panel === 'explorer') {
      // Mark what just landed so the rows play their arrival animation exactly once.
      state.explorer = { ...state.explorer, fresh: result.copied.map((file) => file.to) };
      await openExplorer(state.explorer.path);
      window.setTimeout(() => {
        if (!state.explorer.fresh) return;
        state.explorer = { ...state.explorer, fresh: undefined };
        if (state.panel === 'explorer') renderPanels();
      }, 1200);
    }
  } catch (error) {
    setHint(`Could not copy those files: ${(error as Error).message}`, 'error');
  }
}

/* ------------------------------------------------------------------ voice mode */

/**
 * Voice mode (docs/voice-mode.md): the microphone turns speech into the next prompt and the
 * speaker reads the agent's reply back. Both buttons stay hidden until the service says the
 * media pipeline can do that half — the same two switches the media tools answer to — so
 * the composer never offers a control that could only fail.
 */
const voice = createVoice({
  invoke: (method, params) => api.invoke(method, params),
  onPhase: (phase, note) => paintVoice(phase, note),
  // A clip that reached the ceiling stops itself; its words still go out.
  onTranscript: (transcript) => void applyTranscript(transcript),
  // Conversation mode listens only between turns, never over its own voice.
  busy: () => sessionBusy(),
});

/** Which halves the service allows; both false until `media.voice` says otherwise. */
let voiceLimits: MediaVoiceState = { asr: false, tts: false };
/** Id of the entry last read out loud, so the same reply is never spoken twice. */
/**
 * Entry ids already read out loud: a step re-emitted with the same id is not said twice, and
 * the turn-end read picks up only what has not been spoken yet.
 */
const spokenEntries = new Set<string>();
/**
 * Answer text received from a stream that has not been spoken yet, per entry id. Sentences
 * are read out as they are written and the tail waits for the next chunk
 * (see `takeSpeakableSentences`); the entry's own announcement flushes what is left.
 */
const speechBuffers = new Map<string, string>();
/** True while the hint line is ours, so going idle clears ours and nothing else. */
let voiceHinted = false;

/** Ask the service what voice mode may do, and show exactly those controls. */
async function refreshVoice(): Promise<void> {
  try {
    voiceLimits = await voice.availability();
  } catch (error) {
    voiceLimits = { asr: false, tts: false, reason: (error as Error).message };
  }
  const bothHalves = voiceLimits.asr && voiceLimits.tts;
  els.mic.classList.toggle('hidden', !voiceLimits.asr);
  els.speak.classList.toggle('hidden', !voiceLimits.tts);
  els.converse.classList.toggle('hidden', !bothHalves);
  els.voicePick.classList.toggle('hidden', !voiceLimits.tts);
  els.voiceHear.classList.toggle('hidden', !voiceLimits.tts);
  els.voiceMore.classList.toggle('hidden', !voiceLimits.tts);
  // A popup whose every row just went dark has nothing left to offer: close it instead of
  // leaving an empty box over the composer.
  if (!voiceLimits.tts) closeVoiceMenu();
  voice.setVoice(readVoiceName());
  paintVoicePick();
  // A gate switched off in Settings ends a conversation that was under way.
  if (!bothHalves && voice.conversing()) voice.setConversation(false);
  // ...and a conversation the user left on picks up again where it stopped.
  else if (bothHalves && !voice.conversing() && readConverseMode()) voice.setConversation(true);
  paintVoice(voice.phase());
  // The Voice Gallery page exists only while the TTS engine publishes a catalogue of voices.
  void refreshVoiceCatalogue();
}

/**
 * Fill the composer's voice picker: the provider default, the name Settings configures and the
 * voices on offer — a local voice pack's own voices when one is installed, otherwise the common
 * OpenAI-compatible names — with the remembered choice selected.
 */
function paintVoicePick(): void {
  const chosen = readVoiceName();
  const options = voiceChoices(voiceLimits.voice, chosen, voiceLimits.pack);
  els.voicePick.replaceChildren(
    ...options.map((option) => {
      const node = document.createElement('option');
      node.value = option.value;
      node.textContent = option.label;
      return node;
    }),
  );
  els.voicePick.value = chosen ?? '';
  els.voicePick.title = chosen
    ? `Replies are spoken in "${chosen}" — pick another voice here`
    : voiceLimits.voice
      ? `Replies are spoken in "${voiceLimits.voice}" (Settings -> Media) — pick another voice here`
      : voiceLimits.pack?.defaultVoice
        ? `Replies are spoken in the pack's default voice "${voiceLimits.pack.defaultVoice}" — pick another voice here`
        : "Replies are spoken in the provider's default voice — pick one here";
}

/**
 * Keep the picked voice: remembered for the next window, and handed to the voice controller so
 * the very next spoken sentence already uses it — no restart and no config write.
 */
function pickVoice(value: string): void {
  const picked = value.trim();
  writeVoiceName(picked || undefined);
  voice.setVoice(picked || undefined);
  paintVoicePick();
  setHint(picked ? `Replies will be spoken in "${picked}".` : 'Replies use the configured voice.');
}

/** Paint the microphone, the speaker and the one line that says what is happening. */
function paintVoice(phase: VoicePhase, note?: string): void {
  const speaking = readSpeakReplies();
  const conversing = voice.conversing();
  els.converse.classList.toggle('is-on', conversing);
  els.converse.setAttribute('aria-pressed', String(conversing));
  els.converse.disabled = !(voiceLimits.asr && voiceLimits.tts);
  els.converse.title = conversing
    ? 'Conversation mode is on — click to stop listening'
    : (voiceLimits.reason ?? 'Conversation mode — speak, pause, hear a short answer');
  els.mic.classList.toggle('is-recording', phase === 'listening');
  els.mic.classList.toggle('is-busy', phase === 'transcribing');
  els.mic.setAttribute('aria-pressed', String(phase === 'listening'));
  els.mic.disabled = phase === 'transcribing';
  els.mic.title =
    phase === 'listening'
      ? 'Stop and send what you said'
      : (voiceLimits.reason ?? 'Talk to the agent (voice mode)');
  els.speak.classList.toggle('is-on', speaking);
  els.speak.setAttribute('aria-pressed', String(speaking));
  // The strip no longer shows speak or converse, so the button that opens them carries
  // both states — otherwise "is voice on?" would only be answerable by opening the popup.
  els.voiceMore.classList.toggle('is-on', speaking || conversing);

  if (note) setHint(note, 'error');
  else if (phase === 'listening')
    setHint(
      conversing
        ? 'Listening — speak, then pause and the answer is read back.'
        : 'Listening — click the microphone again to send what you said.',
    );
  else if (phase === 'transcribing') setHint('Transcribing…');
  else if (phase === 'speaking') setHint('Speaking the reply — the microphone or the speaker stops it.');
  else if (voiceHinted) setHint('');
  voiceHinted = phase !== 'idle';
}

/**
 * One press starts the microphone, the next stops it and sends what was said. The transcript
 * lands in the composer and leaves through the ordinary send path, so every guard a typed
 * prompt meets — workspace, model, attachments — applies to a spoken one unchanged.
 */
async function toggleVoiceInput(): Promise<void> {
  // While conversation mode runs the microphone is its own control: one press ends it.
  if (voice.conversing()) {
    stopConversation();
    return;
  }
  if (voice.phase() === 'speaking') hushSpeech();
  const transcript = await voice.toggleListening();
  if (!transcript) return;
  await applyTranscript(transcript);
}

/**
 * Conversation mode (docs/voice-mode.md#conversation-mode): the microphone stays open, a
 * pause in the speaking sends what was heard, and the answer is read back short before it
 * listens again. It is the two halves working together, so it needs both — and it reads its
 * replies aloud by definition, which is why turning it on turns speaking on too.
 */
function toggleConversation(): void {
  if (voice.conversing()) {
    stopConversation();
    return;
  }
  if (!(voiceLimits.asr && voiceLimits.tts)) {
    setHint(
      'Conversation mode needs speech-to-text and text-to-speech both enabled in Settings.',
      'error',
    );
    return;
  }
  writeSpeakReplies(true);
  writeConverseMode(true);
  voice.setConversation(true);
  setHint('Conversation mode on — speak, then pause and the answer is read back.');
  paintVoice(voice.phase());
}

/** End conversation mode: the microphone closes and the preference is forgotten. */
function stopConversation(): void {
  voice.setConversation(false);
  writeConverseMode(false);
  setHint('Conversation mode off.');
  paintVoice(voice.phase());
}

/**
 * Put a transcript in the composer and send it. A manual stop and a clip that stopped itself
 * at the length ceiling both come through here, so the words take exactly one path.
 */
async function applyTranscript(transcript: string): Promise<void> {
  const typed = els.input.value.trim();
  els.input.value = typed ? `${typed} ${transcript}` : transcript;
  await sendPrompt('auto', voice.conversing() ? CONVERSE_PROMPT_SUFFIX : '');
}

/** The speaker toggle: a stored preference, since it outlives the session. */
function toggleSpeakReplies(): void {
  const next = !readSpeakReplies();
  writeSpeakReplies(next);
  if (!next) hushSpeech();
  paintVoice(voice.phase());
  setHint(next ? 'Replies will be spoken out loud.' : 'Replies stay silent.');
}

/**
 * Read one assistant message out loud. Every assistant message is spoken, not only the last
 * one: an agent that says "this will take a few steps" should be heard saying it, and the
 * final answer follows in the queue instead of replacing it. voice.speak() does the cleanup
 * and the cut — a conversation's answer is shorter than a report's.
 */
function speakEntry(entry: TranscriptEntry): void {
  if (!readSpeakReplies() || !voiceLimits.tts) return;
  if (entry.role !== 'assistant' || !entry.text?.trim()) return;
  if (spokenEntries.has(entry.id)) return;
  spokenEntries.add(entry.id);
  // An answer that streamed was already read out while it was written; only its tail is left.
  if (speechBuffers.has(entry.id)) {
    const tail = speechBuffers.get(entry.id) ?? '';
    speechBuffers.delete(entry.id);
    if (tail.trim()) void voice.speak(tail);
    return;
  }
  void voice.speak(entry.text);
}

/**
 * A chunk of an answer still being written. Speaking waits for the whole message otherwise,
 * which for a long answer is the same as never — so the finished sentences go out now and the
 * half-written tail is kept for the next chunk.
 */
function speakStream(entryId: string, chunk: string): void {
  if (!readSpeakReplies() || !voiceLimits.tts) return;
  const { ready, rest } = takeSpeakableSentences((speechBuffers.get(entryId) ?? '') + chunk);
  speechBuffers.set(entryId, rest);
  for (const sentence of ready) void voice.speak(sentence);
}

/**
 * Silence the reader and forget half-spoken answers. Their entry ids are marked as spoken so
 * a late announcement does not restart a reply the user has already moved on from.
 */
function hushSpeech(): void {
  for (const id of speechBuffers.keys()) spokenEntries.add(id);
  speechBuffers.clear();
  voice.hush();
}

/** A turn ending is the moment its answer exists to be read out — if nothing has said it. */
function speakLastReply(): void {
  const reply = [...state.entries].reverse().find((entry) => entry.role === 'assistant' && entry.text?.trim());
  if (reply) speakEntry(reply);
}

/**
 * Send what the composer holds. While a turn is running the message steers it; `queue` defers
 * it to the next turn instead. The service decides per session, so both paths stay honest.
 */
async function sendPrompt(delivery: 'auto' | 'queue' = 'auto', suffix = ''): Promise<void> {
  const text = els.input.value.trim();
  const marks = [...state.marks];
  const pastes = [...state.pastes];
  // A mark and a pasted picture are both a file (the chip row and the file tools can point
  // at it) and the pixels themselves (so a vision model need not spend a tool call on it).
  const images = [
    ...pastes.map((paste) => paste.image),
    ...marks.flatMap((mark) => (mark.image ? [mark.image] : [])),
  ];
  const attachments = [
    ...state.attachments,
    ...pastes.map((paste) => paste.path),
    ...marks.flatMap((mark) => (mark.path ? [mark.path] : [])),
  ];
  // An attachment on its own is a valid prompt ("here is the file, look at it").
  if (!text && !attachments.length) return;
  // Sending is the user asking for the latest, wherever they had scrolled to.
  tail.scrollToBottom();
  if (!state.workspace?.configured) {
    setHint('Choose a workspace folder first — beeCode will not work in an unset directory.');
    paintWorkspaceGate();
    return;
  }
  // Nothing to answer with yet: one keyless preset list is the state a fresh install starts
  // in, so send the user to setup rather than let the prompt fail inside the service.
  if (!state.config?.models?.length) {
    setHint('No model is configured yet — run setup to sign in, or name a provider and paste its key.');
    openSetupWizard();
    return;
  }
  clearQuestion();
  if (!state.current) await newSession();
  const session = state.current;
  if (!session) return;

  els.input.value = '';
  fitInput();
  els.input.disabled = true;
  setHint('');
  // The chips move to the transcript with the prompt, so the composer starts empty.
  const userAttachments = [...state.attachments];
  setAttachments([]);
  clearMarks();
  clearPastes();
  const wasBusy = sessionBusy();
  try {
    const result = await api.invoke('session.prompt', {
      sessionId: session.id,
      // `suffix` rides along without being shown in the composer: conversation mode asks
      // for a short answer that way, and the transcript stays exactly what was said.
      text: text ? `${text}${suffix}` : '(see the attached file)',
      attachments: attachments.length ? attachments : undefined,
      images: images.length ? images : undefined,
      delivery,
    });
    if (result.steered) setHint('Steering the running turn — it reaches the agent at its next step.');
    else if (wasBusy) setHint('Queued — this message starts a turn of its own afterwards.');
  } catch (err) {
    // Nothing was accepted: put the chips, the pastes and the marks back so nothing is redone.
    setAttachments(userAttachments);
    state.pastes = pastes;
    state.marks = marks;
    renderAttachments();
    setHint(`could not send: ${(err as Error).message}`);
  } finally {
    els.input.disabled = !state.workspace?.configured;
    els.input.focus();
  }
}

async function respondApproval(approvalId: string, decision: 'allow' | 'allow-session' | 'deny'): Promise<void> {
  await api.invoke('approval.respond', { approvalId, decision });
}

async function savePolicy(next: PolicyDocument): Promise<void> {
  const before = state.policy;
  // Set before the call, so a second quick edit is recorded against this one.
  state.policy = next;
  try {
    const saved = await api.savePolicy(next);
    if (before) recordPolicyChange(before, next);
    if (state.policy === next) state.policy = saved;
  } catch (error) {
    if (state.policy === next) state.policy = before;
    throw error;
  } finally {
    renderPanels();
  }
}

async function undoPolicyChanges(ids: number[]): Promise<void> {
  if (!state.policy) return;
  state.policy = await api.savePolicy(revertPolicy(state.policy, ids));
  dropPolicyHistory(ids);
  renderPanels();
}

function policyRestores(ids: number[]): string[] {
  return state.policy ? restoredAccess(state.policy, revertPolicy(state.policy, ids)) : [];
}

const configUndoRestores = (ids: number[]): string[] =>
  state.config ? configRestores(state.config, ids) : [];

/* ----------------------------------------------------------------- events */

/**
 * Output arrived for a session the user is not looking at. Nothing is lost — the agent keeps
 * running and the service owns the transcript — but the list is flagged so switching back is
 * discoverable. Repainted only when the flag actually flips: deltas arrive in bursts.
 */
function markBackground(sessionId: string): void {
  if (state.unread.has(sessionId)) return;
  state.unread.add(sessionId);
  renderSessions();
}

/** Record a session status and repaint the list only when it changed. */
function noteStatus(sessionId: string, status: SessionStatus): void {
  const previous = state.statuses[sessionId];
  state.statuses[sessionId] = status;
  if (previous !== status) renderSessions();
}

function handleEvent(event: import('../shared/protocol').ServiceEvent): void {
  switch (event.type) {
    case 'fs.changed': {
      // Something appeared, changed or vanished under a watched workspace root. The watcher
      // cannot say what the listing looks like now, so re-read it — and repaint only if the
      // answer differs, or a formatter that saves on every keystroke would make the panel
      // flicker once per burst.
      void refreshExplorerAfterChange(event.payload);
      break;
    }
    case 'workspace.state': {
      // Another window or a direct RPC changed the workspace: adopt it and drop a copy
      // target that no longer exists.
      adoptWorkspace(event.payload);
      const shelves = event.payload.knowledge ?? [];
      const target = state.explorer.copyTarget;
      if (target && !shelves.some((shelf) => shelf.path === target)) {
        state.explorer = { ...state.explorer, copyTarget: undefined };
      }
      renderPanels();
      break;
    }

    case 'service.health':
      state.health = event.payload;
      state.status = event.payload.ok ? 'ready' : 'failed';
      renderStatus();
      break;

    case 'gallery.progress':
      // The card that asked for the download paints the bar; nobody else listens.
      galleryProgress(event.payload);
      break;

    case 'media.toolchain.progress':
      // Same idea: the Settings card that started the first-run install paints the bar.
      mediaToolchainProgress(event.payload);
      // A finished install is what opens (or closes) the local voice gates — whisper.cpp
      // and piper are what `LocalMedia.available` looks for — and it is no config save.
      // Repaint the composer here, so the voice controls do not depend on the Settings
      // card still being mounted or on the click that started the download.
      if (event.payload.stage === 'done') void refreshVoice();
      break;

    case 'desktop.cua.progress':
      // Settings → Desktop → Cua driver: the installer's output, line by line.
      cuaDriverProgress(event.payload);
      break;
    case 'session.snapshot':
      void api.invoke('session.list', {}).then((sessions) => {
        state.sessions = sessions;
        for (const session of sessions) {
          if (!state.statuses[session.id]) state.statuses[session.id] = session.status;
        }
        renderSessions();
      });
      break;

    case 'session.entry':
      if (event.payload.sessionId !== state.current?.id) {
        markBackground(event.payload.sessionId);
        return;
      }
      upsertEntry(event.payload.entry);
      // Mid-turn messages count: the preamble an agent speaks before a long piece of work is
      // the whole point of hearing it while it happens.
      speakEntry(event.payload.entry);
      break;

    case 'assistant.delta': {
      if (event.payload.sessionId !== state.current?.id) {
        markBackground(event.payload.sessionId);
        return;
      }
      appendDelta(event.payload.entryId, event.payload.text);
      break;
    }

    case 'slate.update': {
      // A slate of another session must not retire or repaint this session's live tile.
      if (event.payload.sessionId !== state.current?.id) return;
      const entryId = event.payload.entryId;
      if (entryId) {
        state.liveSlates = clearLiveSlates(state.liveSlates, [entryId]);
        applyLiveSlates(els.docPane, liveSlateList(state.liveSlates));
      }
      // The gallery refreshes from the service, not from the payload: one order of truth.
      void loadSlates(event.payload.sessionId);
      break;
    }

    case 'slate.delta': {
      if (event.payload.sessionId !== state.current?.id) return;
      state.liveSlates = applySlateDelta(state.liveSlates, event.payload);
      // Patch the live tile in place: a remount per chunk would fight the reader's scroll.
      applyLiveSlates(els.docPane, liveSlateList(state.liveSlates));
      break;
    }

    case 'tool.result': {
      if (event.payload.sessionId !== state.current?.id) {
        markBackground(event.payload.sessionId);
        return;
      }
      upsertEntry({
        id: `tool_${event.payload.callId}`,
        role: 'tool',
        text: event.payload.result,
        at: new Date().toISOString(),
        toolCallId: event.payload.callId,
        toolName: event.payload.name,
        toolArgs: event.payload.args,
        toolResult: event.payload.result,
        slate: slateRefOf(event.payload.meta),
        failed: event.payload.failed,
      });
      const meta = event.payload.meta;
      if (meta?.awaitingUser === true) {
        const raw = meta.options;
        setQuestion({
          question:
            typeof meta.question === 'string' && meta.question.trim()
              ? meta.question
              : event.payload.result,
          options: Array.isArray(raw) ? raw.filter((o): o is string => typeof o === 'string') : [],
        });
      }

      break;
    }

    case 'session.status': {
      // A background session changes status too — record it before deciding what to paint.
      const before = state.statuses[event.payload.sessionId];
      noteStatus(event.payload.sessionId, event.payload.status);
      if (event.payload.sessionId !== state.current?.id) return;
      if (state.current) state.current.status = event.payload.status;
      // Voice mode: a turn starting silences whatever was being read, a turn ending is the
      // moment its answer exists to be read out. Status changes inside a turn (thinking →
      // running-tool …) must leave a mid-turn update alone — it is the agent talking.
      const starting = event.payload.status !== 'idle' && (before === 'idle' || before === undefined);
        if (starting) hushSpeech();
      else if (event.payload.status === 'idle' && before && before !== 'idle') speakLastReply();
      renderBusy();
      break;
    }

    case 'approval.request':
      if (event.payload.sessionId !== state.current?.id) return;
      state.approval = event.payload;
      renderApproval();
      renderBusy();
      break;

    case 'approval.resolved':
      state.approval = undefined;
      renderApproval();
      renderBusy();
      break;

    case 'agents.changed':
      // The external-agent PATH probe runs off the boot path, so the catalogue lands a few
      // seconds after the rail. Take it and repaint whatever lists agents.
      state.agents = event.payload.agents;
      if (state.panel === 'subagents') renderPanels();
      if (state.settings.open && state.settings.section === 'general') {
        state.detectedAgents = event.payload.agents.filter((agent) => agent.kind === 'cli');
        renderPanels();
      }
      break;

    case 'mcp.changed':
      // MCP servers connect behind the ready gate, so their tools land after the window is
      // already usable. Take the fresh list and repaint whatever shows tools.
      state.mcpServers = event.payload.servers;
      if (state.settings.open && state.settings.section === 'integrations') renderPanels();
      void api
        .invoke('tools.list', {})
        .then((tools) => {
          state.tools = tools;
          if (state.settings.open && state.settings.section === 'tools') renderPanels();
        })
        .catch(() => undefined);
      break;

    case 'scheduler.changed':
      state.schedules = event.payload.schedules;
      if (state.settings.open && state.settings.section === 'scheduled') renderPanels();
      break;

    case 'subagent.update': {
      const index = state.subagents.findIndex((r) => r.id === event.payload.id);
      if (index >= 0) state.subagents[index] = event.payload;
      else state.subagents.push(event.payload);
      if (state.panel === 'subagents') renderPanels();
      break;
    }

    case 'session.goal':
      if (event.payload.sessionId !== state.current?.id) return;
      state.goal = event.payload.goal;
      // The archive travels with the goal; a `goal.clear` carries none, so keep what we have.
      if (event.payload.archived) state.archived = event.payload.archived;
      if (state.current) state.current.goal = event.payload.goal;
      renderGoalPanel();
      break;

    case 'session.todos':
      if (event.payload.sessionId !== state.current?.id) return;
      state.todos = event.payload.todos;
      if (state.current) state.current.todos = event.payload.todos;
      renderGoalPanel();
      break;

    case 'desktop.activity':
      state.audit.unshift(event.payload);
      state.audit = state.audit.slice(0, 120);
      if (state.panel === 'activity') renderPanels();
      break;

    case 'log':
      if (event.payload.level === 'error') console.warn('[service]', event.payload.message);
      break;

    case 'error':
      if (event.payload.sessionId && event.payload.sessionId !== state.current?.id) return;
      addSystemEntry(`Error: ${event.payload.message}`);
      break;
  }
}

/* ------------------------------------------------------------- rendering */

/**
 * Updates are app-wide, so they surface in two places and nowhere else: a badge in the rail
 * foot that exists only while something can be installed, and the Updates card Settings →
 * General and Settings → About both carry, which also offers the manual check.A background check the app started itself must stay quiet — the
 * badge is the whole of its voice.
 */
function paintUpdates(): void {
  paintUpdateBadge(els.updateBadge, state.update, state.download);
  // The dialog that offered the button is the one that has to show the bar: the download runs in
  // the main process, so the progress reaches this footer through the same push as the badge.
  if (whatsNewOpen()) paintWhatsNewDownload(state.download);
  if (
    state.settings.open &&
    (state.settings.section === 'general' || state.settings.section === 'about')
  ) {
    renderUpdateSection(els.settingsBody, state.update, {
      version: state.info?.version ?? '',
      onCheck: () => void checkForUpdates(),
      onDownload: () => void api.updates.download(),
      download: state.download,
      // With an installer waiting, "changes" means that release's notes; otherwise it is what
      // this build already contains.
      onChangelog: () => void (state.update.state === 'available' ? openReleaseNotes() : openChangelog()),
    });
  }
}

/** A person asked, so this check reports back — including "you are up to date". */
async function checkForUpdates(): Promise<void> {
  state.update = { state: 'checking' };
  paintUpdates();
  state.update = await api.updates.check();
  paintUpdates();
  setHint(updateNotice(state.update) ?? '');
}

function renderStatus(): void {
  const label =
    state.status === 'ready'
      ? `service ready · ${state.health?.tools ?? 0} tools · pid ${state.health?.pid ?? '?'}`
      : state.status;
  els.serviceText.textContent = label;
  els.serviceDot.className = `dot ${state.status}`;
  els.restart.disabled = state.status === 'starting';
}

function renderHeader(): void {
  const session = state.current;
  els.title.textContent = session?.title ?? 'New session';
  // The folder row under the title is the only place the workspace is answered: the path
  // is printed there, and the tooltip says what clicking it does.
  const folder = session?.cwd || state.lastCwd || state.workspace?.root || '';
  els.workspacePath.textContent = folder ? shortWorkspacePath(folder) : 'No workspace folder';
  els.workspaceBtn.classList.toggle('none', !folder);
  els.workspaceBtn.title = !folder
    ? 'Pick a workspace folder'
    : session
      ? `${folder} — this session's folder; click to change it or switch workspace`
      : `${folder} — the next session starts here; click to pick another folder`;
  if (session?.mode) {
    // Whatever mode this session is in is the one the next session should start in.
    rememberMode(session.mode);
    els.modeSelect.value = session.mode;
  } else els.modeSelect.value = rememberedMode();
  selectCurrentModel();
}

/**
 * What `models.catalog` last reported, and when. Configured presets alone are enough to *show*
 * a picker but not to pick from what the endpoint really offers, so the catalogue is read at
 * startup (and again when the config is saved) rather than on every render.
 */
let modelCatalog: ModelCatalog | undefined;
let modelCatalogAt = 0;
let modelCatalogPending: Promise<void> | undefined;
const MODEL_CATALOG_TTL = 5 * 60_000;

/** The open picker, once the top bar has been built. */
let modelSelect: SearchSelectHandle | undefined;

/**
 * The model the top-bar picker stands on: the session's own choice when it has one, the pick
 * kept for the session the first prompt will create otherwise.
 */
function currentModelChoice() {
  const session = state.current;
  return session?.model
    ? { presetId: session.model, modelName: session.modelName }
    : state.draftModel;
}

/** The value the picker holds. The group builder keeps it listed, so the two never disagree. */
function currentModelValue(): string | undefined {
  const choice = currentModelChoice();
  return choice ? modelValue(choice) : undefined;
}

/**
 * Trigger text for a value the list does not hold yet — before the catalogue has answered, or
 * for a preset whose provider is gone. The raw value is a preset id and a model name joined by
 * a separator that means nothing on screen, so the name is what is shown.
 */
function modelFallbackLabel(value: string): string {
  const choice = parseModelValue(value);
  return choice.modelName ?? choice.presetId;
}

/** Hover text on the model trigger, read on every repaint so a fresh catalogue renames it. */
function modelPickerTitle(): string {
  const value = currentModelValue();
  const label = value ? labelForValue(modelPickerGroups(), value) : undefined;
  return label
    ? `Model: ${label} — pick another model from the configured providers`
    : 'Pick the model this session talks to';
}

/** One group per configured provider: its configured model first, then what the API listed. */
function modelPickerGroups(): ModelGroup[] {
  return modelGroups({
    catalog: modelCatalog,
    presets: state.config?.models ?? [],
    current: currentModelChoice(),
  });
}

/**
 * Point the picker at the session's own choice. The value is always one of the options because
 * the group builder keeps the current pick listed even when the provider dropped it.
 */
function selectCurrentModel(): void {
  modelSelect?.refresh();
}

function populateModels(): void {
  // Built from the config alone and synchronously, so the top bar is usable before the
  // catalogue (one probe per provider) has answered.
  selectCurrentModel();
  void loadModelCatalog(true);
}

/**
 * Repaint everything that reads the model configuration after it was replaced.
 *
 * Saving a model is not the same as showing it: the top-bar picker is built from config, so
 * without a repaint the app keeps offering the model it had before — which is exactly what
 * a first run that ends in the setup wizard used to look like.
 */
function adoptModelChange(): void {
  populateModels();
  renderPanels();
}

/**
 * Read the models every configured provider actually offers. A failure is not the user's
 * problem: the presets from the config stay on screen and stay selectable.
 */
async function loadModelCatalog(force = false): Promise<void> {
  if (!force && modelCatalog && Date.now() - modelCatalogAt < MODEL_CATALOG_TTL) return;
  if (modelCatalogPending) return modelCatalogPending;
  modelCatalogPending = (async () => {
    try {
      const catalog = await api.invoke('models.catalog', {});
      modelCatalog = catalog;
      modelCatalogAt = Date.now();
      selectCurrentModel();
    } catch {
      // Offline, unkeyed or an endpoint that does not list models: the preset list stands.
    } finally {
      modelCatalogPending = undefined;
    }
  })();
  return modelCatalogPending;
}

/** Rail sections collapsed by the user: `{ workspaceKey: true }`, remembered across restarts. */
const COLLAPSED_WORKSPACES_KEY = 'beecode.rail.collapsedWorkspaces';

function collapsedGroups(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(COLLAPSED_WORKSPACES_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const map: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'boolean') map[key] = value;
    }
    return map;
  } catch {
    return {};
  }
}

function toggleWorkspaceGroup(key: string, collapsed: boolean): void {
  const map = collapsedGroups();
  map[key] = collapsed;
  try {
    localStorage.setItem(COLLAPSED_WORKSPACES_KEY, JSON.stringify(map));
  } catch {
    // A full or disabled store only costs the remembered collapse state.
  }
  renderSessions();
}

/**
 * Fork glyph: a parent node on the left and two children on the right, the lower one reached by
 * a curve that turns out of the parent's line — the same shape the rail draws as the indent.
 */
const FORK_GLYPH = {
  paths: ['M7 6H17', 'M9 6V13Q9 17 13 17H17'],
  nodes: [
    [4.5, 6],
    [19.5, 6],
    [19.5, 17],
  ] as IconNode[],
};

/**
 * Branch glyph: the elbow that drops out of the parent's column and turns into its child row —
 * one mark per level of hierarchy, so a subagent reads as nested instead of as a sibling that
 * happened to sort next to its parent.
 */
const BRANCH_GLYPH = {
  paths: ['M4 4V11A4 4 0 0 0 8 15H20', 'M15 10L20 15L15 20'],
  nodes: [] as IconNode[],
};

/** A slate: the page this app can build, run and submit back to the session. */
const SLATE_GLYPH = {
  paths: ['M6 4.5H18V19.5H6Z', 'M6 9H18'],
  nodes: [] as IconNode[],
};

/** A browser tab: a window with its title bar, the frame the dock opens pages in. */
const BROWSER_GLYPH = {
  paths: ['M4 6H20V18H4Z', 'M4 10H20'],
  nodes: [] as IconNode[],
};

/** One row of the rail: title, workspace path, live status and its delete button. */
function sessionItem(session: SessionSummary, depth = 0): HTMLElement {
  // The live status wins over the one the list was loaded with: several sessions can run.
  const live = state.statuses[session.id] ?? session.status;
  const unread = state.unread.has(session.id) && session.id !== state.current?.id;
  // A slate lives with the session, so the session is where you look for it: the row marks
  // the sessions that have one, whatever the rail currently has on screen.
  const slates = session.slates ?? 0;
  // Same idea for the browser: a page stays with the session that opened it, so the row says
  // which conversation has one — and how many — while the dock may be showing something else.
  const tabs = state.sessionTabs.get(session.id) ?? 0;
  // A child row is tied to its parent by the branch glyph; the tooltip says which parent,
  // which is all an orphaned child (parent deleted, or in another workspace) has left.
  const nested = depth > 0;
  const parentId = session.parentSessionId ?? session.forkOf;
  const parent = parentId ? state.sessions.find((other) => other.id === parentId) : undefined;
  const branchTip = parentId
    ? `${session.parentSessionId ? 'Subagent' : 'Fork'} of "${parent?.title ?? 'a session outside this list'}"`
    : '';
  // Subagent sessions used to have an arrow typed into their title; the glyph below says it
  // now, so drop the leftover prefix instead of showing the hierarchy twice.
  const titleText = session.title.replace(/^\u21b3\s+/, '');
  const item = h(
    'div',
    {
      class: `session-item${depth ? ` fork fork-${Math.min(depth, 3)}` : ''}${session.id === state.current?.id ? ' active' : ''}${live === 'idle' ? '' : ' busy'}`,
      on: { click: () => void openSession(session.id) },
      title: session.cwd,
    },
    nested ? h('span', { class: 's-branch', 'aria-hidden': 'true' }, svgIcon(BRANCH_GLYPH)) : null,
    h('div', {
      class: 's-title',
      text: titleText,
      title: branchTip ? `${titleText} — ${branchTip}` : titleText,
    }),
    // A background session keeps working while another one is on screen; this badge is
    // the only signal in the list that it is still running (and that there is new output).
    live === 'idle' && !unread && !slates && !tabs
      ? null
      : h(
          'div',
          { class: 's-badges' },
          live === 'idle' ? null : h('span', { class: 's-badge run', text: live }),
          unread ? h('span', { class: 's-badge unread', text: 'new output' }) : null,
          slates
            ? h(
                'span',
                {
                  class: 's-badge slate',
                  title: `${slates} slate${slates === 1 ? '' : 's'} — open the Slates tab to see them`,
                  'aria-label': `${slates} slate${slates === 1 ? '' : 's'}`,
                },
                svgIcon(SLATE_GLYPH),
                h('span', { text: String(slates) }),
              )
            : null,
          tabs
            ? h(
                'span',
                {
                  class: 's-badge browser',
                  title: `${tabs} browser tab${tabs === 1 ? '' : 's'} — open the browser to see ${tabs === 1 ? 'it' : 'them'}`,
                  'aria-label': `${tabs} browser tab${tabs === 1 ? '' : 's'}`,
                },
                svgIcon(BROWSER_GLYPH),
                h('span', { text: String(tabs) }),
              )
            : null,
        ),
    // The goal is the most useful subtitle a persisted session can carry.
    h('div', {
      class: 's-meta',
      text: session.goal?.text || (session.status === 'idle' ? '' : session.status),
      title: session.goal?.text ?? '',
    }),
    // A fork of this conversation; it shows up in the rail as a thread of this session.
    h(
      'button',
      {
        class: 's-fork',
        title: 'Fork session (branch a copy of this conversation)',
        'aria-label': 'Fork session (branch a copy of this conversation)',
        on: {
          click: (event: Event) => {
            event.stopPropagation();
            void forkSession(session.id);
          },
        },
      },
      svgIcon(FORK_GLYPH),
    ),
    h('button', {
      class: 's-del',
      text: '✕',
      title: 'Delete session',
      on: {
        click: (event: Event) => {
          event.stopPropagation();
          void deleteSession(session.id);
        },
      },
    }),
  );
  return item;
}

/**
 * The rail, rolled up per workspace: the folder the app has open comes first and expanded,
 * the others stay collapsed — a session from another project is one click away but never in
 * the way of the work in front of you.
 */
/** What the rail's search box currently holds; empty means the plain workspace rollup. */
let sessionQuery = '';

/**
 * The rail's answer to a search: two groups, live matches then archived ones.
 *
 * The workspace rollup is dropped while a query is up — a match must never sit inside a
 * collapsed group — but the hierarchy is not: a hit that branched off another hit sits under
 * it behind the rail's branch glyph, and a hit whose parent did not match keeps the indent its
 * depth earns. An archived hit is a session row that restores on click, because the zip is the
 * only copy and the row is the only way back to it.
 */
function renderSessionSearch(query: string): void {
  const live = searchSessions(state.sessions, query);
  const stored = searchArchived(state.housekeeping?.archived ?? [], query);
  if (!live.length && !stored.length) {
    els.sessionList.append(h('div', { class: 'empty', text: `No session matches "${query}"` }));
    return;
  }
  if (live.length) {
    els.sessionList.append(
      h('div', { class: 'rail-section-label', text: `Sessions (${live.length})` }),
    );
    for (const row of threadMatches(live, state.sessions)) {
      els.sessionList.append(sessionItem(row.session, row.depth));
    }
  }
  if (stored.length) {
    els.sessionList.append(
      h('div', { class: 'rail-section-label', text: `Archived (${stored.length})` }),
    );
    for (const row of stored) els.sessionList.append(archivedSessionItem(row));
  }
}

/** One archived hit: click restores the transcript and opens it. */
function archivedSessionItem(row: ArchivedSession): HTMLElement {
  const item = h('div', {
    class: 'session-item archived',
    title: `${row.title || row.id} — archived in ${row.archivedAt}. Click to restore and open.`,
    on: { click: () => void restoreArchivedSession(row.id) },
  });
  item.append(h('span', { class: 's-title', text: row.title || row.id }));
  item.append(h('div', { class: 's-meta', text: archivedRowMeta(row) }));
  return item;
}

/** Undo the archive for one transcript, then open it as if it had never left the rail. */
async function restoreArchivedSession(id: string): Promise<void> {
  try {
    const result = await api.invoke('housekeeping.restore', { sessionId: id });
    if (!result.restored) {
      notify({
        title: 'Nothing to restore',
        body: 'The archive no longer holds that session — it may have been purged.',
        level: 'warn',
      });
      return;
    }
    state.sessions = await api.invoke('session.list', {});
    state.housekeeping = await api.invoke('housekeeping.get', {});
    sessionQuery = '';
    els.sessionSearch.value = '';
    renderSessions();
    await openSession(id);
  } catch (error) {
    notify({ title: 'Restore failed', body: (error as Error).message, level: 'error' });
  }
}

function renderSessions(currentRoot: string | undefined = state.workspace?.root): void {
  clear(els.sessionList);
  const query = normalizeQuery(sessionQuery);
  if (query) {
    renderSessionSearch(query);
    return;
  }
  if (!state.sessions.length) {
    els.sessionList.append(h('div', { class: 'empty', text: 'No sessions yet' }));
    return;
  }
  const collapsed = collapsedGroups();
  for (const group of groupSessions(state.sessions, currentRoot)) {
    const key = group.background ? BACKGROUND_GROUP_KEY : workspaceKey(group.root);
    const isCollapsed = collapsed[key] ?? !group.current;
    const busy = group.sessions.filter(
      (session) => (state.statuses[session.id] ?? session.status) !== 'idle',
    ).length;
    const unread = group.sessions.filter((session) => state.unread.has(session.id)).length;
    const head = h(
      'button',
      {
        class: `session-group-head${group.current ? ' current' : ''}`,
        title: `${group.detail}\nClick to ${isCollapsed ? 'expand' : 'collapse'} these ${group.sessions.length} session(s)`,
        on: { click: () => toggleWorkspaceGroup(key, !isCollapsed) },
      },
      h('span', { class: 'sg-chevron', text: isCollapsed ? '▸' : '▾' }),
      h('span', { class: 'sg-label', text: group.label }),
      group.current ? h('span', { class: 'sg-tag', text: 'open' }) : null,
      busy ? h('span', { class: 'sg-tag busy', text: `${busy} busy` }) : null,
      unread ? h('span', { class: 'sg-tag unread', text: '●' }) : null,
      h('span', { class: 'sg-count', text: String(group.sessions.length) }),
    );
    const body = h('div', { class: 'session-group-body' });
    body.hidden = isCollapsed;
    if (!isCollapsed) {
      for (const row of threadSessions(group.sessions)) body.append(sessionItem(row.session, row.depth));
    }
    els.sessionList.append(h('div', { class: 'session-group' }, head, body));
  }
}

/**
 * Smoke-check hook: roll the rail up around two sample workspaces, report what the grouping
 * produced, then put the real list back. Keeps the rail's rules under the end-to-end check
 * without pulling a UI testing framework into the renderer.
 */
window.__renderRailSample = (): Record<string, number> => {
  const saved = state.sessions;
  const at = new Date().toISOString();
  const sample = (id: string, workspace: string): SessionSummary => ({
    id,
    title: id,
    cwd: workspace,
    workspace,
    mode: 'act',
    model: 'smoke',
    status: 'idle',
    createdAt: at,
    updatedAt: at,
    messageCount: 0,
  });
  state.sessions = [
    sample('smoke-open-1', 'D:\\smoke\\open'),
    // A fork of the first session, dated newest: it has to render as a thread directly
    // under its parent, indented, instead of jumping to the top of the list.
    {
      ...sample('smoke-fork', 'D:\\smoke\\open'),
      forkOf: 'smoke-open-1',
      updatedAt: '2999-01-01T00:00:00.000Z',
    },
    // A subagent session of the first session, dated newest of all: it must thread under
    // its parent instead of climbing to the top of the list, and its row wears the branch
    // glyph that marks the hierarchy.
    {
      ...sample('smoke-sub', 'D:\\smoke\\open'),
      parentSessionId: 'smoke-open-1',
      updatedAt: '2999-01-02T00:00:00.000Z',
    },
    sample('smoke-open-2', 'D:\\smoke\\open'),
    sample('smoke-closed', 'D:\\smoke\\closed'),
  ];
  renderSessions('D:\\smoke\\open');
  const groups = [...els.sessionList.querySelectorAll('.session-group')];
  const heads = groups.map((group) => group.querySelector('.session-group-head'));
  // Only the open workspace's sessions are on screen; the other group is collapsed.
  const visible = [...els.sessionList.querySelectorAll('.session-group-body:not([hidden]) .session-item')];
  const forkAt = visible.findIndex((item) => item.classList.contains('fork-1'));
  const parentAt = visible.findIndex(
    (item) => (item.querySelector('.s-title')?.textContent ?? '') === 'smoke-open-1',
  );
  const subAt = visible.findIndex(
    (item) => (item.querySelector('.s-title')?.textContent ?? '') === 'smoke-sub',
  );
  const result: Record<string, number> = {
    groups: groups.length,
    headers: heads.length,
    currentHeaders: heads.filter((head) => head?.classList.contains('current')).length,
    labels: heads.filter((head) => (head?.querySelector('.sg-label')?.textContent ?? '').length > 0).length,
    expandedItems: visible.length,
    // A fork and a subagent are both threads of their parent: indented one level.
    forks: visible.filter((item) => item.classList.contains('fork')).length,
    forkAfterParent: forkAt >= 0 && forkAt === parentAt + 1 ? 1 : 0,
    // A subagent hangs below its parent however recent its own update is.
    subagentAfterParent: subAt > parentAt ? 1 : 0,
    // One branch glyph per child row, in place of the arrow that used to sit in the title.
    branchGlyphs: visible.filter((item) => item.querySelector('.s-branch svg') !== null).length,
    // The button draws the branch glyph — three donut nodes over two lines — not a text rune.
    forkIcons: visible.filter((item) => {
      const glyph = item.querySelector('.s-fork svg');
      return glyph ? glyph.childElementCount >= 4 : false;
    }).length,
    collapsedBodies: els.sessionList.querySelectorAll('.session-group-body[hidden]').length,
  };
  // The search box applies the same nesting, and the same samples are the sharpest case: the
  // subagent and the fork outrank their parent on their fresh timestamps, so a flat result list
  // would put them above it — they have to hang under it instead.
  sessionQuery = 'smoke';
  renderSessions('D:\\smoke\\open');
  const hits = [...els.sessionList.querySelectorAll('.session-item')].filter(
    (item) => !item.classList.contains('archived'),
  );
  const hitAt = (title: string): number =>
    hits.findIndex((item) => (item.querySelector('.s-title')?.textContent ?? '') === title);
  const searchParentAt = hitAt('smoke-open-1');
  result.searchHits = hits.length;
  result.searchSubagentAfterParent = hitAt('smoke-sub') === searchParentAt + 1 ? 1 : 0;
  result.searchForkAfterParent = hitAt('smoke-fork') > searchParentAt ? 1 : 0;
  result.searchBranchGlyphs = hits.filter(
    (item) => item.querySelector('.s-branch svg') !== null,
  ).length;
  sessionQuery = '';
  state.sessions = saved;
  renderSessions();
  return result;
};

/**
 * Branch a conversation into a session of its own and open it, so the user starts from the
 * context they already built up. The fork lands in the rail as a thread of its parent.
 */
async function forkSession(sessionId: string): Promise<void> {
  try {
    const forked = await api.invoke('session.fork', { sessionId });
    state.sessions = await api.invoke('session.list', {});
    await openSession(forked.id);
    renderSessions();
    setHint(`Forked as "${forked.title}"`);
  } catch (err) {
    setHint(`Could not fork the session: ${(err as Error).message}`, 'error');
  }
}

async function deleteSession(sessionId: string): Promise<void> {
  await api.invoke('session.delete', { sessionId });
  state.sessions = await api.invoke('session.list', {});
  if (state.current?.id === sessionId) {
    state.current = undefined;
    state.entries = [];
    if (state.sessions.length) await openSession(state.sessions[0]!.id);
    else await newSession();
  }
  renderSessions();
}

/** True while a turn is running, i.e. while a submitted message steers instead of starting one. */
function sessionBusy(): boolean {
  const status = state.current?.status;
  return status === 'thinking' || status === 'running-tool' || status === 'awaiting-approval';
}

function renderBusy(): void {
  const status = state.current?.status;
  const busy = sessionBusy();
  const unconfigured = !state.workspace?.configured;
  // The window is on screen before the agent service is. A composer that looks ready but eats
  // the first key press is worse than one that says why it cannot be used yet.
  const starting = bootPhase({ supervisor: state.status, timedOut: serviceTimedOut, ready: state.ready }) !== undefined;
  els.stop.classList.toggle('hidden', !busy);
  // Sending stays available while a turn runs: the message steers that turn or queues behind it.
  els.send.disabled = unconfigured || starting;
  els.send.title = busy ? 'Steer the running turn (Enter) — Ctrl+Enter queues' : 'Send (Enter)';
  els.send.setAttribute('aria-label', busy ? 'Steer' : 'Send');
  els.input.disabled = unconfigured || starting;
  els.input.placeholder = starting
    ? bootPlaceholderText()
    : busy
      ? status === 'awaiting-approval'
        ? 'Waiting for your approval…  (Enter to steer the turn)'
        : 'Steer the running turn…  (Enter to steer, Ctrl+Enter to queue, Esc to stop)'
      : 'Describe what to do on the desktop…  (Enter to send, Shift+Enter for a new line)';
  fitInput();
  renderTurnActivity();
}

/**
 * The one-line "what the turn is doing" strip above the composer.
 *
 * It runs at every verbosity, not only where the cards are hidden: a tool card reports a call
 * that already happened, so a long tool call — or a long think between two of them — still
 * needs a line that says the turn is moving. The label is repainted from the session status;
 * the seconds are the only thing that ticks, so the timer runs only while the strip is on
 * screen.
 */
let activityTimer: number | undefined;
/** Session the clock belongs to: a turn's seconds must not carry over into another session. */
let activitySession: string | undefined;
function renderTurnActivity(): void {
  const sessionId = state.current?.id;
  if (sessionId !== activitySession) {
    activitySession = sessionId;
    state.busySince = undefined;
  }
  const busy = sessionBusy();
  if (!busy) state.busySince = undefined;
  else if (state.busySince === undefined) state.busySince = Date.now();
  const shown = busy;
  const label = shown ? turnActivityLabel(state.current?.status, state.turnTool) : '';
  const clock = shown ? turnActivityClock(Date.now() - (state.busySince ?? 0)) : '';
  // The label is a live region, so it is written only when the words change: re-setting the
  // same text would make a screen reader say it again. The ticking clock is a separate span.
  if (els.turnActivityLabel.textContent !== label) els.turnActivityLabel.textContent = label;
  els.turnActivityClock.textContent = clock;
  els.turnActivity.classList.toggle('hidden', label === '');
  if (label !== '' && activityTimer === undefined) {
    activityTimer = window.setInterval(renderTurnActivity, 1000);
  } else if (label === '' && activityTimer !== undefined) {
    window.clearInterval(activityTimer);
    activityTimer = undefined;
  }
}

function renderTranscript(scroll = true): void {
  // A rebuild must not move a reader who scrolled up: clear() clamps scrollTop to 0, so the
  // offset is captured first and put back once the entries are in.
  const keepOffset = tail.following() ? 0 : els.transcript.scrollTop;
  tail.setRebuilding(true);
  clear(els.transcript);
  if (!state.entries.length) {
    els.transcript.append(state.ready ? renderWelcome() : renderBootCard());
    tail.setRebuilding(false);
    tail.renderTailPill();
    return;
  }
  for (const entry of state.entries) appendEntryElement(entry);
  tail.setRebuilding(false);
  if (scroll && tail.following()) tail.scrollToBottom();
  else if (keepOffset) els.transcript.scrollTo({ top: keepOffset, behavior: 'instant' });
  // The transcript just placed itself (tail or kept offset): clear() must not put its own
  // reading back over that.
  releaseScroll(els.transcript);
  tail.renderTailPill();
}

/**
 * The window paints before the agent service answers. An empty transcript reads as "there is
 * nothing to do here", so the first paint is a card that says what the wait is for — and the
 * same card stands in when the service never comes up.
 */
function renderBootCard(): HTMLElement {
  // The phase decides every word below, so the card can only say what the state supports.
  const phase = bootPhase({ supervisor: state.status, timedOut: serviceTimedOut, ready: state.ready });
  const failed = phase === 'failed';
  const title =
    phase === 'failed'
      ? 'The agent service is not running.'
      : phase === 'restarting'
        ? 'Restarting the agent service…'
        : phase === 'opening'
          ? 'Opening your workspace…'
          : 'Starting the agent service…';
  const detail = failed
    ? 'Sessions, settings and the permission policy are safe on disk. Press ⟳ at the bottom of the sidebar to start the service again.'
    : phase === 'opening'
      ? 'Reading your sessions, tools and permission policy. Everything is ready in a moment.'
      : phase === 'restarting'
        ? 'The service is coming back up. Your sessions and settings are untouched.'
        : 'beeCode is waking the background service that runs its tools. The window is ready before the service is, and the composer opens the moment it answers.';
  const serviceDone = phase === 'opening';
  return h(
    'div',
    { class: `boot${failed ? ' failed' : ''}`, role: 'status' },
    h('div', { class: 'boot-mark', 'aria-hidden': 'true' }, h('span', { class: 'boot-spinner' })),
    h('h2', { text: title }),
    h('p', { text: detail }),
    failed
      ? null
      : h(
          'div',
          { class: 'boot-steps' },
          h('span', { class: 'boot-step done', text: 'Window' }),
          h('span', { class: `boot-step ${serviceDone ? 'done' : 'active'}`, text: 'Agent service' }),
          h('span', { class: serviceDone ? 'boot-step active' : 'boot-step', text: 'Tools · sessions' }),
        ),
  );
}

/**
 * Put the boot card up (and take it down again) while the service is coming up. Nothing else
 * repaints an empty transcript, so the status watchers have to.
 */
function paintBootState(): void {
  // Ready means loadAll() is running — the workspace is still loading until it sets `ready`.
  if (state.ready || state.entries.length) return;
  renderTranscript(false);
  renderBusy();
}

/**
 * The composer stays disabled until the app is usable, and a disabled field still shows its
 * placeholder: this is the sentence that explains the wait.
 */
function bootPlaceholderText(): string {
  const phase = bootPhase({ supervisor: state.status, timedOut: serviceTimedOut, ready: state.ready });
  return bootPlaceholder(phase ?? 'starting');
}

function renderWelcome(): HTMLElement {
  const examples: Array<[string, string]> = [
    ['Open and type', 'Open Notepad and write a haiku about background services'],
    ['Read the screen', 'What is currently on my desktop? List the windows you are allowed to see'],
    ['Drive an app', 'In Calculator, compute 847 * 39 and tell me the result shown on screen'],
    ['Delegate', 'Ask a subagent to research our Node version constraints, then summarise it'],
  ];
  return h(
    'div',
    { class: 'welcome' },
    h('h2', { text: 'beeCode is ready.' }),
    h('p', {
      text: 'It can see and drive the applications your permission policy allows, and hand work to subagents. Ask for something below, or describe your own task.',
    }),
    h(
      'div',
      { class: 'examples' },
      ...examples.map(([title, prompt]) =>
        h(
          'button',
          {
            class: 'example',
            on: {
              click: () => {
                els.input.value = prompt;
                els.input.focus();
              },
            },
          },
          h('strong', { text: title }),
          document.createTextNode(prompt),
        ),
      ),
    ),
  );
}

const entryNodes = new Map<string, HTMLElement>();

/**
 * Live entries arrive as `session.entry` events, not as a `session.get` snapshot, so the
 * in-memory transcript has to be kept in step by hand: a rebuild repaints from it and voice mode
 * reads the agent's last reply out of it.
 */
function rememberEntry(entry: TranscriptEntry): void {
  const index = state.entries.findIndex((known) => known.id === entry.id);
  if (index === -1) state.entries.push(entry);
  else state.entries[index] = entry;
}

/** A streamed chunk: the entry is in the transcript before its final `session.entry` lands. */
function rememberDelta(entryId: string, text: string): void {
  const known = state.entries.find((entry) => entry.id === entryId);
  if (known) known.text = text;
  else state.entries.push({ id: entryId, role: 'assistant', text, at: new Date().toISOString() });
}

function appendEntryElement(entry: TranscriptEntry): void {
  const node = buildEntry(entry);
  entryNodes.set(entry.id, node);
  els.transcript.append(node);
}

function upsertEntry(entry: TranscriptEntry): void {
  rememberEntry(entry);
  // The strip names the call now in flight, whichever verbosity paints the cards.
  if (entry.toolCalls?.length) state.turnTool = entry.toolCalls[entry.toolCalls.length - 1]!.name;
  renderTurnActivity();
  const existing = entryNodes.get(entry.id);
  if (existing) {
    const rebuilt = buildEntry(entry);
    existing.replaceWith(rebuilt);
    entryNodes.set(entry.id, rebuilt);
    return;
  }
  // A tool result for a call we rendered optimistically: replace by call id.
  if (entry.role === 'tool' && entry.toolCallId) {
    const optimistic = document.getElementById(`pending-${entry.toolCallId}`);
    if (optimistic) {
      const node = buildEntry(entry);
      optimistic.replaceWith(node);
      entryNodes.set(entry.id, node);
      return;
    }
  }
  appendEntryElement(entry);
  if (entry.role === 'assistant' || entry.role === 'tool' || entry.role === 'system') tail.noteNewOutput();
}

function buildEntry(entry: TranscriptEntry): HTMLElement {
  if (entry.role === 'tool') {
    // Quiet keeps a row for a call that failed (the answer alone would not say that something
    // broke) and for one whose result carries a media preview (the preview is the answer).
    // A suppressed row still carries the entry's id, so a result that arrives later replaces
    // it in place instead of landing at the end of the transcript.
    if (!toolCardVisible(state.chatVerbosity, entry.failed, toolEntryHasMedia(entry))) {
      return h('div', { class: 'suppressed', dataset: { entryId: entry.id } });
    }
    return buildToolCard(entry);
  }
  const role = entry.role;
  const wrapper = h('div', { class: `msg ${role}`, dataset: { entryId: entry.id } });
  if (role !== 'assistant') {
    const label = h('div', { class: 'role', text: role === 'system' ? 'beeCode' : 'you' });
    if (entry.steering) label.append(h('span', { class: 'steer-tag', text: 'steered mid-turn' }));
    wrapper.append(label);
  }
  // A step that only called tools carries no text, and an empty .body paints as an empty
  // row of its own, so the body exists only when there is something to put in it.
  const text = entry.text ?? '';
  for (const slate of entry.slates ?? []) wrapper.append(buildSlateCard(entry, slate));
  if (entryNeedsBody(entry)) {
    const body = h('div', { class: 'body' });
    if (role === 'assistant' || role === 'user') body.innerHTML = renderMarkdown(text);
    else body.textContent = text;
    wrapper.append(body);
    // Whatever the prose holds — a code or output block, a table, a picture, a chart, a
    // diagram — gets its own copy control, plus one for the message as a whole. Painted
    // first, decorated second: the controls are keyed off the markup `renderMarkdown`
    // produced, and a failure to copy is reported on the button itself.
    if (role === 'assistant' || role === 'user') {
      decorateCopyables(wrapper, { source: text, notice: copyNotice });
    }
  }
  if (entry.attachments?.length) wrapper.append(buildEntryAttachments(entry.attachments));

  if (entry.actions?.length) wrapper.append(buildEntryActions(entry.actions));

  if (entry.toolCalls?.length && state.chatVerbosity !== 'quiet') {
    for (const call of entry.toolCalls) {
      wrapper.append(
        h(
          'details',
          {
            class: 'tool-card',
            id: `pending-${call.id}`,
            open: state.chatVerbosity === 'detailed',
          },
          h(
            'summary',
            null,
            h('span', { class: 'tname', text: call.name }),
            h('span', { class: 'tbadge', text: 'running…' }),
          ),
          h('div', { class: 'tbody' }, h('pre', { text: formatJsonForDisplay(JSON.stringify(call.args), 1500) })),
        ),
      );
    }
  }
  // Nothing to show — no text, no slate, no attachment, no action (a quiet step whose tool
  // cards are hidden, say): keep the node for the entry map, but out of the column.
  if (!wrapper.childElementCount) wrapper.classList.add('empty-entry');
  return wrapper;
}

/**
 * One line per slate in the transcript: `Sales Q3 · v2 · Open`. The version travels with
 * the entry, so a resumed session shows the card it showed when the tool ran.
 */
function buildSlateCard(entry: TranscriptEntry, slate: SlateRef): HTMLElement {
  const open = h('button', {
    type: 'button',
    class: 'btn ghost small slate-open',
    text: 'Open',
    title: 'Open this slate in its own tab',
  });
  open.addEventListener('click', () => void openSlate(slate.id, slate.version));
  return h(
    'div',
    { class: 'slate-card', dataset: { entryId: entry.id, slateId: slate.id } },
    h('span', { class: 'slate-card-title', text: slate.title }),
    h('span', {
      class: 'slate-card-meta',
      text: slateCardVersionLabel(slate),
    }),
    open,
  );
}

/** The files a user entry was sent with; the prompt already ran, so these are read-only. */
function buildEntryAttachments(paths: string[]): HTMLElement {
  const row = h('div', { class: 'msg-attachments' });
  for (const path of paths) {
    row.append(h('span', { class: 'attachment-chip static', text: attachmentLabel(path), title: path }));
  }
  return row;
}

/**
 * Render the buttons an entry offers. Today that is one: raise `agent.maxSteps`, shown on
 * the "stopped after N steps" note so the fix is a click instead of a trip to Settings.
 */
function buildEntryActions(actions: TranscriptAction[]): HTMLElement {
  const row = h('div', { class: 'msg-actions' });
  for (const action of actions) {
    if (action.kind !== 'raise-max-steps') continue;
    // A transcript outlives the config: once the limit already covers this action, say so
    // instead of offering a button that would write the same number again.
    const current = state.config?.agent.maxSteps;
    if (current !== undefined && current >= action.next) {
      row.append(h('span', { class: 'note', text: `Step limit already raised to ${current}.` }));
      continue;
    }
    const button = h('button', {
      class: 'btn primary small',
      text: `Raise step limit to ${action.next}`,
      title: `Sets agent.maxSteps from ${action.current} to ${action.next}`,
    });
    button.addEventListener('click', () => void applyStepLimit(action, button, row));
    row.append(button);
  }
  return row;
}

/**
 * Send the "continue" a stopped turn needs, without going through the composer.
 *
 * The step-limit note only exists because a turn ran out of steps; the user raising the
 * limit has already said yes to the rest of the work, so the resume prompt is sent for them.
 * A running turn is never interrupted — the resume is queued behind it instead.
 */
async function resumeStoppedTurn(): Promise<void> {
  const session = state.current;
  if (!session) return;
  try {
    await api.invoke('session.prompt', {
      sessionId: session.id,
      text: 'continue',
      delivery: sessionBusy() ? 'queue' : 'auto',
    });
  } catch (error) {
    setHint(`Could not continue the turn: ${(error as Error).message}`, 'error');
  }
}

/**
 * Save the higher step limit through the same `config.set` path the Settings panel uses,
 * so the next turn of every session picks it up and the panel shows the new value.
 */
async function applyStepLimit(
  action: TranscriptAction,
  button: HTMLButtonElement,
  row: HTMLElement,
): Promise<void> {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'raising…';
  try {
    const config = state.config ?? (await api.getConfig());
    state.config = await api.saveConfig({ ...config, agent: { ...config.agent, maxSteps: action.next } });
    button.remove();
    row.append(
      h('span', {
        class: 'note',
        text: `Step limit raised to ${state.config.agent.maxSteps} — continuing.`,
      }),
    );
    if (state.settings.open) renderPanels();
    setHint(`agent.maxSteps raised to ${state.config.agent.maxSteps}`);
    // Raising the limit was the only thing standing between the stopped turn and the rest of
    // the work, so finish the job here instead of asking for the same "continue" by hand.
    await resumeStoppedTurn();
  } catch (error) {
    button.disabled = false;
    button.textContent = label;
    setHint(`Could not raise the step limit: ${(error as Error).message}`, 'error');
  }
}

function buildToolCard(entry: TranscriptEntry): HTMLElement {
  // A slate is a document, and a document belongs in a tab: the transcript keeps one line
  // pointing at it instead of the body the model just wrote. Opening the tab is this
  // module's business; the card itself is `toolCard.ts`, which also decides whether the
  // result earns a media preview.
  if (entry.slate && entry.failed !== true) return buildSlateCard(entry, entry.slate);
  return buildToolResultCard(entry, state.chatVerbosity);
}

function appendDelta(entryId: string, text: string): void {
  let node = entryNodes.get(entryId);
  if (!node) {
    node = h(
      'div',
      { class: 'msg assistant', dataset: { entryId } },
      h('div', { class: 'body', html: '<span class="thinking">thinking…</span>' }),
    );
    entryNodes.set(entryId, node);
    els.transcript.append(node);
    tail.noteNewOutput();
  }
  const body = node.querySelector('.body') as HTMLElement | null;
  if (!body) return;
  const accumulated = (body.dataset.raw ?? '') + text;
  body.dataset.raw = accumulated;
  body.innerHTML = renderMarkdown(accumulated);
  // The body is repainted on every chunk, so its blocks lose their controls with it; the
  // pass is cheap and structurally idempotent. No message-level control here — the raw text
  // is still growing — the final `session.entry` rebuilds the row with one.
  decorateCopyables(body);
  rememberDelta(entryId, accumulated);
  speakStream(entryId, text);
  tail.noteNewOutput();
}

function addSystemEntry(text: string): void {
  const entry: TranscriptEntry = {
    id: `sys_${Date.now()}`,
    role: 'system',
    text,
    at: new Date().toISOString(),
  };
  rememberEntry(entry);
  appendEntryElement(entry);
  tail.noteNewOutput();
}

function clearQuestion(): void {
  if (!state.question) return;
  state.question = undefined;
  renderQuestion();
}

function setQuestion(question: PendingQuestion): void {
  state.question = question;
  renderQuestion();
  els.input.focus();
  setHint('The agent is waiting for an answer — click an option or type a reply.');
}

async function answerQuestion(answer: string): Promise<void> {
  els.input.value = answer;
  await sendPrompt();
}

function renderQuestion(): void {
  clear(els.questionSlot);
  const pending = state.question;
  if (!pending) return;

  const card = h(
    'div',
    { class: 'question' },
    h('h3', null, h('span', { text: '?' }), h('span', { text: 'The agent needs an answer' })),
    h('p', { class: 'summary', text: pending.question }),
  );

  if (pending.options.length) {
    const actions = h('div', { class: 'question-actions' });
    for (const option of pending.options) {
      actions.append(
        h('button', {
          class: 'q-option',
          text: option,
          on: { click: () => void answerQuestion(option) },
        }),
      );
    }
    card.append(actions);
  }

  els.questionSlot.append(card);
}

function renderApproval(): void {
  clear(els.approvalSlot);
  const approval = state.approval;
  if (!approval) return;

  const card = h(
    'div',
    { class: 'approval' },
    h('h3', null, h('span', { text: '⚠' }), h('span', { text: 'May I go ahead?' })),
    h('p', {
      class: 'lead',
      text: 'beeCode wants to do something it is not allowed to do on its own. Nothing happens until you answer.',
    }),
    h('div', { class: 'summary', text: approval.summary }),
    h(
      'details',
      { class: 'approval-details' },
      h('summary', { text: 'Why is it asking, and what exactly will it do?' }),
      h('p', { class: 'reason', text: 'Action: ' + approval.toolName }),
      h('p', { class: 'reason', text: approval.reason }),
      h('pre', { text: formatJsonForDisplay(JSON.stringify(approval.toolArgs), 1200) }),
    ),
    h(
      'div',
      { class: 'actions' },
      h('button', {
        class: 'btn primary small',
        text: 'Yes, just this once',
        on: { click: () => void respondApproval(approval.id, 'allow') },
      }),
      h('button', {
        class: 'btn ok small',
        text: 'Yes, and do not ask again this session',
        on: { click: () => void respondApproval(approval.id, 'allow-session') },
      }),
      h('button', {
        class: 'btn danger small',
        text: 'No, do not do this',
        on: { click: () => void respondApproval(approval.id, 'deny') },
      }),
    ),
  );
  els.approvalSlot.append(card);
}

/**
 * Paint the terminal into the pane, where it is a tab beside the gallery and the browser. The
 * tab strip carries the title, so the card only holds the scrollback, the command line and
 * its own close button. Nothing is painted until the first fetch answers.
 */
function renderTerminalPanel(host: HTMLElement): void {
  const current = state.terminal;
  if (!current) return;
  renderTerminal(host, current, {
    run: (command) => void api.terminal.run(command).then(applyTerminal),
    cancel: () => void api.terminal.cancel().then(applyTerminal),
    clear: () => void api.terminal.clear().then(applyTerminal),
    close: () => closeTerminalTab(),
  });
}

/**
 * One entry point for every terminal state: the answer to run/cancel/clear, and the updates
 * the main process pushes while a command is still producing output.
 */
function applyTerminal(next: TerminalState): void {
  state.terminal = next;
  // A closed panel needs no painting: opening it reads the state back.
  if (terminalShown && state.docs.active === TERMINAL_TAB) renderTerminalPanel(els.docPane);
}

/**
 * The gallery card's wiring. Settings → MCP & skills and the main-area Gallery tab mount the same
 * card, so its callbacks live here rather than inside `renderPanels`.
 */
const galleryCallbacks: GalleryCardCallbacks = {
  galleryList: (input: GalleryListQuery) => api.invoke('gallery.list', input),
  galleryDetail: (id: string) => api.invoke('gallery.detail', { id }),
  // The Installed pane of the gallery card reads the same state Settings does.
  installed: () => ({
    loaded: state.integrationsLoaded,
    servers: state.mcpServers,
    skills: state.skills,
  }),
  removeServer: async (name: string) => {
    await api.invoke('mcp.remove', { name });
    const [mcp, config] = await Promise.all([
      api.invoke('mcp.list', {}),
      api.invoke('config.get', {}),
    ]);
    state.mcpServers = mcp.servers;
    state.config = config;
    state.integrationsLoaded = true;
    renderPanels();
  },
  removeSkill: async (name: string) => {
    state.skills = (await api.invoke('skill.remove', { name })).skills;
    state.integrationsLoaded = true;
    renderPanels();
  },
  openMcpWizard: (item: GalleryItem) => {
    openMcpSetupWizard(
      {
        detail: (id: string) => api.invoke('gallery.detail', { id }),
        fromSnippet: (snippet: string, name?: string) =>
          api.invoke('mcp.fromSnippet', { snippet, ...(name ? { name } : {}) }),
        add: (name: string, server: McpServerConfig) => api.invoke('mcp.add', { name, server }),
        verify: (name: string) => api.invoke('mcp.verify', { name }),
        remove: (name: string) => api.invoke('mcp.remove', { name }),
        changed: async () => {
          // The config too: mcp.add writes the file behind the renderer, and a stale snapshot
          // leaves the new server as an orphan card with no way to edit or remove it.
          const [mcp, tools, config] = await Promise.all([
            api.invoke('mcp.list', {}),
            api.invoke('tools.list', {}),
            api.invoke('config.get', {}),
          ]);
          state.mcpServers = mcp.servers;
          state.tools = tools;
          state.config = config;
          renderPanels();
        },
      },
      item,
    );
  },
  galleryInstall: async (id: string, confirm?: boolean) => {
    const result = await api.invoke('gallery.install', {
      id,
      cwd: state.workspace?.root,
      ...(confirm ? { confirm: true } : {}),
    });
    // A collection asks for confirmation and writes nothing, so there is nothing to re-read.
    if (result.kind === 'confirm') return result;
    // An MCP install rewrites the config, so re-read the servers and the config together.
    const [mcp, config] = await Promise.all([
      api.invoke('mcp.list', {}),
      api.invoke('config.get', {}),
    ]);
    state.mcpServers = mcp.servers;
    state.config = config;
    return result;
  },
  openSkillWizard: (item: GalleryItem, from?: GalleryListQuery) => {
    openSkillInstallWizard(
      {
        // The view the user was browsing, so "Install another" offers its neighbours. The
        // wizard overrides `query` with '' when that view held nothing else to offer.
        more: (input) => api.invoke('gallery.list', { ...from, ...input }),
        detail: (id: string) => api.invoke('gallery.detail', { id }),
        install: (id: string, confirm?: boolean) =>
          api.invoke('gallery.install', {
            id,
            cwd: state.workspace?.root,
            ...(confirm ? { confirm: true } : {}),
          }),
        list: () => api.invoke('skill.list', { cwd: state.workspace?.root }),
        read: (name: string) =>
          api.invoke('skill.read', { name, cwd: state.workspace?.root }),
        changed: async () => {
          const skills = await api.invoke('skill.reload', { cwd: state.workspace?.root });
          state.skills = skills.skills;
          renderPanels();
        },
        askAgent: (prompt: string) => prefillComposer(prompt),
      },
      item,
    );
  },
  reloadIntegrations,
  openGallery: () => openGalleryTab(),
};

async function reloadIntegrations(): Promise<void> {
  const [mcp, skills, plugins, wallet] = await Promise.all([
    api.invoke('mcp.reload', {}),
    api.invoke('skill.reload', {}),
    api.invoke('plugin.reload', {}),
    api.invoke('wallet.list', {}),
  ]);
  state.mcpServers = mcp.servers;
  state.skills = skills.skills;
  state.plugins = plugins.plugins;
  state.wallet = wallet.entries;
  state.integrationsLoaded = true;
  renderPanels();
}

/** Show the gallery in the main area: it is a tab, not a settings section. */
function openGalleryTab(): void {
  galleryShown = true;
  writeGalleryOpen(true);
  if (state.settings.open) setSettingsOpen(false);
  activateMainTab(GALLERY_TAB);
  paintGalleryToggle();
}

/** Take the gallery tab away again, landing on the chat when it was the tab on screen. */
function closeGalleryTab(): void {
  if (!galleryShown) return;
  galleryShown = false;
  writeGalleryOpen(false);
  if (state.docs.active === GALLERY_TAB) activateMainTab(CHAT_TAB);
  else renderMainArea();
  paintGalleryToggle();
}

/**
 * The toolbar button and Ctrl+Shift+G are the gallery's switch, not its opener: pressed again
 * while the gallery is on screen they take the tab away, the same way the ✕ in the tab does.
 */
function toggleGalleryTab(): void {
  if (galleryShown && state.docs.active === GALLERY_TAB) closeGalleryTab();
  else openGalleryTab();
}

/** The switch shows its state: the button reads as on while the gallery tab exists. */
function paintGalleryToggle(): void {
  els.openGallery.classList.toggle('on', galleryShown);
  els.openGallery.setAttribute('aria-pressed', String(galleryShown));
}

/** Show the manual in the main area: the help is a tab, exactly like the gallery. */
function openHelpTab(): void {
  helpShown = true;
  writeHelpOpen(true);
  if (state.settings.open) setSettingsOpen(false);
  activateMainTab(HELP_TAB);
  paintHelpToggle();
}

/** Take the Help tab away again, landing on the chat when it was the tab on screen. */
function closeHelpTab(): void {
  if (!helpShown) return;
  helpShown = false;
  writeHelpOpen(false);
  if (state.docs.active === HELP_TAB) activateMainTab(CHAT_TAB);
  else renderMainArea();
  paintHelpToggle();
}

/**
 * The `?` in the topbar and Ctrl+Shift+H are the help's switch, not its opener: pressed again
 * while the help is on screen they take the tab away, the same way the ✕ in the tab does.
 */
function toggleHelpTab(): void {
  if (helpShown && state.docs.active === HELP_TAB) closeHelpTab();
  else openHelpTab();
}

/** The switch shows its state: the button reads as on while the Help tab exists. */
function paintHelpToggle(): void {
  els.openHelp.classList.toggle('on', helpShown);
  els.openHelp.setAttribute('aria-pressed', String(helpShown));
}

/**
 * Show the Voice Gallery in the main area: a page of its own, the way the Skills & MCP gallery is.
 *
 * The page needs room — a catalogue of voices with a Hear button each does not fit in a settings
 * card — so it takes the main area and the topbar's Voices button toggles it back out.
 */
function openVoicesTab(): void {
  voicesShown = true;
  writeVoicesOpen(true);
  if (state.settings.open) setSettingsOpen(false);
  activateMainTab(VOICES_TAB);
  paintVoicesToggle();
}

/** Take the Voice Gallery away again, landing on the chat when it was the tab on screen. */
function closeVoicesTab(): void {
  if (!voicesShown) return;
  voicesShown = false;
  writeVoicesOpen(false);
  if (state.docs.active === VOICES_TAB) activateMainTab(CHAT_TAB);
  else renderMainArea();
  paintVoicesToggle();
}

/** The Voices button is the page's switch, not its opener: pressed again it takes the tab away. */
function toggleVoicesTab(): void {
  if (voicesShown && state.docs.active === VOICES_TAB) closeVoicesTab();
  else openVoicesTab();
}

/**
 * The button exists only while the TTS engine has a catalogue to browse. It reads as on while the
 * page is the tab on screen, the same way the gallery's switch does.
 */
function paintVoicesToggle(): void {
  els.openVoices.classList.toggle('hidden', !voiceCatalogue);
  els.openVoices.classList.toggle('on', voicesShown && state.docs.active === VOICES_TAB);
  els.openVoices.setAttribute('aria-pressed', String(voicesShown && state.docs.active === VOICES_TAB));
}

/**
 * Ask the service whether the local TTS engine publishes a voice catalogue — piper does, a pack
 * like kokoro (every voice in one file) and a hosted endpoint do not (docs/voice-mode.md). The
 * Voices button is shown only then, and the page is taken away if the engine stops qualifying.
 */
async function refreshVoiceCatalogue(): Promise<void> {
  let offered = false;
  try {
    const gallery = await api.invoke('media.voiceGallery', {});
    offered = gallery.engine !== '' && gallery.voices.length > 0;
  } catch {
    offered = false;
  }
  if (offered === voiceCatalogue) {
    paintVoicesToggle();
    return;
  }
  voiceCatalogue = offered;
  if (!voiceCatalogue && voicesShown) {
    voicesShown = false;
    writeVoicesOpen(false);
    if (state.docs.active === VOICES_TAB) activateMainTab(CHAT_TAB);
  }
  paintVoicesToggle();
  renderMainArea();
}

/**
 * The provider sign-in callbacks, shared by Settings → Models and the setup wizard's model page.
 *
 * The service owns the flow and the token; the renderer starts it, opens the page it hands back
 * and reports what the browser step produced. Both surfaces call these, so a sign-in started in
 * the wizard is the same token Settings reads back.
 */
function loginCallbacks() {
  return {
    /**
     * Settings → provider sign-in. The service owns the flow and the token; the renderer only
     * opens the page the service hands back and reports what the browser step produced.
     */
    loginList: () => api.invoke('login.list', {}),
    loginStart: (provider: LoginProviderId) => api.invoke('login.start', { provider }),
    loginPoll: (flowId: string) => api.invoke('login.poll', { flowId }),
    loginComplete: (flowId: string, code: string) => api.invoke('login.complete', { flowId, code }),
    loginCancel: async (flowId: string) => {
      await api.invoke('login.cancel', { flowId });
    },
    loginSignOut: async (provider: LoginProviderId) => {
      await api.invoke('login.signOut', { provider });
    },
    openExternal: (url: string) => void api.openExternal(url),
  };
}

/** The Housekeeping panel's model: the stored report plus the cadence from the config. */
function housekeepingModel(): {
  state?: HousekeepingState;
  config?: HousekeepingConfig;
  running?: boolean;
  hint?: { text: string; tone: 'ok' | 'error' };
} {
  return {
    state: state.housekeeping,
    config: state.config?.housekeeping,
    running: state.housekeepingRunning,
    hint: state.housekeepingHint,
  };
}

/**
 * One housekeeping action: it calls the RPC, then re-reads `housekeeping.get` so the panel
 * shows what the service actually stored instead of what the renderer hoped for.
 */
async function housekeepingAct(action: () => Promise<string | undefined>): Promise<void> {
  state.housekeepingRunning = true;
  if (state.panel === 'housekeeping') renderPanels();
  try {
    const note = await action();
    state.housekeeping = await api.invoke('housekeeping.get', {});
    state.housekeepingHint = note ? { text: note, tone: 'ok' } : undefined;
  } catch (error) {
    state.housekeepingHint = { text: (error as Error).message, tone: 'error' };
  } finally {
    state.housekeepingRunning = false;
    if (state.panel === 'housekeeping') renderPanels();
  }
}

const housekeepingCallbacks: HousekeepingCallbacks = {
  run: () =>
    void housekeepingAct(async () => {
      await api.invoke('housekeeping.run', {});
      return 'Pass finished.';
    }),
  apply: (id) =>
    void housekeepingAct(async () => {
      const result = await api.invoke('housekeeping.apply', { id });
      return result.applied ? 'Done — the policy now says this.' : (result.reason ?? 'Nothing to apply.');
    }),
  dismiss: (id) => {
    const again = state.housekeeping?.report?.suggestions.find((row) => row.id === id)?.reappeared;
    void housekeepingAct(async () => {
      await api.invoke('housekeeping.dismiss', { id });
      return again
        ? 'Dismissed again — it stops coming back now. Undo it under "Dismissed twice".'
        : 'Dismissed. Once more and it stops coming back.';
    });
  },
  undismiss: (id) =>
    void housekeepingAct(async () => {
      await api.invoke('housekeeping.undismiss', { id });
      return 'Dismissals cleared — it is back on the list.';
    }),
  restore: (id) =>
    void housekeepingAct(async () => {
      const result = await api.invoke('housekeeping.restore', { sessionId: id });
      if (!result.restored) return 'Nothing to restore — the archive no longer holds it.';
      // The restored transcript has to reappear in the rail, not only in the archive card.
      state.sessions = await api.invoke('session.list', {});
      return 'Restored — it is back in the rail.';
    }),
  archive: (ids) =>
    void housekeepingAct(async () => {
      const result = await api.invoke('housekeeping.archive', { ids });
      return result.archived ? `Archived ${result.archived} session(s) into ${result.location}.` : 'Nothing was archived.';
    }),
  setConfig: (patch) =>
    void housekeepingAct(async () => {
      const config = state.config;
      if (!config) return 'The config is not loaded yet.';
      adoptSavedConfig(await api.saveConfig({
        ...config,
        housekeeping: { ...config.housekeeping, ...patch },
      }));
      return 'Saved.';
    }),
};

/** Take a config a Settings page just saved: record it for undo and update the held draft. */
function adoptSavedConfig(next: BeeCodeConfig, record = true, fromDraft = false): void {
  const before = state.config;
  state.config = next;
  if (!before) return;
  if (record) recordChange(before, next);
  // The draft's own save is already in the draft; rebasing it would undo a newer toggle.
  if (!fromDraft) rebaseSettingsDraft(before, next);
}

/** Undo on the pages without a draft of their own. */
async function undoConfigChanges(ids: number[]): Promise<void> {
  if (!state.config) return;
  const before = state.config;
  adoptSavedConfig(await api.saveConfig(revertChanges(before, ids)), false);
  dropHistory(ids);
  await refreshAgentsIfChanged(before);
  populateModels();
  await refreshVoice();
  renderPanels();
}

/** An undone agent switch has to show on the agent list and card as well. */
async function refreshAgentsIfChanged(before: BeeCodeConfig): Promise<void> {
  if (!diffConfig(before.subagents, state.config?.subagents).length) return;
  const { agents } = await api.invoke('agents.detect', { probe: false });
  state.detectedAgents = agents;
  state.agents = withInternalAgent(agents);
  clearAgentsDraft();
}

function renderPanels(): void {
  const callbacks = {
    savePolicy,
    // Configuration → Agents offers the same three levels Appearance does, through the same
    // control, so both write one setting and repaint the transcript the same way.
    chat: chatVerbosityControl,
    // The installed voice pack, so Settings → TTS lists the voices it can really say, and a
    // Hear button per voice (docs/voice-mode.md). Both ride the same state the composer's
    // picker reads, so the two surfaces cannot offer different voices.
    voicePack: () => voiceLimits.pack,
    auditionVoice: (voiceName?: string) => void voice.audition(voiceName),
    openDevTools: () => api.openDevTools(),
    listModels: (input: {
      presetId?: string;
      provider?: string;
      baseUrl?: string;
      apiKeyEnv?: string;
      login?: string;
      apiKey?: string;
    }) => api.invoke('models.list', input),
    ...loginCallbacks(),
    /**
     * Settings → LLM portal: the service does the sign-in, the renderer only ships the
     * credentials and re-reads the config so the folded preset lands in the picker at once.
     */
    portalStatus: () => api.invoke('portal.status', {}),
    /**
     * Settings → Media toolchain: the first-run dependency installer. Nothing is fetched
     * until one of these is called from a click (docs/media-playback.md).
     */
    mediaToolchain: () => api.invoke('media.toolchain', {}).then((state) => state.components),
    /**
     * Settings → Voice: the local ASR row reads this probe to say what this machine can
     * transcribe with. Supplied here rather than left to the row’s window.beeCode fallback,
     * which hardcodes the RPC name inside the panel.
     */
    mediaAsr: () => api.invoke('media.asr', {}),
    /**
     * Installing or removing an engine is not a config save — and it is exactly what opens
     * (or closes) the local voice gates, because whisper.cpp and piper are what
     * `LocalMedia.available` looks for. Without the repaint here the composer keeps the
     * controls it had at launch, so the icons only show up after the next start
     * (docs/voice-mode.md).
     */
    mediaToolchainInstall: async (id: string) => {
      const result = await api.invoke('media.toolchain.install', { id });
      await refreshVoice();
      return result;
    },
    mediaToolchainRemove: async (id: string) => {
      const result = await api.invoke('media.toolchain.remove', { id });
      await refreshVoice();
      return result;
    },
    /**
     * Settings → Desktop → Cua driver: the external binary the `cua` driver hands its calls
     * to. Status is offline; the operations run upstream's installer from a click.
     */
    cuaDriver: () => api.invoke('desktop.cua', {}),
    cuaDriverRun: (operation: CuaDriverOperation) =>
      api.invoke('desktop.cua.run', { operation }),
    portalSync: async (input: { email?: string; origin?: string; password?: string }) => {
      const status = await api.invoke('portal.sync', input);
      state.config = await api.invoke('config.get', {});
      populateModels();
      return { status, config: state.config };
    },
    ...galleryCallbacks,
    removeMcpServer: async (name: string) => {
      await api.invoke('mcp.remove', { name });
      const [mcp, config] = await Promise.all([
        api.invoke('mcp.list', {}),
        api.invoke('config.get', {}),
      ]);
      state.mcpServers = mcp.servers;
      state.config = config;
      renderPanels();
    },
    saveConfig: async (next: BeeCodeConfig, options?: { record?: boolean; fromDraft?: boolean }) => {
      const before = state.config;
      adoptSavedConfig(await api.saveConfig(next), options?.record !== false, options?.fromDraft);
      if (before && options?.record === false) await refreshAgentsIfChanged(before);
      populateModels();
      // The media gates live in this config: a save can switch voice mode on or off, so the
      // composer is repainted before the save resolves instead of one frame later.
      await refreshVoice();
      // The service reconnects servers whose definition changed while saving, so read
      // the resulting statuses back instead of reconnecting a second time here.
      const mcp = await api.invoke('mcp.list', {});
      state.mcpServers = mcp.servers;
      // The goal/to-do switch changes the panel immediately; the service rebuilt the
      // tool catalogue in the same save.
      renderGoalPanel();
      renderPanels();
    },
    restartService: () => api.restartService(),
    rerunSetup: () => {
      openSetupWizard();
    },
    pickDirectory: async (options?: { title?: string; defaultPath?: string }) => api.pickDirectory(options),
    /** The workspaces a scheduled run may start in: the open root first, then the recents. */
    workspaceChoices: () =>
      [state.workspace?.root ?? '', ...(state.workspace?.recent ?? [])].filter(
        (entry): entry is string => Boolean(entry),
      ),
    listInstalledApps: () => api.listInstalledApps(),
    pickExecutable: () => api.pickExecutable(),
    cancelSubagent: async (runId: string) => {
      await api.invoke('subagent.cancel', { runId });
    },
    refreshAudit: async () => {
      const [audit, verify] = await Promise.all([
        api.invoke('audit.list', { limit: 80 }),
        api.invoke('audit.verify', {}),
      ]);
      state.audit = audit;
      state.auditVerify = verify;
      renderPanels();
    },
    installPlugins: async (paths: string[]) => {
      const result = await api.invoke('plugin.install', { paths });
      state.plugins = result.plugins;
      renderPanels();
      return result;
    },
    // The inline skill editor: read the playbook out, write the edited one back. Both carry
    // the workspace root, so a project skill resolves in the project it belongs to.
    readSkill: (name: string) => api.invoke('skill.read', { name, cwd: state.workspace?.root }),
    authorSkill: async (name: string, body: string, description?: string) => {
      const result = await api.invoke('skill.author', {
        name,
        body,
        cwd: state.workspace?.root,
        ...(description ? { description } : {}),
      });
      state.skills = result.skills;
      renderPanels();
      return result;
    },
    removeSkill: async (name: string) => {
      const result = await api.invoke('skill.remove', { name });
      state.skills = result.skills;
      renderPanels();
      return result.skills;
    },
    promoteSkill: async (name: string, overwrite?: boolean) => {
      const result = await api.invoke('skill.promote', { name, overwrite });
      state.skills = result.skills;
      renderPanels();
      return result.skills;
    },
    togglePlugin: async (id: string, enabled: boolean) => {
      const result = await api.invoke('plugin.setEnabled', { id, enabled });
      state.plugins = result.plugins;
      renderPanels();
    },
    installSkill: async (input: SkillInstallInput) => {
      const result = await api.invoke('skill.install', input);
      state.skills = result.skills;
      // Rebuilding the panel is how the new card list appears; the note lives in the card.
      renderPanels();
      return result.installed;
    },
    saveWallet: async (input: WalletEntryInput) => {
      const result = await api.invoke('wallet.save', input);
      state.wallet = result.entries;
      renderPanels();
    },
    removeWallet: async (id: string) => {
      const result = await api.invoke('wallet.remove', { id });
      state.wallet = result.entries;
      renderPanels();
    },
    testWallet: async (id: string) => api.invoke('wallet.test', { id }),
    detectAgents: async () => {
      const result = await api.invoke('agents.detect', {});
      state.detectedAgents = result.agents;
      state.agents = withInternalAgent(result.agents);
      renderPanels();
      return result.agents;
    },
    saveAgents: async (next: CliAgentEntry[]) => {
      const result = await api.invoke('agents.save', { agents: next });
      state.detectedAgents = result.agents;
      state.agents = withInternalAgent(result.agents);
      adoptSavedConfig(await api.getConfig());
      // No `renderPanels()` here: rebuilding Settings on every checkbox click threw
      // away the caret in the command box and the scroll position. The card keeps its
      // own enable state and re-renders only on an explicit detect.
      return result.agents;
    },
    setWorkspace: async (path: string) => {
      await applyWorkspace(path);
    },
    forgetWorkspace: async (path: string) => {
      adoptWorkspace(await api.invoke('workspace.forget', { path }));
      state.config = await api.getConfig();
      paintWorkspaceGate();
      renderPanels();
    },
    saveSchedule: async (input: ScheduleInput) => {
      const saved = await api.invoke('scheduler.save', input);
      state.schedules = saved.schedules;
      renderPanels();
    },
    removeSchedule: async (id: string) => {
      const removed = await api.invoke('scheduler.remove', { id });
      state.schedules = removed.schedules;
      renderPanels();
    },
    runSchedule: async (id: string) => {
      const started = await api.invoke('scheduler.run', { id });
      return started.sessionId;
    },
    openSession: (sessionId: string) => {
      // A session lives in the chat view, not behind the settings modal.
      setSettingsOpen(false);
      return openSession(sessionId);
    },
    repaint: () => renderPanels(),
  };

  const explorerCallbacks = {
    open: (path?: string) => void openExplorer(path),
    openDoc: (path: string) => void openDocTab(path),
    reveal: (path?: string) => revealInExplorer(path),
    contextMenu: (entry: { path: string; dir: boolean } | undefined, at: { x: number; y: number }) =>
      showExplorerMenu(entry, at),
    addKnowledge: () => void addKnowledgeFolder(),
    signInMicrosoft: () => void startMicrosoftSignIn(),
    openSignInPage: (url: string) => void api.openExternal(url),
    removeKnowledge: (path: string) => void detachKnowledgeFolder(path),
    toggleKnowledgeSource: () => toggleKnowledgeSourceForm(),
    editKnowledgeSource: (patch: Partial<KnowledgeSourceForm>) => {
      // Typing is kept without a repaint (see editKnowledgeSourceForm), but the kind decides
      // which fields exist — a ref belongs to git, credentials to WebDAV — so it must repaint
      // or the form keeps showing the previous kind's inputs.
      editKnowledgeSourceForm(patch);
      if (patch.kind) renderPanels();
    },
    addKnowledgeSource: () => void attachKnowledgeSource(),
    syncKnowledge: (path?: string) => void syncKnowledgeSources(path),
    selectKnowledge: (path: string) => {
      state.explorer = { ...state.explorer, copyTarget: path };
      renderPanels();
    },
    editKnowledgeName: (name: string) => {
      // Re-rendering on every keystroke would fight the caret; only the value is kept.
      state.explorer = { ...state.explorer, newFolder: name };
    },
    createKnowledgeFolder: (path: string) => void createKnowledgeSubfolder(path),
    openSlate: (id: string, version?: number) => void openSlate(id, version),
    diffSlate,
    removeSlate: (id: string) => removeSlate(id),
    promoteSlate: (id: string, version: number) => promoteSlate(id, version),
    packageSlate: (id: string, version: number) => packageSlate(id, version),
    copyToKnowledge: (path: string) => void copyFileToKnowledge(path),
  };

  const host = state.settings.open ? els.settingsBody : els.panelBody;

  /**
   * Read the Memory section. The flag stops a failing read from repainting — and so
   * re-reading — on every paint; a failed read leaves an empty listing on screen instead.
   */
  let memoryReading = false;
  const loadMemory = async (): Promise<void> => {
    if (memoryReading) return;
    memoryReading = true;
    try {
      state.memory = await api.invoke('memory.list', {});
    } catch (error) {
      setHint(`Could not read memory: ${(error as Error).message}`, 'error');
      state.memory = {
        store: 'notes',
        folder: '',
        notes: [],
        proposals: [],
        skipped: [],
        dangling: [],
        shadowed: [],
      };
    } finally {
      memoryReading = false;
    }
    renderPanels();
  };

  /**
   * The settings dialog hosts what used to be four panel tabs — General, Permissions,
   * MCP & skills and Scheduled runs — so they keep their render functions and change only
   * their host. The side panel keeps the session surfaces: subagents, activity and files.
   */
  const renderSettingsSection = (): void => {
    const section = state.settings.section;
    // A microphone test is audio, not state: it has to stop when its card is no longer the page
    // on screen, or the clip goes on playing behind Settings → Appearance.
    if (section !== 'voice') stopMicTest();
    if (section === 'appearance') {
      renderAppearance(host, themeControl, chatVerbosityControl, fontScaleControl);
      return;
    }
    if (section === 'voice') {
      renderMicSettings(host, { speechToText: voiceLimits.asr });
      return;
    }
    if (section === 'tools' && state.config) {
      if (!state.memory) void loadMemory();
      renderTools(host, state.tools, state.config, async (disabled) => {
        adoptSavedConfig(await api.saveConfig({
          ...state.config!,
          tools: { ...(state.config!.tools ?? { disabled: [] }), disabled },
        }));
        // The service rebuilt its catalogue — re-read the flags so a reopen tells the truth.
        state.tools = await api.invoke('tools.list', {});
      });
      // A fresh profile skips the bulk load, so the catalogue may not have arrived yet.
      if (state.tools.length === 0) {
        void api
          .invoke('tools.list', {})
          .then((tools) => {
            state.tools = tools;
            renderPanels();
          })
          .catch((error: unknown) =>
            setHint(`Could not read the tool catalogue: ${(error as Error).message}`, 'error'),
          );
      }
      renderMemory(host, state.memory, {
        reveal: (folder) => {
          void api.revealPath(folder).catch((error: unknown) =>
            setHint(`Could not open the notes folder: ${(error as Error).message}`, 'error'),
          );
        },
        accept: (id) => {
          void api
            .invoke('memory.acceptProposal', { id })
            .then(() => loadMemory())
            .catch((error: unknown) => setHint(`Could not keep that note: ${(error as Error).message}`, 'error'));
        },
        discard: (id) => {
          void api
            .invoke('memory.discardProposal', { id })
            .then(() => loadMemory())
            .catch((error: unknown) => setHint(`Could not discard that note: ${(error as Error).message}`, 'error'));
        },
        refresh: () => {
          state.memory = null;
          void loadMemory();
        },
      });
      appendRecentChanges(host, undoConfigChanges, configUndoRestores);
      return;
    }
    if (section === 'permissions') {
      renderPermissions(host, state.policy, state.config, callbacks);
      appendPermissionChanges(host, undoPolicyChanges, policyRestores);
      appendRecentChanges(host, undoConfigChanges, configUndoRestores);
      return;
    }
    if (section === 'integrations') {
      renderIntegrations(host, state.mcpServers, state.skills, state.plugins, state.config, callbacks);
      appendRecentChanges(host, undoConfigChanges, configUndoRestores);
      return;
    }
    if (section === 'wallet') {
      renderWallet(host, state.wallet, callbacks);
      return;
    }
    if (section === 'scheduled') {
      renderScheduler(host, state.schedules, callbacks);
      return;
    }
    if (section === 'about') {
      renderAbout(host, state.info, {
        check: () => void checkForUpdates(),
        notes: () =>
          void (state.update.state === 'available' ? openReleaseNotes() : openChangelog()),
        openRepo: () => void api.openExternal(REPO_URL),
      });
      return;
    }
    if (state.config) {
      // Everything past the branches above is one of the split config pages; the cast is the
      // remainder of the union, which is exactly ConfigTab.
      renderSettings(host, state.config, callbacks, state.detectedAgents, section as ConfigTab);
      return;
    }
    clear(host);
    host.append(h('div', { class: 'empty', text: 'Reading the configuration…' }));
    // Boot skips the bulk load until a workspace exists, so Settings fetches what it needs
    // itself rather than showing an empty dialog on a fresh profile.
    void api
      .getConfig()
      .then((config) => {
        state.config = config;
        renderPanels();
      })
      .catch((error: unknown) => setHint(`Could not read the config: ${(error as Error).message}`, 'error'));
  };

  if (state.settings.open) {
      // The nav is repainted with the section: Developer mode decides which items exist, and it
      // arrives with the config this render may just have read.
      paintSettingsNav();
      renderSettingsSection();
      // The update row is painted after the config form, not woven into it: it writes no
      // config, and the form is rebuilt from a draft on every keystroke.
      paintUpdates();
    }
  else if (state.panel === 'subagents') renderSubagents(host, state.subagents, state.agents, callbacks);
  else if (state.panel === 'explorer') {
    // First visit reads the workspace root; after that the listing is re-read when the tab
    // is opened again (see the tab handler) or when the user navigates.
    if (state.explorer.listing || state.explorer.error) {
      renderExplorer(
        host,
        { ...state.explorer, knowledge: state.workspace?.knowledge ?? [], wallet: state.wallet },
        explorerCallbacks,
      );
    } else void openExplorer(state.explorer.path);
  } else if (state.panel === 'slates') {
    // The slate actions live on the explorer handler set, not on the settings one: passing
    // `callbacks` alone left Open, Remove and Promote silent no-ops.
    renderSlates(host, state.slates, state.slateError, { ...callbacks, ...explorerCallbacks });
  }
  else if (state.panel === 'media') renderMediaLibrary(host, state.media, mediaCallbacks);
  else if (state.panel === 'housekeeping') renderHousekeeping(host, housekeepingModel(), housekeepingCallbacks);
  else renderActivity(host, state.audit, callbacks, state.auditVerify);
  applySlatePulse();
}

/**
 * Paint the changelog dialog and show it. Every entry point — the announcement after an install,
 * the update badge, the button in Settings — builds one model and hands it here.
 */
function showWhatsNew(model: WhatsNewModel): void {
  presentWhatsNew(els.whatsNew, model, {
    // The download URL is derived in the main process from the status it fetched; the renderer
    // only asks for it.
    onDownload: () => void api.updates.download(),
    onClose: closeWhatsNewDialog,
  });
  // Reopened while an installer is already on its way: the footer picks the bar up where it is.
  paintWhatsNewDownload(state.download);
}

function closeWhatsNewDialog(): void {
  closeWhatsNew(els.whatsNew);
}

/** True while the changelog dialog is up, so Escape closes it before anything under it. */
function whatsNewOpen(): boolean {
  return isWhatsNewOpen(els.whatsNew);
}

/**
 * First run after an install or an update. The main process owns the decision (it holds the
 * changelog and the version this install last ran), so this only renders what it reports — and
 * a failure here must not disturb the boot, because the changelog is a nicety.
 */
async function announceWhatsNew(): Promise<void> {
  let view: WhatsNewView;
  try {
    view = await api.updates.whatsNew();
  } catch {
    return;
  }
  if (!view.show) return;
  showWhatsNew(whatsNewForInstall(view));
  // Acknowledged as soon as it is on screen: the point of the flag is "you were shown this",
  // not "you read it", and a dialog nobody dismisses must not come back on every launch.
  void api.updates.markWhatsNewSeen(view.currentVersion);
}

/**
 * "View changes" for the update that is waiting. The notes come from the release itself, and
 * the complete log is offered behind them, so the dialog answers both "what does this release
 * do" and "what have I missed" without a second round trip when the toggle is pressed.
 */
async function openReleaseNotes(): Promise<void> {
  if (state.update.state !== 'available') return;
  const { release, version } = state.update;
  const all = await api.updates
    .whatsNew()
    .then((view) => view.all)
    .catch(() => []);
  showWhatsNew(whatsNewForRelease(release, version, all));
}

/** The complete changelog, for someone who asked rather than being told. */
async function openChangelog(): Promise<void> {
  try {
    showWhatsNew(whatsNewForLog(await api.updates.whatsNew()));
  } catch {
    addSystemEntry('Could not read the changelog.');
  }
}

/**
 * Smoke-check hook: open the changelog dialog on the bundled file, report what it painted, then
 * close it. The gate drives a real window, so it must never be left with a dialog over the
 * surfaces it measures afterwards.
 */
window.__whatsNewSample = async (): Promise<Record<string, unknown>> => {
  showWhatsNew(whatsNewForLog(await api.updates.whatsNew()));
  const entries = Array.from(document.querySelectorAll('#whats-new-body .whats-new-entry'));
  const painted = {
    open: whatsNewOpen(),
    entries: entries.length,
    versions: entries.map((entry) => entry.querySelector('.whats-new-version')?.textContent ?? ''),
    // The first section is rendered as markdown, so a bullet has to have become a list item.
    bullets: document.querySelectorAll('#whats-new-body .whats-new-text li').length,
    listHidden: els.whatsNew.full.classList.contains('hidden'),
    downloadHidden: els.whatsNew.download.classList.contains('hidden'),
  };
  closeWhatsNewDialog();
  return { ...painted, closed: !whatsNewOpen() };
};

/**
 * The release entry point, fed a fabricated release: the update feed is not something a smoke
 * run may touch, so the model is built here instead. It must name the waiting version and offer
 * the download button, which the install announcement does not.
 */
window.__whatsNewReleaseSample = async (): Promise<Record<string, unknown>> => {
  const view = await api.updates.whatsNew();
  showWhatsNew(
    whatsNewForRelease(
      {
        version: '0.2.0',
        tag: 'v0.2.0',
        name: 'beeCode 0.2.0',
        notes: 'Fabricated release notes, so the update entry point can be asserted offline.',
        url: 'https://example.invalid/beecode/releases/v0.2.0',
        publishedAt: '2020-01-02T00:00:00.000Z',
        asset: null,
      },
      view.currentVersion,
      view.all,
    ),
  );
  const painted = {
    title: els.whatsNew.title.textContent,
    entries: els.whatsNew.body.querySelectorAll('.whats-new-entry').length,
    downloadHidden: els.whatsNew.download.classList.contains('hidden'),
    downloadLabel: els.whatsNew.download.textContent,
  };
  closeWhatsNewDialog();
  return { ...painted, closed: !whatsNewOpen() };
};

/**
 * Open or close the settings dialog. Configuration belongs to the app rather than to a
 * session, so it is a single modal instead of three more tabs in the side panel.
 */
/** Kept so closing the dialog can forget the query the nav was searching with. */
let settingsSearch: SettingsSearchBox | undefined;

/** The sections the dialog offers right now: Safe Wallet is developer-mode only. */
function settingsSectionsOnOffer(): SettingsSectionId[] {
  const developer = state.config?.features?.developerMode === true;
  return (Object.keys(SETTINGS_SECTION_LABELS) as SettingsSectionId[]).filter(
    (id) => id !== 'wallet' || developer,
  );
}

/**
 * Open the section an entry lives in and flash the row it names. The section paints its cards
 * synchronously, but the ones that load a list (tools, memory, the agent catalogue) paint a
 * second time when their data lands and put the reader back at the top with it, so the row is
 * revealed once more after that has had its chance to happen.
 */
function gotoSettingsEntry(entry: SettingsEntry): void {
  setSettingsOpen(true, entry.section);
  revealSetting(els.settingsBody, entry.title);
  window.setTimeout(() => revealSetting(els.settingsBody, entry.title), 250);
}

function setSettingsOpen(open: boolean, section?: SettingsSection): void {
  // Another section is another page and opens at the top; repainting the one on screen — a
  // ticked checkbox, a save — keeps the reader's place (see clear()).
  if (section && section !== state.settings.section) resetScroll(els.settingsBody);
  state.settings = { open, section: section ?? state.settings.section };
  els.settingsModal.classList.toggle('hidden', !open);
  els.openSettings.setAttribute('aria-pressed', String(open));
  paintSettingsNav();
  // Closing the dialog is the Cancel button: the unsaved drafts go with it.
  if (!open) {
    clearSettingsDraft();
    clearAgentsDraft();
    settingsSearch?.clear();
    stopMicTest();
  }
  // Repaint whichever surface is on screen: opening paints the dialog, closing paints the tab
  // strip again, because an edit made in the dialog can change what a tab shows.
  renderPanels();
  if (!open) return;
  // The catalogue is a probe, so it is refreshed on open rather than kept warm.
  if (state.settings.section === 'general') void refreshAgentCatalogue();
}

/** Mark the section the dialog is showing; also run on open so the state survives a reload. */
function paintSettingsNav(): void {
  // Developer mode gates what is not ready for general release: the Safe Wallet (Configuration →
  // Safe Wallet) is one such surface, so its nav item exists only while features.developerMode is
  // on. Reaching the section without it falls back to General.
  const developer = state.config?.features?.developerMode === true;
  const walletItem = els.settingsNav.querySelector<HTMLButtonElement>('.modal-nav-item[data-settings="wallet"]');
  if (walletItem) walletItem.hidden = !developer;
  if (!developer && state.settings.section === 'wallet') state.settings.section = 'general';
  for (const item of els.settingsNav.querySelectorAll<HTMLButtonElement>('.modal-nav-item')) {
    const active = item.dataset.settings === state.settings.section;
    item.classList.toggle('active', active);
    item.setAttribute('aria-selected', String(active));
  }
}

/**
 * The user's own way into the internal browser — the terminal button's counterpart. With no
 * page open it asks the host for one (home page, same sandbox, same tab cap); with pages
 * already open it just brings the browser view to the front.
 */
function openBrowser(): void {
  if (browserShown) {
    if (state.docs.active !== BROWSER_TAB) activateMainTab(BROWSER_TAB);
    return;
  }
  api.browser.command({ kind: 'open' });
}

/**
 * Show the terminal in the main area: it is a tab, exactly like the gallery and the help, and
 * it reads its scrollback back from the main process when it comes on screen.
 */
function openTerminalTab(): void {
  terminalShown = true;
  if (state.settings.open) setSettingsOpen(false);
  activateMainTab(TERMINAL_TAB);
  paintTerminalToggle();
  void api.terminal.state().then(applyTerminal);
}

/** Take the terminal tab away again, landing on the chat when it was the tab on screen. */
function closeTerminalTab(): void {
  if (!terminalShown) return;
  terminalShown = false;
  if (state.docs.active === TERMINAL_TAB) activateMainTab(CHAT_TAB);
  else renderMainArea();
  paintTerminalToggle();
}

/** The topbar button and Ctrl+` both flip the panel: out when it is the tab on screen, in otherwise. */
function toggleTerminalTab(): void {
  if (terminalShown && state.docs.active === TERMINAL_TAB) closeTerminalTab();
  else openTerminalTab();
}

/** The switch shows its state: the button reads as on while the terminal tab exists. */
function paintTerminalToggle(): void {
  els.toggleTerminal.classList.toggle('on', terminalShown);
  els.toggleTerminal.setAttribute('aria-pressed', String(terminalShown));
}

/* -------------------------------------------------------------------- plan */

/** Mirrors the goal/to-do stores of the current session into the panel above the composer. */
function renderGoalPanel(): void {
  renderPlan(
    els.goalSlot,
    {
      enabled: state.config?.features?.goalTodo !== false,
      goal: state.goal,
      todos: state.todos,
      archived: state.archived,
    },
    {
      setGoal: async (text: string) => {
        if (!state.current) return;
        // The `session.goal` event repaints the panel; nothing is assumed locally.
        await api.invoke('goal.set', { sessionId: state.current.id, text });
      },
      clearGoal: async () => {
        if (!state.current) return;
        await api.invoke('goal.clear', { sessionId: state.current.id });
      },
    },
  );
}

const workspaceActions: WorkspaceActions = {
  choose: async () => {
    const picked = await api.pickDirectory({
      title: 'Choose a workspace folder',
      defaultPath: state.workspace?.root || state.workspace?.recent[0],
    });
    if (picked) await applyWorkspace(picked);
  },
  useRecent: (path) => applyWorkspace(path),
  forget: async (path) => {
    adoptWorkspace(await api.invoke('workspace.forget', { path }));
    state.config = await api.getConfig();
    paintWorkspaceGate();
    renderPanels();
  },
};

/* ---------------------------------------------------------------- setup wizard */

/** Set once per window: setup is offered on the first service-ready paint, never again. */
let setupOffered = false;

/**
 * First-run setup, and Settings → "Run setup again".
 *
 * A dialog over the app rather than a gate: the workspace gate already refuses work that needs
 * a folder, so nothing has to be locked while the wizard is open. Everything it changes goes
 * through the ordinary paths — the folder picker, `config.set`, the mode switch — which is why
 * a half-finished run leaves a working app and simply opens again next launch.
 */
function openSetupWizard(): { close(): void } {
  return openOnboardingWizard({
    ...loginCallbacks(),
    listModels: (input) => api.invoke('models.list', input),
    facts: () => ({
      workspaceRoot: state.workspace?.root ?? '',
      modelReady: modelReady(state.config?.models ?? [], state.config?.defaultModelId),
    }),
    mode: () => state.current?.mode ?? rememberedMode(),
    verbosity: () => state.config?.agent?.verbosity ?? VERBOSITY_DEFAULT,
    portalOrigin: () => state.config?.portal?.origin?.trim() || 'https://enter.ne1.dev',
    theme: themeControl,
    fontScale: fontScaleControl,
    chat: chatVerbosityControl,
    modelSummary: () => {
      const presets = state.config?.models ?? [];
      const preset = presets.find((entry) => entry.id === state.config?.defaultModelId);
      return preset ? `${preset.label} · ${preset.model}` : 'not chosen yet';
    },
    recents: () => state.workspace?.recent ?? [],
    pickWorkspace: async () => {
      await workspaceActions.choose();
    },
    useWorkspace: async (path) => {
      await workspaceActions.useRecent(path);
    },
    saveModel: async (choice) => {
      const config = state.config;
      if (!config) return 'beeCode is still starting — try again in a moment.';
      if (choice.kind === 'signin') {
        if (!choice.email.trim()) return 'Enter the e-mail the account is under.';
        if (!choice.password) return 'Enter the password for that account.';
        // The portal is off by default, and a sync against a portal that is off is a no-op:
        // signing in without switching it on (and without the address to sign in to) is how
        // setup used to end with a valid account and no model at all. Saving first also means
        // the next launch syncs by itself.
        const origin = choice.origin.trim() || config.portal?.origin?.trim() || 'https://enter.ne1.dev';
        state.config = await api.saveConfig({
          ...config,
          portal: { ...config.portal, enabled: true, origin, email: choice.email.trim() },
        });
        const status = await api.invoke('portal.sync', {
          origin,
          email: choice.email.trim(),
          password: choice.password,
        });
        state.config = await api.invoke('config.get', {});
        adoptModelChange();
        if (status.error) return `portal: ${status.error}`;
        return undefined;
      }
      const problem = manualModelProblem(choice);
      if (problem) return problem;
      const preset = manualModelPreset(choice);
      // The samples the app ships with are dropped here: setup leaves exactly the model the user
      // configured, so Settings does not keep offering endpoints nobody chose.
      state.config = await api.saveConfig({ ...config, defaultModelId: preset.id, models: [preset] });
      adoptModelChange();
      return undefined;
    },
    saveMode: async (mode) => {
      const config = state.config;
      if (!config) return 'beeCode is still starting — try again in a moment.';
      try {
        state.config = await api.saveConfig({ ...config, agent: { ...config.agent, defaultMode: mode } });
        // The remembered mode decides what the *next* session starts in; a session that is
        // already open is switched too, because the user just said how they want it to behave.
        rememberMode(mode);
        els.modeSelect.value = mode;
        if (state.current && state.current.mode !== mode) {
          await api.invoke('session.setMode', { sessionId: state.current.id, mode });
          state.current.mode = mode;
        }
      } catch (err) {
        return `Could not save the mode: ${(err as Error).message}`;
      }
      syncModeHint();
      return undefined;
    },
    saveVerbosity: async (level) => {
      const config = state.config;
      if (!config) return 'beeCode is still starting - try again in a moment.';
      try {
        state.config = await api.saveConfig({
          ...config,
          agent: { ...config.agent, verbosity: clampVerbosity(level) },
        });
      } catch (err) {
        return `Could not save the verbosity: ${(err as Error).message}`;
      }
      return undefined;
    },
    closed: (finished) => void setupClosed(finished),
  });
}

/** The wizard left the screen: record it, so the next launch goes straight to the app. */
async function setupClosed(finished: boolean): Promise<void> {
  try {
    if (finished) await api.onboarding.complete();
    else await api.onboarding.skip();
  } catch {
    // A flag that cannot be written is not worth an error dialog: worst case it opens again.
  }
  if (finished) setHint('Setup complete — Settings can change any of it later.');
}

/** Offer setup once, when the main process says it never ran on this machine. */
async function maybeOpenSetup(): Promise<void> {
  if (setupOffered) return;
  setupOffered = true;
  try {
    const onboarding = await api.onboarding.state();
    if (!onboarding.complete) openSetupWizard();
  } catch {
    // An unreadable flag means "not set up": one extra wizard beats a user who never sees it.
    setupOffered = false;
  }
}

function paintWorkspaceGate(): void {
  renderWorkspaceGate(els.workspaceGate, state.workspace, workspaceActions);
  // The gate covers the chat column visually, but a hidden composer is still reachable
  // with Tab — `inert` is what keeps focus and the screen-reader cursor out of the
  // surfaces the service would refuse anyway. Settings stays live so the workspace and
  // the agent catalogue can still be configured.
  const gated = !state.workspace?.configured;
  for (const node of [els.transcript, els.goalSlot, els.approvalSlot, els.questionSlot, els.composer]) {
    node.toggleAttribute('inert', gated);
    if (gated) node.setAttribute('aria-hidden', 'true');
    else node.removeAttribute('aria-hidden');
  }
  // The composer's disabled state follows the gate, including on the first paint (the
  // early-return path in loadAll never reached renderBusy before).
  renderBusy();
}

/**
 * Adopt a workspace state the service just handed back. `state.info` carries the workspace
 * the host reported at boot and About (plus the file dialogs) read it from there, so the new
 * root has to be written back — otherwise About keeps saying "not chosen yet" while the
 * Workspace tab already shows the folder.
 */
function adoptWorkspace(next: WorkspaceState): WorkspaceState {
  state.workspace = next;
  const root = next.root ?? '';
  if (state.info && state.info.workspace !== root) state.info = { ...state.info, workspace: root };
  return next;
}

/**
 * Switch the workspace folder (validated and persisted by the service). Sessions keep the
 * directory they were created in, so a conversation rooted somewhere else is not silently
 * re-pointed: the user gets a fresh session inside the new folder instead.
 */
async function applyWorkspace(path: string): Promise<void> {
  try {
    const switched = adoptWorkspace(await api.invoke('workspace.set', { path }));
    // A folder picked for the previous workspace must not leak into the session started here.
    state.lastCwd = undefined;
    // Document tabs are rooted in the old folder, so they no longer describe the workspace.
    state.docs = emptyDocTabs();
    renderMainArea();
    state.config = await api.getConfig();
    // The explorer is rooted in the workspace, so its cache belongs to the previous one.
    state.explorer = {};
    if (state.current?.cwd !== switched.root) {
      state.current = undefined;
      state.entries = [];
      state.goal = undefined;
      state.todos = [];
      state.archived = [];
      state.approval = undefined;
      state.question = undefined;
      await newSession();
    }
    paintWorkspaceGate();
    renderHeader();
    renderGoalPanel();
    renderPanels();
    setHint(`Workspace: ${switched.root}`);
  } catch (error) {
    setHint(`Could not use that folder: ${(error as Error).message}`, 'error');
  }
}

/* -------------------------------------------------------------- explorer */

/* ------------------------------------------------------------ knowledge */

/** The knowledge folder copies land in: the selected one, else the first attached. */
function knowledgeTarget(): string | undefined {
  return state.explorer.copyTarget ?? state.workspace?.knowledge?.[0]?.path;
}

/** Adopt a returned workspace state and repaint both surfaces that show knowledge. */
function applyKnowledge(next: WorkspaceState): void {
  adoptWorkspace(next);
  const selected = state.explorer.copyTarget;
  state.explorer = {
    ...state.explorer,
    knowledge: next.knowledge,
    // A mirror never takes copies, so the fallback picks the first local shelf.
    copyTarget: next.knowledge.some((folder) => folder.path === selected)
      ? selected
      : (next.knowledge.find((folder) => !folder.source)?.path ?? next.knowledge[0]?.path),
  };
  renderPanels();
}

/** The form starts as a URL source: it is the one kind that needs nothing but a location. */
function emptyKnowledgeSourceForm(): KnowledgeSourceForm {
  return { kind: 'url', url: '', label: '', ref: '', username: '', password: '', auth: '' };
}

/** Open or close the "add a remote source" form in the knowledge panel. */
function toggleKnowledgeSourceForm(): void {
  const open = state.explorer.sourceForm === undefined;
  state.explorer = { ...state.explorer, sourceForm: open ? emptyKnowledgeSourceForm() : undefined };
  renderPanels();
}

/**
 * Patch one field of that form.
 *
 * No repaint: the form is a live `<input>`, and re-rendering on every keystroke would fight
 * the caret (the same reason the new-subfolder field works this way). A previous error keeps
 * its message until the next attempt, which repaints anyway.
 */
function editKnowledgeSourceForm(patch: Partial<KnowledgeSourceForm>): void {
  const form = state.explorer.sourceForm;
  if (!form) return;
  state.explorer = { ...state.explorer, sourceForm: { ...form, ...patch } };
}

/**
 * Start the assisted Microsoft 365 sign-in for the SharePoint source being added.
 *
 * The service runs the OAuth device code flow and returns a short code; the form shows it and the
 * browser opens on Microsoft's page. Tenant, client id and scope stay inside the service, and the
 * Safe Wallet entry files itself when the user finishes signing in.
 */
async function startMicrosoftSignIn(): Promise<void> {
  try {
    const clientId = (state.explorer.sourceForm?.clientId ?? '').trim();
    const prompt = await api.invoke(
      'sharepoint.signInStart',
      clientId === '' ? {} : { clientId },
    );
    const form = state.explorer.sourceForm;
    if (!form) return;
    state.explorer = {
      ...state.explorer,
      sourceForm: {
        ...form,
        signIn: { userCode: prompt.userCode, verificationUri: prompt.verificationUri },
      },
    };
    renderPanels();
    void api.openExternal(prompt.verificationUri);
    void pollMicrosoftSignIn(prompt.flowId, prompt.expiresIn);
  } catch (error) {
    editMicrosoftSignIn({ error: (error as Error).message });
  }
}

/** Keep the code or the failure on the form, and repaint so the user can see it. */
function editMicrosoftSignIn(patch: {
  userCode?: string;
  verificationUri?: string;
  error?: string;
  adminConsentUrl?: string;
}): void {
  const form = state.explorer.sourceForm;
  if (!form) return;
  const signIn = { userCode: '', verificationUri: '', ...form.signIn, ...patch };
  state.explorer = { ...state.explorer, sourceForm: { ...form, signIn } };
  renderPanels();
}

/**
 * Poll the pending sign-in until it finishes or the code expires. On success the wallet entry the
 * service filed is selected on the form, so "attach" is the only thing left for the user to do.
 */
async function pollMicrosoftSignIn(flowId: string, expiresIn: number): Promise<void> {
  const deadline = Date.now() + expiresIn * 1000;
  let wait = 5000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, wait));
    let result: {
      status: string;
      id?: string;
      entries?: typeof state.wallet;
      error?: string;
      adminConsentUrl?: string;
    };
    try {
      result = await api.invoke('sharepoint.signInPoll', { flowId });
    } catch (error) {
      editMicrosoftSignIn({ error: (error as Error).message });
      return;
    }
    if (result.status === 'pending') continue;
    if (result.status === 'slow_down') {
      wait += 5000;
      continue;
    }
    if (result.status === 'done') {
      const form = state.explorer.sourceForm;
      if (!form) return;
      if (result.entries) state.wallet = result.entries;
      state.explorer = {
        ...state.explorer,
        sourceForm: { ...form, auth: result.id, signIn: undefined, error: undefined },
      };
      renderPanels();
      return;
    }
    editMicrosoftSignIn({
      error: result.error ?? 'the sign-in failed',
      adminConsentUrl: result.adminConsentUrl,
    });
    return;
  }
  editMicrosoftSignIn({ error: 'the sign-in timed out — start it again' });
}

/**
 * Mirror a URL, a WebDAV collection or a git repository and attach the mirror.
 *
 * The call is deliberately slow — the service finishes the first mirror before it attaches
 * anything — so the form owns its own busy flag and keeps the typed values on failure.
 */
async function attachKnowledgeSource(): Promise<void> {
  const form = state.explorer.sourceForm;
  if (!form || form.busy) return;
  const url = form.url.trim();
  if (!url) {
    state.explorer = { ...state.explorer, sourceForm: { ...form, error: 'Enter a location first.' } };
    renderPanels();
    return;
  }
  state.explorer = { ...state.explorer, sourceForm: { ...form, busy: true, error: undefined } };
  renderPanels();
  try {
    const auth = form.auth ?? '';
    const next = await api.invoke('knowledge.addSource', {
      kind: form.kind,
      url,
      label: form.label.trim() || undefined,
      ref: form.kind === 'git' ? form.ref.trim() || undefined : undefined,
      username: auth ? undefined : form.username.trim() || undefined,
      password: auth ? undefined : form.password || undefined,
      auth: auth || undefined,
    });
    const attached = (next.knowledge ?? []).find((folder) => folder.source?.url === url);
    state.explorer = { ...state.explorer, sourceForm: undefined };
    applyKnowledge(next);
    setPanelNotice(`Knowledge source mirrored: ${attached?.label ?? url} (read-only for the agent)`);
  } catch (error) {
    state.explorer = { ...state.explorer, sourceForm: { ...form, busy: false, error: (error as Error).message } };
    renderPanels();
  }
}

/** Re-mirror one source, or every one, then report what happened. */
async function syncKnowledgeSources(path?: string): Promise<void> {
  if (state.explorer.sourceForm?.busy) return;
  const label = path ? (state.workspace?.knowledge ?? []).find((item) => item.path === path)?.label ?? path : 'knowledge sources';
  setPanelNotice(`Mirroring ${label}…`);
  try {
    const next = await api.invoke('knowledge.sync', path ? { path } : {});
    applyKnowledge(next);
    const failed = (next.knowledge ?? []).filter((folder) => folder.syncError);
    if (failed.length > 0) {
      // A failed sync keeps the previous snapshot, so the agent still has content to read.
      setPanelNotice(`Mirror failed for ${failed[0].label}: ${failed[0].syncError} (the previous copy is kept)`, 'warn');
      return;
    }
    setPanelNotice(`Mirrored ${label}`);
  } catch (error) {
    setPanelNotice(`Could not mirror ${label}: ${(error as Error).message}`, 'error');
  }
}

/**
 * Attach a shared knowledge folder. The picker is the whole write path: the service refuses
 * a path that is not an existing folder, and the agent can never call this at all.
 */
async function addKnowledgeFolder(): Promise<void> {
  try {
    const picked = await api.pickDirectory({
      title: 'Attach a read-only knowledge folder',
      defaultPath: state.workspace?.root || state.workspace?.recent[0],
    });
    if (!picked) return;
    applyKnowledge(await api.invoke('knowledge.add', { path: picked }));
    setPanelNotice(`Knowledge folder attached (read-only for the agent): ${picked}`);
  } catch (error) {
    setPanelNotice(`Could not attach that folder: ${(error as Error).message}`, 'error');
  }
}

/** Detach a knowledge folder. Nothing on disk is touched. */
async function detachKnowledgeFolder(path: string): Promise<void> {
  try {
    applyKnowledge(await api.invoke('knowledge.remove', { path }));
    setPanelNotice(`Knowledge folder detached: ${path}`);
  } catch (error) {
    setPanelNotice(`Could not detach that folder: ${(error as Error).message}`, 'error');
  }
}

/** Create the subfolder typed into the panel's field, inside the selected knowledge folder. */
async function createKnowledgeSubfolder(parent: string): Promise<void> {
  const name = (state.explorer.newFolder ?? '').trim();
  if (!name) {
    setPanelNotice('Type a subfolder name first.', 'warn');
    return;
  }
  try {
    const created = await api.invoke('knowledge.mkdir', { path: parent, name });
    state.explorer = { ...state.explorer, newFolder: '' };
    setPanelNotice(`Created ${created.path}`);
    if (state.explorer.path === parent) await openExplorer(parent);
    else renderPanels();
  } catch (error) {
    setPanelNotice(`Could not create that folder: ${(error as Error).message}`, 'error');
  }
}

/** Copy a workspace file into the selected knowledge folder (the agent cannot do this). */
async function copyFileToKnowledge(path: string): Promise<void> {
  const target = knowledgeTarget();
  if (!target) {
    setPanelNotice('Attach a knowledge folder before copying into it.', 'warn');
    return;
  }
  try {
    const copied = await api.invoke('knowledge.copy', { from: path, to: target });
    setPanelNotice(`Copied to ${copied.path} (read-only for the agent from now on)`);
    if (state.explorer.path === target) await openExplorer(target);
  } catch (error) {
    setPanelNotice(`Could not copy into knowledge: ${(error as Error).message}`, 'error');
  }
}

/**
 * The Files tab follows the disk. Files that appear while the panel is open (an agent wrote
 * one, another editor saved one) reach it through `fs.changed`: re-list the folder on screen
 * and repaint only when the listing really changed, so the scroll position survives.
 */
async function refreshExplorerAfterChange(change: FsChange): Promise<void> {
  const shown = state.explorer.path;
  if (!shown) return;
  if (!changeTouchesFolder(change, shown)) return;
  try {
    const listing = await api.invoke('fs.list', { sessionId: state.current?.id, path: shown });
    // The user navigated while the listing was in flight: that answer is for another folder.
    if (state.explorer.path !== shown) return;
    if (sameListing(state.explorer.listing, listing)) return;
    state.explorer = { ...state.explorer, listing, error: undefined };
    // Never rebuild the panel under the user's fingers: the listing is already in state, so the
    // next render picks it up and typing a folder name is not interrupted by an agent's save.
    if (state.panel === 'explorer' && !els.panel.contains(document.activeElement)) renderPanels();
  } catch {
    // A folder that was deleted or renamed is reported when the user next opens it: a
    // watcher event is not an action the user took, so it must not raise an error banner.
  }
}

/** Show the folder the panel is on — or the workspace root — in the OS file manager. */
/**
 * The Media tab re-reads the library on every visit (see the tab handler): a listing read at
 * boot would miss every clip the agent has written since.
 *
 * A failed read leaves an empty list and says why in the panel notice — a blank card with no
 * reason is what made the first version of the Files tab confusing.
 */
async function openMediaLibrary(): Promise<void> {
  try {
    state.media = await api.invoke('media.library', {});
  } catch (error) {
    state.media = { entries: [], truncated: false, roots: [] };
    setPanelNotice(`Could not read the media library: ${(error as Error).message}`, 'warn');
  }
  renderPanels();
}

/**
 * Delete one media file. The list is re-read either way: a refusal (already gone, or not a
 * media file inside a scanned folder) still means what is on screen is out of date.
 */
async function removeMedia(entry: MediaLibraryEntry): Promise<void> {
  try {
    const result = await api.invoke('media.remove', { path: entry.path });
    if (!result.removed) {
      setPanelNotice(result.reason ?? `Could not remove ${entry.name}.`, 'warn');
    }
  } catch (error) {
    setPanelNotice(`Could not remove ${entry.name}: ${(error as Error).message}`, 'warn');
  }
  await openMediaLibrary();
}

const mediaCallbacks: MediaLibraryCallbacks = {
  refresh: () => void openMediaLibrary(),
  reveal: (entry) => revealMediaFile(entry.path),
  remove: (entry) => void removeMedia(entry),
};

/** Reveal one media file in the system file manager — the workspace is not involved. */
function revealMediaFile(path: string): void {
  void api.revealPath(path).catch((error: unknown) => {
    setPanelNotice(`Could not show that file: ${(error as Error).message}`, 'error');
  });
}

function revealInExplorer(path?: string): void {
  const target = path ?? state.explorer.path ?? state.workspace?.root;
  if (!target) {
    setPanelNotice('Open a workspace folder first — there is nothing to show yet.', 'warn');
    return;
  }
  void api.revealPath(target).catch((error: unknown) => {
    setPanelNotice(`Could not open that folder: ${(error as Error).message}`, 'error');
  });
}

/** List one directory of the workspace; no path means the workspace root. */
async function openExplorer(path?: string): Promise<void> {
  try {
    const listing = await api.invoke('fs.list', { sessionId: state.current?.id, path });
    // `copyTarget`/`newFolder` belong to the panel, not to the folder being listed, so
    // navigating keeps them.
    state.explorer = {
      ...state.explorer,
      path: listing.path,
      listing,
      error: undefined,
    };
  } catch (error) {
    // Drop the listing: keeping it showed a folder that no longer matched the path, and
    // the panel had no way back out of the error state.
    state.explorer = { path: state.explorer.path, error: (error as Error).message };
  }
  if (state.panel === 'explorer') renderPanels();
}

/* ------------------------------------------------------------ main-area tabs */

/**
 * Whether the live page still belongs where it is.
 *
 * It is a native page floating over the window, so it outlives every repaint of the DOM
 * beneath it: it may only stay while the surface that started it is the one on screen — the
 * Slates tab, or the document tab whose Preview ran it, and only while that tab still shows
 * Preview rather than Code.
 */
function liveOnScreen(): boolean {
  if (state.docs.active === SLATE_TAB) return true;
  const doc = activeDoc(state.docs);
  if (!doc) return false;
  // A slate version and a plain HTML file ask the same question of the same host: is the page
  // on screen the one this tab is looking at? A tab that switched to Code answers no, so the
  // page comes down instead of floating over the chat.
  const slate = slateDocLiveTarget(doc.path, doc.view, {
    sessionId: state.current?.id,
    slates: state.slates,
  });
  return docLiveHoldsLive(
    state.slateLive,
    slate ??
      fileDocLiveTarget(doc.path, doc.view, doc.text, {
        binary: doc.binary,
        origins: state.fileLiveOrigins[doc.path],
      }),
  );
}

/** Which of the three main-area views is on screen, named the way `renderer/split.ts` names them. */
function currentView(): MainAreaMode {
  if (state.docs.active === BROWSER_TAB) return 'browser';
  return state.docs.active === CHAT_TAB ? 'chat' : 'doc';
}

function renderMainArea(): void {
  // Leaving the surface that started the page takes the page with it, or it would sit on top
  // of the chat with no way to reach it.
  if (state.slateLive.visible && !liveOnScreen()) api.slateLive.hide();
  mainArea?.render(state.docs, {
    browserVisible: browserShown,
    galleryVisible: galleryShown,
    // The page is offered only while the engine has a catalogue; the tab goes with the button.
    voicesVisible: voicesShown && voiceCatalogue,
    helpVisible: helpShown,
    terminalVisible: terminalShown,
    slates: state.slates,
    error: state.slateError,
    live: liveSlateList(state.liveSlates),
    // The gallery's Run/Stop switch and the document tab's live bar both paint from this.
    liveView: state.slateLive,
    liveOrigins: state.fileLiveOrigins,
    // “Open live pages automatically”: a page’s scripts start with the tab.
    autoLive: state.config?.features?.slateLiveByDefault !== false,
    sessionId: state.current?.id,
    // The middle mouse button closes a document tab here too — off when the user turned it
    // off for the dock, so a single setting governs both strips.
    middleClickClosesTabs: state.config?.browser?.middleClickClosesTabs !== false,
  });
  applySlatePulse();
}

/**
 * Switch the main-area view. The browser tab and the dock are the same page view: entering
 * the tab fills the column with it, leaving restores the size the user had chosen.
 */
function activateMainTab(id: string): void {
  const previous = state.docs.active;
  state.docs = activateTab(state.docs, id);
  // Remember where the window was left, so the gallery and the help come back on the tab they
  // were on. Only the stable tabs write here: a document or a dock page cannot be replayed
  // from storage.
  if (id === GALLERY_TAB) writeGalleryReturn(true);
  else if (id === CHAT_TAB) writeGalleryReturn(false);
  if (id === VOICES_TAB) writeVoicesReturn(true);
  else if (id === CHAT_TAB) writeVoicesReturn(false);
  if (id === HELP_TAB) writeHelpReturn(true);
  else if (id === CHAT_TAB) writeHelpReturn(false);
  if (dock && previous !== state.docs.active) {
    if (state.docs.active === BROWSER_TAB) {
      dockModeBeforeTab = dock.currentMode();
      dock.setMode('maximized');
    } else if (previous === BROWSER_TAB) {
      dock.setMode(dockModeBeforeTab);
    }
  }
  renderMainArea();
}

/** Open a file as a main-area tab: the main area is the only place a file is shown. */
async function openDocTab(path: string): Promise<void> {
  try {
    const file = await api.invoke('fs.read', { path, sessionId: state.current?.id });
    state.docs = openDoc(state.docs, file);
    renderMainArea();
  } catch (error) {
    state.explorer = { ...state.explorer, error: (error as Error).message };
    renderPanels();
  }
}

function closeDocTab(path: string): void {
  // The tab's live page was its own: re-opening the document starts a fresh one.
  releaseAutoLive(path);
  state.docs = closeDoc(state.docs, path);
  renderMainArea();
}

function setDocTabView(path: string, view: FileView): void {
  state.docs = setDocView(state.docs, path, view);
  renderMainArea();
}

/** The open document tab for a path, for the tab actions that work on its text. */
function docTabByPath(path: string): DocTab | undefined {
  return state.docs.tabs.find((tab) => tab.path === path);
}

/**
 * Copy a document tab's text to the clipboard. The tab already holds the text its viewer
 * rendered, so the copy matches the screen and nothing is re-read from disk.
 */
async function copyDocToClipboard(path: string): Promise<void> {
  const tab = docTabByPath(path);
  if (tab?.text == null) {
    setPanelNotice('Nothing to copy: this tab has no text.', 'warn');
    return;
  }
  const copied = await copyText(tab.text);
  if (copied) setPanelNotice(`Copied ${tab.name}`);
  else setPanelNotice(`Could not copy ${tab.name}`, 'error');
}

/**
 * Download a document tab: the user picks the path in the native save dialog and the text
 * the tab holds is written there. A slate is named `<slug>-v<N>.<ext>`, so two versions
 * of one slate never land on the same file.
 */
async function saveDocAs(path: string): Promise<void> {
  const tab = docTabByPath(path);
  if (tab?.text == null) {
    setPanelNotice('Nothing to save: this tab has no text.', 'warn');
    return;
  }
  const slate = slateDocFromPath(tab.path);
  try {
    const result = await api.saveFile({
      suggestedName: slate ? slateExportName(slate) : tab.name,
      content: tab.text,
      title: `Save ${tab.name}`,
    });
  if (result.saved) setPanelNotice(`Saved to ${result.path ?? tab.name}`);
  else setPanelNotice('Save cancelled.');
  } catch (error) {
    setPanelNotice(`Could not save ${tab.name}: ${(error as Error).message}`, 'error');
  }
}

/* ------------------------------------------------------------- workspace menu */

/**
 * The list the + button shows when it is held down: every workspace a new session can
 * start in, which is the folder the window is open on plus the ones opened before.
 *
 * Picking a row makes that folder the active workspace — the explorer, the documents and
 * the gate follow it — and starts the new session inside it.
 */
function openNewSessionMenu(anchor: HTMLElement): void {
  const existing = document.getElementById('new-session-menu');
  if (existing) {
    existing.remove();
    return;
  }
  // Nowhere to start a session until a folder is configured: the gate is the only answer.
  if (!state.workspace?.configured) {
    paintWorkspaceGate();
    return;
  }
  const root = state.workspace.root;
  const menu = h('div', { class: 'workspace-menu', id: 'new-session-menu' });
  menu.append(h('div', { class: 'workspace-menu-title', text: 'New session in' }));

  const here = h('button', { class: 'workspace-menu-item active', type: 'button', title: root });
  here.append(
    h('span', { class: 'workspace-menu-name', text: workspaceLabel(root) }),
    h('span', { class: 'workspace-menu-path', text: root }),
  );
  here.addEventListener('click', () => {
    menu.remove();
    void newSessionInWorkspace(root);
  });
  menu.append(here);

  const others = (state.workspace.recent ?? []).filter((path) => path !== root);
  if (!others.length) {
    menu.append(h('div', { class: 'workspace-menu-empty', text: 'No other workspace opened yet' }));
  }
  for (const path of others) {
    const item = h('button', { class: 'workspace-menu-item', type: 'button', title: path });
    item.append(
      h('span', { class: 'workspace-menu-name', text: workspaceLabel(path) }),
      h('span', { class: 'workspace-menu-path', text: path }),
    );
    item.addEventListener('click', () => {
      menu.remove();
      void newSessionInWorkspace(path);
    });
    menu.append(item);
  }

  const otherWorkspace = h('button', { class: 'workspace-menu-item action', type: 'button' });
  otherWorkspace.append(
    h('span', { class: 'workspace-menu-name', text: 'Open another folder as workspace…' }),
  );
  otherWorkspace.addEventListener('click', () => {
    menu.remove();
    void workspaceActions.choose();
  });
  menu.append(otherWorkspace);

  mountPopup(menu, anchor, anchor);
}

/**
 * The one workspace control: the folder the window is open on, the folders this app has
 * opened before, and the two ways to point work somewhere else — switch the whole workspace
 * (heavier: it re-roots the explorer, the documents and the gate) or move only the next
 * session's folder. The topbar used to carry two folder buttons that each opened half of
 * this, which is the redundancy this menu removes.
 */
function toggleWorkspaceMenu(): void {
  const existing = document.getElementById('workspace-menu');
  if (existing) {
    existing.remove();
    return;
  }
  const root = state.workspace?.root ?? '';
  // A folder picked for the next session wins over the workspace root until it is reset.
  const pointed = state.lastCwd && state.lastCwd !== root ? state.lastCwd : '';
  const menu = h('div', { class: 'workspace-menu', id: 'workspace-menu' });
  menu.append(h('div', { class: 'workspace-menu-title', text: 'Workspace' }));

  // The default row: the folder the window is open on. It doubles as the way back after the
  // session was pointed somewhere else.
  const here = h('button', {
    class: `workspace-menu-item${pointed ? '' : ' active'}`,
    type: 'button',
    title: root || 'No workspace folder yet',
  });
  here.append(
    h('span', {
      class: 'workspace-menu-name',
      text: root ? `${workspaceLabel(root)} · this workspace` : 'No workspace folder yet',
    }),
    h('span', {
      class: 'workspace-menu-path',
      text: pointed ? `new sessions start in ${pointed}` : 'new sessions start here',
    }),
  );
  here.addEventListener('click', () => {
    menu.remove();
    state.lastCwd = undefined;
    renderHeader();
    setHint(`New session will start in ${workspaceLabel(root)} — just start typing.`);
  });
  menu.append(here);

  menu.append(h('div', { class: 'workspace-menu-label', text: 'Other workspaces' }));
  const others = (state.workspace?.recent ?? []).filter((path) => path !== root);
  if (!others.length) {
    menu.append(h('div', { class: 'workspace-menu-empty', text: 'No other workspace opened yet' }));
  }
  for (const path of others) {
    const item = h('button', { class: 'workspace-menu-item', type: 'button', title: path });
    item.append(
      h('span', { class: 'workspace-menu-name', text: workspaceLabel(path) }),
      h('span', { class: 'workspace-menu-path', text: path }),
    );
    // Switching the workspace re-roots the explorer, the documents and the gate, which is
    // what was asked for — a folder for one session only is the lighter row below.
    item.addEventListener('click', () => {
      menu.remove();
      void applyWorkspace(path);
    });
    menu.append(item);
  }

  menu.append(h('div', { class: 'workspace-menu-label', text: 'This session' }));
  const sessionFolder = h('button', { class: 'workspace-menu-item action', type: 'button' });
  sessionFolder.append(
    h('span', { class: 'workspace-menu-name', text: 'Use another folder for this session…' }),
  );
  sessionFolder.addEventListener('click', () => {
    menu.remove();
    void changeWorkingDirectory();
  });
  menu.append(sessionFolder);

  const otherWorkspace = h('button', { class: 'workspace-menu-item action', type: 'button' });
  otherWorkspace.append(
    h('span', { class: 'workspace-menu-name', text: 'Open another folder as workspace…' }),
  );
  otherWorkspace.addEventListener('click', () => {
    menu.remove();
    void workspaceActions.choose();
  });
  menu.append(otherWorkspace);

  // Anchor the menu to the button it came from: the topbar layout is free to change.
  mountPopup(menu, els.workspaceBtn);
}

/**
 * The composer's "MCP & skills" menu: the two ways to extend beeCode, one click from where
 * the user is typing. The gallery stays the form-driven path; the other two rows only seed
 * the composer, because the agent has the mcp_add and skill_create tools and will do the
 * fetching, the verification and the file writing itself.
 */
function toggleComposerExtMenu(): void {
  const existing = document.getElementById('composer-ext-menu');
  if (existing) {
    existing.remove();
    return;
  }
  const menu = h('div', { class: 'workspace-menu', id: 'composer-ext-menu', role: 'menu' });
  menu.append(h('div', { class: 'workspace-menu-title', text: 'MCP servers & skills' }));

  const row = (name: string, hint: string, run: () => void): void => {
    menu.append(
      h('button',
        { class: 'workspace-menu-item action', type: 'button', role: 'menuitem', on: { click: run } },
        h('span', { class: 'workspace-menu-name', text: name }),
        h('span', { class: 'workspace-menu-path', text: hint }),
      ),
    );
  };

  row('Open the MCP & skills gallery', 'Browse the list and install with a form', () => {
    menu.remove();
    openGalleryTab();
  });
  row('Install an MCP server', 'Paste a config snippet, a command line or a URL', () => {
    menu.remove();
    prefillComposer('Install this MCP server for me and check that it starts: ');
  });
  row('Create a skill', 'Describe a playbook the agent should remember', () => {
    menu.remove();
    prefillComposer('Create a skill called ');
  });

  // The composer sits at the bottom of the window, so this popup opens upwards.
  mountPopup(menu, null);
  const rect = els.composerExt.getBoundingClientRect();
  placePopup(menu, rect.left, rect.top - menu.offsetHeight - 6);
}

/** Seed the composer with a starter prompt, cursor at the end so the user only completes it. */
function prefillComposer(text: string): void {
  els.input.value = text;
  fitInput();
  els.input.focus();
  els.input.setSelectionRange(text.length, text.length);
}

/**
 * The composer's voice popup (docs/voice-mode.md): speaking replies, the reply voice, its
 * audition and conversation mode — the four controls that used to share the tool strip with
 * the microphone. One button opens them, so a narrow chat column is not eight controls wide.
 * The controls keep their ids, so `refreshVoice()` and `paintVoice()` still own their state.
 */
function toggleVoiceMenu(): void {
  if (!els.voiceMenu.classList.contains('hidden')) {
    closeVoiceMenu();
    return;
  }
  // Re-homed at the app root like every popup here, so the composer cannot clip it.
  els.app.append(els.voiceMenu);
  els.voiceMenu.classList.remove('hidden');
  els.voiceMore.setAttribute('aria-expanded', 'true');
  const rect = els.voiceMore.getBoundingClientRect();
  placePopup(els.voiceMenu, rect.left, rect.top - els.voiceMenu.offsetHeight - 8);
  document.addEventListener('click', dismissVoiceMenu, true);
  document.addEventListener('keydown', onVoiceMenuKey, true);
}

/** Any click that is neither the popup nor its button dismisses it, like every popup here. */
function dismissVoiceMenu(event: MouseEvent): void {
  const target = event.target as Node | null;
  if (target && (els.voiceMenu.contains(target) || els.voiceMore.contains(target))) return;
  closeVoiceMenu();
}

function onVoiceMenuKey(event: KeyboardEvent): void {
  if (event.key === 'Escape') closeVoiceMenu();
}

function closeVoiceMenu(): void {
  if (els.voiceMenu.classList.contains('hidden')) return;
  els.voiceMenu.classList.add('hidden');
  els.voiceMore.setAttribute('aria-expanded', 'false');
  document.removeEventListener('click', dismissVoiceMenu, true);
  document.removeEventListener('keydown', onVoiceMenuKey, true);
}

/**
 * Mount a popup underneath the control it belongs to and dismiss it on the first click
 * outside. Menus are appended to the app root so the topbar cannot clip them.
 */
function mountPopup(menu: HTMLElement, anchor: Element | null, keep?: Element): void {
  // A native page is painted above the whole DOM, so a menu that reaches into one disappears
  // behind it; opting in here is what lets the page give up the band the menu covers.
  menu.setAttribute(STAGE_STRIP_ATTRIBUTE, '');
  els.app.append(menu);
  if (anchor) {
    const rect = anchor.getBoundingClientRect();
    placePopup(menu, rect.left, rect.bottom + 6);
  }
  // One-shot dismissal: any click outside the menu closes it, like every other popup here.
  setTimeout(() => {
    const close = (event: Event): void => {
      const target = event.target as Node;
      if (menu.contains(target)) return;
      // A menu opened by a long press already exists when the pointer comes up, and that
      // release still sends a click at `keep`: the anchor closes this menu itself.
      if (keep?.contains(target)) return;
      menu.remove();
      document.removeEventListener('click', close, true);
    };
    document.addEventListener('click', close, true);
  }, 0);
}

/**
 * Put a popup at a point on screen, pulled back inside the window.
 *
 * A context menu opens under the pointer, which may be a pixel from an edge, so the box is
 * measured once it is in the DOM instead of assumed from the stylesheet.
 */
function placePopup(menu: HTMLElement, left: number, top: number): void {
  const width = menu.offsetWidth || 260;
  const height = menu.offsetHeight || 200;
  const margin = 8;
  menu.style.left = `${Math.round(Math.max(margin, Math.min(left, window.innerWidth - width - margin)))}px`;
  menu.style.top = `${Math.round(Math.max(margin, Math.min(top, window.innerHeight - height - margin)))}px`;
}

/** A popup opened at the pointer: the same menu machinery, positioned where the user clicked. */
function mountPopupAt(menu: HTMLElement, at: { x: number; y: number }): void {
  mountPopup(menu, null);
  placePopup(menu, at.x, at.y);
}

/**
 * The right-click menu of the workspace explorer: one row's actions, or the listed folder's
 * when the pointer was between rows. Every item calls what the panel's own buttons call, so
 * the menu cannot drift away from them.
 */
function showExplorerMenu(
  entry: { path: string; dir: boolean } | undefined,
  at: { x: number; y: number },
): void {
  const folder = entry ? entry.dir : true;
  const target = entry?.path ?? state.explorer.listing?.path ?? '';
  if (!target) return;
  // One menu at a time: a right-click is not a click, so an earlier popup would linger.
  for (const stale of Array.from(document.querySelectorAll('.workspace-menu'))) stale.remove();
  const menu = h('div', { class: 'workspace-menu', role: 'menu' });
  menu.append(
    h('div', {
      class: 'workspace-menu-title',
      text: target.split(/[\\/]/).filter(Boolean).pop() ?? target,
    }),
  );
  const item = (label: string, run: () => void): void => {
    const button = h('button', {
      class: 'workspace-menu-item action',
      type: 'button',
      role: 'menuitem',
    });
    button.append(h('span', { class: 'workspace-menu-name', text: label }));
    button.addEventListener('click', () => {
      menu.remove();
      run();
    });
    menu.append(button);
  };

  if (folder) item(entry ? 'Show its files' : 'Refresh', () => void openExplorer(target));
  else item('Open', () => void openDocTab(target));
  item('Open in Explorer', () => revealInExplorer(target));
  item('Copy path', () => {
    void copyText(target).then((ok) => {
      if (!ok) setPanelNotice('The clipboard refused the copy.', 'warn');
    });
  });
  if (!folder) item('Copy into a knowledge folder', () => void copyFileToKnowledge(target));
  mountPopupAt(menu, at);
}

/**
 * The tail logic (renderer/tail.ts): following new output, the pill offering the way back and
 * the glide to it. Constructed here because the elements come from `els`, which belongs to
 * this module; nothing inside it reads the rest of the renderer.
 */
const tail = createTail({
  transcript: els.transcript,
  pill: els.tailPill,
  pillLabel: els.tailPillLabel,
});


/**
 * A copy the clipboard refused. The button turns into `Copy failed` for a moment, which is
 * easy to miss on a long transcript, so the corner says why in words as well.
 */
function copyNotice(text: string, level: StatusLevel = 'info'): void {
  notify({ title: 'Copy failed', body: text, level });
}

/**
 * The line under the composer: prompt, session and model talk, and nothing else. What the
 * user does inside the right panel reports through setPanelNotice — the routing rule lives in
 * renderer/status.ts. The hint keeps its own lifetime, because it also carries in-progress
 * text such as "restarting agent service…", so only the severity class comes from the route.
 */
function setHint(text: string, level: StatusLevel = 'info'): void {
  els.hint.textContent = text;
  els.hint.classList.toggle('warn', level === 'warn');
  els.hint.classList.toggle('error', level === 'error');
}

/** The one timer behind the panel notice; a new message replaces the one waiting to clear. */
let panelNoticeTimer = 0;

/**
 * The outcome of what the user just did inside the right panel — a slate, a file, a knowledge
 * folder, a doc tab. It is painted under the tabs they clicked, where the action came from,
 * instead of in the composer hint at the far end of the window; when the panel is collapsed
 * and has no row to show it in, it falls back to the corner stack. An error stays until it is
 * dismissed, everything else clears itself.
 */
function setPanelNotice(text: string, level: StatusLevel = 'info'): void {
  const route = statusRoute('panel', level, !els.app.classList.contains('panel-hidden'));
  if (route.channel === 'corner') {
    notify({ title: text, level });
    return;
  }
  els.panelNoticeText.textContent = text;
  els.panelNotice.classList.remove('hidden', 'warn', 'error');
  if (route.className) els.panelNotice.classList.add(route.className);
  window.clearTimeout(panelNoticeTimer);
  panelNoticeTimer = route.ttl > 0 ? window.setTimeout(clearPanelNotice, route.ttl) : 0;
}

function clearPanelNotice(): void {
  window.clearTimeout(panelNoticeTimer);
  panelNoticeTimer = 0;
  els.panelNotice.classList.add('hidden');
  els.panelNoticeText.textContent = '';
}

/* -------------------------------------------------------------- preferences */

const MODE_KEY = 'beecode:last-mode';
const MODES: readonly SessionSnapshot['mode'][] = AGENT_MODES;

/**
 * The permission mode the user last chose.
 *
 * The service falls back to `config.agent.defaultMode` on `session.create`, so a new
 * session used to snap back to the default — clicking "New session" or restarting the app
 * silently dropped "act". The renderer remembers the last mode instead and sends it along.
 */
function rememberedMode(): SessionSnapshot['mode'] {
  const stored = localStorage.getItem(MODE_KEY);
  return MODES.includes(stored as SessionSnapshot['mode'])
    ? (stored as SessionSnapshot['mode'])
    : 'ask';
}

/** Remember a mode as the one the next session starts in. */
function rememberMode(mode: SessionSnapshot['mode'] | undefined): void {
  if (mode && MODES.includes(mode)) localStorage.setItem(MODE_KEY, mode);
}

/**
 * Build the mode selector from `shared/modes` instead of from the markup.
 *
 * The words a user reads are then written once: the topbar, the settings "Default mode"
 * field and the schedule editor all show the same labels and hints, so no surface can
 * drift back to "act" and "autonomous".
 */
function fillModeOptions(): void {
  clear(els.modeSelect);
  // AGENT_MODES is imported, so this also works while boot() is still running: the options
  // come from the import, not from module-level state.
  for (const mode of AGENT_MODES) {
    const entry = MODE_LABELS[mode];
    const option = h('option', { text: entry.label });
    option.value = mode;
    option.title = entry.hint;
    els.modeSelect.append(option);
  }
  syncModeHint();
}

/** Keep the tooltip and the screen-reader name on the mode actually chosen. */
function syncModeHint(): void {
  const mode = els.modeSelect.value as SessionSnapshot['mode'];
  const entry = MODE_LABELS[mode];
  if (!entry) return;
  const text = describeMode(mode);
  els.modeSelect.title = text;
  els.modeSelect.setAttribute('aria-label', text);
}

let catalogueProbedAt = 0;

/** Re-detect the external CLI agents; the Settings card shows that list. */
async function refreshAgentCatalogue(): Promise<void> {
  if (Date.now() - catalogueProbedAt < 15_000) return;
  catalogueProbedAt = Date.now();
  try {
    const result = await api.invoke('agents.detect', { probe: true });
    state.detectedAgents = result.agents;
    if (state.settings.open) renderPanels();
  } catch (error) {
    setHint(`Could not probe the external agents: ${(error as Error).message}`, 'error');
  }
}


/* ------------------------------------------------------------------ boot */

// Last statement in the module: nothing above is left in its temporal dead zone when boot()
// reaches renderMainArea() and paints the tab it restored.
void boot();
