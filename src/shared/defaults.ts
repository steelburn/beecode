import { LOCAL_KOKORO_MEDIA_PRESET, LOCAL_MEDIA_PRESET, type LocalTtsEngine, type WhisperQuant } from './mediaToolchain';
import { LOGIN_PROVIDER_IDS } from './protocol';
import { isKnownModel, isQuantAllowed } from './asrTiering';
import type {
  AuditConfig,
  BeeCodeConfig,
  BrowserConfig,
  DesktopConfig,
  FeaturesConfig,
  KnowledgeFolder,
  KnowledgeRemoteSource,
  LlmPortalConfig,
  LoginProviderId,
  McpServerConfig,
  MediaCapabilityConfig,
  MediaConfig,
  ModelPreset,
  PluginsConfig,
  HousekeepingConfig,
  PolicyDocument,
  SkillsConfig,
  ToolsConfig,
  WorkspaceConfig,
} from './protocol';
import { isBrowserUserAgentPreset } from './browser';
import { POLICY_DOCUMENT_VERSION } from './protocol';
import { clampVerbosity, VERBOSITY_DEFAULT } from './verbosity';

/**
 * The LLM access portal beeCode reads its key, endpoint and model list from.
 *
 * Off by default: the portal is an opt-in, and a preset folded in by a previous sync must
 * keep working when the user turns it off (the preset stays in `models`).
 */
/**
 * Rotated audit files kept by default. One rotation per 2 MB of trail; 14 is a month of
 * daily runs and stays well inside the disk budget a settings folder should use.
 */
export const DEFAULT_AUDIT_RETAINED_FILES = 14;

export const DEFAULT_LLM_PORTAL: LlmPortalConfig = {
  enabled: false,
  origin: 'https://enter.ne1.dev',
  email: '',
  presetId: 'portal',
};

export function defaultConfig(): BeeCodeConfig {
  return {
    version: 1,
    // The workspace root is deliberately EMPTY: beeCode must never silently adopt
    // the directory the app happens to be installed in. Until the user picks a
    // folder the renderer shows the workspace setup step.
    workspace: { root: '', recent: [], restoreSession: true, knowledge: [] },
    features: {
      goalTodo: true,
      slateLiveByDefault: true,
      developerMode: false,
    },
    tools: { disabled: [] },
    portal: { ...DEFAULT_LLM_PORTAL },
    // The media capabilities: all off, so the tools are not registered until the user switches
    // one on and picks a preset (docs/media.md).
    media: {
      asr: { enabled: false },
      tts: { enabled: false },
      image: { enabled: false },
      video: { enabled: false },
      outputDir: '',
      videoPollSeconds: 5,
      videoTimeoutSeconds: 600,
    },
    // No presets ship: until the setup wizard records a model, `models` is empty and
    // `defaultModelId` is ''. Both are normal first-run values, not an error.
    models: [],
    defaultModelId: '',
    service: { httpPort: 4870, autoStart: true },
    mcpServers: {},
    skills: { enabled: true, dirs: [], maxBytes: 65_536 },
    memory: {
      enabled: true,
      inRepo: false,
      commit: false,
      maxNotes: { workspace: 500, user: 300 },
      indexBudget: 1400,
      autoAttach: true,
      writeIndexFile: false,
      legacy: false,
    },
    plugins: { enabled: true, allowExternal: true, dirs: [], disabled: [] },
    // The audit trail rotates to dated files and keeps this many of them (src/service/audit.ts).
    audit: { retainedFiles: DEFAULT_AUDIT_RETAINED_FILES },
    // Housekeeping is an independent daily review of the audit trail and the session store.
    // It only ever *proposes*: nothing is archived or allowed without the user's click.
    housekeeping: {
      enabled: true,
      intervalHours: 24,
      runWhenIdle: true,
      useModel: true,
      archiveAfterDays: 30,
      deleteAfterDays: 180,
      autoArchive: false,
    },
    agent: {
      defaultMode: 'ask',
      maxSteps: 24,
      autoApproveTools: [],
      workingDir: '',
      verbosity: VERBOSITY_DEFAULT,
    },
    desktop: {
      enabled: true,
      driver: 'helper',
      allowInput: true,
      pointerGlide: true,
      pointerMarker: true,
    },
    browser: {
      enabled: true,
      maxTabs: 4,
      homeUrl: 'https://duckduckgo.com',
      persistSession: false,
      showCursor: true,
      middleClickClosesTabs: true,
      allowScripts: true,
      userAgent: 'chrome',
      maxDownloadMb: 256,
      hibernateInactiveWorkspaces: true,
    },
    subagents: {
      enabled: true,
      maxConcurrent: 3,
      cliAgents: [
        { id: 'codex', label: 'Codex CLI', command: 'codex', args: ['exec'], enabled: true },
        { id: 'claude', label: 'Claude Code', command: 'claude', args: ['-p'], enabled: true },
        { id: 'gemini', label: 'Gemini CLI', command: 'gemini', args: ['-p'], enabled: true },
        { id: 'aider', label: 'Aider', command: 'aider', args: ['--message'], enabled: false },
      ],
    },
  };
}

