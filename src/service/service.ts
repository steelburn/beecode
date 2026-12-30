import { cp, mkdir, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import {
  defaultConfig,
  defaultPolicy,
  normalizeAuditConfig,
  normalizeConfig,
  normalizeFeatures,
  normalizeMcpServers,
  normalizeMedia,
  normalizeTools,
  normalizeWorkspace,
} from '../shared/defaults';
import { installSecrets, SecretsStore } from './secrets';
import { normalizePromptImages } from '../shared/promptImages';
import {
  normalizeSubagentCapabilities,
  VOICE_MAX_AUDIO_BASE64,
  VOICE_MAX_CLIP_SECONDS,
  VOICE_MAX_NAME_CHARS,
  VOICE_MAX_SPEAK_CHARS,
} from '../shared/protocol';
import type {
  BeeCodeConfig,
  DesktopConfig,
  LlmPortalStatus,
  Schedule,
  ScheduleInput,
  SkillInfo,
  SubagentCapability,
  PolicyDocument,
  RpcMethod,
  ServiceEvent,
  ServiceHealth,
  AuditEntry,
  KnowledgeFolder,
  KnowledgeRemoteSource,
  WalletEntryKind,
  WalletTestResult,
  SharePointSignInPoll,
  WorkspaceState,
  FsEntry,
  FsFile,
  FsListing,
  ArchivedSession,
  SessionSummary,
  SlateRef,
  SlateSummary,
  McpAddResult,
  McpServerConfig,
  McpSnippetResult,
  McpVerifyResult,
  MediaVoiceState,
  CuaDriverOperation,
  CuaDriverOperationResult,
  CuaDriverStatus,
} from '../shared/protocol';
import type { HostCall } from '../shared/browser';
import { paths } from '../shared/tools';
import { assertSourceUrl, deriveSourceLabel, mirrorCacheKey, mirrorKnowledgeSource } from './knowledgeMirror';
import type { MirrorAuth } from './knowledgeMirror';
import { resolveRemoteAuth } from './remoteAuth';
import { WalletStore } from './wallet';
import { asLoginProvider, ProviderLogin } from './providerLogin';
import { MicrosoftSignIn, type FetchLike } from './microsoftSignIn';
import { BUILTIN_PLUGINS } from '../plugins/builtin';
import { PluginHost } from '../plugins/host';
import type { PluginDesktopBridge, PluginLlmBridge } from '../plugins/types';
import { AuditLog } from './audit';
import { streamChat } from './llm/client';
import { setLoginRefresher, setSecretResolver } from './llm/types';
import type { LlmMessage } from './llm/types';
import { findExecutable } from './executables';
import { MediaClient, MediaError } from './media/client';
import { LocalMedia } from './media/local';
import { isLocalMediaPreset } from '../shared/mediaToolchain';import { findPiperVoice } from '../shared/piperVoices';
import { listLibrary, removeFromLibrary } from './media/library';
import { asrCapabilityReport } from './media/asrProbe';
import { installComponent, removeComponent, toolchainStates } from './media/toolchain';
import type { MediaToolDeps } from './tools/media';
import { SchedulerRunner } from './scheduler/runner';
import { archiveSessions, listArchived, restoreSession } from './housekeeping/archive';
import { HousekeepingRunner, HousekeepingStore, type HousekeepingFeed } from './housekeeping/runner';
import { applyChange } from './housekeeping/rules';
import { ScheduleStore } from './scheduler/store';
import { BrowserController } from './browser/controller';
import { DesktopController, type DesktopControllerOptions } from './desktop/controller';
import { CuaRuntime } from './desktop/cuaRuntime';
import { McpManager } from './mcp/manager';
import { convertOffice, officeFormat, type OfficeFormat } from './preview/office';
import { SkillStore } from './skills/store';
import { SlateStore, type SlateLocation, type SlateMeta } from './slates';
import { promoteFences } from './slatePromote';
import { diffSlateText } from '../shared/slateDiff';
import { installSkills } from './skills/install';
import { rememberSignedInAccount } from '../shared/documentAuthor';
import {
  SkillResolver,
  collectionGate,
  parseMcpSnippet,
  parseSkillPathSuggestions,
  skillFileLabel,
} from './gallery';
import type { SkillPathRequest, SkillResolveFailure } from './gallery';
import { CuratedGalleryCatalog } from './galleryCurated';
import {
  SnapshotGalleryCatalog,
  snapshotOrigin,
  type GalleryCatalog,
} from './gallerySnapshot';
import { serverNameFrom, serverNameFromCommand, uniqueServerName, unresolvedEnvKeys } from '../shared/mcpSetup';
import { readZip } from './skills/zip';
import { installPlugins } from './plugins/install';
import { createLogger, readJsonFile, writeJsonFile, type Logger } from './logger';
import { loadEnvPreset } from './llm/envPreset';
import {
  PORTAL_PASSWORD_SECRET,
  portalOrigin,
  portalPreset,
  readPortalAccess,
} from './llm/portal';
import { listModels } from './llm/models';
import type { ModelModalities } from './media/capabilities';
import { watchWorkspace, type WorkspaceWatch } from './fsWatch';
import { watchConfigFile } from './configWatch';
import { autoRunRefusal } from '../shared/fileAutoRun';
import { SIGN_IN_INSTRUCTION } from '../shared/schedule';
import type { MemoryListing, ModelCatalog, ModelCatalogProvider } from '../shared/protocol';
import type {
  HousekeepingArchiveResult,
  HousekeepingState,
  TranscriptEntry,
} from '../shared/protocol';
import { resolveApiKey } from './llm/types';
import { PolicyEngine } from './policy';
import { ensureScratchDir } from './scratch';
import { AgentLoop } from './session/AgentLoop';
import { SessionManager } from './session/SessionManager';
import { SessionStore } from './session/persistence';
import { NoteStore } from './notestore/store';
import type { NoteOptions } from './notestore/store';
import { acceptProposal, discardProposal, listProposals } from './notestore/proposals';
import { indexKnowledge } from './notestore/knowledge';
import type { KnowledgeIndex } from './notestore/knowledge';
import { applyGoal, GoalStore, MemoryStore, TodoStore } from './stores';
import { AGENT_PRESETS, normalizeCliAgents } from './subagents/adapters';
import { SubagentRunner } from './subagents/runner';
import { buildToolRegistry, type ToolDeps } from './tools/index';
import type { ToolRegistry } from './tools/registry';

export interface ServiceOptions {
  transport: 'stdio' | 'http';
  version: string;
  /** Overrides config.agent.workingDir (used by the Electron main process). */
  workspace?: string;
  /** Lets a test answer the Microsoft sign-in requests itself, so no suite ever hits the network. */
  fetch?: FetchLike;
}

/**
 * The background agent service.
 *
 * It owns every long-lived object — config, policy, audit trail, desktop controller,
 * subagents, sessions and the agent loop — and exposes them as a JSON-RPC surface.
 * Transports (stdio for the desktop app, HTTP/SSE for headless use) are thin adapters
 * on top, so the same runtime can live behind the Electron window or in a terminal.
 */
/**
 * Explorer limits: enough entries for a real folder and enough bytes for a source file,
 * small enough that one RPC reply stays cheap to serialise.
 */
const FS_LIST_LIMIT = 500;
const FS_PREVIEW_BYTES = 256 * 1024;
/** A shared shelf, not a filesystem import: this many knowledge folders is the ceiling. */
const MAX_KNOWLEDGE_FOLDERS = 16;

/** Markdown documents named per knowledge folder in the prompt block. */
const KNOWLEDGE_TITLES_PER_FOLDER = 12;

/** How long a scanned knowledge index is reused before the folder is walked again. */
const KNOWLEDGE_INDEX_TTL = 30_000;

/** How a knowledge folder is described to the model: local, or a mirror of what. */
/** Key for the modalities cache: a model id is only meaningful within the preset that lists it. */
function modalityKey(presetId: string, model: string): string {
  return `${presetId}\u0000${model}`;
}

function describeKnowledgeOrigin(folder: KnowledgeFolder): string {
  if (!folder.source) return '';
  const synced = folder.syncedAt ? `, mirrored ${folder.syncedAt}` : '';
  return ` [read-only mirror of ${folder.source.kind} ${folder.source.url}${synced}]`;
}

/**
 * Everything in the config that decides whether a media tool is registered: each capability,
 * and the preset list its presetId has to resolve in.
 */
function mediaRegistryKey(config: BeeCodeConfig): string {
  return JSON.stringify([config.media, (config.models ?? []).map((preset) => preset.id)]);
}

/** Grace period before the CLI-agent catalogue is probed at start-up. */
const AGENT_WARM_DELAY_MS = 6_000;
/** How long the skill scan waits after boot (see init): the window is usable before it. */
const SKILL_WARM_DELAY_MS = 2_500;

export class BeeCodeService {
  private config: BeeCodeConfig = defaultConfig();
  /** Scanned knowledge folders, keyed by root, with the time of the scan. */
  private knowledgeCache = new Map<string, { at: number; index: KnowledgeIndex }>();
  private log!: Logger;
  private audit!: AuditLog;
  private policy!: PolicyEngine;
  private desktop!: DesktopController;
  /**
   * The external `cua-driver` the `cua` desktop driver hands its calls to: what this machine
   * has, and the install / update / reinstall / remove Settings offers for it.
   */
  private readonly cua = new CuaRuntime();
  private browser!: BrowserController;
  /** Bound by the transport: the desktop app can host a browser, HTTP cannot. */
  private hostCall?: HostCall;
  private subagents!: SubagentRunner;
  private sessions!: SessionManager;
  private todos = new TodoStore();
  private goals = new GoalStore();
  private memory = new MemoryStore();
  /** Markdown notes — the substrate memory migrates onto (docs/notestore.md). */
  private notes = new NoteStore();
  /** Working directories whose legacy JSON map this session already migrated (§12). */
  private migratedMemory = new Set<string>();
  /** Disk-backed transcript history: one JSON document per session. */
  private sessionStore!: SessionStore;
  private registry!: ToolRegistry;
  private skills!: SkillStore;
  private readonly slates = new SlateStore();
  private mcp!: McpManager;
  private gallery!: GalleryCatalog;
  private plugins!: PluginHost;
  /** Schedules on disk — the same list the `schedule` tool and the Scheduler panel edit. */
  private scheduler!: ScheduleStore;
  /** The timer that turns a due schedule into a session. */
  private scheduleRunner!: SchedulerRunner;
  /** The daily pass that turns the audit trail into recommendations (src/service/housekeeping). */
  private housekeepingStore!: HousekeepingStore;
  private housekeeping!: HousekeepingRunner;
  /** `ranAt` of the report already written into its session, so a re-notify does not duplicate it. */
  private housekeepingAnnotated?: string;
  private deps!: ToolDeps;
  private subagentRegistry!: ToolRegistry;
  /** One nested catalogue per granted capability set: the parent decides each child's rope. */
  private nestedRegistries = new Map<string, ToolRegistry>();
  private listeners = new Set<(event: ServiceEvent) => void>();
  private startedAt = new Date().toISOString();
  private stopping = false;
  /**
   * One watcher over the workspace roots. The Files tab needs to hear about a file the app
   * did not write itself (a build, another program, Explorer), but it never trusts the
   * event as a description: it re-lists what it shows and repaints only on a real change.
   */
  private workspaceWatch?: WorkspaceWatch;
  /** Disposer for the config-file watch (see watchConfigEdits). */
  private configWatch?: () => void;
  /**
   * Saves of `config.json` in flight. The watcher adopts a document read off disk, and while
   * this service is writing that document the read is one of our own — or an older one. So
   * adoption stands aside while a save runs, and `persistConfig` re-checks once it is done.
   */
  private configSaves = 0;

  // Both stores report a migration, a quarantine or a refused write to the service log.
  private readonly secrets = installSecrets(undefined, { warn: (message) => this.log?.warn(message) });

  /** Last portal sync outcome, as Settings sees it (never holds the key or the password). */
  private portalStatus: LlmPortalStatus = {
    enabled: false,
    origin: portalOrigin(undefined),
    email: '',
    connected: false,
    models: [],
  };

  /** WebDAV passwords, keyed by the mirror path so they never reach config.json. */
  private readonly knowledgeSecrets = new SecretsStore(join(paths().home, 'knowledge-secrets.json'), {
    warn: (message) => this.log?.warn(message),
  });
  /** Safe Wallet: sealed credentials a remote source points at (see wallet.ts). */
  private readonly wallet = new WalletStore({ warn: (message) => this.log?.warn(message) });

  /**
   * The assisted Microsoft 365 sign-in. It owns the pending device-code flows, so it has to
   * outlive the request that started one.
   */
  private readonly microsoftSignIn: MicrosoftSignIn;

  /**
   * Provider sign-in: the credentials a preset with `login` runs on. Like the Microsoft flow it
   * owns pending sign-ins, so it outlives the request that started one.
   */
  private readonly providerLogin: ProviderLogin;

  private constructor(private readonly options: ServiceOptions) {
    this.microsoftSignIn = new MicrosoftSignIn({ fetch: options.fetch });
    this.providerLogin = new ProviderLogin({ fetch: options.fetch });
    // A sign-in token is consulted before secrets.json: a preset that names a sign-in has no key
    // of its own, and one that was signed in after typing a key means the newer choice.
    setSecretResolver((preset) => {
      const token = preset.login ? this.providerLogin.token(preset.login) : undefined;
      return token ?? this.secrets.get(preset.id);
    });
    // ...and renewed by the chat client before a request reads it, since the token expires.
    setLoginRefresher(async (preset) => {
      if (preset.login) await this.providerLogin.ensureFresh(preset.login);
    });
  }

  static async create(options: ServiceOptions): Promise<BeeCodeService> {
    const service = new BeeCodeService(options);
    await service.init();
    return service;
  }

  private async init(): Promise<void> {
    const p = paths();
    await mkdir(p.home, { recursive: true });

    this.log = createLogger(`${p.logs}/service.log`, (level, message) => {
      if (level === 'debug') return;
      this.emit({ type: 'log', payload: { level, message, at: new Date().toISOString() } });
    });

    this.sessionStore = new SessionStore(this.log);
    this.scheduler = new ScheduleStore();
    // The store is the list and the runner is stateless: every fire opens a fresh
    // session, so a background run never interleaves with what the user is doing.
    this.scheduleRunner = new SchedulerRunner({
      store: this.scheduler,
      log: this.log,
      start: (schedule) => this.startScheduledSession(schedule),
      notify: (schedules) => this.emit({ type: 'scheduler.changed', payload: { schedules } }),
    });
    // Housekeeping has its own timer and its own report file and no chat involved: a pass
    // reads the audit trail, the session index and the log, and proposes cleanups. Applying
    // one goes through the same policy store the Settings page uses, so nothing the model
    // wrote can become a policy on its own.
    this.housekeepingStore = new HousekeepingStore();
    this.housekeeping = new HousekeepingRunner({
      store: this.housekeepingStore,
      config: () => this.config.housekeeping,
      log: this.log,
      feed: () => this.housekeepingFeed(),
      protect: () => this.housekeepingProtect(),
      busy: () => this.housekeepingBusy(),
      complete: (system, user) => this.housekeepingComplete(system, user),
      startSession: (pass) => this.startHousekeepingSession(pass),
      notify: (state) => {
        this.annotateHousekeepingSession(state);
        this.emit({ type: 'housekeeping.changed', payload: state });
        // Opt-in and off by default: when it is on, a fresh report is acted on at once —
        // still behind the same protect list the manual path uses.
        if (this.config.housekeeping.autoArchive && state.report) {
          void this.housekeepingArchive(state.report.archiveCandidates.map((row) => row.id));
        }
      },
    });
    // The two stores are the single source of truth for the goal and the plan. A write from
    // a tool, an RPC or a restore lands here, and the renderer panel and the persisted
    // transcript both follow from the same notification — no polling, no second copy.
    this.todos.onWrite((sessionId, todos) => {
      // With `features.goalTodo` off there is no plan panel and no goal/todo tool, so a
      // write is ignored outright instead of being emitted and persisted for a surface
      // that is not there — re-enabling the feature must not resurrect a stale plan.
      if (!this.deps.goalTodoEnabled) return;
      this.emit({ type: 'session.todos', payload: { sessionId, todos } });
      this.sessions?.persistNow(sessionId);
    });
    this.goals.onWrite((sessionId, goal, archived) => {
      if (!this.deps.goalTodoEnabled) return;
      // The archive rides on the goal event: the panel repaints the whole plan from the pair.
      this.emit({ type: 'session.goal', payload: { sessionId, goal, archived } });
      this.sessions?.persistNow(sessionId);
    });

    const loaded = await readJsonFile<Partial<BeeCodeConfig>>(p.config, {});
    this.config = this.mergeConfig(loaded);
    this.applyEnvPreset();
    this.portalStatus = this.portalBaseStatus();
    // The portal is the remote source of truth for key, endpoint and model: read it in the
    // background so a slow (or unreachable) portal never delays the service start.
    this.syncPortalOnStart();
    // The host may pass an explicit directory (BEECODE_WORKSPACE, a test run). It becomes
    // the workspace root, so the picker and the tools always agree on one directory.
    if (this.options.workspace) {
      this.config.workspace = { ...this.config.workspace, root: this.options.workspace };
      this.config.agent.workingDir = this.options.workspace;
    }
    await writeJsonFile(p.config, this.config);

    // The chain and the retention live in AuditLog; the config only bounds how many
    // rotated files survive (default 14, config.audit.retainedFiles).
    this.audit = new AuditLog(p.audit, { retainedFiles: this.config.audit.retainedFiles });
    await this.loadPolicyState();
    this.syncPolicyRoots();

    // Browser activity is reported on the same host-activity stream as the desktop driver so
    // the UI has a single "what did the agent do to the machine" feed.
    this.browser = new BrowserController({
      policy: this.policy,
      audit: this.audit,
      config: () => this.config.browser,
      host: () => this.hostCall,
      onActivity: (entry) => this.emit({ type: 'desktop.activity', payload: entry }),
    });

    this.desktop = this.buildDesktop();
    this.watchConfigEdits();

    this.subagents = new SubagentRunner({
      config: () => this.config.subagents,
      audit: this.audit,
      log: this.log,
      onUpdate: (run) => this.emit({ type: 'subagent.update', payload: run }),
    });

    // Skills come from disk, MCP tools from external servers: both must be ready before
    // the registries are built, because a registry cannot grow tools after the fact.
    this.skills = new SkillStore();
    this.mcp = new McpManager({ servers: () => this.config.mcpServers ?? {}, log: this.log });
    const galleryLog = {
      info: (message: string, meta?: unknown) => this.log.info(message, meta),
      warn: (message: string, meta?: unknown) => this.log.warn(message, meta),
    };
    // ~20k entries: the snapshot is read from one origin and cached beside the config, so a
    // restart paints at once and a category costs one small request.
    const origin = snapshotOrigin(this.config.gallery?.origin, process.env);
    this.gallery = new CuratedGalleryCatalog(
      new SnapshotGalleryCatalog({
        origin,
        cachePath: paths().galleryCatalog,
        log: galleryLog,
        // The card paints a bar from these; nothing else listens.
        onProgress: (progress) => this.emit({ type: 'gallery.progress', payload: progress }),
        // An install reads the entry's `SKILL.md` from GitHub: no other site is contacted.
        // The URL that answered is remembered on disk, and a model may name candidate paths when
        // neither the recipe nor the repository listing places the file.
        resolver: new SkillResolver(galleryLog, {
          resolvedPath: paths().galleryResolved,
          suggestPaths: (request) => this.suggestSkillPaths(request),
        }),
      }),
      galleryLog,
    );
    this.log.info('gallery source', { origin });
    // Not awaited: a cold MCP server is a process start plus an `initialize` round-trip — a
    // `npx` one alone took seconds — and none of it is needed to open a window, list sessions
    // or answer a prompt with the built-in tools. It is chained onto the registry below, which
    // is where the tools it brings actually appear.
    const mcpStarted = this.mcp.start();
    // The skill scan walks every skill root on disk and reads each `SKILL.md` — 0.7 s on a
    // machine with a gallery-backed library, paid before the window could say a word. Nothing
    // on the boot path needs its answer: the first prompt asks for it lazily (skillSection),
    // and the skills tool reads the store, which is filled by this same scan. So it runs
    // behind the ready gate.
    // The delay is deliberate: the scan is a burst of hundreds of small reads that would
    // otherwise contend with the service's own boot work (plugins.start tripled when the scan
    // ran beside it) and with the first session.list the rail waits for. The window is usable
    // long before this fires, and a prompt that arrives earlier simply pays for the scan then
    // — skillSection awaits it.
    const skillWarm = setTimeout(() => {
      const started = Date.now();
      void this.scanSkills(this.config.agent.workingDir)
        .then(() => this.log.info('skills scanned', { ms: Date.now() - started }))
        .catch((error) => this.log.warn('skill scan failed', { error: String(error) }));
    }, SKILL_WARM_DELAY_MS);
    skillWarm.unref?.();

    // Plugins contribute tools exactly like MCP servers do, so they are activated here —
    // before the registries are built — and reloaded whenever the plugin config changes.
    this.plugins = new PluginHost({
      plugins: () => this.config.plugins ?? { enabled: true, allowExternal: true, dirs: [], disabled: [] },
      builtins: BUILTIN_PLUGINS,
      llm: this.pluginLlmBridge(),
      desktop: this.pluginDesktopBridge(),
      log: this.log,
      policy: () => this.policy,
      audit: () => this.audit,
      hostCall: () => this.hostCall,
      reservedNames: () => this.registry?.names() ?? [],
    });
    await this.plugins.start();

    this.deps = {
      controller: this.desktop,
      desktopBusy: (sessionId, message) =>
        this.emit({ type: 'desktop.busy', payload: { sessionId, message } }),
      browser: this.browser,
      policy: this.policy,
      audit: this.audit,
      subagents: this.subagents,
      goals: this.goals,
      todos: this.todos,
      memory: this.memory,
      notes: this.notes,
      noteOptions: () => this.memoryOptions(),
      memoryLegacy: () => this.config.memory?.legacy === true,
      goalTodoEnabled: this.config.features.goalTodo,
      disabledTools: this.config.tools.disabled,
      skills: this.skills,
      slates: this.slates,
      scanSkills: (cwd) => this.scanSkills(cwd),
      promoteSkill: (name, cwd, overwrite) =>
        this.skills.promote(name, this.skillScanOptions(cwd), { overwrite }),
      createSkill: (input, cwd) => this.skills.create(input, this.skillScanOptions(cwd)),
      installSkill: (input) => installSkills(input),
      // The chat's way in: the same add/verify/parse paths the gallery wizard drives over RPC.
      mcpAdd: {
        parse: async (snippet) => this.mcpFromSnippet(snippet, undefined, []),
        add: (name, server) => this.addMcpServer(name, server),
        verify: (name) => this.verifyMcpServer(name),
        taken: () => Object.keys(this.config.mcpServers ?? {}),
      },
      mcp: this.mcp,
      // Same contract as MCP: the thunk is re-read on every rebuildRegistries(), which
      // service.ts already runs after `plugins.reload()`.
      plugins: { toolDefinitions: (reserved) => this.plugins.toolDefinitions(reserved) },
      scheduler: {
        store: this.scheduler,
        runner: this.scheduleRunner,
        notify: (schedules) => this.emit({ type: 'scheduler.changed', payload: { schedules } }),
      },
      media: this.mediaToolDeps(),
    };
    this.rebuildRegistries();

    // The external-agent probe spawns one CLI per preset, so it runs behind the ready gate
    // and — nothing on screen needs it yet — a few seconds after it: the rail and the first
    // prompt matter more than the catalogue, which `agents.changed` repaints in any case.
    const agentWarm = setTimeout(() => {
      void this.subagents
        .availableAgentsAsync()
        .then((agents) => this.emit({ type: 'agents.changed', payload: { agents } }))
        .catch((error) => this.log.warn('agent detect failed', { error: String(error) }));
    }, AGENT_WARM_DELAY_MS);
    agentWarm.unref?.();

    // The MCP thunk is re-read on every rebuild, so the tools a slow server brings appear the
    // moment it answers — and the renderer is told rather than left with the empty list it
    // read at startup.
    void mcpStarted
      .then((servers) => {
        this.rebuildRegistries();
        this.emit({ type: 'mcp.changed', payload: { servers } });
      })
      .catch((error) => this.log.warn('mcp start failed', { error: String(error) }));

    const loop = new AgentLoop({
      tools: (session) =>
        session.depth > 0 ? this.nestedRegistry(session.capabilities ?? []) : this.registry,
      config: () => this.config,
      emit: (event) => this.emit(event),
      promoteSlates: (session, text) => this.promoteSlateFences(session, text),
      log: this.log,
      recordAudit: (entry) => {
        this.audit.record(entry);
      },
      // The desktop app is the window a card can appear in; the headless transport has none.
      canAskUser: () => this.options.transport !== 'http',
      // The prompt block comes from whichever store is active — notes or legacy JSON.
      memory: { describe: (cwd: string, active?: string[]) => this.describeMemory(cwd, active) },
      describePolicy: () => this.policy.describeAllowedApps(),
      listAgents: () => this.subagents.availableAgents(),
      listSkills: (cwd) => this.skillSection(cwd),
      prepareWorkspace: (cwd) => ensureScratchDir(cwd),
      describeKnowledge: () => this.knowledgeSection(),
      describeMcp: () => this.mcp.describe(),
      requestApproval: (session, request) => this.sessions.requestApproval(session, request),
      // The gate the file tools answer to, asked up front about the prompt's attachments:
      // the session folder is vouched for per call here too, so the answer matches the tool's.
      canReadFile: (path, session) =>
        this.policy.evaluateFile(path, false, session.cwd ? [session.cwd] : []).allowed,
    });

    this.sessions = new SessionManager({
      loop,
      config: () => this.config,
      emit: (event) => this.emit(event),
      log: this.log,
      defaultCwd: () => this.config.agent.workingDir,
      goals: this.goals,
      todos: this.todos,
      store: this.sessionStore,
    });

    // Timers start last: a due schedule opens a session of its own.
    this.scheduleRunner.start();
    this.housekeeping.start();

    // Warm the newest transcripts so history and plans survive a restart. A missing, empty or
    // corrupt store restores nothing and never fails the startup. Not awaited: `open()` loads a
    // session from disk on first touch, so the walk over every file on disk is a cache fill,
    // not a precondition — and it is the second thing the window used to wait for.
    //
    // Ahead of it, and for the same reason behind the ready gate, the titles the old 60-character
    // clip cut are extended once per cap from the prompt every transcript still carries. That is
    // a full parse of the history, so it is not awaited either; the marker makes every later
    // start one small read. The pass ends by nudging the rail — its rows are listed from the
    // index this has just rewritten, and without an event the window would keep showing the
    // clipped titles until something else happened to send one.
    void this.sessionStore
      .retitle()
      .catch((error) => {
        this.log.warn('session retitle failed', { error: String(error) });
        return 0;
      })
      .then((extended) => {
        if (extended) this.log.info('session titles extended', { extended });
        return this.sessions.restore().then(async (restored) => {
          if (restored) this.log.info('sessions restored', { restored });
          if (!extended) return;
          const [newest] = await this.sessionStore.summaries();
          // `snapshotOf`, not `open()`: opening stamps `openedAt`, and a background pass must not
          // look like the user had clicked the session.
          const snapshot = newest ? this.sessions.snapshotOf(newest.id) : undefined;
          if (snapshot) this.emit({ type: 'session.snapshot', payload: snapshot });
        });
      })
      .catch((error) => this.log.warn('session restore failed', { error: String(error) }));

    this.subagents.setInternalRunner((task, ctx) =>
      this.sessions.runNested(task, {
        parentSessionId: ctx.parentSessionId,
        cwd: ctx.cwd,
        depth: ctx.depth,
        capabilities: ctx.capabilities,
      }),
    );

    this.log.info('service started', {
      transport: this.options.transport,
      driver: this.desktop.driverName,
      tools: this.registry.names().length,
      workspace: this.config.agent.workingDir,
    });
  }

  /**
   * Bind the transport's channel to the desktop host (stdio). Without it the `browser_*`
   * tools report the internal browser as unavailable instead of failing obscurely.
   */
  bindHostCall(call: HostCall): void {
    this.hostCall = call;
  }

  /**
   * Folds a `.env.llm` endpoint into the config as a first-class preset. The file is an
   * explicit opt-in, so a valid one takes over as the default model — otherwise the user
   * would have to click through the picker before their key had any effect.
   */
  /**
   * True when a key resolves for this preset: one stored in secrets.json, or one exported in the
   * preset's env var (or the provider default when that field is blank). Settings shows the
   * stored/env alternative on this flag, so it has to agree with `resolveApiKey`.
   */
  private hasApiKey(preset: BeeCodeConfig['models'][number]): boolean {
    try {
      return Boolean(resolveApiKey(preset));
    } catch {
      return false;
    }
  }

  /**
   * The config as the renderer sees it: `hasKey` in place of the key itself. Every answer that
   * hands back a config goes through here (`config.get` and `config.set` alike), because the
   * renderer keeps that answer in `state.config` and reads readiness off it. Answering a save
   * with the raw config left every preset keyless, which is what pinned the setup wizard's
   * model page on "No model is configured yet." even after the model had been saved.
   */
  private configView(): BeeCodeConfig {
    return {
      ...this.config,
      models: this.config.models.map((preset) => ({
        ...preset,
        apiKey: undefined,
        hasKey: this.hasApiKey(preset),
      })),
      // Computed on the way out and dropped on the way back in (see config.set): how the
      // credential store is protected at rest, for the one line Settings shows about it.
      secretsState: this.secrets.state(),
    };
  }

  /**
   * What Settings shows about the portal. Rebuilt from the live config so a config edit that
   * turns the portal off (or changes the account) is reflected without waiting for a sync.
   *
   * Deliberately key-free: the issued key lives in secrets.json and never leaves the service.
   */
  private portalBaseStatus(): LlmPortalStatus {
    const portal = this.config.portal;
    const presetId = portal?.presetId ?? 'portal';
    const folded = this.config.models.some((preset) => preset.id === presetId);
    return {
      enabled: portal?.enabled === true,
      origin: portalOrigin(portal?.origin),
      email: portal?.email ?? '',
      // A key stored by an earlier sync means the preset still works even before this run
      // has talked to the portal.
      connected: folded && this.secrets.has(presetId),
      ...(folded ? { presetId } : {}),
      models: [],
    };
  }

  /** Startup: sync the portal in the background, logging (never throwing) on failure. */
  private syncPortalOnStart(): void {
    if (this.config.portal?.enabled !== true) return;
    void this.syncPortal({});
  }

  /**
   * Signs in to the LLM access portal and folds the key, endpoint and models it returns into
   * the preset list.
   *
   * Best-effort by design: a portal that is down, or a password that stopped working, keeps
   * the preset and the key of the last successful sync. The app therefore still starts on a
   * working model and Settings shows the failure instead of an empty model list.
   */
  private async syncPortal(input: { password?: string }): Promise<LlmPortalStatus> {
    const portal = this.config.portal;
    const base = this.portalBaseStatus();
    if (!portal?.enabled) {
      this.portalStatus = base;
      return base;
    }
    const typed = (input.password ?? '').trim();
    if (typed && !this.secrets.set(PORTAL_PASSWORD_SECRET, typed)) {
      // A password that cannot be stored would fail the next sync anyway; say so now.
      return this.finishPortalStatus(base, `the portal password could not be stored: ${this.secrets.state().reason ?? 'unknown reason'}`);
    }
    const password = typed || this.secrets.get(PORTAL_PASSWORD_SECRET) || '';
    if (!base.email) {
      return this.finishPortalStatus(base, 'add the e-mail address of your portal account');
    }
    if (!password) {
      return this.finishPortalStatus(
        base,
        'enter your portal password once — it is stored in secrets.json, never in config.json',
      );
    }

    try {
      const access = await readPortalAccess({ origin: base.origin, email: base.email, password });
      const preset = portalPreset(portal, access);
      const folded = this.config.models.some((entry) => entry.id === preset.id);
      if (!this.secrets.set(preset.id, access.key)) {
        throw new Error(`the access key could not be stored: ${this.secrets.state().reason ?? 'unknown reason'}`);
      }
      this.config = {
        ...this.config,
        models: [preset, ...this.config.models.filter((entry) => entry.id !== preset.id)],
        // The first sync takes over as the default model (the user opted in by enabling the
        // portal); a later sync leaves an explicit pick alone.
        defaultModelId: folded ? this.config.defaultModelId : preset.id,
      };
      this.log.info('llm portal: access synced', {
        endpoint: preset.baseUrl,
        models: access.models.length,
      });
      this.portalStatus = {
        ...base,
        connected: true,
        presetId: preset.id,
        baseUrl: preset.baseUrl,
        models: access.models,
        model: preset.model,
        keyExpiresAt: access.keyExpiresAt,
        syncedAt: Date.now(),
      };
      // The preset lives in the in-memory config, so it has to reach disk as well: otherwise
      // the next launch starts with a key it cannot attribute to any model.
      try {
        await this.persistConfig();
      } catch (writeError) {
        this.log.warn('llm portal: could not persist the synced preset', {
          error: writeError instanceof Error ? writeError.message : String(writeError),
        });
      }
    } catch (error) {
      this.log.warn('llm portal: ' + (error instanceof Error ? error.message : String(error)));
      return this.finishPortalStatus(base, error instanceof Error ? error.message : String(error));
    }
    return this.portalStatus;
  }

  private finishPortalStatus(base: LlmPortalStatus, error: string): LlmPortalStatus {
    // A failure never clears what a previous sync produced: the preset and its key stay, so
    // the model picker keeps working while Settings shows what went wrong.
    this.portalStatus = { ...base, ...(this.portalStatus.connected ? this.portalStatus : {}), error };
    return this.portalStatus;
  }

  private applyEnvPreset(): void {
    const env = loadEnvPreset();
    for (const warning of env.warnings) this.log.warn(`env.llm: ${warning}`);
    if (!env.preset) return;
    this.config = {
      ...this.config,
      models: [env.preset, ...this.config.models.filter((m) => m.id !== env.preset!.id)],
      defaultModelId: env.preset.id,
    };
    this.log.info(`env.llm loaded from ${env.source}: ${env.preset.model} @ ${env.preset.baseUrl}`);
  }

  private mergeConfig(loaded: Partial<BeeCodeConfig>): BeeCodeConfig {
    const base = defaultConfig();
    const workspace = normalizeWorkspace(loaded.workspace, base.workspace);
    return {
      ...base,
      ...loaded,
      workspace,
      audit: normalizeAuditConfig(loaded.audit, base.audit),
      features: normalizeFeatures(loaded.features, base.features),
      tools: normalizeTools(loaded.tools, base.tools),
      models: loaded.models?.length ? loaded.models : base.models,
      service: { ...base.service, ...(loaded.service ?? {}) },
      agent: {
        ...base.agent,
        ...(loaded.agent ?? {}),
        // Explicit agent.workingDir wins, then the workspace root, then nothing at all.
        // Never process.cwd(): that is the installation directory in a packaged app.
        workingDir: (loaded.agent?.workingDir ?? '').trim() || workspace.root || base.agent.workingDir,
      },
      desktop: { ...base.desktop, ...(loaded.desktop ?? {}) },
      browser: { ...base.browser, ...(loaded.browser ?? {}) },
      subagents: {
        ...base.subagents,
        ...(loaded.subagents ?? {}),
        cliAgents: normalizeCliAgents(loaded.subagents?.cliAgents ?? base.subagents.cliAgents),
      },
      mcpServers: normalizeMcpServers({ ...base.mcpServers, ...(loaded.mcpServers ?? {}) }),
      skills: { ...base.skills, ...(loaded.skills ?? {}) },
      // The media capabilities: normalized like every other section, so a hand-edited
      // config.json cannot turn a capability on with a value the tools would not understand.
      media: normalizeMedia(loaded.media ?? base.media, base.media),
      memory: {
        ...base.memory,
        ...(loaded.memory ?? {}),
        maxNotes: { ...base.memory.maxNotes, ...(loaded.memory?.maxNotes ?? {}) },
      },
    };
  }

  /**
   * Asks the configured model where a skill's `SKILL.md` could sit inside its repository — the
   * last resort for an install that neither the page's recipe nor the repository listing could
   * place. The answer is a hint and nothing more: the resolver probes every path it names before
   * one is used, so a wrong answer costs a request and no more.
   */
  private async suggestSkillPaths(request: SkillPathRequest): Promise<string[]> {
    if (!this.config.models.length) return [];
    const signal = AbortSignal.timeout(SKILL_PATH_TIMEOUT_MS);
    try {
      const answer = await this.pluginLlmBridge().complete(
        {
          system: SKILL_PATH_PROMPT,
          prompt: [
            `Repository: ${request.repo}`,
            `Skill slug: ${request.slug}`,
            ...(request.name ? [`Skill name: ${request.name}`] : []),
            ...(request.pageUrl ? [`Gallery page: ${request.pageUrl}`] : []),
            ...(request.installCommand ? [`Install recipe: ${request.installCommand}`] : []),
            ...(request.tried.length
              ? ['Paths already tried and rejected:', ...request.tried]
              : []),
            '',
            'Answer with JSON only: {"paths": ["<repo-relative path to SKILL.md>", ...]}',
          ].join('\n'),
          maxTokens: 400,
          temperature: 0,
        },
        { sessionId: '', signal } as unknown as Parameters<PluginLlmBridge['complete']>[1],
      );
      return parseSkillPathSuggestions(answer.text);
    } catch (error) {
      this.log.warn('skill path suggestion failed', {
        repo: request.repo,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  /**
   * Backs `api.llm` for plugins: one non-streaming completion. It runs on the model the
   * calling session uses — the tool context carries the session id — and otherwise on the
   * first configured preset, the same choice the agent loop makes.
   */
  private pluginLlmBridge(): PluginLlmBridge {
    const presetFor = (sessionId?: string) => {
      const model = sessionId && this.sessions?.has(sessionId) ? this.sessions.get(sessionId).model : undefined;
      return this.config.models.find((candidate) => candidate.id === model) ?? this.config.models[0];
    };
    return {
      get model() {
        return presetFor()?.model;
      },
      complete: async (request, ctx) => {
        const preset = presetFor(ctx.sessionId);
        if (!preset) throw new Error('no model is configured — run setup to sign in or add a provider and key');
        const messages: LlmMessage[] = [];
        if (request.system) messages.push({ role: 'system', content: request.system });
        messages.push({ role: 'user', content: request.prompt, images: request.images });
        let text = '';
        let finishReason: string | undefined;
        for await (const chunk of streamChat({
          preset,
          messages,
          tools: [],
          temperature: request.temperature ?? 0,
          maxTokens: request.maxTokens ?? 1200,
          signal: ctx.signal,
        })) {
          if (chunk.type === 'text') text += chunk.text;
          else if (chunk.type === 'finish') finishReason = chunk.reason;
        }
        const trimmed = text.trim();
        if (!trimmed) throw new Error('the model returned no text');
        return { text: trimmed, truncated: finishReason === 'length', finishReason };
      },
    };
  }

  /**
   * Backs `api.desktop`. Capture runs through the desktop controller, so the permission
   * policy, the audit log and the driver are the ones `desktop_screenshot` uses — a plugin
   * gets no quieter path to a window than the agent itself.
   */
  private pluginDesktopBridge(): PluginDesktopBridge {
    return {
      capture: async (target) => {
        const handle = target.handle ?? (target.app ? undefined : await this.foregroundHandle());
        const shot = await this.desktop.screenshot(handle ? { handle } : { app: target.app });
        return {
          png: shot.png,
          width: shot.width,
          height: shot.height,
          window: { handle: shot.window.handle, title: shot.window.title, exe: shot.window.exe },
        };
      },
    };
  }

  /**
   * Which desktop driver this process runs on.
   *
   * beeCode ships one driver of its own and it needs UI Automation, so off Windows the honest
   * answer used to be `mock`. An installed `cua-driver` drives all three platforms, so it is
   * picked when the config asks for it — or when the configured driver cannot run on this
   * platform — and `mock` stays the last resort so the tool family still answers on a machine
   * with neither.
   */
  private deviceDriver(): BeeCodeConfig['desktop']['driver'] {
    if (!this.config.desktop.enabled) return 'mock';
    const configured = this.config.desktop.driver;
    if (configured === 'cua') return 'cua';
    if (configured === 'helper' && process.platform !== 'win32') {
      return this.cua.executable() ? 'cua' : 'mock';
    }
    return configured;
  }

  /**
   * The desktop controller for the config in force, built with the driver the config names.
   * Called from the constructor and again whenever the driver changes, so the controller the
   * next `desktop_*` call reaches is always the one the config in force asks for.
   */
  private buildDesktop(): DesktopController {
    return new DesktopController(this.policy, this.audit, this.desktopOptions());
  }

  /** The controller options for the config in force — re-read on every driver switch. */
  private desktopOptions(): DesktopControllerOptions {
    return {
      allowInput: this.config.desktop.allowInput,
      pointerGlide: this.config.desktop.pointerGlide,
      // Main owns the overlay window, so the marker is a host request. Without a host (tests,
      // headless runs) there is nothing to draw on and the click goes ahead unmarked.
      marker: this.config.desktop.pointerMarker
        ? async (point, ms, kind, travelMs) => {
            const call = this.hostCall;
            if (!call) return;
            // `travelMs` is the pointer glide's budget: the marker crosses the screen on the
            // same clock, so the agent's own cursor is what the user sees arrive first.
            await call('desktop/marker', { x: point.x, y: point.y, ms, kind, travelMs });
          }
        : undefined,
      driver: this.deviceDriver(),
      // The absolute path when there is one: a GUI session's PATH rarely reaches the
      // installer's directory (~/.local/bin on macOS and Linux).
      cuaDriver: { command: this.cua.command(), log: this.log },
      onAudit: (entry) => this.emit({ type: 'desktop.activity', payload: entry }),
    };
  }

  /**
   * Switch the live driver to the one the config now asks for.
   *
   * The driver is swapped *inside* the existing controller: the tool registry captures the
   * controller object once, so replacing the controller left every registered `desktop_*` tool
   * driving the previous driver — Settings said `cua` while the tools still drove Windows. The
   * old driver is disposed by `useDriver`, which also releases the `cua-driver` binary an
   * install, update or remove is about to replace.
   */
  private async rebuildDesktop(): Promise<void> {
    try {
      await this.desktop.useDriver(this.desktopOptions());
    } catch (error) {
      this.log.warn('desktop driver did not shut down cleanly', { error: String(error) });
    }
    this.emit({ type: 'service.health', payload: this.health() });
  }

  /**
   * Notice a `desktop` block written into `config.json` by something other than
   * `config.set` — a hand edit, or another tool rewriting the file.
   *
   * Only the desktop block is adopted: the rest of the document may be stale against the
   * running service, and the next save writes this copy back anyway. Without the watch a
   * hand-edited `desktop.driver` looked applied — the file said `cua` — while the controller
   * kept the driver it was built with until the next start. Adopting it rebuilds the
   * controller in place, exactly like a save from Settings does.
   */
  private watchConfigEdits(): void {
    this.configWatch = watchConfigFile<Partial<BeeCodeConfig>>(
      paths().config,
      () => this.adoptDesktopEdit(),
      (message) => this.log.info(message),
    );
  }

  private async adoptDesktopEdit(): Promise<void> {
    if (this.stopping || this.configSaves > 0) return;
    // Read here rather than taken from the watcher: the watcher hands over the document it
    // read 250 ms after the last change, so a `config.set` landing in that window leaves it
    // holding an older one — adopting that reverted the desktop block to the driver the user
    // had just switched away from, and the save that was already in flight then saw no change
    // to rebuild for. Reading now means the block adopted is the file's current one.
    let raw: Partial<BeeCodeConfig>;
    try {
      raw = JSON.parse(await readFile(paths().config, 'utf8')) as Partial<BeeCodeConfig>;
    } catch {
      return; // gone, or caught mid-write: the next change or save settles the file
    }
    const incoming = (raw as { desktop?: Partial<DesktopConfig> }).desktop;
    if (!incoming || typeof incoming !== 'object') return;
    // A hand edit usually sets one key ("driver": "cua") and leaves the rest out, so the block
    // is merged over the one in force rather than taken as the whole desktop config.
    const merged = { ...this.config.desktop, ...incoming };
    const next = normalizeConfig({ ...this.config, desktop: merged }).desktop;
    if (JSON.stringify(next) === JSON.stringify(this.config.desktop)) return;
    this.config = { ...this.config, desktop: next };
    this.log.info(`config.json edited on disk — desktop settings adopted (driver: ${next.driver})`);
    await this.rebuildDesktop();
    this.emit({ type: 'service.health', payload: this.health() });
  }

  /* ------------------------------------------------ external cua-driver (Settings → Desktop) */

  /** What this machine has of `cua-driver`. Offline: safe to ask on every render. */
  cuaStatus(): CuaDriverStatus {
    return this.cua.status();
  }

  /**
   * Run one installer operation, then rebuild the controller so a freshly installed driver is
   * the one the next `desktop_*` call starts — and a removed one is no longer claimed.
   *
   * The controller is rebuilt before the script runs too: the driver in use holds the very
   * executable the installer replaces, and Windows will not replace a file that is mapped.
   */
  async cuaRun(
    operation: CuaDriverOperation,
    onProgress: (line: string) => void,
  ): Promise<CuaDriverOperationResult> {
    // The running driver holds the very binary the installer replaces.
    await this.rebuildDesktop();
    const result = await this.cua.operate(operation, (progress) => onProgress(progress.line));
    await this.rebuildDesktop();
    return result;
  }

  /** The window the user is looking at — used only when the caller named no target. */
  private async foregroundHandle(): Promise<string> {
    const windows = await this.desktop.driver.listWindows();
    const foreground = windows.find((window) => window.isForeground);
    if (!foreground) {
      throw new Error(
        'no window is in the foreground — pass an `app` (a permitted app id) or a window `handle` instead.',
      );
    }
    return foreground.handle;
  }

  private async loadPolicyState(): Promise<void> {
    const p = paths();
    // Start from the shipped defaults (deny-by-default, browser section included) and let
    // `PolicyEngine.load` widen them from the user's file — never the other way round.
    // `warn` goes to the service log: a migration or a lock that moved an entry must be visible.
    this.policy = new PolicyEngine(defaultPolicy(), [this.config.agent.workingDir], [], (line) =>
      this.log.warn(line),
    );
    await this.policy.load(p.policy);
  }

  /* ---------------------------------------------------------------- events */

  onEvent(listener: (event: ServiceEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: ServiceEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        /* a broken transport must not break the service */
      }
    }
  }

  /* ----------------------------------------------------------------- health */

  health(): ServiceHealth {
    return {
      ok: !this.stopping,
      version: this.options.version,
      pid: process.pid,
      platform: process.platform,
      startedAt: this.startedAt,
      transport: this.options.transport,
      desktopDriver: this.desktop.driverName,
      tools: this.registry.names().length,
      sessions: this.sessions.count(),
    };
  }

  /* -------------------------------------------------------------- RPC entry */

  async handle(method: string, params: unknown): Promise<unknown> {
    const args = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case 'app.hello':
        return { protocol: 1, health: this.health() };

      case 'service.health':
        return this.health();

      case 'plugin.install': {
        const sources = Array.isArray(args.paths)
          ? args.paths.filter((entry): entry is string => typeof entry === 'string' && !!entry.trim())
          : [];
        if (!sources.length) throw new Error('plugin.install needs at least one folder or .zip');

        const result = await installPlugins(sources, {
          dirs: this.config.plugins.dirs ?? [],
          fallbackRoot: paths().plugins,
        });

        // A plugin the user just dropped is meant to run: flip the master switch and the
        // external-plugin switch instead of sending them off to edit config by hand.
        let allowExternal = this.config.plugins.allowExternal;
        if (result.installed.length && !(allowExternal && this.config.plugins.enabled)) {
          allowExternal = true;
          this.config = {
            ...this.config,
            plugins: { ...this.config.plugins, enabled: true, allowExternal: true },
          };
          await this.persistConfig();
        }

        await this.plugins.reload();
        this.rebuildRegistries();
        this.log.info('plugins installed', {
          installed: result.installed,
          skipped: result.skipped.length,
        });
        return { ...result, allowExternal, plugins: this.plugins.info() };
      }

      case 'plugin.list':
        return { plugins: this.plugins.info() };

      case 'plugin.reload':
        await this.plugins.reload();
        this.rebuildRegistries();
        return { plugins: this.plugins.info() };

      case 'plugin.setEnabled': {
        const id = typeof args.id === 'string' ? args.id : '';
        if (!id) throw new Error('plugins.setEnabled needs an id');
        const enabled = args.enabled === true;
        await this.plugins.setEnabled(id, enabled);
        const disabled = new Set(this.config.plugins.disabled);
        if (enabled) disabled.delete(id);
        else disabled.add(id);
        this.config.plugins.disabled = [...disabled];
        await writeJsonFile(paths().config, this.config);
        this.rebuildRegistries();
        return { plugins: this.plugins.info() };
      }

      case 'service.shutdown':
        this.stopping = true;
        setImmediate(() => void this.shutdown());
        return { stopping: true };

      case 'session.list':
        // Live sessions plus the persisted transcripts of a previous run, so the rail can
        // offer a conversation to reopen. Cheap after the first call: the store caches its index.
        return this.withSlateCounts(await this.sessions.history());

      case 'session.create':
        return this.sessions.snapshot(
          this.sessions.create({
            title: typeof args.title === 'string' ? args.title : undefined,
            cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
            mode: args.mode as never,
            model: typeof args.model === 'string' ? args.model : undefined,
            parentSessionId: typeof args.parentSessionId === 'string' ? args.parentSessionId : undefined,
          }).id,
        );

      case 'session.get':
        // A history entry that is not in memory is loaded from disk on demand.
        return this.sessions.open(this.requireString(args, 'sessionId'));

      case 'session.touch':
        // `session.get` already stamps it, but the rail also marks a row the user merely
        // hovered-open from a deep link; both paths land here.
        return { openedAt: await this.sessions.touch(this.requireString(args, 'sessionId')) };

      case 'session.fork': {
        const forked = await this.sessions.fork(this.requireString(args, 'sessionId'), {
          title: typeof args.title === 'string' ? args.title : undefined,
        });
        return this.sessions.snapshot(forked.id);
      }

      case 'session.delete':
        this.sessions.delete(this.requireString(args, 'sessionId'));
        return { deleted: true };

      case 'workspace.state':
        return this.workspaceState();

      case 'workspace.browseRoots':
        // The host is told every folder the renderer may read or reveal: the Files tab follows
        // the session, whose folder need not be the app workspace.
        return { roots: this.browseRoots() };

      case 'fs.list':
        // The Files tab follows the session, so a session named here widens the explorer to
        // the workspace that session belongs to (see resolveExplorerPath).
        return this.listDirectory(
          typeof args.path === 'string' ? args.path : undefined,
          this.sessionWorkspace(typeof args.sessionId === 'string' ? args.sessionId : undefined),
        );

      case 'fs.read':
        return this.readPreview(
          this.requireString(args, 'path'),
          this.sessionWorkspace(typeof args.sessionId === 'string' ? args.sessionId : undefined),
        );

      case 'workspace.set': {
        const dir = resolve(this.requireString(args, 'path').trim());
        const info = await stat(dir).catch(() => undefined);
        if (!info?.isDirectory()) throw new Error(`not an existing folder: ${dir}`);
        return this.setWorkspace(dir);
      }

      case 'workspace.forget':
        return this.forgetWorkspace(resolve(this.requireString(args, 'path').trim()));

      case 'wallet.list':
        return { entries: this.wallet.list() };

      case 'wallet.save': {
        const entry = this.wallet.save({
          id: typeof args.id === 'string' && args.id.trim() ? args.id.trim() : undefined,
          label: typeof args.label === 'string' ? args.label : '',
          kind: (typeof args.kind === 'string' ? args.kind : 'basic') as WalletEntryKind,
          settings: asTextMap(args.settings),
          secrets: asTextMap(args.secrets),
        });
        this.log.info('safe wallet entry saved', { id: entry.id, kind: entry.kind });
        return { entries: this.wallet.list(), id: entry.id };
      }

      case 'wallet.remove': {
        const id = this.requireString(args, 'id');
        this.wallet.remove(id);
        this.log.info('safe wallet entry removed', { id });
        return { entries: this.wallet.list() };
      }

      case 'wallet.test':
        return this.testWalletEntry(this.requireString(args, 'id'));

      case 'sharepoint.signInStart':
        return this.microsoftSignIn.start({
          tenantId: typeof args.tenantId === 'string' ? args.tenantId : undefined,
          clientId: typeof args.clientId === 'string' ? args.clientId : undefined,
        });

      case 'sharepoint.signInPoll':
        return this.pollSharePointSignIn(this.requireString(args, 'flowId'));

      case 'knowledge.add':
        return this.addKnowledgeFolder(
          resolve(this.requireString(args, 'path').trim()),
          typeof args.label === 'string' ? args.label : undefined,
        );

      case 'knowledge.addSource':
        return this.addKnowledgeSource({
          kind: typeof args.kind === 'string' ? args.kind : '',
          url: typeof args.url === 'string' ? args.url : '',
          label: typeof args.label === 'string' ? args.label : undefined,
          ref: typeof args.ref === 'string' ? args.ref : undefined,
          username: typeof args.username === 'string' ? args.username : undefined,
          password: typeof args.password === 'string' ? args.password : undefined,
          auth: typeof args.auth === 'string' ? args.auth : undefined,
        });

      case 'knowledge.sync':
        return this.syncKnowledgeSources(
          typeof args.path === 'string' && args.path.trim() ? resolve(args.path.trim()) : undefined,
        );

      case 'knowledge.remove':
        return this.removeKnowledgeFolder(resolve(this.requireString(args, 'path').trim()));

      case 'knowledge.rename':
        return this.renameKnowledgeFolder(
          resolve(this.requireString(args, 'path').trim()),
          this.requireString(args, 'label').trim(),
        );

      case 'knowledge.mkdir':
        return this.mkdirInKnowledge(
          resolve(this.requireString(args, 'path').trim()),
          this.requireString(args, 'name').trim(),
        );

      case 'knowledge.copy':
        return this.copyIntoKnowledge(
          resolve(this.requireString(args, 'from').trim()),
          resolve(this.requireString(args, 'to').trim()),
          args.overwrite === true,
        );

      case 'goal.set': {
        const sessionId = this.requireString(args, 'sessionId');
        this.sessions.get(sessionId);
        // The store notifies -> the service emits `session.goal` and persists the transcript.
        // `applyGoal` archives the goal this text replaces, exactly as the tool does.
        applyGoal(this.goals, this.todos, sessionId, typeof args.text === 'string' ? args.text : '');
        return this.sessions.snapshot(sessionId);
      }

      case 'goal.clear': {
        const sessionId = this.requireString(args, 'sessionId');
        this.sessions.get(sessionId);
        const had = Boolean(this.goals.read(sessionId));
        this.goals.clear(sessionId);
        if (!had) {
          // No goal to remove: still persist and tell the UI, so both sides agree.
          this.sessions.persistNow(sessionId);
          this.emit({ type: 'session.goal', payload: { sessionId, goal: undefined } });
        }
        return this.sessions.snapshot(sessionId);
      }

      case 'todo.list':
        return { todos: this.todos.read(this.requireString(args, 'sessionId')) };

      case 'agents.detect':
        // An explicit detect is the user asking to look again, so it bypasses the cache.
        return {
          agents: await this.subagents.detectAsync(args.probe !== false, args.probe !== false),
        };

      case 'agents.save': {
        // The UI cannot know a preset's flags (they are what makes `claude -p` a one-shot
        // run instead of an interactive session), so an entry without args inherits them.
        const entries = normalizeCliAgents(args.agents).map((entry) => {
          const preset = AGENT_PRESETS.find((candidate) => candidate.id === entry.id);
          if (entry.args.length) return entry;
          const known = this.config.subagents.cliAgents.find((candidate) => candidate.id === entry.id);
          if (!preset) {
            return known?.args.length ? { ...entry, args: [...known.args] } : entry;
          }
          return { ...entry, args: [...preset.args], label: entry.label === entry.id ? preset.label : entry.label };
        });
        this.config.subagents = { ...this.config.subagents, cliAgents: entries };
        await this.persistConfig();
        this.subagents.reload();
        this.log.info('subagent CLIs saved', { agents: entries.length });
        // Reuses the probe cache: saving must not re-spawn every CLI on PATH. Awaited so the
        // answer is a real catalog rather than "checking PATH…" when the cache had expired.
        return { agents: await this.subagents.detectAsync(true) };
      }

      case 'session.prompt':
        return this.sessions.prompt(
          this.requireString(args, 'sessionId'),
          this.requireString(args, 'text'),
          Array.isArray(args.attachments)
            ? args.attachments.filter((path): path is string => typeof path === 'string')
            : [],
          // A message sent while the turn runs steers it unless the caller asks to queue.
          args.delivery === 'steer' || args.delivery === 'queue' ? args.delivery : 'auto',
          // Unusable images are dropped rather than rejected: the words still belong.
          normalizePromptImages(args.images),
        );

      case 'session.abort':
        return { aborted: this.sessions.abort(this.requireString(args, 'sessionId')) };

      case 'scheduler.list':
        return { schedules: await this.scheduler.list() };

      case 'scheduler.save': {
        const schedule = await this.scheduler.save(args as unknown as ScheduleInput);
        const schedules = await this.scheduler.list();
        this.emit({ type: 'scheduler.changed', payload: { schedules } });
        return { schedule, schedules };
      }

      case 'scheduler.remove': {
        await this.scheduler.remove(this.requireString(args, 'id'));
        const schedules = await this.scheduler.list();
        this.emit({ type: 'scheduler.changed', payload: { schedules } });
        return { schedules };
      }

      case 'scheduler.run':
        return { sessionId: await this.scheduleRunner.runNow(this.requireString(args, 'id')) };

      /* ---------------------------------------------------------- housekeeping */

      case 'housekeeping.get':
        // The panel always shows the file: a pass run from another process (a second
        // service, or a CLI run) would otherwise stay invisible until the app restarts.
        this.housekeepingStore.forget();
        const state = await this.housekeepingStore.read();
        return { ...state, archived: await this.housekeepingArchived() };

      case 'housekeeping.run':
        return this.housekeeping.run('manual');

      case 'housekeeping.apply': {
        const state = await this.housekeepingStore.read();
        const report = state.report;
        const suggestion = report?.suggestions.find((row) => row.id === this.requireString(args, 'id'));
        if (!report || !suggestion) throw new Error('housekeeping.apply: that suggestion is gone');
        if (!suggestion.change) {
          return {
            applied: false,
            report,
            reason: 'this one is advice — there is nothing in the policy to change',
          };
        }
        const next = applyChange(this.policy.get(), suggestion.change);
        this.policy.set(next.policy);
        await this.policy.save(paths().policy);
        await this.housekeeping.markApplied(suggestion.id);
        this.audit.record({
          action: 'housekeeping',
          outcome: 'allowed',
          target: suggestion.title,
          detail: next.summary,
        });
        this.log.info(`housekeeping: applied "${suggestion.title}" — ${next.summary}`);
        return { applied: true, report: (await this.housekeepingStore.read()).report ?? report };
      }

      case 'housekeeping.dismiss': {
        const id = this.requireString(args, 'id');
        await this.housekeeping.dismiss(id);
        const state = await this.housekeepingStore.read();
        if (!state.report) throw new Error('housekeeping.dismiss: no report yet');
        return { dismissed: true, report: state.report };
      }

      case 'housekeeping.undismiss':
        return this.housekeeping.undismiss(this.requireString(args, 'id'));

      case 'housekeeping.archive': {
        const state = await this.housekeepingStore.read();
        const report = state.report;
        if (!report) throw new Error('housekeeping.archive: no report yet');
        const asked = Array.isArray(args.ids)
          ? (args.ids as unknown[]).filter((id): id is string => typeof id === 'string')
          : report.archiveCandidates.map((row) => row.id);
        const result = await this.housekeepingArchive(asked);
        const after = await this.housekeepingStore.read();
        return { ...result, report: after.report ?? report };
      }

      case 'housekeeping.restore': {
        const id = this.requireString(args, 'sessionId');
        const restored = await restoreSession(id, paths().sessions);
        if (restored) {
          // Load it back so the rail shows it again, and so the panel is not waiting on a
          // restart to see the file the archive just put back.
          this.emit({ type: 'session.snapshot', payload: await this.sessions.open(id) });
        }
        return { restored };
      }

      case 'mcp.list':
        return { servers: this.mcp.list() };

      /**
       * Save one server definition and bring it up. The setup wizard calls this between its review
       * step and its verification step, so exactly the definition the user confirmed gets tested.
       */
      case 'mcp.add': {
        const name = serverNameFrom(this.requireString(args, 'name'));
        const normalized = normalizeMcpServers({ [name]: (args.server ?? {}) as McpServerConfig });
        const server = normalized[name];
        if (!server) {
          throw new Error('a stdio server needs a command and an http server needs a url');
        }
        return this.addMcpServer(name, server);
      }

      /**
       * Connect one server for real. This is what makes an install honest: a server that starts and
       * answers becomes usable, and one that dies comes back with its own stderr.
       */
      case 'mcp.verify':
        return this.verifyMcpServer(this.requireString(args, 'name'));

      /**
       * Read a pasted `{"mcpServers": {...}}` snippet — the fallback when a gallery page carries no
       * recipe of its own but shows one to copy.
       */
      case 'mcp.fromSnippet': {
        const wanted = typeof args.name === 'string' && args.name.trim() ? args.name : undefined;
        return this.mcpFromSnippet(
          this.requireString(args, 'snippet'),
          wanted,
          Object.keys(this.config.mcpServers ?? {}),
        );
      }

      /**
       * Drop one server and stop it. A failed install stays in the list until the user says so,
       * and this is the only writer: the settings panel goes through here instead of saving a
       * whole config snapshot that may already be stale.
       */
      case 'mcp.remove': {
        const name = this.requireString(args, 'name');
        const servers = { ...(this.config.mcpServers ?? {}) };
        if (!(name in servers)) throw new Error(`no MCP server named "${name}"`);
        delete servers[name];
        this.config = { ...this.config, mcpServers: servers };
        await writeJsonFile(paths().config, this.config);
        const remaining = await this.mcp.reload();
        this.rebuildRegistries();
        this.log.info('mcp server removed', { server: name, servers: remaining.length });
        return { removed: name, servers: remaining };
      }

      case 'mcp.reload': {
        const servers = await this.mcp.reload();
        this.rebuildRegistries();
        this.log.info('mcp servers reloaded', {
          servers: servers.filter((server) => server.state === 'connected').length,
          tools: this.mcp.toolCount(),
        });
        return { servers };
      }

      case 'slate.list': {
        const location = this.slateLocation(args);
        const metas = await this.slates.list(location);
        return { slates: metas.map((meta) => this.slateSummary(location, meta)) };
      }

      case 'slate.read': {
        const read = await this.slates.read({
          ...this.slateLocation(args),
          id: this.requireString(args, 'id'),
          version: typeof args.version === 'number' ? args.version : undefined,
        });
        return {
          ...this.slateSummary(this.slateLocation(args), read.meta),
          version: { ...read.version, path: read.path },
          path: read.path,
          content: read.content,
        };
      }

      /**
       * The sink. Its only caller is the live host, on behalf of a page it is hosting;
       * the agent reads what landed here with the slate_submissions tool.
       */
      case 'slate.submit': {
        return this.slates.submit({
          ...this.slateLocation(args),
          id: this.requireString(args, 'id'),
          version: Number(args.version),
          submissionId: this.requireString(args, 'submissionId'),
          payload: args.payload,
        });
      }

      case 'slate.submissions': {
        const submissions = await this.slates.submissions({
          ...this.slateLocation(args),
          id: this.requireString(args, 'id'),
          since: typeof args.since === 'number' ? args.since : undefined,
        });
        return { submissions };
      }

      case 'slate.live': {
        const id = this.requireString(args, 'id');
        const location = this.slateLocation(args);
        const enabled = args.enabled === true;
        const origins = Array.isArray(args.origins) ? (args.origins as string[]) : undefined;
        const meta = await this.slates.setLive({ ...location, id, enabled, origins });
        // Consent that changes what a document may reach is what an audit trail is for:
        // both edges are recorded, with the origins that were granted.
        await this.audit.record({
          sessionId: location.sessionId,
          action: 'slate-live',
          outcome: 'allowed',
          target: `slate:${id}`,
          detail: enabled
            ? `live on; origins: ${meta.origins?.join(', ') || 'none'}`
            : 'live off',
        });
        return { slate: this.slateSummary(location, meta) };
      }

      case 'slate.remove': {
        const id = this.requireString(args, 'id');
        const location = this.slateLocation(args);
        // A version number drops that one version; without it the whole slate goes.
        if (typeof args.version === 'number') {
          const meta = await this.slates.removeVersion({ ...location, id, version: args.version });
          return {
            slates: [this.slateSummary(location, meta)],
            removedVersion: args.version,
          };
        }
        const metas = await this.slates.remove({ ...location, id });
        return { slates: metas.map((meta) => this.slateSummary(location, meta)), removedSlate: true };
      }

      case 'slate.diff': {
        const location = this.slateLocation(args);
        const id = this.requireString(args, 'id');
        const meta = (await this.slates.list(location)).find((entry) => entry.id === id);
        if (!meta) throw new Error(`no slate "${id}" in this session`);
        const asVersion = (value: unknown, fallback: number): number => {
          const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
          return Math.min(Math.max(n, 1), meta.current);
        };
        const from = asVersion(args.from, meta.current > 1 ? meta.current - 1 : meta.current);
        const to = asVersion(args.to, meta.current);
        const older = await this.slates.read({ ...location, id, version: from });
        const newer = await this.slates.read({ ...location, id, version: to });
        return diffSlateText(from, to, older.content, newer.content);
      }

      /**
       * Promotion lifts a slate out of its session: the folder moves into the workspace's
       * app store, and from then on every session can open it as an app. The write lands
       * in the workspace, so it answers to the same policy as any other write.
       */
      case 'slate.promote': {
        const location = this.slateLocation(args);
        const appsRoot = this.slates.appsRoot(location.cwd);
        const decision = this.policy.evaluateFile(appsRoot, true, this.slateRoots(location));
        if (!decision.allowed) {
          throw new Error(decision.reason ?? `policy refuses to write ${appsRoot}`);
        }
        const promoted = await this.slates.promote({
          ...location,
          id: this.requireString(args, 'id'),
          version: typeof args.version === 'number' ? args.version : undefined,
        });
        this.log.info('slate promoted', {
          id: promoted.meta.id,
          appPath: promoted.dir,
          from: promoted.movedFrom,
        });
        return {
          slate: this.slateSummary(location, promoted.meta),
          appPath: promoted.dir,
          version: promoted.version,
        };
      }

      /**
       * Packaging writes a deployable archive of one version into the workspace's export
       * folder. It is a write like any other, so the policy decides — and the archive is
       * outside the store, so packaging never changes the slate it came from.
       */
      case 'slate.package': {
        const location = this.slateLocation(args);
        const exportsRoot = this.slates.exportsRoot(location.cwd);
        const decision = this.policy.evaluateFile(exportsRoot, true, this.slateRoots(location));
        if (!decision.allowed) {
          throw new Error(decision.reason ?? `policy refuses to write ${exportsRoot}`);
        }
        const packaged = await this.slates.package({
          ...location,
          id: this.requireString(args, 'id'),
          version: typeof args.version === 'number' ? args.version : undefined,
        });
        this.log.info('slate packaged', {
          id: packaged.id,
          version: packaged.version,
          path: packaged.path,
          bytes: packaged.bytes,
        });
        return packaged;
      }

      case 'gallery.list':
        return this.gallery.list({
          query: typeof args.query === 'string' ? args.query : undefined,
          kind: args.kind === 'mcp' ? 'mcp' : args.kind === 'skill' ? 'skill' : undefined,
          source:
            args.source === 'skills.sh' ||
            args.source === 'agenticskills' ||
            args.source === 'beecode'
              ? args.source
              : undefined,
          refresh: args.refresh === true,
          category: typeof args.category === 'string' ? args.category : undefined,
          offset: typeof args.offset === 'number' ? args.offset : undefined,
          limit: typeof args.limit === 'number' ? args.limit : undefined,
        });

      case 'gallery.detail':
        return this.gallery.detail(this.requireString(args, 'id'));

      case 'gallery.install': {
        const detail = await this.gallery.detail(this.requireString(args, 'id'));
        const manual = (reason: string) => ({
          kind: 'manual' as const,
          reason,
          url: detail.item.url,
          ...(detail.installCommand ? { installCommand: detail.installCommand } : {}),
        });

        if (detail.item.kind === 'skill') {
          // The gallery names an upstream repo, so the skill is fetched from there rather than
          // re-assembled from scraped text. Which folder holds its `SKILL.md` comes from the
          // page's own recipe (`npx skills add <repo>@<name>` plus its sparse-checkout step):
          // an `npx`-installed skill is not always laid out as `<slug>/SKILL.md`.
          // A single skill resolves to one file; a collection entry ("installs as a plugin")
          // resolves to every member the page lists, exactly what its own recipe copies.
          const resolved = await this.gallery.resolveSkill(detail, { suggest: true });
          const urls = resolved.urls;
          if (!urls.length) {
            this.log.warn('gallery skill install found no SKILL.md', {
              id: detail.item.id,
              repo: detail.repo,
              failure: resolved.failure ?? 'unknown',
            });
            return manual(skillResolveReason(detail.repo, resolved.failure));
          }
          // A collection writes a whole pack at once, so one click is not an install: the
          // caller repeats the call with `confirm: true`, and until it does nothing is fetched
          // and nothing is written.
          const gate = collectionGate(urls, args.confirm === true, detail.skillFiles?.length ?? 0);
          if (gate) {
            this.log.info('gallery collection needs confirmation', {
              id: detail.item.id,
              files: gate.count,
            });
            return {
              kind: 'confirm' as const,
              count: gate.count,
              files: gate.files,
              declared: gate.declared,
            };
          }
          const installed: string[] = [];
          const warnings: string[] = [];
          for (const [index, url] of urls.entries()) {
            this.emit({
              type: 'gallery.progress',
              payload: {
                phase: 'install',
                scope: detail.item.id,
                label: skillFileLabel(url),
                received: index,
                total: urls.length,
                percent: Math.round((index / urls.length) * 100),
                done: false,
              },
            });
            try {
              const result = await installSkills({ url });
              installed.push(...result.installed);
              warnings.push(...result.warnings);
            } catch (error) {
              const reason = error instanceof Error ? error.message : String(error);
              this.log.warn('gallery skill install failed', { id: detail.item.id, url, error: reason });
              if (urls.length === 1) return manual(reason);
            }
          }
          this.emit({
            type: 'gallery.progress',
            payload: {
              phase: 'install',
              scope: detail.item.id,
              label: installed.length === 1 ? installed[0] : `${installed.length} skills`,
              received: urls.length,
              total: urls.length,
              percent: 100,
              done: true,
            },
          });
          if (!installed.length) return manual('the gallery entry names no readable SKILL.md');
          this.log.info('gallery skill installed', {
            id: detail.item.id,
            files: urls.length,
            installed,
          });
          for (const warning of warnings) this.log.warn('gallery skill incomplete', { id: detail.item.id, warning });
          return {
            kind: 'skill' as const,
            installed,
            ...(warnings.length ? { warnings } : {}),
            skills: await this.scanSkills(this.skillsCwd(args)),
          };
        }

        if (!detail.mcp) return manual('the gallery page carries no verified server definition');
        // Same effect as a user adding the server in Settings: persist, then restart it.
        const name = detail.item.slug.replace(/[^a-z0-9._-]+/gi, '-');
        this.config = {
          ...this.config,
          mcpServers: normalizeMcpServers({
            ...this.config.mcpServers,
            [name]: { enabled: true, ...detail.mcp },
          }),
        };
        await writeJsonFile(paths().config, this.config);
        await this.mcp.reload();
        // Verify before reporting: "added" without a working connection is what left the user
        // staring at a server that never started.
        const verify = await this.mcp.verify(name);
        this.rebuildRegistries();
        this.log.info('gallery mcp server added', {
          id: detail.item.id,
          server: name,
          verified: verify.ok,
          tools: verify.tools.length,
          ...(verify.error ? { error: verify.error } : {}),
        });
        return {
          kind: 'mcp' as const,
          server: name,
          servers: this.mcp.list(),
          verified: verify.ok,
          verify,
        };
      }

      case 'skill.list':
        return { skills: await this.scanSkills(this.skillsCwd(args)) };

      case 'skill.reload':
        return { skills: await this.skills.load(this.skillScanOptions(this.skillsCwd(args))) };

      case 'skill.install': {
        const cwd = this.skillsCwd(args);
        const result = await installSkills({
          fileName: typeof args.fileName === 'string' ? args.fileName : undefined,
          command: typeof args.command === 'string' ? args.command.trim() || undefined : undefined,
          url: typeof args.url === 'string' ? args.url.trim() || undefined : undefined,
          text: typeof args.text === 'string' ? args.text : undefined,
          base64: typeof args.base64 === 'string' ? args.base64 : undefined,
        });
        // Re-read the roots so the returned list already contains the new skills.
        return {
          skills: await this.skills.load(this.skillScanOptions(cwd)),
          installed: result.installed,
          ...(result.warnings.length ? { warnings: result.warnings } : {}),
        };
      }

      case 'skill.read': {
        const cwd = this.skillsCwd(args);
        await this.scanSkills(cwd);
        const name = this.requireString(args, 'name');
        const record = this.skills.get(name);
        if (!record) throw new Error(`unknown skill "${name}"`);
        return { skill: record.info, content: record.body };
      }

      /**
       * Authoring from the gallery card and the gallery's Installed pane. The renderer sends
       * the markdown it holds; the store decides the file, so this RPC can no more write
       * outside a scanned root than `skill.read` can read one. The rescan comes back with the
       * answer, which is why the list is returned here rather than asked for again.
       */
      case 'skill.author': {
        const result = await this.skills.author(
          {
            name: this.requireString(args, 'name'),
            body: this.requireString(args, 'body'),
            description:
              typeof args.description === 'string'
                ? args.description.trim() || undefined
                : undefined,
          },
          this.skillScanOptions(this.skillsCwd(args)),
        );
        this.log.info('skill authored', {
          skill: result.skill.name,
          source: result.skill.source,
          path: result.skill.path,
          created: result.created,
          bytes: result.content.length,
        });
        return result;
      }

      case 'session.setMode':
        return this.sessions.setMode(this.requireString(args, 'sessionId'), args.mode as never);

      case 'session.setModel':
        return this.sessions.setModel(
          this.requireString(args, 'sessionId'),
          this.requireString(args, 'model'),
          typeof args.modelName === 'string' ? args.modelName : undefined,
        );

      case 'skill.remove': {
        const cwd = this.skillsCwd(args);
        const name = this.requireString(args, 'name');
        const result = await this.skills.remove(name, this.skillScanOptions(cwd));
        this.log.info('skill removed', { name, path: result.removed });
        return result;
      }

      case 'skill.promote': {
        const cwd = this.skillsCwd(args);
        const name = this.requireString(args, 'name');
        const result = await this.skills.promote(name, this.skillScanOptions(cwd), {
          overwrite: args.overwrite === true,
        });
        this.log.info('skill promoted', { name: result.name, path: result.path });
        return result;
      }

      case 'session.setCwd':
        return this.sessions.setCwd(this.requireString(args, 'sessionId'), this.requireString(args, 'cwd'));

      case 'approval.respond':
        return {
          ok: this.sessions.resolveApproval(
            this.requireString(args, 'approvalId'),
            (args.decision as 'allow' | 'allow-session' | 'deny') ?? 'deny',
          ),
        };

      case 'policy.get':
        return this.policy.get();

      case 'policy.set': {
        const next = args.policy as PolicyDocument;
        if (!next || !Array.isArray(next.allowedApps)) throw new Error('policy.allowedApps must be an array');
        // A glob that reaches outside the workspace would turn the card-free write tier into a
        // hole in the file gate, so it is refused here as well as in the panel and again when a
        // pattern is matched.
        const globRefusal = autoRunRefusal(next.filesystem?.autoRun ?? []);
        if (globRefusal) throw new Error(`policy.filesystem.autoRun: ${globRefusal}`);
        this.policy.set(next);
        await this.policy.save(paths().policy);
        this.log.info('policy updated', { apps: next.allowedApps.length });
        return this.policy.get();
      }

      // Settings probes the endpoint for its model list; the key may still be a draft that
      // has not been saved yet, so it travels with the request instead of being read from disk.
      // The model picker shows what the providers actually offer. Each configured preset is
      // asked for its model list; one that cannot answer still contributes its own model, so
      // an offline or key-less install keeps a usable picker instead of an empty one.
      case 'models.catalog':
        return this.modelCatalog();

      case 'models.list':
        return listModels({
          presetId: typeof args.presetId === 'string' ? args.presetId : undefined,
          provider: typeof args.provider === 'string' ? args.provider : undefined,
          baseUrl: typeof args.baseUrl === 'string' ? args.baseUrl : undefined,
          apiKeyEnv: typeof args.apiKeyEnv === 'string' ? args.apiKeyEnv : undefined,
          login: typeof args.login === 'string' ? args.login : undefined,
          apiKey: typeof args.apiKey === 'string' ? args.apiKey : undefined,
        });

      case 'config.get':
        // Keys are write-only: the renderer learns whether one exists, never its value.
        return this.configView();

      case 'portal.status':
        return this.portalStatus;

      case 'portal.sync': {
        // Credentials from Settings: the password is write-only and only ever reaches
        // secrets.json, while the e-mail and origin are ordinary config state.
        const email = typeof args.email === 'string' ? args.email.trim() : '';
        const origin = typeof args.origin === 'string' ? args.origin.trim() : '';
        if (email || origin) {
          this.config = {
            ...this.config,
            portal: {
              ...this.config.portal,
              enabled: true,
              ...(email ? { email } : {}),
              ...(origin ? { origin: portalOrigin(origin) } : {}),
            },
          };
          await this.persistConfig();
        }
        return await this.syncPortal({
          password: typeof args.password === 'string' ? args.password : undefined,
        });
      }

      /* ----- provider sign-in: a subscription instead of an API key ----- */

      case 'login.list':
        return this.providerLogin.list();

      case 'login.start':
        return await this.providerLogin.start(asLoginProvider(this.requireString(args, 'provider')));

      case 'login.poll':
        return await this.providerLogin.poll(this.requireString(args, 'flowId'));

      case 'login.complete':
        return await this.providerLogin.complete(
          this.requireString(args, 'flowId'),
          typeof args.code === 'string' ? args.code : '',
        );

      case 'login.cancel':
        return { cancelled: this.providerLogin.cancel(this.requireString(args, 'flowId')) };

      case 'login.signOut':
        this.providerLogin.signOut(asLoginProvider(this.requireString(args, 'provider')));
        return { signedIn: false };

      case 'config.set': {
        const next = args.config as BeeCodeConfig;
        if (!next || !Array.isArray(next.models)) throw new Error('config.models must be an array');
        // Keys are write-only: pull them out before the config is normalized or persisted.
        for (const preset of next.models) {
          const typed = typeof preset.apiKey === 'string' ? preset.apiKey.trim() : '';
          // A key that cannot be sealed is not written in the clear and not dropped quietly:
          // the save fails and says why, instead of answering as if the key were stored.
          if (typed && !this.secrets.set(preset.id, typed)) {
            const reason = this.secrets.state().reason ?? 'unknown reason';
            throw new Error(`the API key for "${preset.id}" could not be stored: ${reason}`);
          }
        }
        // `secretsState` is computed by the service on the way out; the renderer echoes it
        // back, and normalizeConfig spreads what it is given straight into config.json.
        const { secretsState: _state, ...incoming } = next;
        const sanitized = {
          ...incoming,
          models: next.models.map((preset) => {
            const { apiKey: _key, ...rest } = preset;
            return rest;
          }),
        };
        const previousMcp = JSON.stringify(this.config.mcpServers ?? {});
        const previousPlugins = JSON.stringify(this.config.plugins ?? {});
        const previousGoalTodo = this.config.features.goalTodo;
        const previousDesktop = JSON.stringify(this.config.desktop);
        const previousTools = JSON.stringify(this.config.tools);
        // The media tools exist only while a capability and its preset agree, so a save that
        // flips either of those has to rebuild too.
        const previousMedia = mediaRegistryKey(this.config);
        const previousPortal = JSON.stringify(this.config.portal);
        // The workspace is changed through `workspace.set` (it validates the folder) and
        // has its own RPC; a config save must never silently drop the root.
        sanitized.workspace = { ...this.config.workspace, ...(sanitized.workspace ?? {}) };
        sanitized.features = { ...this.config.features, ...(sanitized.features ?? {}) };
        this.config = this.mergeConfig(normalizeConfig(sanitized, { strict: true }));
        const savedDesktop = JSON.stringify(this.config.desktop);
        // Drop secrets for presets the normalizer rejected or the user removed.
        this.secrets.prune([...(this.config.models.map((preset) => preset.id)), PORTAL_PASSWORD_SECRET]);
        if (JSON.stringify(this.config.portal) !== previousPortal) {
          // The status card renders from this: a save must never leave the previous sync's
          // "connected" badge behind, and turning the portal on should not need a second
          // click — the sync runs in the background exactly like it does on start.
          this.portalStatus = this.portalBaseStatus();
          if (this.config.portal.enabled) this.syncPortalOnStart();
        }
        if (this.config.agent.workingDir) await mkdir(this.config.agent.workingDir, { recursive: true });
        this.syncPolicyRoots();
        await writeJsonFile(paths().config, this.config);
        // An edited server list has to take effect now: the registry cannot grow tools
        // after it is built, so reconnect and rebuild before answering. A server that
        // fails to start is reported in its status — it never fails the save.
        if (JSON.stringify(this.config.mcpServers ?? {}) !== previousMcp) {
          await this.mcp.reload();
          this.rebuildRegistries();
        }
        if (JSON.stringify(this.config.plugins ?? {}) !== previousPlugins) {
          await this.plugins.reload();
          this.rebuildRegistries();
        }
        // A different driver (or turning desktop control on/off) is a different controller:
        // switching to the CUA driver must not need a restart to take effect.
        if (previousDesktop !== savedDesktop) await this.rebuildDesktop();
        // Turning the goal/to-do surface (or a single tool) off removes it from the
        // schema: the registry is rebuilt so the model cannot plan into a UI that is
        // not there. rebuildRegistries() re-reads both switches from config.
        if (
          previousGoalTodo !== this.config.features.goalTodo ||
          previousTools !== JSON.stringify(this.config.tools) ||
          previousMedia !== mediaRegistryKey(this.config)
        ) {
          this.rebuildRegistries();
        }
        this.emit({ type: 'service.health', payload: this.health() });
        // The same view `config.get` answers with: the caller replaces its copy with this, so a
        // save that dropped `hasKey` also dropped what the renderer judges readiness by.
        return this.configView();
      }

      case 'audit.list':
        return this.audit.recent(typeof args.limit === 'number' ? args.limit : 200);

      case 'audit.verify':
        return this.audit.verify();

      case 'agents.list':
        // Answered from the probe cache and never from a spawn: the renderer asks for this
        // in the same batch as session.list, and a synchronous PATH scan here used to stall
        // every other request in the service. The probe result arrives as `agents.changed`.
        return this.subagents.availableAgents();

      case 'subagent.list':
        return this.subagents.list();

      case 'subagent.cancel':
        return { cancelled: this.subagents.cancel(this.requireString(args, 'runId')) };

      case 'tools.list':
        return this.registry.info();

      /** The Memory section of the Skills & memory panel — read-only, metadata only. */
      case 'memory.list':
        return this.listMemory(args);

      /** The folder the notes live in, created on demand, so the renderer can open it. */
      case 'memory.reveal':
        return this.revealMemory(args);

      /** What this machine has of the external `cua-driver` (desktop/cuaRuntime.ts). */
      case 'desktop.cua':
        return this.cuaStatus();
      case 'desktop.cua.run': {
        const operation = this.requireString(args, 'operation') as CuaDriverOperation;
        if (!['install', 'update', 'reinstall', 'remove'].includes(operation)) {
          throw new Error(`desktop.cua.run: unknown operation "${operation}"`);
        }
        return this.cuaRun(operation, (line) =>
          this.emit({ type: 'desktop.cua.progress', payload: { operation, line } }),
        );
      }
      /** Keep a note a subagent staged: it becomes a real note, the proposal is dropped. */
      case 'memory.acceptProposal':
        return this.acceptMemoryProposal(args);

      /** Drop a note a subagent staged, without writing anything. */
      case 'memory.discardProposal':
        return this.discardMemoryProposal(args);

      /**
       * Voice mode (docs/voice-mode.md): the composer's microphone and speaker, on the same
       * two switches as the media tools, so the renderer is never offered a control the
       * service would refuse.
       */
      case 'media.voice':
        return this.mediaVoiceState();
      /**
       * The Voice Gallery (docs/voice-mode.md): every piper voice the app could install,
       * with what each costs and whether it is on disk. Empty — with a reason the panel
       * can show — when the feature is off, the preset is remote, or the engine carries
       * its voices in one pack instead of one file per voice.
       */
      case 'media.voiceGallery': {
        const client = this.mediaClient();
        // Deliberately not `client.enabled(...)`: the gallery exists to be browsed *before*
        // anything is downloaded, so the engine being runnable is not a precondition — the
        // switches being on is.
        const gallery = client?.gallery();
        if (gallery) return gallery;
        const pack = client?.voicePack();
        if (pack) {
          return {
            engine: '',
            voices: [],
            reason: `The ${pack.engine} pack carries its voices inside one file — pick one from the pack list.`,
          };
        }
        return {
          engine: '',
          voices: [],
          reason:
            this.mediaVoiceState().reason ??
            'A Voice Gallery comes from the local piper voices — this capability points at an endpoint.',
        };
      }

      /** One published sample, so a voice can be heard before its weights are fetched. */
      case 'media.voicePreview': {
        const voice = this.requireString(args, 'voice').trim();
        if (!voice) throw new Error('nothing to hear: voice is empty');
        const client = this.mediaClient();
        const sample = await client.preview(voice);
        return {
          audioBase64: Buffer.from(sample.data).toString('base64'),
          mime: sample.mime,
          voice: sample.voice,
          cached: sample.cached,
        };
      }

      case 'media.transcribe': {
        // Input first, gate second, exactly like media.speak: a bad request is a bad request
        // whether or not the feature is on, and it never costs a provider call.
        const dataBase64 = this.requireString(args, 'dataBase64');
        // Measured on the encoded string, before the decode: an unbounded clip must not be
        // buffered into memory just to be refused.
        if (dataBase64.length > VOICE_MAX_AUDIO_BASE64) {
          throw new Error(
            `the clip is too big to transcribe: keep it under ${VOICE_MAX_CLIP_SECONDS} seconds`,
          );
        }
        const audio = Buffer.from(dataBase64, 'base64');
        if (!audio.length) throw new Error('dataBase64 holds no audio');
        const client = this.voiceClient('asr');
        const result = await client.transcribe({
          data: new Uint8Array(audio),
          mime: this.requireString(args, 'mime'),
          filename: typeof args.filename === 'string' ? args.filename : `voice-${Date.now()}.webm`,
          language: typeof args.language === 'string' && args.language ? args.language : undefined,
        });
        // The language the decoder used, and whether this run paid for a detection pass over
        // the buffered audio. A detection is cached per user so the next clip does not have to
        // guess again (docs/asr-tiering.md) — the setting follows the language actually used.
        if (result.languageDetected && result.language) {
          await this.cacheDetectedLanguage(result.language);
        }
        return {
          text: result.text,
          model: result.model,
          ...(result.language ? { language: result.language } : {}),
          ...(result.languageDetected ? { languageDetected: true } : {}),
        };
      }

      case 'media.speak': {
        // Input first, gate second: "nothing to say" is a bad request whether or not the
        // feature is on, and it never costs a provider call either way.
        const text = this.requireString(args, 'text').trim();
        if (!text) throw new Error('nothing to say: text is empty');
        if (text.length > VOICE_MAX_SPEAK_CHARS) {
          throw new Error(
            `the text is too long to speak: ${text.length} characters, limit ${VOICE_MAX_SPEAK_CHARS}`,
          );
        }
        const voice = this.voiceName(args);
        const client = this.voiceClient('tts');
        const result = await client.speak({
          text,
          format: typeof args.format === 'string' ? args.format : undefined,
          voice,
        });
        return {
          audioBase64: Buffer.from(result.data).toString('base64'),
          mime: result.mime,
          voice: result.voice,
          model: result.model,
        };
      }

      /**
       * Media playback (docs/media-playback.md). The library lists what the app produced —
       * its own `media/` folder, the configured output folder and media the open workspace
       * carries — and the renderer plays an entry through the ordinary file route, so no
       * bytes travel over this channel.
       */
      case 'media.library':
        return listLibrary({ outputDir: this.config.media.outputDir, roots: this.workspaceRoots() });

      case 'media.remove': {
        const target = this.requireString(args, 'path');
        return removeFromLibrary(
          { outputDir: this.config.media.outputDir, roots: this.workspaceRoots() },
          target,
        );
      }

      /**
       * The local media toolchain (docs/media-playback.md): what this machine already has,
       * and — for the components whose licence keeps them out of the installer — the
       * first-run install that fetches them on the user's behalf.
       */
      case 'media.toolchain':
        return { components: toolchainStates() };

      /**
       * The ASR capability probe (docs/asr-tiering.md): what this machine is, which whisper
       * model the tier table picks from it, and what the plan will really load after the
       * slow-machine ceiling, the user override and the load gate.
       */
      case 'media.asr':
        return asrCapabilityReport(this.config.media.asr);

      case 'media.toolchain.install': {
        const id = this.requireString(args, 'id');
        // A voice from the Voice Gallery installs on its own: its weight file and the
        // config beside it, not the rest of the catalogue (docs/voice-mode.md).
        const voice = typeof args.voice === 'string' ? args.voice.trim() : '';
        let files: string[] | undefined;
        if (voice) {
          const entry = findPiperVoice(voice);
          if (!entry) throw new Error(`"${voice}" is not a voice the gallery offers`);
          files = [`${entry.voice}.onnx`, `${entry.voice}.onnx.json`];
        }
        const outcome = await installComponent(
          id,
          (progress) => this.emit({ type: 'media.toolchain.progress', payload: progress }),
          files,
        );
        return outcome;
      }

      case 'media.toolchain.remove': {
        const id = this.requireString(args, 'id');
        return { removed: await removeComponent(id) };
      }

      default:
        throw new Error(`unknown method "${method}"`);
    }
  }

  /** Delegation entry point for the HTTP/stdio surface (used by tests and the CLI). */
  async delegate(params: { parentSessionId: string; agent: string; task: string; cwd?: string }) {
    return this.subagents.delegate({
      parentSessionId: params.parentSessionId,
      agent: params.agent,
      task: params.task,
      cwd: params.cwd ?? this.config.agent.workingDir,
      depth: 0,
    });
  }

  latestAudit(): Promise<AuditEntry[]> {
    return this.audit.recent(50);
  }

  /* ------------------------------------------------------------- housekeeping */

  /**
   * The telemetry one housekeeping pass reads. All of it is what the service already
   * writes — the audit trail, the session index, the log — so a pass costs nothing until
   * it is due, and no transcript is parsed into memory.
   */
  private async housekeepingFeed(): Promise<HousekeepingFeed> {
    const p = paths();
    const sizes: Record<string, number> = {};
    for (const name of await readdir(p.sessions).catch(() => [] as string[])) {
      if (!name.endsWith('.json')) continue;
      const info = await stat(join(p.sessions, name)).catch(() => undefined);
      if (info) sizes[name.slice(0, -'.json'.length)] = info.size;
    }
    return {
      audit: await this.audit.recent(2000),
      sessions: await this.sessionStore.summaries(),
      sizes,
      logText: await readFile(join(p.logs, 'service.log'), 'utf8').catch(() => ''),
      policy: this.policy.get(),
    };
  }

  /** Sessions the archive must leave alone: live ones, and ones still owing the user a step. */
  private housekeepingProtect(): string[] {
    const ids = new Set<string>();
    for (const session of this.sessions?.list() ?? []) {
      if (
        session.status === 'thinking' ||
        session.status === 'running-tool' ||
        session.status === 'awaiting-approval'
      ) {
        ids.add(session.id);
      }
      if (this.todos.read(session.id).some((item) => item.status !== 'completed')) ids.add(session.id);
    }
    return [...ids];
  }

  /** True while a turn is in flight: housekeeping never competes with the user's chat. */
  private housekeepingBusy(): boolean {
    return (this.sessions?.list() ?? []).some(
      (session) =>
        session.status === 'thinking' ||
        session.status === 'running-tool' ||
        session.status === 'awaiting-approval',
    );
  }

  /** The one model call a pass makes. Without a configured model the pass stays local. */
  private async housekeepingComplete(system: string, user: string): Promise<string | undefined> {
    const preset =
      this.config.models.find((m) => m.id === this.config.defaultModelId) ?? this.config.models[0];
    if (!preset) return undefined;
    let text = '';
    let reasoning = 0;
    let finish = '';
    for await (const chunk of streamChat({
      preset,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      tools: [],
      temperature: 0,
      // A thinking model spends the budget on reasoning before it writes a word: at 1200 the
      // reply was cut off with finish=length and no text at all (measured: 4244 chars of
      // reasoning, textLen 0). 4000 lets the same prompt finish and emit its JSON.
      maxTokens: 4000,
    })) {
      if (chunk.type === 'text') text += chunk.text;
      else if (chunk.type === 'reasoning') reasoning += chunk.text.length;
      else if (chunk.type === 'finish') finish = chunk.reason;
    }
    if (!text.trim()) {
      throw new Error(
        `the model wrote no text (finish=${finish || 'unknown'}, reasoning ${reasoning} chars)`,
      );
    }
    return text.trim();
  }

  /**
   * The session a pass is recorded under. It groups under "Background" in the rail, so the
   * user can open it and read — or argue with — what the housekeeper concluded, without a
   * background run ever touching a chat that is already open.
   */
  private startHousekeepingSession(pass: { suggestions: { title: string }[] }): Promise<string | undefined> {
    try {
      const session = this.sessions.create({
        title: `Housekeeping — ${pass.suggestions.length} recommendation(s)`,
        cwd: this.config.agent.workingDir,
        origin: 'housekeeping',
      });
      return Promise.resolve(session.id);
    } catch (error) {
      this.log.warn(`housekeeping: no session for this pass: ${(error as Error).message}`);
      return Promise.resolve(undefined);
    }
  }

  /** Write the conclusion into the session the pass ran in — once per report. */
  private annotateHousekeepingSession(state: HousekeepingState): void {
    const report = state.report;
    const id = report?.sessionId;
    if (!report || !id || !this.sessions?.has(id)) return;
    if (this.housekeepingAnnotated === report.ranAt) return;
    this.housekeepingAnnotated = report.ranAt;
    const text = [
      `Housekeeping pass — ${report.signals.length} signal(s) over ${report.auditEntries} audit line(s).`,
      ...report.suggestions.map((row, index) => `${index + 1}. ${row.title} — ${row.rationale}`),
      report.archiveCandidates.length
        ? `${report.archiveCandidates.length} session(s) nobody opened in a while are proposed for archive (${Math.round(report.archiveBytes / 1024)} kB).`
        : '',
    ]
      .filter(Boolean)
      .join('\n');
    const session = this.sessions.get(id);
    const at = new Date().toISOString();
    const entry: TranscriptEntry = { id: `hk-${Date.now().toString(36)}`, role: 'assistant', text, at };
    session.entries.push(entry);
    session.messages.push({ role: 'assistant', content: text });
    session.updatedAt = at;
    this.emit({ type: 'session.entry', payload: { sessionId: id, entry } });
    this.sessions.persistNow(id);
  }

  /**
   * Move transcripts nobody opens into the month zip. The archive keeps a copy under
   * `<home>/sessions/archive` and the session index is told the file is gone, so the rail
   * stops listing it until the user restores it.
   */
  /**
   * What the month-zips hold right now. Read on demand — the Housekeeping panel and the rail's
   * session search both ask — because the zips are the only record and an index could drift.
   */
  private async housekeepingArchived(): Promise<ArchivedSession[]> {
    return listArchived({ sessionsDir: paths().sessions, log: this.log });
  }

  private async housekeepingArchive(ids: string[]): Promise<HousekeepingArchiveResult> {
    const p = paths();
    const result = await archiveSessions({
      sessionsDir: p.sessions,
      home: p.home,
      ids,
      protect: this.housekeepingProtect(),
      deleteAfterDays: this.config.housekeeping.deleteAfterDays,
      log: this.log,
    });
    // Only the files that really left the folder are dropped from the index: a session the
    // archive kept back (something still points at it) stays exactly where it was.
    const gone = new Set<string>();
    for (const id of ids) {
      const still = await stat(join(p.sessions, `${id}.json`)).catch(() => undefined);
      if (still) continue;
      gone.add(id);
      await this.sessionStore.delete(id);
    }
    const state = await this.housekeepingStore.read();
    const report = state.report;
    if (report && gone.size) {
      const candidates = report.archiveCandidates.filter((row) => !gone.has(row.id));
      await this.housekeepingStore.write({
        ...state,
        report: {
          ...report,
          archiveCandidates: candidates,
          archiveBytes: candidates.reduce((total, row) => total + (row.bytes ?? 0), 0),
        },
      });
    }
    if (result.archived > 0) {
      this.audit.record({
        action: 'housekeeping',
        outcome: 'allowed',
        target: `archive ${result.archived} session(s)`,
        detail: result.location,
      });
      this.log.info(`housekeeping: archived ${result.archived} session(s) into ${result.location}`);
    }
    return result;
  }

  /**
   * A due schedule gets its own session: the user's chat is never touched, and the
   * transcript of the background run stays in the rail afterwards, named after the
   * schedule so it is obvious where it came from.
   */
  private startScheduledSession(schedule: Schedule): Promise<string> {
    const session = this.sessions.create({
      title: schedule.name,
      cwd: schedule.cwd ?? this.config.agent.workingDir,
      mode: schedule.mode,
      // Hand-written into scheduler.json by the user: the only way an unattended job may run a
      // command the policy otherwise puts behind an approval card.
      shellGrants: schedule.grants,
    });
    this.sessions.prompt(session.id, `${schedule.prompt}\n\n${SIGN_IN_INSTRUCTION}`);
    return Promise.resolve(session.id);
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    for (const session of this.sessions.list()) {
      this.sessions.abort(session.id);
    }
    this.scheduleRunner?.stop();
    // A housekeeping pass writes into the app home. Stop it and wait BEFORE the flush, so its
    // last write belongs to this shutdown instead of racing whoever removes the home next.
    await this.housekeeping?.stop();
    // Flush the debounced transcript writes: a closed window must not lose the last turn.
    await this.sessions.flush();
    this.workspaceWatch?.dispose();
    this.workspaceWatch = undefined;
    this.configWatch?.();
    this.configWatch = undefined;
    await this.desktop.driver.dispose?.();
    await this.mcp.stop();
    await this.audit.flush();
    this.log.info('service stopping');
  }

  /** The local speech provider: whisper and piper on this machine, behind the `local` preset. */
  private readonly localMedia = new LocalMedia();

  private mediaClient(): MediaClient {
    const deps = this.mediaToolDeps();
    return new MediaClient({ config: deps.config, presets: deps.presets, local: this.localMedia });
  }

  /**
   * The voice the composer's picker holds, or nothing for "whatever Settings says". Refused
   * here with the other bad requests, before the gate: a voice name is a word, and a value
   * that is not one never reaches a paid endpoint.
   */
  private voiceName(args: Record<string, unknown>): string | undefined {
    const raw = args.voice;
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (typeof raw !== 'string') throw new Error('the voice name must be a string, e.g. "nova"');
    const voice = raw.trim();
    if (!voice) return undefined;
    if (voice.length > VOICE_MAX_NAME_CHARS || !/^[A-Za-z0-9._-]+$/.test(voice)) {
      throw new Error(
        `the voice name "${voice.slice(0, 60)}" is not usable: up to ${VOICE_MAX_NAME_CHARS}` +
          ' letters, digits, dot, dash or underscore',
      );
    }
    return voice;
  }

  /**
   * One half of the voice mode. A closed gate is a MediaError like any provider failure, so
   * the renderer shows the same hint either way.
   */
  private voiceClient(capability: 'asr' | 'tts'): MediaClient {
    const client = this.mediaClient();
    if (!client.enabled(capability)) {
      const label = capability === 'asr' ? 'speech to text' : 'text to speech';
      // The switch is on and the preset is the local one, so "pick a preset" would send the
      // user to the wrong page: what is missing is the toolchain.
      const local = this.config.media[capability].enabled ? this.localSpeechHint(capability) : undefined;
      throw new MediaError(local ?? `${label} is off or has no preset (Settings -> Media)`);
    }
    return client;
  }

  /**
   * What the voice mode may do right now. Both halves answer to the same switches as the
   * media tools, so the composer hides a control the service would only refuse.
   */
  private mediaVoiceState(): MediaVoiceState {
    const client = this.mediaClient();
    const asr = client.enabled('asr');
    const tts = client.enabled('tts');
    // The pack's voices travel with the state: the picker cannot offer a name it was never
    // told about, and a name it guesses falls back to the default without saying so.
    const pack = client.voicePack();
    if (asr && tts) return { asr, tts, voice: this.config.media.tts.voice, pack };
    // A local capability that is still missing its toolchain has nothing to pick — say so
    // instead of pointing at a preset page that already shows it is set to Local.
    const silent = this.config.media.tts.enabled ? this.localSpeechHint('tts') : undefined;
    const deaf = this.config.media.asr.enabled ? this.localSpeechHint('asr') : undefined;
    return {
      asr,
      tts,
      voice: tts ? this.config.media.tts.voice : undefined,
      pack,
      reason: asr
        ? silent ?? 'Pick a text-to-speech preset in Settings -> Media to hear replies.'
        : deaf ?? 'Pick a speech-to-text preset in Settings -> Media to talk to the agent.',
    };
  }

  /**
   * Said when a speech capability names `local` but the toolchain is not on disk yet.
   * Undefined when the capability uses an endpoint preset — then "pick a preset" is right.
   */
  private localSpeechHint(capability: 'asr' | 'tts'): string | undefined {
    if (!isLocalMediaPreset(this.config.media[capability].presetId)) return undefined;
    const half = capability === 'asr' ? 'whisper.cpp' : 'piper';
    const preset = capability === 'asr' ? 'speech-to-text' : 'text-to-speech';
    return (
      `${half} is not installed yet — Settings -> Media -> Media toolchain -> Install runs ` +
      `it on this machine, or pick a ${preset} preset in Settings -> Media.`
    );
  }

  /** Modalities per `presetId + model`, filled by `modelCatalog` from each endpoint's `models.list`. */
  private readonly modalityCache = new Map<string, ModelModalities>();

  /** Modalities of the model a media capability uses, or undefined while it is not known. */
  private referenceModalities(kind: 'image' | 'video'): ModelModalities | undefined {
    const capability = this.config.media?.[kind];
    const preset = (this.config.models ?? []).find((p) => p.id === capability?.presetId);
    if (!capability || !preset) return undefined;
    return this.modalityCache.get(modalityKey(preset.id, capability.model ?? preset.model));
  }

  /**
   * What the media tools need. Read from the live config on every rebuild, so turning a
   * capability on takes effect without a restart; which of them exist is the client's call.
   */
  private mediaToolDeps(): MediaToolDeps {
    return {
      config: this.config.media,
      presets: this.config.models,
      policy: this.policy,
      local: this.localMedia,
      // Modalities come from the cache `modelCatalog` fills when Settings lists models. Until a
      // model has been listed, its modalities are unknown and the reference passes through unchanged.
      referenceModalities: (kind) => this.referenceModalities(kind),
    };
  }

  /**
   * Rebuilds the main and subagent catalogues (needed after an MCP or plugin reload).
   * The config-driven switches are re-read here: every config write ends in a rebuild,
   * so this is the one place that has to keep the deps in step with `config`.
   */
  private rebuildRegistries(): void {
    this.deps.goalTodoEnabled = this.config.features.goalTodo;
    // Each media tool is registered only while its capability is on, so a rebuild is how
    // a capability switch or a new preset takes effect mid-session.
    this.deps.media = this.mediaToolDeps();
    this.deps.disabledTools = this.config.tools.disabled;
    this.registry = buildToolRegistry(this.deps, { allowDelegation: true });
    this.subagentRegistry = buildToolRegistry(this.deps, { allowDelegation: false, readOnly: true });
    // Every capability-scoped child catalogue is cut from this one, so a rebuild (MCP or
    // plugin reload, a tool switch) has to throw the per-capability copies away.
    this.nestedRegistries.clear();
  }

  /**
   * The catalogue a nested session runs with. The parent decides what the child may do: no
   * capability is the plain read-only child, `browser` adds the internal browser's tools.
   * Cached per capability set, since a rebuild swaps the whole catalogue underneath.
   */
  private nestedRegistry(capabilities: readonly SubagentCapability[]): ToolRegistry {
    const wanted = normalizeSubagentCapabilities(capabilities).capabilities;
    if (!wanted.length) return this.subagentRegistry;
    const key = wanted.join(',');
    const cached = this.nestedRegistries.get(key);
    if (cached) return cached;
    const registry = buildToolRegistry(this.deps, {
      allowDelegation: false,
      readOnly: true,
      capabilities: wanted,
    });
    this.nestedRegistries.set(key, registry);
    return registry;
  }

  /* -------------------------------------------------------------- explorer */

  /**
   * Every folder the renderer may browse, read or reveal: the configured workspace, the
   * knowledge folders, and the folder each session was created in. The Files tab follows the
   * session, and a session's folder is only the app workspace by coincidence — its working
   * directory can be any folder the user picked — so the host cannot derive them itself.
   */
  private browseRoots(): string[] {
    const sessions = this.sessions
      .list()
      .map((session) => (session.workspace || session.cwd || '').trim());
    const roots = [...this.workspaceRoots(), ...this.knowledgeRoots(), ...sessions]
      .map((root) => root.trim())
      .filter((root) => root.length > 0)
      .map((root) => resolve(root));
    return [...new Set(roots)];
  }

  /**
   * Policy roots for a slate RPC: the workspace roots plus the session's own folder. A
   * session may be moved into a folder of its own (session.setCwd), and the tool path
   * already trusts that folder as a root — the RPC path has to agree, or a slate its own
   * session writes fine through tools could not be promoted or packaged.
   */
  private slateRoots(location: SlateLocation): string[] {
    return [location.cwd, ...this.workspaceRoots()];
  }

  /** True when `target` is one of the configured roots or lives below one of them. */
  private isInsideRoots(target: string, sessionRoot?: string): boolean {
    return [
      ...this.workspaceRoots(),
      ...this.knowledgeRoots(),
      ...(sessionRoot ? [sessionRoot] : []),
    ]
      .map((root) => resolve(root))
      .some((root) => target === root || target.startsWith(`${root}${sep}`) || target.startsWith(`${root}/`));
  }

  /**
   * Resolve a renderer-supplied path. The explorer is a read-only view of the workspace,
   * so it may walk the workspace root and the agent's working directory and nothing else.
   */
  private resolveExplorerPath(input?: string, sessionRoot?: string): string {
    const base = sessionRoot || this.config.workspace.root || this.config.agent.workingDir;
    if (!base) throw new Error('no workspace is configured');
    const target = input?.trim() ? resolve(base, input) : resolve(base);
    if (!this.isInsideRoots(target, sessionRoot)) {
      throw new Error(`path is outside the workspace: ${target}`);
    }
    return target;
  }

  /**
   * The workspace a session belongs to, so the Files tab can list it: the folder the session
   * was created in, which stays put when its working directory moves inside it.
   */
  private sessionWorkspace(sessionId?: string): string | undefined {
    if (!sessionId || !this.sessions.has(sessionId)) return undefined;
    const session = this.sessions.get(sessionId);
    const root = (session.workspace || session.cwd || '').trim();
    return root ? resolve(root) : undefined;
  }

  private async listDirectory(input?: string, sessionRoot?: string): Promise<FsListing> {
    const dir = this.resolveExplorerPath(input, sessionRoot);
    const dirents = await readdir(dir, { withFileTypes: true });
    const entries: FsEntry[] = [];
    for (const dirent of dirents.slice(0, FS_LIST_LIMIT)) {
      const path = join(dir, dirent.name);
      const isDir = dirent.isDirectory();
      let size: number | undefined;
      if (!isDir) size = (await stat(path).catch(() => undefined))?.size;
      entries.push({ name: dirent.name, path, dir: isDir, size, link: dirent.isSymbolicLink() });
    }
    entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    const up = dirname(dir);
    return {
      path: dir,
      // The folder a session browses need not be the app workspace, so the walk up stops at
      // the session's own root — which isInsideRoots only sees when it is told about it.
      parent: up !== dir && this.isInsideRoots(up, sessionRoot) ? up : undefined,
      entries,
      truncated: dirents.length > FS_LIST_LIMIT,
    };
  }

  /**
   * Convert one Word/Excel/PowerPoint file to preview markup.
   *
   * The file is a ZIP of XML parts, so the conversion happens here in the service, where
   * a real inflate exists, and the renderer receives markup instead of a "binary file"
   * placeholder. A conversion failure is reported as a note rather than an error: the file
   * stays openable and the reason is visible.
   */
  private async readOfficePreview(
    path: string,
    name: string,
    size: number,
    format: OfficeFormat,
  ): Promise<FsFile> {
    const base: FsFile = { path, name, size, truncated: false, binary: true, text: '' };
    try {
      const document = convertOffice(readZip(await readFile(path)), format);
      return { ...base, render: { kind: 'html', html: document.html, note: document.note } };
    } catch (error) {
      const reason = (error as Error).message;
      return { ...base, render: { kind: 'html', html: '', note: `Could not read the document: ${reason}` } };
    }
  }

  private async readPreview(input: string, sessionRoot?: string): Promise<FsFile> {
    const path = this.resolveExplorerPath(input, sessionRoot);
    const info = await stat(path);
    if (!info.isFile()) throw new Error(`not a file: ${path}`);
    const office = officeFormat(basename(path));
    if (office) return this.readOfficePreview(path, basename(path), info.size, office);
    const length = Math.min(info.size, FS_PREVIEW_BYTES);
    const buffer = Buffer.alloc(length);
    const handle = await open(path, 'r');
    try {
      if (length) await handle.read(buffer, 0, length, 0);
    } finally {
      await handle.close();
    }
    // A NUL byte in the first block is the cheap, reliable "this is not text" signal.
    const binary = buffer.includes(0);
    return {
      path,
      name: basename(path),
      size: info.size,
      // A binary file is shown by its own viewer, not as text, so nothing is clipped from it.
      truncated: !binary && info.size > FS_PREVIEW_BYTES,
      binary,
      text: binary ? '' : buffer.toString('utf8'),
    };
  }

  /* ------------------------------------------------------------- workspace */

  /**
   * Every model this install can reach, grouped by configured provider.
   *
   * Never throws: a provider that times out or has no key contributes its configured model
   * plus the reason, which is what the picker shows in place of a list.
   */
  private async modelCatalog(): Promise<ModelCatalog> {
    const presets = this.config.models ?? [];
    const providers: ModelCatalogProvider[] = await Promise.all(
      presets.map(async (preset) => {
        const listed = await listModels({
          presetId: preset.id,
          provider: preset.provider,
          baseUrl: preset.baseUrl,
          apiKeyEnv: preset.apiKeyEnv,
          // A signed-in preset lists its models with the subscription token, not a key.
          login: preset.login,
        });
        const models = [...new Set(listed.models.map((model) => model.trim()).filter(Boolean))];
        for (const [model, modalities] of Object.entries(listed.modalities ?? {})) {
          this.modalityCache.set(modalityKey(preset.id, model), modalities);
        }
        return {
          presetId: preset.id,
          label: preset.label || preset.id,
          provider: preset.provider,
          configured: preset.model,
          models,
          ...(listed.warning ? { warning: listed.warning } : {}),
        };
      }),
    );
    return { providers, defaultModelId: this.config.defaultModelId };
  }

  /**
   * Point the workspace watch at the current roots. Cheap enough to redo on every workspace
   * switch or config write, which is the only way a moved root stops being watched.
   */
  private syncWorkspaceWatch(): void {
    this.workspaceWatch?.dispose();
    this.workspaceWatch = undefined;
    if (this.stopping) return;
    const roots = this.workspaceRoots();
    if (!roots.length) return;
    this.workspaceWatch = watchWorkspace({
      roots,
      log: this.log,
      onChange: (change) => {
        if (!this.stopping) this.emit({ type: 'fs.changed', payload: change });
      },
    });
  }

  /** Policy roots: the session working directory and the chosen workspace, deduped. */
  private workspaceRoots(): string[] {
    const roots = [this.config.agent.workingDir, this.config.workspace.root]
      .map((dir) => dir.trim())
      .filter(Boolean);
    return [...new Set(roots)];
  }

  /**
   * The workspace as the renderer sees it. `configured` is false until a folder exists on
   * disk, which is what shows the setup step — the app never assumes the install directory.
   */
  private async workspaceState(): Promise<WorkspaceState> {
    const { root, recent } = this.config.workspace;
    let configured = false;
    if (root) {
      const info = await stat(root).catch(() => undefined);
      configured = Boolean(info?.isDirectory());
    }
    return { root, recent: [...recent], knowledge: [...(this.config.workspace.knowledge ?? [])], configured };
  }

  private async setWorkspace(dir: string): Promise<WorkspaceState> {
    const previous = this.config.workspace;
    const recent = [previous.root, ...previous.recent]
      .filter((candidate): candidate is string => Boolean(candidate) && candidate !== dir)
      .filter((candidate, index, all) => all.indexOf(candidate) === index)
      .slice(0, 8);
    this.config.workspace = { ...previous, root: dir, recent };
    // An explicit agent.workingDir is the user's choice and stays; an empty one (or one
    // that was following the previous root) moves with the workspace.
    if (!this.config.agent.workingDir || this.config.agent.workingDir === previous.root) {
      this.config.agent.workingDir = dir;
    }
    await this.persistConfig();
    this.syncPolicyRoots();
    // Scan the folder the agent works in, not the root it just moved to: an explicit
    // agent.workingDir survives the switch above, and startup scans that same folder.
    await this.scanSkills(this.config.agent.workingDir);
    this.emit({ type: 'service.health', payload: this.health() });
    this.log.info('workspace set', { root: dir });
    return this.workspaceState();
  }

  private async forgetWorkspace(dir: string): Promise<WorkspaceState> {
    const previous = this.config.workspace;
    const active = previous.root === dir;
    this.config.workspace = {
      ...previous,
      root: active ? '' : previous.root,
      recent: previous.recent.filter((candidate) => candidate !== dir),
    };
    if (active) {
      // The tools lose their root with it. An explicit working directory stays, but it is
      // never replaced by the installation directory: the renderer shows the setup step.
      if (this.config.agent.workingDir === dir) this.config.agent.workingDir = '';
      this.syncPolicyRoots();
    }
    await this.persistConfig();
    this.emit({ type: 'service.health', payload: this.health() });
    return this.workspaceState();
  }

  /**
   * Remember the language a detection run settled on, in the ASR capability settings. Only a
   * run the language rules allowed to happen (15 seconds of audio, or two low-confidence
   * transcripts in a row) gets here, so this never caches a coin flip.
   */
  private async cacheDetectedLanguage(language: string): Promise<void> {
    const asr = this.config.media?.asr;
    if (!asr || asr.detectedLanguage === language) return;
    asr.detectedLanguage = language;
    await this.persistConfig();
  }

  private async persistConfig(): Promise<void> {
    const p = paths();
    this.configSaves += 1;
    try {
      await mkdir(p.home, { recursive: true });
      await writeJsonFile(p.config, this.config);
    } finally {
      this.configSaves -= 1;
      // A hand edit that landed while this save ran was skipped by the watcher; the file now
      // holds what this service wrote, so reading it costs one no-op and cannot be stale.
      if (this.configSaves === 0) void this.adoptDesktopEdit().catch(() => undefined);
    }
  }

  /**
   * Auto-promote this message: the long fenced html / svg blocks become slates and the
   * display text loses them. The pipeline itself lives in `promoteFences`, which is pure
   * enough to test without a service.
   */
  private async promoteSlateFences(
    session: { id: string; cwd: string },
    text: string,
  ): Promise<{ refs: SlateRef[]; text: string }> {
    return promoteFences(this.slates, { cwd: session.cwd, sessionId: session.id }, text, (title, reason) =>
      this.log.info('slate auto-promote refused', { title, reason }),
    );
  }
  /** The part of a slate a transcript card and an event need. */
  private slateRefOf(meta: SlateMeta): SlateRef {
    return {
      id: meta.id,
      title: meta.title,
      kind: meta.kind,
      version: meta.current,
      versions: meta.versions.length,
    };
  }

  /**
   * The session rail marks a row whose session has a slate, so the list carries the count.
   *
   * One lookup per session and one per workspace for its apps, both directory counts, so a
   * rail of forty sessions stays a handful of readdirs rather than forty meta.json reads.
   */
  private async withSlateCounts(sessions: SessionSummary[]): Promise<SessionSummary[]> {
    return Promise.all(
      sessions.map(async (session) => ({
        ...session,
        slates: await this.slates.count({ cwd: session.cwd, sessionId: session.id }),
      })),
    );
  }

  /**
   * Where a slate RPC reads and writes: a slate always belongs to one session inside one
   * workspace folder, so a named session decides both halves of the location.
   */
  private slateLocation(args: Record<string, unknown>): SlateLocation {
    const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
    if (sessionId && this.sessions.has(sessionId)) {
      const session = this.sessions.get(sessionId);
      return { cwd: session.cwd, sessionId: session.id };
    }
    if (!sessionId) throw new Error('a slate belongs to a session — pass its sessionId');
    return { cwd: this.skillsCwd(args), sessionId };
  }

  /**
   * The wire shape: a store meta plus the absolute path of every version file. The scope
   * says whether the slate is still this session's draft or an app of the workspace, which
   * is what the gallery badges and what "promote" refuses to repeat.
   */
  private slateSummary(location: SlateLocation, meta: SlateMeta): SlateSummary {
    const dir = this.slates.slateDir({ ...location, id: meta.id });
    const scope = meta.scope ?? this.slates.scopeOf({ ...location, id: meta.id });
    return {
      ...meta,
      scope,
      appPath: scope === 'workspace' ? dir : undefined,
      versions: meta.versions.map((version) => ({ ...version, path: join(dir, version.file) })),
    };
  }

  /**
   * Saves one MCP server definition, brings the manager back up and rescans the tool registry.
   *
   * `mcp.add` and the agent's `mcp_add` tool both land here, so a server installed from the chat
   * and one installed from the gallery wizard are the same entry, written by the same code.
   */
  private async addMcpServer(name: string, server: McpServerConfig): Promise<McpAddResult> {
    const overwritten = Boolean(this.config.mcpServers?.[name]);
    this.config = {
      ...this.config,
      mcpServers: { ...(this.config.mcpServers ?? {}), [name]: server },
    };
    await writeJsonFile(paths().config, this.config);
    const servers = await this.mcp.reload();
    this.rebuildRegistries();
    this.log.info('mcp server added', { server: name, overwritten });
    return { name, overwritten, servers };
  }

  /**
   * Connect one server for real. This is what makes an install honest: a server that starts and
   * answers becomes usable, and one that dies comes back with its own stderr.
   */
  private async verifyMcpServer(name: string): Promise<McpVerifyResult> {
    const result = await this.mcp.verify(name);
    this.rebuildRegistries();
    this.log.info('mcp server verified', {
      server: name,
      ok: result.ok,
      tools: result.tools.length,
      ...(result.error ? { error: result.error } : {}),
    });
    return result;
  }

  /**
   * Reads a pasted `{"mcpServers": {...}}` block into a definition plus the name it suggests.
   * `taken` is what makes that name unique — the chat path passes an empty list, because `mcp_add`
   * decides about a collision itself.
   */
  private mcpFromSnippet(
    text: string,
    wanted: string | undefined,
    taken: Iterable<string>,
  ): McpSnippetResult {
    const snippet = parseMcpSnippet(text);
    if (!snippet) {
      throw new Error(
        'no server definition found — paste the {"mcpServers": {...}} block from the page',
      );
    }
    const guess =
      snippet.transport === 'http'
        ? (snippet.url ?? '').replace(/^[a-z]+:\/\//i, '').split(/[/:?#]/)[0]
        : serverNameFromCommand(snippet.command, snippet.args);
    const name = uniqueServerName(serverNameFrom(wanted ?? guess), taken);
    const server: McpServerConfig = { enabled: true, timeoutMs: 30_000, ...snippet };
    return { name, server, unresolvedEnv: unresolvedEnvKeys(server.env) };
  }

  private skillsCwd(args: Record<string, unknown>): string {
    const cwd = typeof args.cwd === 'string' ? args.cwd.trim() : '';
    return cwd || this.config.agent.workingDir;
  }

  private memoryOptions(): NoteOptions {
    const config = this.config.memory;
    return {
      inRepo: config?.inRepo ?? false,
      ...(config?.maxNotes ? { maxNotes: config.maxNotes } : {}),
      ...(config?.indexBudget ? { indexBudget: config.indexBudget } : {}),
      autoAttach: config?.autoAttach !== false,
      writeIndexFile: config?.writeIndexFile === true,
      commit: config?.commit === true,
    };
  }

  /**
   * Migrate the legacy map once per working directory per session. `describe()` runs on
   * every turn, so re-statting the old JSON each time would be a file read per turn for a
   * migration that is a no-op after the first.
   */
  private async migrateMemoryOnce(cwd: string, options: NoteOptions): Promise<void> {
    const memo = `${options.inRepo ? 'repo' : 'home'}:${cwd.toLowerCase()}`;
    if (this.migratedMemory.has(memo)) return;
    this.migratedMemory.add(memo);
    await this.notes.migrateLegacy(cwd, options).catch(() => ({ migrated: 0 }));
  }

  /**
   * The memory block of the system prompt. Notes are the substrate; the legacy JSON map is
   * still readable behind `memory.legacy` and is migrated (never truncated) on first use.
   */
  private async describeMemory(cwd: string, active: string[] = []): Promise<string> {
    const config = this.config.memory;
    if (config && config.enabled === false) return '';
    if (config?.legacy) return this.memory.describe(cwd);
    const options = this.memoryOptions();
    await this.migrateMemoryOnce(cwd, options);
    // §4.4: Block C attaches notes whose refs match a file this turn already touched.
    return this.notes.describe(cwd, { ...options, active }).catch(() => '');
  }

  /** What the Memory panel shows: notes when enabled, else the legacy JSON map. */
  private async listMemory(args: Record<string, unknown>): Promise<MemoryListing> {
    const cwd = this.skillsCwd(args);
    const options = this.memoryOptions();
    if (this.config.memory?.legacy) {
      const folder = join(paths().home, 'memory');
      const map = await this.memory.read(cwd);
      return {
        store: 'legacy',
        folder,
        notes: Object.entries(map).map(([key, value]) => ({
          key,
          category: 'context' as const,
          scope: 'workspace' as const,
          trust: 'agent' as const,
          title: key,
          summary: value.replace(/\s+/g, ' ').trim().slice(0, 80),
          // The legacy map carries no timestamp: the panel shows "—" rather than a lie.
          updated: '',
          tags: [],
          refs: [],
          path: basename(folder),
        })),
        skipped: [],
        dangling: [],
        shadowed: [],
        proposals: [],
      };
    }
    await this.migrateMemoryOnce(cwd, options);
    const listing = await this.notes.list(cwd, options);
    return {
      store: 'notes',
      folder: await this.notes.folder(cwd, options),
      notes: listing.notes,
      skipped: listing.skipped,
      dangling: listing.dangling,
      shadowed: listing.shadowed,
      proposals: await listProposals(this.notes, cwd, options),
    };
  }

  /**
   * Keep what a subagent proposed. Nothing an agent staged is remembered until a person
   * clicks here: the note is written through the same path a user note takes, and the
   * proposal file is removed only after that write succeeded.
   */
  private async acceptMemoryProposal(
    args: Record<string, unknown>,
  ): Promise<{ key: string; scope: string; path: string }> {
    const cwd = this.skillsCwd(args);
    return acceptProposal(this.notes, cwd, this.requireString(args, 'id'), this.memoryOptions());
  }

  /** Drop a proposed note without writing anything. */
  private async discardMemoryProposal(args: Record<string, unknown>): Promise<{ removed: boolean }> {
    const cwd = this.skillsCwd(args);
    const removed = await discardProposal(
      this.notes,
      cwd,
      this.requireString(args, 'id'),
      this.memoryOptions(),
    );
    return { removed };
  }

  /** The folder the notes live in, created on demand, for the renderer to open. */
  private async revealMemory(args: Record<string, unknown>): Promise<{ folder: string }> {
    const cwd = this.skillsCwd(args);
    if (this.config.memory?.legacy) {
      const folder = join(paths().home, 'memory');
      await mkdir(folder, { recursive: true });
      return { folder };
    }
    return { folder: await this.notes.folder(cwd, this.memoryOptions()) };
  }

  private skillScanOptions(cwd: string) {
    return {
      cwd,
      extraDirs: this.config.skills?.dirs,
      maxBytes: this.config.skills?.maxBytes,
    };
  }

  private async scanSkills(cwd: string): Promise<SkillInfo[]> {
    if (this.config.skills?.enabled === false) return [];
    return this.skills.ensure(this.skillScanOptions(cwd));
  }

  /** The skills block of the system prompt ('' when skills are off or absent). */
  private async skillSection(cwd: string): Promise<string> {
    await this.scanSkills(cwd);
    return this.skills.describe();
  }

  /* ------------------------------------------------------------ knowledge */

  /** Configured knowledge roots, in display order. */
  private knowledgeRoots(): string[] {
    return (this.config.workspace.knowledge ?? []).map((entry) => entry.path);
  }

  /** True when `target` is a knowledge root or lives below one. */
  private isInsideKnowledge(target: string): boolean {
    const abs = resolve(target);
    return this.knowledgeRoots().some((root) => {
      const base = resolve(root);
      return abs === base || abs.startsWith(`${base}${sep}`) || abs.startsWith(`${base}/`);
    });
  }

  /** Re-point the policy overlay after any change to the roots the service knows about. */
  private syncPolicyRoots(): void {
    this.policy.setWorkspaceRoots(this.workspaceRoots());
    this.policy.setKnowledgeRoots(this.knowledgeRoots());
    // Policy and the file watch follow the same roots, so they are kept in one place.
    this.syncWorkspaceWatch();
  }

  /**
   * The read-only knowledge block of the system prompt ('' when none is attached): each
   * folder as before, plus what markdown it holds — scanned by the same scanner as the notes
   * and the skills (`notestore/scan.ts`), so the agent knows what there is to read instead
   * of guessing at a path. The scan is cached for `KNOWLEDGE_INDEX_TTL`: a knowledge folder
   * changes when the user syncs it, not on every step of a turn.
   */
  private async knowledgeSection(): Promise<string> {
    const folders = this.config.workspace.knowledge ?? [];
    if (folders.length === 0) return '';
    const lines: string[] = [];
    for (const folder of folders) {
      lines.push(`- ${folder.path} (${folder.label})${describeKnowledgeOrigin(folder)}`);
      const index = await this.knowledgeIndex(folder.path);
      if (!index) continue;
      for (const doc of index.docs.slice(0, KNOWLEDGE_TITLES_PER_FOLDER)) {
        lines.push(`  - ${doc.path} — ${doc.title}`);
      }
      const rest = index.total - Math.min(index.docs.length, KNOWLEDGE_TITLES_PER_FOLDER);
      if (rest > 0) lines.push(`  … ${rest} more — fs_list ${folder.path}`);
      if (index.skipped > 0) {
        lines.push(`  ! ${index.skipped} file(s) skipped — too large or unreadable to index`);
      }
    }
    return lines.join('\n');
  }

  /** The scanned index of one knowledge folder, cached; a missing folder scans as empty. */
  private async knowledgeIndex(root: string): Promise<KnowledgeIndex | undefined> {
    const hit = this.knowledgeCache.get(root);
    const now = Date.now();
    if (hit && now - hit.at < KNOWLEDGE_INDEX_TTL) return hit.index;
    try {
      const index = await indexKnowledge(root);
      this.knowledgeCache.set(root, { at: now, index });
      return index;
    } catch {
      return undefined;
    }
  }

  /** Persist a new knowledge list and keep policy, health and the UI in step. */
  private async commitKnowledge(next: KnowledgeFolder[], note: string): Promise<WorkspaceState> {
    this.config.workspace = { ...this.config.workspace, knowledge: next };
    await this.persistConfig();
    this.syncPolicyRoots();
    this.emit({ type: 'service.health', payload: this.health() });
    this.emit({ type: 'workspace.state', payload: await this.workspaceState() });
    this.log.info(note);
    return this.workspaceState();
  }

  /**
   * Credentials for a remote source: the Safe Wallet entry it names, resolved to the headers
   * (and Graph token) the mirror sends. No entry named means the source is anonymous or still
   * on the legacy user-name + password pair, and the mirror gets nothing extra.
   */
  private async remoteAuth(source: KnowledgeRemoteSource): Promise<MirrorAuth | undefined> {
    const id = source.auth?.trim();
    if (!id) {
      // A SharePoint mirror talks to Graph, which never accepts an anonymous request: say so
      // here, where the source kind is known, instead of failing inside the mirror.
      if (source.kind === 'sharepoint') {
        throw new Error(
          'a SharePoint library needs a Safe Wallet entry that produces a Microsoft Graph token — create one in Settings → MCP & skills → Safe Wallet (kind "SharePoint", mode "graph") and pick it for this source',
        );
      }
      return undefined;
    }
    const entry = this.wallet.get(id);
    if (!entry) throw new Error(`Safe Wallet entry "${id}" no longer exists`);
    const auth = await resolveRemoteAuth(entry, { wallet: this.wallet });
    // The mirror only speaks Graph, so a cookie session or a sharing link — both useful
    // elsewhere — is refused here with the entry, its mode and the way out.
    if (source.kind === 'sharepoint' && !auth.token && !auth.headers?.authorization) {
      const mode = (entry.settings?.mode || 'graph').trim();
      const how = entry.kind === 'sharepoint' ? `SharePoint, mode "${mode}"` : entry.kind;
      throw new Error(
        `Safe Wallet entry "${entry.label}" (${how}) does not produce a Microsoft Graph token — a SharePoint library needs an entry whose mode is "graph"`,
      );
    }
    // The label lets a git mirror name the entry in an "cannot authenticate" failure.
    return { ...auth, label: entry.label };
  }

  /**
   * `sharepoint.signInPoll`: one poll of a pending sign-in. A finished flow files its refresh
   * token in the Safe Wallet under a `sharepoint` entry in `graph` mode — the shape the mirror
   * already knows — so the user never meets a mode, a scope or an app registration.
   */
  private async pollSharePointSignIn(flowId: string): Promise<SharePointSignInPoll> {
    const result = await this.microsoftSignIn.poll(flowId);
    if (result.status !== 'done') return result;
    // The signed-in account becomes the byline of every document beeCode generates.
    if (result.account) rememberSignedInAccount(result.account);
    const entry = this.wallet.save({
      label: 'Microsoft 365',
      kind: 'sharepoint',
      settings: {
        mode: 'graph',
        tenantId: result.tenantId,
        clientId: result.clientId,
        scope: result.scope,
      },
      secrets: { token: result.token, refreshToken: result.refreshToken },
    });
    this.log.info('microsoft 365 sign-in stored in the safe wallet', { entry: entry.id });
    return { status: 'done', id: entry.id, entries: this.wallet.list() };
  }

  /**
   * `wallet.test`: resolve the entry once and report what it produced, so the settings panel can
   * say whether the credentials work before a remote folder depends on them.
   */
  private async testWalletEntry(id: string): Promise<WalletTestResult> {
    const entry = this.wallet.get(id);
    if (!entry) throw new Error(`no Safe Wallet entry with id "${id}"`);
    try {
      const auth = await resolveRemoteAuth(entry, { wallet: this.wallet });
      const session = this.wallet.session(id);
      const expiresIn = session?.expiresAt
        ? Math.max(0, Math.round((Date.parse(session.expiresAt) - Date.now()) / 1000))
        : undefined;
      return { ok: true, detail: describeAuth(auth), expiresIn };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Where remote sources are mirrored: beeCode's own cache, never a user directory. */
  private knowledgeCacheRoot(): string {
    return join(paths().home, 'knowledge-cache');
  }

  /**
   * Attach a remote source: mirror it once, then keep the mirror as a normal knowledge folder.
   *
   * Mirroring happens before the entry is stored, so an unreachable server or a typo in a
   * clone URL fails the add instead of leaving a phantom source in the list.
   */
  private async addKnowledgeSource(input: {
    kind: string;
    url: string;
    label?: string;
    ref?: string;
    username?: string;
    password?: string;
    /** Safe Wallet entry holding the credentials; replaces `username`/`password`. */
    auth?: string;
  }): Promise<WorkspaceState> {
    if (input.kind !== 'url' && input.kind !== 'webdav' && input.kind !== 'git' && input.kind !== 'sharepoint') {
      throw new Error(`unsupported knowledge source kind: ${input.kind || '(missing)'}`);
    }
    const source: KnowledgeRemoteSource = { kind: input.kind, url: assertSourceUrl(input.kind, input.url) };
    const ref = input.ref?.trim();
    if (ref) source.ref = ref;
    const username = input.username?.trim();
    if (input.kind === 'webdav' && username) source.username = username;
    const walletId = input.auth?.trim();
    if (walletId) {
      if (!this.wallet.get(walletId)) throw new Error(`no Safe Wallet entry with id "${walletId}"`);
      source.auth = walletId;
    }

    const existing = this.config.workspace.knowledge ?? [];
    const dest = join(this.knowledgeCacheRoot(), mirrorCacheKey(source));
    if (existing.some((entry) => resolve(entry.path).toLowerCase() === dest.toLowerCase())) {
      throw new Error(`${source.url} is already attached as a knowledge source`);
    }
    if (existing.length >= MAX_KNOWLEDGE_FOLDERS) {
      throw new Error(`at most ${MAX_KNOWLEDGE_FOLDERS} knowledge folders can be attached`);
    }

    const auth = await this.remoteAuth(source);
    const outcome = await mirrorKnowledgeSource({ source, dest, password: input.password, auth });
    if (source.kind === 'webdav' && input.password && !this.knowledgeSecrets.set(dest, input.password)) {
      this.log.warn(`the webdav password for ${dest} was not stored: ${this.knowledgeSecrets.state().reason ?? 'unknown reason'}`);
    }
    const folder: KnowledgeFolder = {
      path: dest,
      label: (input.label ?? '').trim() || deriveSourceLabel(source),
      addedAt: new Date().toISOString(),
      source,
      syncedAt: new Date().toISOString(),
      fileCount: outcome.files,
    };
    this.log.info('knowledge source mirrored', { kind: source.kind, url: source.url, files: outcome.files });
    return this.commitKnowledge([...existing, folder], `knowledge ${source.kind} source added: ${source.url}`);
  }

  /**
   * Re-mirror one source, or every one when no path is given.
   *
   * A failed sync never throws: the reason is recorded on the entry and the previous snapshot
   * stays readable, which is the whole point of mirroring instead of reading live.
   */
  private async syncKnowledgeSources(path?: string): Promise<WorkspaceState> {
    const existing = this.config.workspace.knowledge ?? [];
    const targets = existing.filter(
      (entry) => entry.source && (!path || resolve(entry.path).toLowerCase() === path.toLowerCase()),
    );
    if (targets.length === 0) {
      if (path) throw new Error(`${path} is not a remote knowledge source`);
      return this.workspaceState();
    }
    const outcomes = new Map<string, { syncedAt?: string; syncError?: string; fileCount?: number }>();
    for (const entry of targets) {
      const source = entry.source as KnowledgeRemoteSource;
      try {
        const password = source.kind === 'webdav' ? this.knowledgeSecrets.get(entry.path) : undefined;
        const auth = await this.remoteAuth(source);
        const outcome = await mirrorKnowledgeSource({ source, dest: entry.path, password, auth });
        outcomes.set(entry.path, { syncedAt: new Date().toISOString(), fileCount: outcome.files });
        this.log.info('knowledge source synced', { url: source.url, files: outcome.files });
      } catch (error) {
        const message = (error as Error).message;
        outcomes.set(entry.path, { syncError: message });
        this.log.warn('knowledge source sync failed', { url: source.url, error: message });
      }
    }
    const next = existing.map((entry) => {
      const outcome = outcomes.get(entry.path);
      if (!outcome) return entry;
      const updated: KnowledgeFolder = { ...entry };
      if (outcome.syncError) {
        updated.syncError = outcome.syncError;
      } else {
        delete updated.syncError;
        updated.syncedAt = outcome.syncedAt ?? new Date().toISOString();
        updated.fileCount = outcome.fileCount ?? entry.fileCount;
      }
      return updated;
    });
    return this.commitKnowledge(next, path ? `knowledge source synced: ${path}` : 'knowledge sources synced');
  }

  /**
   * Refuse a write into a mirror.
   *
   * A mirrored folder is replaced wholesale on the next sync, so a subfolder or a copied file
   * created there would vanish without a trace. Local knowledge folders stay writable.
   */
  private assertWritableKnowledge(target: string): void {
    const abs = resolve(target).toLowerCase();
    const mirror = (this.config.workspace.knowledge ?? []).find((entry) => {
      if (!entry.source) return false;
      const root = resolve(entry.path).toLowerCase();
      return abs === root || abs.startsWith(root + sep);
    });
    if (mirror) {
      throw new Error(`${target} lives in the mirror of ${mirror.label} — it is replaced on the next sync`);
    }
  }

  private async addKnowledgeFolder(path: string, label?: string): Promise<WorkspaceState> {
    const info = await stat(path).catch(() => undefined);
    if (!info?.isDirectory()) throw new Error(`not an existing folder: ${path}`);
    const existing = this.config.workspace.knowledge ?? [];
    if (existing.some((entry) => resolve(entry.path).toLowerCase() === path.toLowerCase())) {
      return this.workspaceState();
    }
    if (existing.length >= MAX_KNOWLEDGE_FOLDERS) {
      throw new Error(`at most ${MAX_KNOWLEDGE_FOLDERS} knowledge folders can be attached`);
    }
    const folder: KnowledgeFolder = {
      path,
      label: (label ?? '').trim() || basename(path) || path,
      addedAt: new Date().toISOString(),
    };
    return this.commitKnowledge([...existing, folder], `knowledge folder added: ${path}`);
  }

  private async removeKnowledgeFolder(path: string): Promise<WorkspaceState> {
    const existing = this.config.workspace.knowledge ?? [];
    const removed = existing.filter((entry) => resolve(entry.path).toLowerCase() === path.toLowerCase());
    const kept = existing.filter((entry) => resolve(entry.path).toLowerCase() !== path.toLowerCase());
    // Detaching a local folder only stops beeCode from reading it: nothing on disk is touched.
    if (kept.length === existing.length) return this.workspaceState();
    // A mirror is beeCode's own copy under its own cache root, so it goes with the entry.
    const root = resolve(this.knowledgeCacheRoot()).toLowerCase() + sep;
    for (const entry of removed) {
      if (!entry.source) continue;
      if (!resolve(entry.path).toLowerCase().startsWith(root)) continue;
      await rm(entry.path, { recursive: true, force: true }).catch(() => undefined);
      this.knowledgeSecrets.set(entry.path, undefined);
    }
    return this.commitKnowledge(kept, `knowledge folder detached: ${path}`);
  }

  private async renameKnowledgeFolder(path: string, label: string): Promise<WorkspaceState> {
    if (!label) throw new Error('missing required parameter "label"');
    const existing = this.config.workspace.knowledge ?? [];
    const next = existing.map((entry) =>
      resolve(entry.path).toLowerCase() === path.toLowerCase() ? { ...entry, label } : entry,
    );
    return this.commitKnowledge(next, `knowledge folder renamed: ${path} -> ${label}`);
  }

  /**
   * Create a subfolder inside a knowledge folder.
   *
   * This is the only write a knowledge folder accepts and it is user-driven: the agent's
   * file tools go through the policy engine, which has no `knowledge.mkdir` path at all.
   */
  private async mkdirInKnowledge(path: string, name: string): Promise<{ path: string }> {
    if (!this.isInsideKnowledge(path)) throw new Error(`${path} is not inside a knowledge folder`);
    this.assertWritableKnowledge(path);
    if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) {
      throw new Error('a subfolder name must be a single path segment');
    }
    const target = join(resolve(path), name);
    await mkdir(target, { recursive: true });
    this.log.info('knowledge subfolder created', { path: target });
    return { path: target };
  }

  /**
   * Copy a workspace file or folder into a knowledge folder.
   *
   * The only way content enters a knowledge folder: `from` must live in the workspace (a
   * knowledge folder never copies into another one) and `to` must be inside a knowledge
   * folder. Missing destination folders are created, which is why a subfolder never has to
   * be made by hand first.
   */
  private async copyIntoKnowledge(
    from: string,
    to: string,
    overwrite: boolean,
  ): Promise<{ path: string }> {
    if (this.isInsideKnowledge(from)) throw new Error(`${from} is already inside a knowledge folder`);
    if (!this.isInsideRoots(from)) throw new Error(`${from} is not inside the workspace`);
    if (!this.isInsideKnowledge(to)) throw new Error(`${to} is not inside a knowledge folder`);
    this.assertWritableKnowledge(to);
    const source = await stat(from).catch(() => undefined);
    if (!source) throw new Error(`no such file or folder: ${from}`);
    const target = join(resolve(to), basename(from));
    if (!overwrite) {
      const exists = await stat(target).catch(() => undefined);
      if (exists) throw new Error(`${target} already exists in the knowledge folder`);
    }
    await mkdir(resolve(to), { recursive: true });
    await cp(from, target, { recursive: source.isDirectory(), force: overwrite });
    this.audit.record({ action: 'file-write', tool: 'knowledge.copy', target, outcome: 'allowed' });
    this.log.info('copied into knowledge folder', { from, target });
    return { path: target };
  }

  private requireString(args: Record<string, unknown>, key: string): string {
    const value = args[key];
    if (typeof value !== 'string' || !value.length) throw new Error(`missing required parameter "${key}"`);
    return value;
  }
}

export type { RpcMethod };

/** One line on what a resolved entry will send, for the Safe Wallet panel. */
function describeAuth(auth: MirrorAuth): string {
  if (auth.ssh) {
    return auth.ssh.passphrase
      ? 'ssh key ready — written to a private temp file for one clone, passphrase answered by askpass'
      : 'ssh key ready — written to a private temp file for one clone';
  }
  if (auth.token) return 'signed in — the token is cached and reused until it expires';
  const headers = auth.headers ?? {};
  const named = Object.keys(headers).find((name) => /^(authorization|cookie)$/i.test(name));
  if (named) return `credentials ready (${named})`;
  const [key] = Object.keys(headers);
  if (key) return `credentials ready (header ${key})`;
  const [query] = Object.keys(auth.query ?? {});
  if (query) return `credentials ready (query ${query})`;
  return 'nothing to send: this entry needs no credentials';
}

/** A params bag as a flat string map; anything that is not an object contributes nothing. */
function asTextMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === 'string') out[key] = raw;
  }
  return out;
}

/** How long a model may take to name candidate paths: an install is waiting on it. */
const SKILL_PATH_TIMEOUT_MS = 20_000;

/** Asks for candidate paths only — the model never picks one, the resolver probes them. */
const SKILL_PATH_PROMPT = [
  'You are given a GitHub repository and the skill a user wants to install from it.',
  "Reply with the repo-relative paths where that skill's SKILL.md most likely sits, best first.",
  'The obvious locations are already ruled out, so think about how this repo nests its skills.',
  'No URL and no explanation: JSON only, {"paths": ["<folder>/SKILL.md"]}, at most 5.',
].join('\n');

/**
 * What an install says when no `SKILL.md` was read: the real reason, so a spent GitHub quota
 * does not read as "the repository has no such file".
 */
function skillResolveReason(
  repo: string | undefined,
  failure: SkillResolveFailure | undefined,
): string {
  if (!repo) return 'the gallery page does not name an upstream SKILL.md';
  switch (failure) {
    case 'rate-limited':
      return `GitHub rate-limited the listing of ${repo} and no candidate path answered — retry in a few minutes`;
    case 'unreachable':
      return `could not read ${repo} to find its SKILL.md — check the connection and retry`;
    default:
      return `no SKILL.md found in ${repo} — run the page's install command instead`;
  }
}