/**
 * Default desktop policy: deny-by-default with a small, safe starter set.
 * Everything the agent can touch on the desktop must appear here first.
 */
/**
 * Shell prefixes that must be allowed because beeCode ships or needs the runtime itself.
 *
 * Entries are command *names*, matched by `PolicyEngine.evaluateShell` after it normalises
 * quotes, extensions and absolute paths — not full command lines, so they also cover
 * `python -m venv` and `python -m pip`. Exported so `migratePolicy` can grant exactly these to a
 * `policy.json` written by an older build (see POLICY_DOCUMENT_VERSION 4) without resurrecting
 * other prefixes the user removed on purpose.
 */
export const DEFAULT_SHELL_RUNTIMES: readonly string[] = ['python', 'python3', 'py', 'pip', 'pip3'];

/**
 * The shell prefixes a fresh install may run without a card, and the set `migratePolicy` adds
 * back to a policy written by an older build.
 *
 * Two kinds of entry, and nothing else: tools that only read (`git status`, `ls`, `findstr`), and
 * the project's own scripts and checks (`npm run`, `pytest`). An entry has to be safe to run
 * with nobody watching, not merely easy to classify — that is what "the project's own" means:
 * the code the line runs is a file in the repository, not text the line carries.
 *
 * `copy` is deliberately absent. It writes a file the file policy never sees, so seeding
 * it into the auto-run tier would route around the write gate. That omission is the reason this
 * list is a named constant and not an inline array.
 *
 * Interpreter prefixes are covered by the rule in `shellPolicy.interpreterInvocation` rather
 * than by entries here: `node scripts/build.mjs` and `npm run build` run without being listed,
 * while `node -e <anything>`, `python -c <anything>`, a bare REPL and `npm install` never do.
 */
export const DEFAULT_SHELL_AUTORUN: readonly string[] = [
  // git, read-only
  'git status',
  'git diff',
  'git log',
  'git branch',
  'git show',
  'git rev-parse',
  'git ls-files',
  'git blame',
  'git describe',
  'git shortlog',
  'git stash list',
  // listing and reading a file
  'dir',
  'ls',
  'tree',
  'cat',
  'type',
  'head',
  'tail',
  'findstr',
  'wc',
  'where',
  'which',
  'pwd',
  'echo',
  'printf',
  // the project's own scripts and checks
  'npm run',
  'npm test',
  'pnpm run',
  'yarn run',
  'pytest',
  'tsc --noEmit',
];

/**
 * Workspace-relative globs a fresh install may write without a card, and the set
 * `migratePolicy` adds back to a policy written by an older build.
 *
 * They are the folders the app's own instructions tell the agent to use: the system
 * prompt sends disposable output to `.beecode/tmp` and `create_slate` / `update_slate`
 * write under `.beecode/slates`. Without them an unattended session can neither keep a
 * scratch file nor deliver a document — the same gap `media.autoRunLocal` closed one layer
 * up.
 *
 * `docs/**` is the third: a document the agent was asked to write for a person lands there, and
 * a run that cannot save it has to stop and ask before it has produced anything. Nothing here
 * reaches a source tree, `policy.json` or the audit trail, and a write that matches one of
 * these globs is still recorded.
 */
export const DEFAULT_FILESYSTEM_AUTORUN: readonly string[] = [
  '.beecode/tmp/**',
  '.beecode/slates/**',
  'docs/**',
];

export function defaultPolicy(): PolicyDocument {
  return {
    version: POLICY_DOCUMENT_VERSION,
    defaultDecision: 'deny',
    allowedApps: [
      {
        id: 'notepad',
        name: 'Notepad',
        exe: ['notepad.exe'],
        actions: ['launch', 'focus', 'read', 'invoke', 'click', 'drag', 'type', 'key', 'screenshot', 'resize', 'close'],
        autoApprove: true,
      },
      {
        id: 'calculator',
        name: 'Calculator',
        exe: ['calc.exe', 'CalculatorApp.exe', 'Calculator.exe'],
        actions: ['launch', 'focus', 'read', 'invoke', 'click', 'drag', 'key', 'screenshot', 'resize', 'close'],
        autoApprove: true,
      },
      {
        id: 'paint',
        name: 'Paint',
        exe: ['mspaint.exe'],
        actions: ['launch', 'focus', 'read', 'invoke', 'click', 'drag', 'type', 'key', 'screenshot', 'resize', 'close'],
      },
      {
        id: 'explorer',
        name: 'File Explorer',
        exe: ['explorer.exe'],
        // Read-only by default: no typing or clicking inside Explorer.
        actions: ['launch', 'focus', 'read', 'screenshot'],
      },
      {
        id: 'vscode',
        name: 'Visual Studio Code',
        exe: ['Code.exe', 'Code - Insiders.exe'],
        actions: ['launch', 'focus', 'read', 'screenshot'],
        autoApprove: false,
      },
    ],
    deniedExe: [
      'cmd.exe',
      'powershell.exe',
      'pwsh.exe',
      'wsl.exe',
      'regedit.exe',
      'mmc.exe',
      'taskmgr.exe',
      'wscript.exe',
      'cscript.exe',
      'mshta.exe',
      'rundll32.exe',
      'regsvr32.exe',
      'bitsadmin.exe',
      'certutil.exe',
      'schtasks.exe',
      'net.exe',
      'net1.exe',
      'sc.exe',
      'diskpart.exe',
      'bcdedit.exe',
      'vssadmin.exe',
      'lsass.exe',
      'winlogon.exe',
    ],
    shell: {
      enabled: true,
      // Read-only tools and the project's own scripts: the code they run is already on disk, so
      // none of them needs a card. Everything that carries its code on the command line, reaches
      // the network or writes outside the workspace asks — see `needsApproval` below. `copy` is
      // not here and must not be added; see `DEFAULT_SHELL_AUTORUN` for why.
      autoRun: [...DEFAULT_SHELL_AUTORUN],
      // Everything that can run code, reach the network or write outside the workspace is
      // permitted in principle but always raises an approval card. The bundled Python is in
      // here: the app ships the interpreter, so making the user whitelist the runtime it just
      // installed recreates the "no Python installed" loop — but approving one
      // `python -m venv` call is not the same as handing an unattended session an interpreter.
      // The prefix covers `python -m venv` and `python -m pip` too, plus the pip shims.
      needsApproval: [
        'node',
        'npm install',
        'npm',
        'npx',
        'gh',
        'ffmpeg',
        ...DEFAULT_SHELL_RUNTIMES,
      ],
      // Empty on purpose: this is the user's own exception to the tier guarantee, and a fresh
      // install has not decided to trust an interpreter with nobody watching yet.
      trustedAutoRun: [],
      // The same for code on the command line: `python -c` / `node -e` stay in the asking tier
      // until the user names the prefix here.
      trustedInline: [],
      // Off by default: one tick here removes the interpreter rule for every form it gates.
      autoRunInterpreter: false,
      blocked: [
        'rm -rf',
        'rmdir /s',
        'del /f',
        'format ',
        'shutdown',
        'reg delete',
        'net user',
        'Invoke-WebRequest',
        'curl ',
        'wget ',
        '> c:\\',
        'rd /s',
        'cipher /w',
      ],
    },
    media: {
      // A starter set in the spirit of `shell.autoRun`: the local presets bill nothing and
      // only read and write paths the file policy gates on its own, so an unattended run may
      // transcribe and speak. Image and video are hosted presets — they always raise a card.
      autoRunLocal: ['asr', 'tts'],
    },
    filesystem: {
      autoRunWorkspace: false,
      workspaceOnly: true,
      allowedRoots: [],
      writable: true,
      // Writes here skip the approval card and are audited like any other write.
      autoRun: [...DEFAULT_FILESYSTEM_AUTORUN],
    },
    // The internal browser is sandboxed (no OS reach), so it starts permissive but
    // audited: any http(s) host, no denies, and every interaction is logged.
    browser: {
      enabled: true,
      allowAnyHost: true,
      allowedHosts: [],
      deniedHosts: [],
      allowInput: true,
      requireApproval: false,
    },
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Trim, de-duplicate and validate a config coming from the settings UI.
 *
 * The renderer is sandboxed but its payload is still untrusted: an empty model list,
 * a duplicate preset id or a dangling defaultModelId would leave the agent loop with
 * no usable model, so the service repairs what it can and refuses the rest.
 */
/**
 * Validate a stored remote knowledge source.
 *
 * Unrecognised kinds and blank locations are dropped rather than guessed at: an entry that
 * claims to be a git mirror but carries no URL would make every later sync fail with a
 * confusing error. `ref` and `username` are optional and simply fall away when blank.
 */
function normalizeKnowledgeSource(input: KnowledgeRemoteSource | undefined): KnowledgeRemoteSource | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const kind = input.kind;
  if (kind !== 'url' && kind !== 'webdav' && kind !== 'git') return undefined;
  const url = typeof input.url === 'string' ? input.url.trim() : '';
  if (!url) return undefined;
  const source: KnowledgeRemoteSource = { kind, url };
  const ref = typeof input.ref === 'string' ? input.ref.trim() : '';
  if (ref) source.ref = ref;
  const username = typeof input.username === 'string' ? input.username.trim() : '';
  if (kind === 'webdav' && username) source.username = username;
  return source;
}

/**
 * Repair the workspace block. A root that no longer exists is kept (the drive may
 * simply be unmounted) — the service reports the problem instead of silently
 * relocating the user's files.
 */
export function normalizeWorkspace(
  input: Partial<WorkspaceConfig> | undefined,
  fallback: WorkspaceConfig,
): WorkspaceConfig {
  const source = input ?? {};
  const clean = (value: unknown): string => {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    // Keep a drive root ("C:\") intact, strip trailing separators elsewhere.
    return /^[A-Za-z]:[\\/]?$/.test(trimmed) ? trimmed : trimmed.replace(/[\\/]+$/, '');
  };

  const root = clean(source.root) || fallback.root;
  const leaf = (value: string): string => value.split(/[\\/]/).filter(Boolean).pop() ?? value;
  const knowledge: KnowledgeFolder[] = [];
  const seenKnowledge = new Set<string>();
  const knowledgeInput = Array.isArray(source.knowledge) ? source.knowledge : (fallback.knowledge ?? []);
  for (const entry of knowledgeInput) {
    const dir = clean((entry as KnowledgeFolder | undefined)?.path);
    // One folder, one row: the same shelf pasted with the other separator must not appear twice.
    const key = dir.replace(/[\\/]+/g, '/').toLowerCase();
    if (!dir || seenKnowledge.has(key)) continue;
    seenKnowledge.add(key);
    const label =
      typeof (entry as KnowledgeFolder).label === 'string' ? (entry as KnowledgeFolder).label.trim() : '';
    const addedAt =
      typeof (entry as KnowledgeFolder).addedAt === 'string' && (entry as KnowledgeFolder).addedAt
        ? (entry as KnowledgeFolder).addedAt
        : new Date().toISOString();
    const folder: KnowledgeFolder = { path: dir, label: label || leaf(dir), addedAt };
    const remote = normalizeKnowledgeSource((entry as KnowledgeFolder).source);
    if (remote) {
      // A remote entry carries its mirror's sync state as well. A missing mirror is kept so
      // the user can re-sync it instead of silently losing the source from the list.
      folder.source = remote;
      const raw = entry as KnowledgeFolder;
      if (typeof raw.syncedAt === 'string' && raw.syncedAt) folder.syncedAt = raw.syncedAt;
      if (typeof raw.syncError === 'string' && raw.syncError) folder.syncError = raw.syncError;
      if (typeof raw.fileCount === 'number' && Number.isFinite(raw.fileCount)) {
        folder.fileCount = Math.max(0, Math.trunc(raw.fileCount));
      }
    }
    knowledge.push(folder);
    // A shared shelf, not a filesystem import: 16 is plenty and keeps the UI honest.
    if (knowledge.length >= 16) break;
  }
  const recent: string[] = [];
  const candidates = Array.isArray(source.recent) ? source.recent : fallback.recent;
  for (const candidate of candidates) {
    const dir = clean(candidate);
    if (!dir || dir === root || recent.includes(dir)) continue;
    recent.push(dir);
    if (recent.length >= 8) break;
  }
  return {
    root,
    recent,
    knowledge,
    restoreSession:
      typeof source.restoreSession === 'boolean'
        ? source.restoreSession
        : fallback.restoreSession ?? true,
  };
}

/**
 * One media capability. An unknown payload keeps the fallback (off) and never turns a
 * capability on by accident; `presetId`/`model`/`voice` stay empty when absent.
 */
/** A whisper language code (`ms`, `tr`, `zh`, or a regional form like `pt-br`). `auto` is not one. */
const LANGUAGE_CODE = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/;

export function normalizeMediaCapability(
  input: Partial<MediaCapabilityConfig> | undefined,
  fallback: MediaCapabilityConfig,
): MediaCapabilityConfig {
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
  const capability: MediaCapabilityConfig = {
    enabled: typeof input?.enabled === 'boolean' ? input.enabled : fallback.enabled,
  };
  const presetId = text(input?.presetId);
  const model = text(input?.model);
  const voice = text(input?.voice);
  // The engine is its own switch. A config written before it existed named the Kokoro
  // speaker in the preset id (`local:kokoro`): fold that into `localEngine`, so the
  // dropdown offers one local choice and the speaker the user picked is kept.
  const legacyKokoro = presetId.toLowerCase() === LOCAL_KOKORO_MEDIA_PRESET;
  const chosenEngine = text(input?.localEngine).toLowerCase();
  const localEngine: LocalTtsEngine | undefined =
    chosenEngine === 'piper' || chosenEngine === 'kokoro'
      ? chosenEngine
      : legacyKokoro
        ? 'kokoro'
        : undefined;
  if (presetId) capability.presetId = legacyKokoro ? LOCAL_MEDIA_PRESET : presetId;
  if (model) capability.model = model;
  if (voice) capability.voice = voice;
  if (localEngine) capability.localEngine = localEngine;
  // Local whisper settings. The quant is filtered through the allowed list, so a hand-edited
  // config carrying q4 cannot reach the decoder (docs/asr-tiering.md).
  const whisperModel = text(input?.whisperModel);
  if (whisperModel && isKnownModel(whisperModel)) capability.whisperModel = whisperModel;
  const whisperQuant = text(input?.whisperQuant);
  if (isQuantAllowed(whisperQuant)) capability.whisperQuant = whisperQuant as WhisperQuant;
  if (typeof input?.whisperAccuracy === 'boolean') capability.whisperAccuracy = input.whisperAccuracy;
  const language = text(input?.language).toLowerCase();
  if (language && LANGUAGE_CODE.test(language)) capability.language = language;
  const detectedLanguage = text(input?.detectedLanguage).toLowerCase();
  if (detectedLanguage && LANGUAGE_CODE.test(detectedLanguage)) {
    capability.detectedLanguage = detectedLanguage;
  }
  return capability;
}

/** The media capabilities: every one off unless the config says otherwise. */
export function normalizeMedia(input: Partial<MediaConfig> | undefined, fallback: MediaConfig): MediaConfig {
  const seconds = (value: unknown, base: number, min: number, max: number): number =>
    typeof value === 'number' && Number.isFinite(value)
      ? Math.min(max, Math.max(min, Math.round(value)))
      : base;
  return {
    asr: normalizeMediaCapability(input?.asr, fallback.asr),
    tts: normalizeMediaCapability(input?.tts, fallback.tts),
    image: normalizeMediaCapability(input?.image, fallback.image),
    video: normalizeMediaCapability(input?.video, fallback.video),
    outputDir: typeof input?.outputDir === 'string' ? input.outputDir.trim() : '',
    videoPollSeconds: seconds(input?.videoPollSeconds, fallback.videoPollSeconds, 1, 120),
    videoTimeoutSeconds: seconds(input?.videoTimeoutSeconds, fallback.videoTimeoutSeconds, 5, 3600),
  };
}

/** Feature switches default to ON: an unknown payload must not silently drop a tool. */
export function normalizeFeatures(
  input: Partial<FeaturesConfig> | undefined,
  fallback: FeaturesConfig,
): FeaturesConfig {
  return {
    goalTodo: typeof input?.goalTodo === 'boolean' ? input.goalTodo : fallback.goalTodo,
    slateLiveByDefault:
      typeof input?.slateLiveByDefault === 'boolean'
        ? input.slateLiveByDefault
        : fallback.slateLiveByDefault,
    developerMode: typeof input?.developerMode === 'boolean' ? input.developerMode : fallback.developerMode,
  };
}

/**
 * Tool switches: names are trimmed, de-duplicated and sorted so the config diff stays
 * readable. Unknown names are kept — an MCP or plugin tool can come back later.
 */
export function normalizeTools(
  input: Partial<ToolsConfig> | undefined,
  fallback: ToolsConfig,
): ToolsConfig {
  const raw = Array.isArray(input?.disabled)
    ? input.disabled
    : Array.isArray(fallback.disabled)
      ? fallback.disabled
      : [];
  const names = raw
    .filter((name): name is string => typeof name === 'string')
    .map((name) => name.trim())
    .filter(Boolean);
  return { disabled: [...new Set(names)].sort() };
}

/** Only a sign-in this build ships; anything else is dropped rather than kept as dead config. */
function normalizeLoginProvider(raw: unknown): LoginProviderId | undefined {
  if (typeof raw !== 'string') return undefined;
  const id = raw.trim().toLowerCase();
  return (LOGIN_PROVIDER_IDS as readonly string[]).includes(id) ? (id as LoginProviderId) : undefined;
}

export function normalizeConfig(
  input: BeeCodeConfig,
  options: { strict?: boolean } = {},
): BeeCodeConfig {
  const strict = options.strict === true;
  const seen = new Set<string>();
  const models: ModelPreset[] = [];
  for (const raw of input.models ?? []) {
    const id = (raw.id ?? '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    const model = (raw.model ?? '').trim();
    if (!id || !model || seen.has(id)) continue;
    seen.add(id);
    const baseUrl = raw.baseUrl?.trim().replace(/\/+$/, '');
    const apiKeyEnv = normalizeApiKeyEnv(raw, strict);
    models.push({
      ...raw,
      id,
      label: (raw.label ?? '').trim() || id,
      model,
      baseUrl: baseUrl || undefined,
      apiKeyEnv,
      // A sign-in name the build does not know would silently leave the preset keyless.
      login: normalizeLoginProvider(raw.login),
    });
  }
  const fallback = defaultConfig();
  const workspace = normalizeWorkspace(input.workspace, fallback.workspace);
  return {
    ...input,
    workspace,
    audit: normalizeAuditConfig(input.audit, fallback.audit),
    features: normalizeFeatures(input.features, fallback.features),
    tools: normalizeTools(input.tools, fallback.tools),
    portal: normalizePortal(input.portal, fallback.portal),
    media: normalizeMedia(input.media, fallback.media),
    models,
    // '' when nothing is configured yet: the chat and the setup wizard both read that as
    // "no model", which is a normal first-run state rather than an error.
    defaultModelId: models.some((model) => model.id === input.defaultModelId)
      ? input.defaultModelId
      : (models[0]?.id ?? ''),
    mcpServers: normalizeMcpServers(input.mcpServers),
    desktop: normalizeDesktop(input.desktop, fallback.desktop),
    browser: normalizeBrowser(input.browser, fallback.browser),
    skills: normalizeSkills(input.skills, fallback.skills),
    housekeeping: normalizeHousekeeping(input.housekeeping, fallback.housekeeping),
    agent: {
      ...fallback.agent,
      ...input.agent,
      verbosity: clampVerbosity(input.agent?.verbosity ?? fallback.agent.verbosity),
      // Explicit agent.workingDir wins, then the user's workspace root. Never
      // process.cwd(): that is the installation directory in a packaged app.
      workingDir:
        (input.agent?.workingDir ?? '').trim() || workspace.root || fallback.agent.workingDir,
    },
  };
}

/**
 * Folds the housekeeping block and clamps it. A hand-edited config must not be able to make
 * the runner spin (one-hour floor) or to archive a session the user opened this morning, so
 * the numbers are bounded here rather than trusted at the point of use.
 */
/** Clamp the audit retention to a sane range: at least the newest rotated file survives. */
export function normalizeAuditConfig(input: AuditConfig | undefined, fallback: AuditConfig): AuditConfig {
  const files = Number(input?.retainedFiles ?? fallback.retainedFiles);
  return {
    retainedFiles: Number.isFinite(files)
      ? Math.min(365, Math.max(1, Math.round(files)))
      : fallback.retainedFiles,
  };
}

function normalizeHousekeeping(
  input: HousekeepingConfig | undefined,
  fallback: HousekeepingConfig,
): HousekeepingConfig {
  const merged = { ...fallback, ...(input ?? {}) };
  const hours = Number(merged.intervalHours);
  const archive = Number(merged.archiveAfterDays);
  const del = Number(merged.deleteAfterDays);
  const archiveDays = Number.isFinite(archive)
    ? Math.min(3650, Math.max(1, Math.round(archive)))
    : fallback.archiveAfterDays;
  return {
    enabled: merged.enabled !== false,
    intervalHours: Number.isFinite(hours)
      ? Math.min(24 * 30, Math.max(1, Math.round(hours)))
      : fallback.intervalHours,
    runWhenIdle: merged.runWhenIdle !== false,
    useModel: merged.useModel !== false,
    archiveAfterDays: archiveDays,
    // Never below the archive threshold: the purge would drop what the archive just wrote.
    deleteAfterDays: Number.isFinite(del)
      ? Math.max(archiveDays + 1, Math.min(3650, Math.round(del)))
      : fallback.deleteAfterDays,
    autoArchive: merged.autoArchive === true,
  };
}

/**
 * Repairs the portal block of a config written by an older build (no `portal` at all) and
 * refuses an origin `fetch` could not call: a typo there surfaces later as an opaque network
 * error from the middle of a sync, so it falls back to the known-good default instead.
 */
function normalizePortal(
  input: LlmPortalConfig | undefined,
  fallback: LlmPortalConfig,
): LlmPortalConfig {
  const merged = { ...fallback, ...(input ?? {}) };
  const presetId = typeof merged.presetId === 'string' ? merged.presetId.trim() : '';
  const model = typeof merged.model === 'string' ? merged.model.trim() : '';
  return {
    enabled: merged.enabled === true,
    origin: normalizeOrigin(merged.origin) || fallback.origin,
    email: typeof merged.email === 'string' ? merged.email.trim() : '',
    // A preset id has to be stable and additive, never one of the curated ids.
    presetId: /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(presetId) ? presetId : fallback.presetId,
    model: model || undefined,
  };
}

/** Trims a portal origin to `scheme://host[:port][/path]`; empty when it is not http(s). */
function normalizeOrigin(raw: string | undefined): string {
  const value = (raw ?? '').trim().replace(/\/+$/, '');
  if (!value) return '';
  try {
    const url = new URL(value.includes('://') ? value : `https://${value}`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

/**
 * `apiKeyEnv` is a variable *name*. Pasting the key itself into that field used to be
 * persisted verbatim: auth then failed (process.env['sk-…'] is undefined) and the secret
 * ended up in config.json, which is shareable user state. A literal is refused.
 */
function normalizeApiKeyEnv(raw: ModelPreset, strict: boolean): string | undefined {
  const value = raw.apiKeyEnv?.trim();
  if (!value) return undefined;
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) return value;
  if (strict) {
    throw new Error(
      `model "${raw.id || raw.label || 'preset'}": apiKeyEnv must be an environment variable name, not the key itself — ` +
        'paste the key into the API key field (stored in secrets.json), or put API_KEY in .env.llm',
    );
  }
  // Legacy config from a build that allowed it: drop the literal, never write it back.
  return undefined;
}

/**
 * Repairs the desktop block of a config written by an older build (missing keys). The two
 * pointer keys need a default, and it has to be the on-default: the glide and the marker are
 * the visible half of a click, so an upgraded config keeps them instead of silently reverting
 * to a teleport nobody can see coming.
 */
function normalizeDesktop(input: DesktopConfig | undefined, fallback: DesktopConfig): DesktopConfig {
  const merged = { ...fallback, ...(input ?? {}) };
  // 'windows' was the PowerShell driver, which the native helper replaced.
  if ((merged.driver as string) === 'windows') merged.driver = 'helper';
  return {
    ...merged,
    pointerGlide: merged.pointerGlide !== false,
    pointerMarker: merged.pointerMarker !== false,
  };
}

/**
 * Repairs the browser block of a config written by an older build (missing keys) and
 * clamps the tab cap: an unbounded `maxTabs` would let the agent open windows until the
 * process runs out of memory, and 0 would make `browser_open` useless.
 */
function normalizeBrowser(input: BrowserConfig | undefined, fallback: BrowserConfig): BrowserConfig {
  const merged = { ...fallback, ...(input ?? {}) };
  const requested = Math.round(Number(merged.maxTabs));
  const downloads = Math.round(Number(merged.maxDownloadMb));
  return {
    ...merged,
    maxTabs: Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 12) : fallback.maxTabs,
    homeUrl: (merged.homeUrl ?? '').trim() || fallback.homeUrl,
    middleClickClosesTabs: merged.middleClickClosesTabs !== false,
    // An unknown preset would leave every tab on Electron's own UA, which is the failure
    // this setting exists to avoid — so junk falls back to 'chrome' rather than through.
    userAgent: isBrowserUserAgentPreset(merged.userAgent) ? merged.userAgent : fallback.userAgent,
    // A download ceiling of 0 would refuse every file and a missing one would let a page fill
    // the disk, so the range is enforced here rather than trusted from a hand-edited config.
    maxDownloadMb: Number.isFinite(downloads) ? Math.min(Math.max(downloads, 1), 4096) : fallback.maxDownloadMb,
    hibernateInactiveWorkspaces: merged.hibernateInactiveWorkspaces !== false,
  };
}

/* ------------------------------------------------------------ mcp & skills */

/** Coerces hand-edited `mcpServers` entries into a usable shape; unusable ones are dropped. */
export function normalizeMcpServers(input: unknown): Record<string, McpServerConfig> {
  const servers: Record<string, McpServerConfig> = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return servers;

  for (const [rawName, rawValue] of Object.entries(input as Record<string, unknown>)) {
    const name = rawName.trim();
    if (!name || !rawValue || typeof rawValue !== 'object') continue;

    const value = rawValue as Partial<McpServerConfig>;
    const transport = value.transport === 'http' ? 'http' : 'stdio';
    const command = typeof value.command === 'string' ? value.command.trim() : '';
    const url = typeof value.url === 'string' ? value.url.trim() : '';
    if (transport === 'stdio' ? !command : !url) continue;

    servers[name] = {
      enabled: value.enabled !== false,
      transport,
      command: command || undefined,
      args: Array.isArray(value.args) ? value.args.filter((arg): arg is string => typeof arg === 'string') : [],
      env: stringRecord(value.env),
      url: url || undefined,
      headers: stringRecord(value.headers),
      timeoutMs:
        typeof value.timeoutMs === 'number' && value.timeoutMs > 0 ? Math.round(value.timeoutMs) : 30_000,
    };
  }
  return servers;
}

function stringRecord(input: unknown): Record<string, string> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value === 'string') out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

export function normalizeSkills(input: Partial<SkillsConfig> | undefined, fallback: SkillsConfig): SkillsConfig {
  return {
    enabled: input?.enabled !== false,
    dirs: Array.isArray(input?.dirs)
      ? input.dirs
          .filter((dir): dir is string => typeof dir === 'string' && !!dir.trim())
          .map((dir) => dir.trim())
      : [],
    maxBytes:
      typeof input?.maxBytes === 'number' && input.maxBytes > 0
        ? Math.round(input.maxBytes)
        : fallback.maxBytes,
  };
}

/* ----------------------------------------------------------------- plugins */

export function normalizePlugins(
  input: Partial<PluginsConfig> | undefined,
  fallback: PluginsConfig,
): PluginsConfig {
  const source = input ?? {};
  const dirs = Array.isArray(source.dirs)
    ? source.dirs
        .filter((dir): dir is string => typeof dir === 'string' && dir.trim().length > 0)
        .map((dir) => dir.trim())
    : fallback.dirs;
  const disabled = Array.isArray(source.disabled)
    ? [
        ...new Set(
          source.disabled
            .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
            .map((id) => id.trim().toLowerCase()),
        ),
      ]
    : fallback.disabled;
  return {
    enabled: typeof source.enabled === 'boolean' ? source.enabled : fallback.enabled,
    allowExternal: typeof source.allowExternal === 'boolean' ? source.allowExternal : fallback.allowExternal,
    dirs,
    disabled,
  };
}
