import type { BrowserUserAgentPreset } from './browser';
import type { LocalTtsEngine, WhisperQuant } from './mediaToolchain';
import type { ModelModalities } from './modelCapability';
import type { PromptImage } from './promptImages';
import type { SlateDiff } from './slateDiff';
import type { SlateSubmission, SlateSubmitError, SlateSubmitSchema } from './slateSubmit';
import type { SlateRecipeStep } from './slateRecipe';
import type { VerbosityLevel } from './verbosity';

/**
 * Wire protocol shared by the renderer, the Electron main process and the background
 * agent service. The service speaks JSON-RPC 2.0; the payload shapes below are the
 * same objects regardless of transport (stdio for Electron, HTTP/SSE for headless use).
 */

export const PROTOCOL_VERSION = 1;

/* ------------------------------------------------------------------ primitives */

export type AgentMode = 'ask' | 'plan' | 'act' | 'autonomous';

export type SessionStatus =
  | 'idle'
  | 'thinking'
  | 'awaiting-approval'
  | 'running-tool'
  | 'aborted'
  | 'error';

export type Role = 'user' | 'assistant' | 'system' | 'tool';

export interface ToolCallRecord {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ApprovalRequest {
  id: string;
  sessionId: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  /** Human-readable one-liner shown in the approval card. */
  summary: string;
  /** Why the gate fired: policy, mode, or an explicit tool declaration. */
  reason: string;
  /** Actions the UI may offer. `allow-session` persists auto-approval for the rest of the session. */
  options: Array<'allow' | 'allow-session' | 'deny'>;
  requestedAt: string;
}

/**
 * A button the transcript offers next to an entry. The service states which action
 * applies and with which numbers; the renderer owns the wording.
 */
export type TranscriptAction = {
  kind: 'raise-max-steps';
  current: number;
  next: number;
};

export interface TranscriptEntry {
  /**
   * Set on a user message that was folded into the turn that was already running instead of
   * starting a new one, so the transcript can tag it.
   */
  steering?: boolean;
  id: string;
  role: Role;
  text: string;
  at: string;
  /** Present on assistant entries that requested tool calls. */
  toolCalls?: ToolCallRecord[];
  /** Set on `role: 'tool'` entries. */
  toolCallId?: string;
  toolName?: string;
  /**
   * The arguments the call was made with. A failed card names its invocation from these:
   * an error payload alone (`{ error, denied }`) never says what was refused.
   */
  toolArgs?: Record<string, unknown>;
  /** JSON-stringified tool result, already truncated for display. */
  toolResult?: string;
  /** Marks a tool entry that failed, so the UI can style it. */
  failed?: boolean;
  /** Set on a tool entry that wrote a slate: the transcript renders a card, not the body. */
  slate?: SlateRef;
  /**
   * One entry per long fenced block this message had promoted, in document order. The
   * block itself is gone from `text`; these cards stand where it was.
   */
  slates?: SlateRef[];
  /** Buttons the transcript offers next to this entry. */
  actions?: TranscriptAction[];
  /** Set when this assistant turn was interleaved with reasoning text. */
  reasoning?: string;
  /**
   * Absolute paths of files the user attached to this prompt. Displayed as a chip row
   * under the entry text so the attachment survives a session reload.
   */
  attachments?: string[];
}

/**
 * The session's stated objective. Mirrors the goal ADO Code keeps: one short
 * outcome line that survives turn-to-turn until the user or the agent changes it.
 */
export interface SessionGoal {
  text: string;
  createdAt: string;
  updatedAt: string;
}

export type TodoStatus = 'pending' | 'in_progress' | 'completed';

/** One step of the session's working plan. */
export interface TodoItem {
  id: string;
  content: string;
  status: TodoStatus;
  /** Present-participle label shown while the item is in progress. */
  activeForm?: string;
  /**
   * Items carrying the same label may be worked on at the same time — one parallel wave of
   * the plan. Purely a plan annotation: the store never schedules anything.
   */
  group?: string;
  /**
   * Ids of the items that must be `completed` before this one starts. Ids are positional
   * (`t1` is the first item), so a fresh `todo_write` may also name a position (`2`).
   */
  dependsOn?: string[];
}

/**
 * Why a goal left the live plan: `completed` — every step was ticked off; `superseded` — a
 * different objective arrived while steps were still open.
 */
export type GoalArchiveReason = 'completed' | 'superseded';

/**
 * A goal that left the live plan, kept with the steps it ended on. A session that moves on to
 * another objective would otherwise lose what the last one was and how far it got.
 */
export interface ArchivedGoal {
  /** The goal as it last read. */
  goal: SessionGoal;
  /** The steps it had when it was archived, with the statuses they ended on. */
  todos: TodoItem[];
  /** Steps still open at that moment; 0 when every step was done. */
  remaining: number;
  reason: GoalArchiveReason;
  archivedAt: string;
}

/**
 * Where a session came from. Anything that is not the user's own chat is grouped under
 * "Background" in the rail, so a housekeeping run cannot push the conversations down.
 */
export type SessionOrigin = 'chat' | 'housekeeping';

export interface SessionSummary {
  id: string;
  title: string;
  /** What started this session; absent reads as a chat the user opened. */
  origin?: SessionOrigin;
  cwd: string;
  /**
   * Slates this session can open — its own drafts plus the workspace apps. The session rail
   * marks the row from it, so it is a count and not a flag: the tooltip can say how many.
   * Absent when the service could not look (no folder, unreadable store).
   */
  slates?: number;
  /**
   * Workspace root the session belongs to. Stable even when the session's working directory
   * is moved inside it, and what the session rail rolls the list up by. A session moved to a
   * folder outside it takes that folder as its workspace, so the rail never files a
   * conversation under a folder it no longer works in.
   */
  workspace?: string;
  mode: AgentMode;
  /** Preset the session runs on; its provider, key and endpoint come from config. */
  model: string;
  /**
   * Model chosen from inside that preset's provider (the model picker lists what the
   * endpoint actually offers). Absent means the preset's own configured model is used.
   */
  modelName?: string;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  /**
   * Last time the user actually opened this transcript. `updatedAt` cannot answer that — a
   * background turn or a scheduled prompt moves it too. Absent means it was never recorded
   * (transcripts written before the field existed), so readers fall back to `updatedAt`.
   */
  openedAt?: string;
  messageCount: number;
  parentSessionId?: string;
  /**
   * Session this one was forked from. A fork is an ordinary session of its own; this link
   * is what the rail threads it under its parent by, and what marks its title.
   */
  forkOf?: string;
  /** Stated objective, when the goal/to-do feature is on. */
  goal?: SessionGoal;
}

export interface SessionSnapshot extends SessionSummary {
  entries: TranscriptEntry[];
  pendingApproval?: ApprovalRequest;
  /** Token accounting for the header meter, when the provider reports usage. */
  usage?: { inputTokens: number; outputTokens: number };
  /** Current working plan (goal/to-do feature); absent when the feature is off. */
  todos?: TodoItem[];
  /** Goals this session has already moved past, newest first. */
  archivedGoals?: ArchivedGoal[];
  /** True when this snapshot was rehydrated from disk rather than kept in memory. */
  restored?: boolean;
}

/* ------------------------------------------------------------------- tools */

export interface ToolInfo {
  name: string;
  description: string;
  /** Mutating tools are gated by the approval policy. */
  mutating: boolean;
  /** False when the user switched the tool off in Settings; it is never offered then. */
  enabled: boolean;
  /** Which subsystem owns the tool — used for grouping in the UI. */
  group:
    | 'desktop'
    | 'browser'
    | 'files'
    | 'shell'
    | 'agents'
    | 'control'
    | 'media'
    | 'mcp'
    | 'skills'
    | 'slate'
    | 'scheduler'
    | 'plugins';
  /** JSON Schema (draft-07 subset) for the tool arguments. */
  inputSchema: Record<string, unknown>;
}

/* ------------------------------------------------------------------ subagents */

/**
 * Tool groups a parent agent may hand to the internal subagent it spawns. One capability is
 * exactly one tool group, on purpose: the parent says in the same vocabulary it knows how
 * much rope the child gets, and a group missing from this list can never be granted. The
 * desktop driver, the shell, file writes, MCP servers and the skill/slate writers stay with
 * the parent session, where the user can approve them.
 */
export const SUBAGENT_CAPABILITIES = ['browser'] as const;

export type SubagentCapability = (typeof SUBAGENT_CAPABILITIES)[number];

/** One line per capability: what the child may do with it (prompt + help topic). */
export const SUBAGENT_CAPABILITY_NOTES: Record<SubagentCapability, string> = {
  browser:
    'the internal sandboxed browser (browser_open, browser_snapshot, browser_click, browser_type, browser_screenshot, ...). It is the agent\'s own browser, not the user\'s, so looking something up never steals their focus or their cookies.',
};

/**
 * Keep what a subagent may actually be granted: unknown names and duplicates are dropped, so
 * a stale or over-eager request degrades to "no capability" instead of a tool the parent
 * never handed over. `rejected` names what was asked for and ignored, so the tool can say so.
 */
export function normalizeSubagentCapabilities(value: unknown): {
  capabilities: SubagentCapability[];
  rejected: string[];
} {
  const asked = Array.isArray(value) ? value : value === undefined ? [] : [value];
  const capabilities: SubagentCapability[] = [];
  const rejected: string[] = [];
  for (const raw of asked) {
    const name = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!name || rejected.includes(name)) continue;
    if (capabilities.includes(name as SubagentCapability)) continue;
    const known = SUBAGENT_CAPABILITIES.find((capability) => capability === name);
    if (known) capabilities.push(known);
    else rejected.push(name);
  }
  return { capabilities, rejected };
}

export type SubagentStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface SubagentRunInfo {
  id: string;
  parentSessionId: string;
  /** `internal` runs a nested beeCode session; anything else is an external CLI agent. */
  agent: string;
  task: string;
  status: SubagentStatus;
  startedAt: string;
  endedAt?: string;
  /** Tail of the subagent's output stream for the monitor panel. */
  output: string;
  /** Capabilities the parent granted this run; absent for a plain read-only child. */
  capabilities?: SubagentCapability[];
  exitCode?: number | null;
  error?: string;
}

export interface AgentInfo {
  id: string;
  label: string;
  kind: 'internal' | 'cli';
  available: boolean;
  /** Why an agent is unavailable — e.g. missing CLI binary. */
  detail?: string;
  /** CLI command probed for `kind: 'cli'` agents. */
  command?: string;
  /** Flags the CLI runs with (a preset's flags are what make its run one-shot). */
  args?: string[];
  /** Version reported by the CLI when it answers `--version`. */
  version?: string;
  /** True when the binary was found on PATH during the last detection pass. */
  onPath?: boolean;
  /** True for agents the user added by hand instead of a built-in preset. */
  custom?: boolean;
  /** Config flag; an unavailable agent is still listed so it can be fixed. */
  enabled?: boolean;
}

/* ------------------------------------------------------------------- policy */

export type DesktopAction =
  | 'launch'
  | 'focus'
  | 'close'
  | 'read'
  | 'invoke'
  | 'click'
  | 'drag'
  | 'type'
  | 'key'
  | 'screenshot'
  | 'resize';

export const DESKTOP_ACTIONS: DesktopAction[] = [
  'launch',
  'focus',
  'close',
  'read',
  'invoke',
  'click',
  'drag',
  'type',
  'key',
  'screenshot',
  'resize',
];

/**
 * Bumped whenever the action set changes, so a policy file written by an older beeCode can be
 * migrated instead of silently denying the new actions for apps the user already allowed.
 */
// v4: the bundled runtimes joined the default shell allow-list (see DEFAULT_SHELL_RUNTIMES).
// v5: the pointer gained a drag gesture, so an app that may be clicked may also be dragged.
// v6: the shell allow-list split into the `autoRun` / `needsApproval` tiers.
// v7: `media.autoRunLocal` joined the document, so a capability on its local preset can be
//     approved for unattended runs instead of being refused outright.
// v8: `shell.autoRun` ships seeded with the read-only prefixes, and the migration unions the
//     seeded set into a stored list instead of leaving the tier empty.
// v9: `filesystem.autoRun` joined the document, so an unattended session can write under
//     `.beecode/tmp` and `.beecode/slates` without widening the workspace.
export const POLICY_DOCUMENT_VERSION = 9;

export interface AppRule {
  /** Stable id used by tools (`desktop_*` take an `app` id). */
  id: string;
  /** Display name, e.g. "Notepad". */
  name: string;
  /** Executable file names, matched case-insensitively, e.g. ["notepad.exe"]. */
  exe: string[];
  /** Optional window-title regex; when set the rule only applies to matching windows. */
  windowTitlePattern?: string;
  /** Actions permitted for this app. Anything missing is denied. */
  actions: DesktopAction[];
  /** Extra guard: launching is only allowed from these absolute paths when set. */
  allowedPaths?: string[];
  /** When true these actions skip the interactive approval prompt (still audited). */
  autoApprove?: boolean;
}

/**
 * Media capabilities the policy approves for unattended runs.
 *
 * A capability on its `local` preset spends only time — whisper.cpp and Kokoro run on this
 * machine and bill nothing — so the policy, not the mode, decides whether it may run without
 * a human. A capability pointed at a hosted preset still asks, whatever this list says:
 * nothing that bills a provider is approved by policy.
 */
export interface MediaPolicy {
  /** Capabilities whose `local` preset runs without an approval card. */
  autoRunLocal: MediaCapability[];
}

/**
 * Rules for the internal (sandboxed) browser.
 *
 * Deny beats allow; `allowedHosts` only applies when `allowAnyHost` is false, and
 * `about:blank` is always reachable so the agent can open an empty tab to start from.
 */
export interface BrowserPolicy {
  /** Master switch — when false every `browser_*` tool refuses to run. */
  enabled: boolean;
  /** When true any http(s) host is reachable (still audited). */
  allowAnyHost: boolean;
  /** Host suffixes the agent may visit, e.g. `['github.com', '*.microsoft.com']`. */
  allowedHosts: string[];
  /** Host suffixes that are never reachable, even under a wildcard allow. */
  deniedHosts: string[];
  /** Permit typing into pages and clicking elements (i.e. submitting forms). */
  allowInput: boolean;
  /** Ask the user before every interacting action, not just the first page load. */
  requireApproval: boolean;
}

export interface PolicyDocument {
  version: number;
  /** Anything not explicitly allowed is denied. Kept for forward compatibility. */
  defaultDecision: 'deny';
  allowedApps: AppRule[];
  /** Executables that are never allowed, even if an app rule matches. */
  deniedExe: string[];
  shell: {
    enabled: boolean;
    /**
     * Command prefixes that run without an approval card: one command, matched token-wise.
     *
     * At load, a prefix naming an interpreter or a program outside the agent's reach moves to
     * `needsApproval` unless `trustedAutoRun` names it, and a chain is never auto-run whatever
     * this list says (see src/shared/shellPolicy.ts).
     */
    autoRun: string[];
    /** Command prefixes permitted in principle that always raise an approval card. */
    needsApproval: string[];
    /**
     * Prefixes the user deliberately starts unattended *despite* the tier guarantee: an
     * interpreter (`node`, `python`) or a program outside the agent's reach (`curl`, `gh`) named
     * here stays in `autoRun` exactly as written. Written by hand in `policy.json` or in the
     * settings panel — never by the model — and it exempts only what it matches.
     */
    trustedAutoRun?: string[];
    /**
     * Interpreter prefixes whose code-on-the-line the user is willing to run unattended
     * (`python -c`, `node -e`).
     *
     * The narrower opt-in next to `trustedAutoRun`, and the only thing that puts an `inline`
     * invocation in the auto-run tier: it covers that form of the prefix it names and nothing
     * else, so `python -c` does not widen `python -m venv`, an install, or a line carrying a
     * second command. Hand-written in `policy.json` or the settings panel, never by the model.
     */
    trustedInline?: string[];
    /**
     * The blanket opt-in: run every interpreter invocation without a card, including the forms
     * the interpreter rule otherwise gates — code on the line (`-c`, `-e`, `-m`, a bare `-`),
     * a bare interpreter, a package install or `npx`. Off by default; the settings panel shows a
     * warning for as long as it is on. A `blocked` word and a chained line still stop a command.
     */
    autoRunInterpreter?: boolean;
    /**
     * Substrings that are always refused. Defence in depth, not the boundary: the tier check
     * above is the boundary, this list survives a prefix list that was widened by hand.
     */
    blocked: string[];
  };
  filesystem: {
    /** Deny reads/writes outside `allowedRoots`. */
    workspaceOnly: boolean;
    allowedRoots: string[];
    writable: boolean;
    /**
     * Workspace-relative globs whose writes run without an approval card — the file twin of
     * `shell.autoRun`, so an unattended session can keep a scratch file and write a slate.
     * Matched against the resolved, realpath'd path; nothing outside the session workspace
     * can ever match, and a knowledge folder stays read-only whatever the list says.
     */
    autoRun: string[];
    /**
     * Every write the file policy allows runs without an approval card — the blanket form of
     * `autoRun`, for a user whose hands-off run writes all over the workspace. Off by default.
     * It removes the card, not the boundary: the workspace confinement, `writable` and the
     * read-only knowledge folders refuse a write exactly as before.
     */
    autoRunWorkspace?: boolean;
  };
  browser: BrowserPolicy;
  media: MediaPolicy;
  updatedAt?: string;
}

export interface AuditEntry {
  id: string;
  at: string;
  sessionId?: string;
  tool?: string;
  action:
    | DesktopAction
    | 'shell'
    | 'file-read'
    | 'file-write'
    | 'file-delete'
    | 'file-move'
    | 'dir-create'
    | 'launch'
    | 'subagent'
    | 'browser'
    | 'plugin'
    | 'slate-live'
    | 'memory-write'
    | 'memory-delete'
    | 'memory-link'
    | 'housekeeping'
    /**
     * An unattended run wanted something the policy puts behind a card. "Nobody to ask" is not
     * a yes, so the call was refused and this is what the run wanted and did not get.
     */
    | 'autonomous-refusal';
  app?: string;
  target?: string;
  outcome: 'allowed' | 'denied' | 'approved' | 'denied-by-user' | 'cancelled' | 'failed';
  detail?: string;
  /**
   * The hash of the record before this one — or `genesis` where the chain starts. Both
   * fields are added by the hash chain (src/service/audit.ts); records written before it
   * existed carry neither, and read as pre-chain history.
   */
  prev?: string;
  /** sha256 of this record's canonical JSON with `prev` in it. */
  hash?: string;
}

/**
 * What a walk of the audit chain found (verifyAuditChain in src/service/audit.ts).
 * `ok` with `verifiedThrough` set means every record from the anchor to there re-hashed
 * and linked; `break` names the first record that did not.
 */
export interface AuditVerifyResult {
  ok: boolean;
  /** Records walked, oldest first, across every file of the chain. */
  records: number;
  /** Leading records with no hash: history written before the chain existed (0.4.4). */
  preChain: number;
  /**
   * The `prev` the first hashed record carries: `genesis` for a complete history, or a
   * real hash once retention has deleted the older files.
   */
  anchor?: string;
  /** The last record that verified. */
  verifiedThrough?: { index: number; id: string; at: string };
  /** The first record that did not verify. */
  break?: AuditVerifyBreak;
  /** File names walked, oldest first. */
  files: string[];
}

export interface AuditVerifyBreak {
  /** Index of the record in the walk, counting from 0 at the oldest file. */
  index: number;
  id?: string;
  /**
   * `corrupt`: the line is not JSON. `unhashed`: no hash although the chain had started.
   * `link`: `prev` does not match the record before it — a record was removed or
   * reordered. `hash`: the record's contents were changed after it was written.
   */
  reason: 'corrupt' | 'hash' | 'link' | 'unhashed';
  detail: string;
}

/* -------------------------------------------------------------- housekeeping */

/**
 * What a housekeeping run looks at. Each kind maps to a different recommendation, and the
 * signal is always a *count* taken from the audit trail — never a guess — so the panel can
 * show the user the lines it is talking about.
 */
export type HousekeepingSignalKind =
  | 'workaround'
  | 'policy-denied'
  | 'failing-target'
  | 'always-approved'
  | 'stale-allow'
  | 'log-noise';

/** One audit line (or log line) behind a signal — the evidence the panel expands. */
export interface HousekeepingEvidence {
  at: string;
  sessionId?: string;
  tool?: string;
  action?: string;
  target?: string;
  outcome?: string;
  detail?: string;
}

export interface HousekeepingSignal {
  /** Stable for the same (kind, tool, action, target): a rerun reuses it. */
  id: string;
  kind: HousekeepingSignalKind;
  /** The deterministic sentence the collector wrote; the model may rephrase it. */
  summary: string;
  count: number;
  /** Distinct sessions the signal was seen in. */
  sessionCount: number;
  firstSeen: string;
  lastSeen: string;
  tool?: string;
  action?: string;
  target?: string;
  /** The tool that did the job after the refusal — the workaround itself. */
  substitute?: string;
  /**
   * Refusals only: the prefix that permits every variant of the command family (`curl `).
   * A refusal is never one audit line but the family of lines that hit the same guard, so
   * the recommendation is the wildcard entry — not the single command that happened to be
   * refused, which would be a one-off allowance the user has to repeat tomorrow.
   */
  prefix?: string;
  /** Refusals only: how many different command lines the family aggregates. */
  variants?: number;
  /** Refusals only: why the policy said no — only `prefix` can be fixed by an allow entry. */
  refusal?: 'prefix' | 'blocked' | 'other';
  evidence: HousekeepingEvidence[];
}

/**
 * The policy edits housekeeping may ever propose. The list is closed and every value in it
 * is copied verbatim out of a signal by `rules.ts`; the model only chooses which of them to
 * surface and how to word them, so a hallucinated entry can never reach `policy.json`.
 */
export type HousekeepingChange =
  | { kind: 'allow-command'; command: string }
  | { kind: 'allow-app-action'; app: string; action: DesktopAction }
  | { kind: 'allow-host'; host: string }
  | { kind: 'auto-approve-app'; app: string }
  | { kind: 'remove-command'; command: string }
  | { kind: 'remove-app-rule'; app: string }
  | { kind: 'remove-host'; host: string };

export interface HousekeepingSuggestion {
  /** Hash of the change it carries — stable across runs, and the key dismissals use. */
  id: string;
  /** Signals that put this forward, so the panel can show the evidence behind it. */
  signals: string[];
  /** Absent for a suggestion that is prose only (a log-noise note, say). */
  change?: HousekeepingChange;
  title: string;
  rationale: string;
  firstSeen: string;
  lastSeen: string;
  /** Set when a run raised this again after the user dismissed it. */
  reappeared?: boolean;
  /** True when the model wrote the text — false for the rules-only fallback. */
  written: boolean;
}

/** A session that has not been touched for a while — one archive candidate. */
export interface HousekeepingSessionRow {
  id: string;
  title: string;
  workspace?: string;
  createdAt: string;
  updatedAt: string;
  /** Last time the user actually opened it; absent means never since this field existed. */
  openedAt?: string;
  /** Days since the last sign of life (`openedAt` when known, else `updatedAt`). */
  idleDays: number;
  messages: number;
  bytes?: number;
}

/** What one housekeeping run concluded. Stored whole, so the panel is a pure render. */
export interface HousekeepingReport {
  ranAt: string;
  /** The span of audit lines the run looked at. */
  windowStart: string;
  windowEnd: string;
  auditEntries: number;
  signals: HousekeepingSignal[];
  suggestions: HousekeepingSuggestion[];
  /** Suggestions the user already applied, kept so the panel can show the outcome. */
  applied: HousekeepingSuggestion[];
  /**
   * Suggestions dismissed twice — no longer proposed, but kept so the panel can offer a way
   * back to one of them. Optional: reports written before the field existed have none.
   */
  buried?: HousekeepingSuggestion[];
  /** Sessions past `archiveAfterDays`, newest first — the archive proposal. */
  archiveCandidates: HousekeepingSessionRow[];
  /** Bytes those candidates occupy today. */
  archiveBytes: number;
  /** True when the run had no model (local-only, or no key) and the rules wrote the prose. */
  localOnly: boolean;
  /** The housekeeping session this run ran in, when there was one. */
  sessionId?: string;
  /** Why the run was skipped or degraded, shown in the panel. */
  note?: string;
}

/** A suggestion the user dismissed. Twice means it stops coming back. */
export interface HousekeepingDismissal {
  id: string;
  at: string;
  count: number;
}

/**
 * One transcript that has left `<home>/sessions` for the month-zip cold store.
 *
 * Deliberately small: a search row and a restore button need no transcript, so the file stays
 * inside the zip and is read back by `restoreSession` alone.
 */
export interface ArchivedSession {
  id: string;
  title: string;
  origin?: SessionOrigin;
  /** Workspace root it belonged to, when the session recorded one. */
  workspace?: string;
  createdAt?: string;
  updatedAt?: string;
  /** The `YYYY-MM` zip holding it — its archive date, to the month. */
  archivedAt: string;
  messageCount?: number;
  bytes: number;
}

/** The persisted runner state: when it last ran, what it last said, what was dismissed. */
export interface HousekeepingState {
  lastRunAt?: string;
  nextRunAt?: string;
  /** Last audit timestamp folded into a report — the cursor that makes a no-op run free. */
  cursor?: string;
  report?: HousekeepingReport;
  /**
   * What the month-zips hold, read on demand by `housekeeping.get`. Never persisted: the zips
   * are the only record, so the state file cannot drift away from them.
   */
  archived?: ArchivedSession[];
  dismissals: HousekeepingDismissal[];
  /** Suggestions already applied, so a later run does not raise them again. */
  applied: string[];
}

export interface HousekeepingConfig {
  /** Master switch: off means no timer, no runs, no report. */
  enabled: boolean;
  /** How often the runner wakes, in hours. */
  intervalHours: number;
  /** Skip a due run while a session is streaming — housekeeping never competes with the user. */
  runWhenIdle: boolean;
  /** Let the configured model phrase and rank the findings. Off = rules only, offline. */
  useModel: boolean;
  /** Sessions untouched for this long are proposed for archiving. */
  archiveAfterDays: number;
  /** Archived sessions older than this are dropped for good. */
  deleteAfterDays: number;
  /** Archive without asking. Off by default: housekeeping proposes, the user decides. */
  autoArchive: boolean;
}

/** Outcome of an archive pass. */
export interface HousekeepingArchiveResult {
  archived: number;
  bytes: number;
  /** Sessions kept back because something still points at them. */
  kept: number;
  /** Archive entries dropped by the retention horizon. */
  deleted: number;
  /** Where the archive landed, relative to the beeCode home. */
  location: string;
}

/* ------------------------------------------------------------------- config */

export type ProviderId = 'openai' | 'anthropic' | 'azure-openai' | 'ollama' | 'openai-compatible';

/**
 * Third-party sign-ins a preset may use instead of an API key. Each one is an OAuth flow the
 * user finishes in their own browser; what comes back is a token the service keeps.
 */
export const LOGIN_PROVIDER_IDS = ['anthropic', 'openrouter', 'github-copilot'] as const;
export type LoginProviderId = (typeof LOGIN_PROVIDER_IDS)[number];

/** One sign-in as the Settings page lists it. */
export interface LoginProviderInfo {
  id: LoginProviderId;
  label: string;
  /** The provider a preset needs in order to use this sign-in. */
  provider: ProviderId;
  /** One line on what signing in gets the user. */
  hint: string;
  signedIn: boolean;
  /** Account the sign-in ran as, when the provider tells us (an email or a GitHub login). */
  account?: string;
  /** Epoch ms the access token stops working; absent when it does not expire. */
  expiresAt?: number;
  /** Endpoint and model a preset using this sign-in should start from. */
  defaults: { baseUrl?: string; model: string };
}

/** What the user has to do to finish a sign-in: open a page, and maybe type a code. */
export interface LoginPrompt {
  flowId: string;
  provider: LoginProviderId;
  /** The page where the sign-in happens. */
  url: string;
  /** Device flow: the short code to type on that page. */
  userCode?: string;
  /** PKCE flow: the page ends on a callback whose code has to be pasted back. */
  needsCode?: boolean;
  /**
   * The service listens on the callback's localhost port, so finishing in the browser
   * finishes the sign-in: the paste box is then only a fallback for a browser elsewhere.
   */
  auto?: boolean;
}

/** Progress of a sign-in. `pending` means the browser step is still open. */
export interface LoginPollResult {
  status: 'pending' | 'done' | 'failed';
  error?: string;
  provider?: LoginProviderId;
  account?: string;
}

export interface ModelPreset {
  id: string;
  label: string;
  provider: ProviderId;
  model: string;
  baseUrl?: string;
  /** Name of the env var holding the key — never store raw keys in config. */
  apiKeyEnv?: string;
  /**
   * Write-only. A key typed into Settings: the service moves it to secrets.json and
   * strips it before the config is persisted or returned, so it never round-trips.
   */
  apiKey?: string;
  /** Read-only, computed by the service: a key is stored or resolvable for this preset. */
  hasKey?: boolean;
  /**
   * Sign-in that supplies this preset's credential instead of an API key. The token lives in
   * the service (`llm-logins.json`), so — like `apiKeyEnv` — only the name of the sign-in is
   * ever part of the config.
   */
  login?: LoginProviderId;

  contextWindow?: number;
  supportsVision?: boolean;
  supportsTools?: boolean;
}

/**
 * One configured provider as the model picker sees it: the preset, the models its endpoint
 * lists, and — when the list could not be read — why, so the picker can still offer the
 * preset's own model instead of going blank.
 */
export interface ModelCatalogProvider {
  /** Preset id: what a session stores in its "model" field. */
  presetId: string;
  label: string;
  provider: ProviderId;
  /** The model configured on the preset — always selectable, listed or not. */
  configured: string;
  /** Model ids the endpoint reported, deduped and sorted. */
  models: string[];
  /** Read failure for this preset (no key, endpoint down, timeout). */
  warning?: string;
}

/** Every model this install can reach, grouped by configured provider. */
export interface ModelCatalog {
  providers: ModelCatalogProvider[];
  defaultModelId: string;
}

export interface ServiceConfig {
  /** Loopback port for the headless HTTP transport (0 = ephemeral). */
  httpPort: number;
  /** When true the Electron main process starts the service automatically. */
  autoStart: boolean;
}

export interface AgentConfig {
  defaultMode: AgentMode;
  maxSteps: number;
  /** Tool names auto-approved in `act` mode; empty means every mutating call asks. */
  autoApproveTools: string[];
  /** Working directory for file/shell tools. */
  workingDir: string;
  /** How much detail the assistant's replies carry: 1 terse ... 5 verbose. */
  verbosity: VerbosityLevel;
}

export interface DesktopConfig {
  enabled: boolean;
  /**
   * `helper` uses the native Windows helper, `cua` hands the same calls to an external
   * `cua-driver` MCP server (macOS, Windows and Linux), `mock` is for tests and CI.
   */
  driver: 'helper' | 'mock' | 'cua';
  /** Hard stop for every desktop tool when false. */
  allowInput: boolean;
  /**
   * Glide the pointer to the target of a click instead of teleporting to it, so the user can
   * follow where the agent is about to act. The desktop counterpart of `showCursor`: the
   * pointer's travel is the visible sign of intent, and a jump has none.
   */
  pointerGlide: boolean;
  /**
   * Draw the AI marker on a click target before the pointer travels there. The OS pointer cannot
   * be restyled, so this overlay is the only thing on the desktop that says where the agent is
   * about to act — the desktop counterpart of the browser's per-action cursor.
   */
  pointerMarker: boolean;
}

export interface BrowserConfig {
  /** Opt out of the internal browser entirely (`browser_*` tools then report it disabled). */
  enabled: boolean;
  /** Hard cap on open tabs; opening one more closes the least recently used tab. */
  maxTabs: number;
  /** Page opened by `browser_open` when no url is given. */
  homeUrl: string;
  /** Keep cookies and storage between runs. Off by default: an ephemeral session. */
  persistSession: boolean;
  /** Draw the AI cursor overlay while the agent drives a page. */
  showCursor: boolean;
  /**
   * Close a dock tab with a middle click, the way a desktop browser does. Off leaves the ✕
   * button as the only way to close a tab.
   */
  middleClickClosesTabs: boolean;
  /** Let pages run scripts. Off turns the browser into a text-only viewer. */
  allowScripts: boolean;
  /**
   * User agent every dock tab presents. `chrome` (the default) drops the `Electron/…` and
   * `<app>/…` product tokens that bot walls reject; `native` keeps Electron's own string.
   * The agent may switch it per tab at runtime through `browser_user_agent`.
   */
  userAgent: BrowserUserAgentPreset;
  /**
   * Ceiling for one page download, in megabytes. A download that crosses it is cancelled and
   * reported as refused, so a page cannot fill the workspace disk by streaming forever.
   */
  maxDownloadMb: number;
  /**
   * Flush the tabs of a workspace to disk when the app switches to another one, freeing their
   * renderer processes, and rebuild them when they are needed again. Off keeps every tab live
   * for the whole run, at the cost of a renderer per parked workspace.
   */
  hibernateInactiveWorkspaces: boolean;
}

/** One external coding-agent CLI as persisted in config.json. */
export interface CliAgentEntry {
  id: string;
  label: string;
  command: string;
  args: string[];
  enabled: boolean;
  /** Added by the user rather than seeded from a built-in preset. */
  custom?: boolean;
}

export interface SubagentConfig {
  enabled: boolean;
  /** Cap on concurrent subagent runs. */
  maxConcurrent: number;
  /** External CLI agents; each is probed for availability at startup. */
  cliAgents: CliAgentEntry[];
}

/** Remote origins a knowledge source may be mirrored from. */
export type KnowledgeRemoteKind = 'url' | 'webdav' | 'git' | 'sharepoint';

/**
 * A remote knowledge source: a location beeCode mirrors into its own cache before the
 * agent can read it.
 *
 * The mirror is what keeps the rest of the product simple — policy roots, the explorer,
 * the file tools and the search index all keep working on a plain local folder, so a
 * remote source is nothing but a folder whose content beeCode refreshes. A WebDAV
 * password never lands in `config.json`; it is keyed by the mirror path in the secrets
 * file (see `SecretsStore`).
 */
export interface KnowledgeRemoteSource {
  kind: KnowledgeRemoteKind;
  /** Page/file URL (`url`), DAV collection (`webdav`) or clone URL (`git`). */
  url: string;
  /** `git` only: branch, tag or commit to check out; the default branch when absent. */
  ref?: string;
  /** `webdav` only: user name paired with the stored password. */
  username?: string;
  /**
   * Safe Wallet entry id holding the credentials (see `WalletEntryView`). Absent leaves the
   * source anonymous, or on the legacy `username` + secrets-file password above — so a source
   * saved before the wallet existed keeps syncing.
   */
  auth?: string;
}

/**
 * How a Safe Wallet entry authenticates to a remote.
 *
 * - `basic`      HTTP Basic: user name + password
 * - `apikey`     a key in a header (`settings.header`, default `x-api-key`) or `query:<name>`
 * - `jwt`        a bearer token, optionally renewed through `settings.tokenUrl`
 * - `twoStep`    sign in with user name + password first, then reuse the token/cookie returned
 * - `sharepoint` Microsoft 365: a Graph token (app or delegated), the FedAuth cookies of a
 *                SharePoint Online session, or a sharing link that needs no credential
 */
export type WalletEntryKind = 'basic' | 'apikey' | 'jwt' | 'twoStep' | 'sharepoint' | 'ssh';

/** A Safe Wallet entry as the renderer sees it: secret VALUES never travel. */
export interface WalletEntryView {
  id: string;
  label: string;
  kind: WalletEntryKind;
  /** Non-secret settings: header name, sign-in URL, tenant, client id, scope, mode… */
  settings: Record<string, string>;
  /** Names of the secret fields the entry holds (`password`, `key`, `refreshToken`…). */
  secretNames: string[];
  /** ISO timestamp of the last change. */
  updatedAt: string;
  /** True while a token or cookie obtained at runtime is cached for reuse. */
  session: boolean;
}

/** Write a Safe Wallet entry. A secret left `undefined` keeps the value already stored. */
export interface WalletEntryInput {
  id?: string;
  label: string;
  kind: WalletEntryKind;
  settings?: Record<string, string>;
  secrets?: Record<string, string | undefined>;
}

/** Result of `wallet.test`: did the entry produce usable credentials. */
/**
 * A Microsoft 365 sign-in in progress. `userCode` is the only thing the user ever sees — the
 * OAuth device code stays inside the service.
 */
export interface MicrosoftSignInPrompt {
  flowId: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  tenantId: string;
  clientId: string;
  scope: string;
}

/** One poll of a pending sign-in. `done` carries the wallet entry the sign-in created. */
export type SharePointSignInPoll =
  | { status: 'pending' }
  | { status: 'slow_down' }
  | { status: 'done'; id: string; entries: WalletEntryView[] }
  | { status: 'error'; error: string; adminConsentUrl?: string };

export interface WalletTestResult {
  ok: boolean;
  /** One line the settings panel can show as-is. */
  detail: string;
  /** Seconds until the obtained token/cookie expires, when the server said so. */
  expiresIn?: number;
}

/**
 * A shared reference folder attached to the workspace.
 *
 * Knowledge folders are deliberately NOT the workspace: the agent may read and search
 * them, but every write path is refused by the policy engine, and files only enter one
 * through an explicit user action (copy a workspace file in, or create a subfolder).
 * One workspace may reference several of them, and a folder may be shared by many
 * workspaces, which is the point: knowledge is not re-copied per project.
 *
 * A `source` turns the folder into the local mirror of a remote location. Its `path`
 * then points inside beeCode's knowledge cache, the agent still only reads it, and the
 * user refreshes it instead of editing it.
 */
export interface KnowledgeFolder {
  /** Absolute path of the folder root (the mirror, for a remote source). */
  path: string;
  /** Display label; defaults to the folder name. */
  label: string;
  /** ISO timestamp of when the user added it. */
  addedAt: string;
  /** Absent for a plain local folder. */
  source?: KnowledgeRemoteSource;
  /** ISO timestamp of the last successful mirror (remote sources only). */
  syncedAt?: string;
  /** Why the last mirror failed; the previous content is kept and still readable. */
  syncError?: string;
  /** Files written by the last successful mirror (remote sources only). */
  fileCount?: number;
}

/**
 * Where the user works. beeCode never defaults this to the installation
 * directory: until the user picks a folder, `root` is empty and the renderer
 * shows the workspace setup step.
 */
export interface WorkspaceConfig {
  /** Absolute path the file/shell tools are rooted at. Empty until configured. */
  root: string;
  /**
   * Read-only knowledge folders this workspace can consult. The agent may read them,
   * never write; only the user adds a folder, creates a subfolder or copies a file in.
   */
  knowledge?: KnowledgeFolder[];
  /** Most-recently used roots, newest first (capped at 8). */
  recent: string[];
  /** Reopen the newest session of `root` on start when true. */
  restoreSession?: boolean;
}

/** Optional product surfaces the user can switch off. */
export interface FeaturesConfig {
  /** Goal + to-do planning tools and the panel above the composer. */
  goalTodo: boolean;
  /**
   * Run a slate page’s own scripts as soon as its tab opens, and keep the live bar out of the
   * layout. The setting stands for the consent the bar would ask for: the slate sandbox,
   * and only the origins the slate itself declares.
   */
  slateLiveByDefault: boolean;
  /** Developer mode: reveals the Console and other browser developer tools. */
  developerMode: boolean;
}

/**
 * Per-tool switches. A name listed in `disabled` stays registered so Settings can list it
 * as off, but it is never advertised to the model and refuses to run if it is called
 * anyway — the same in-band refusal the policy engine uses.
 */
export interface ToolsConfig {
  disabled: string[];
}

/** Durable agent memory — markdown notes in two scopes (docs/notestore.md). */
export interface MemoryConfig {
  /** False removes the memory tools and the prompt blocks; the notes stay on disk. */
  enabled: boolean;
  /** Keep workspace notes inside the repo (`<root>/.beecode/memory/notes`) instead of home. */
  inRepo: boolean;
  /** In-repo mode only: let git see the notes instead of ignoring `.beecode/`. */
  commit: boolean;
  maxNotes: { workspace: number; user: number };
  /** Char budget for the rendered prompt block. */
  indexBudget: number;
  /** Attach a note when the turn touches a file it refs (Block C of the prompt). */
  autoAttach: boolean;
  /** Write the generated `index.md` beside the workspace notes. */
  writeIndexFile: boolean;
  /** Read and write the legacy `<home>/memory/<slug>.json` map instead of notes. */
  legacy: boolean;
}

/** One note as the Memory panel shows it — metadata only, never the body. */
export interface MemoryNoteInfo {
  key: string;
  category: 'instruction' | 'correction' | 'preference' | 'context';
  scope: 'user' | 'workspace';
  trust: 'user' | 'agent';
  title: string;
  summary: string;
  updated: string;
  tags: string[];
  refs: string[];
  expires?: string;
  /** Set when another note superseded this one: hidden from the prompt, still a file. */
  supersededBy?: string;
  /** File name relative to the notes folder. */
  path: string;
}

/** A note a subagent staged for review instead of writing it (docs/notestore.md §8). */
export interface MemoryProposalInfo {
  /** Opaque review-card id; handed straight back to accept or discard. */
  id: string;
  key: string;
  session: string;
  scope: 'user' | 'workspace';
  category: 'instruction' | 'correction' | 'preference' | 'context';
  summary: string;
  updated: string;
}

/** What the Memory panel lists: the active store, its folder and its notes. */
export interface MemoryListing {
  store: 'notes' | 'legacy';
  folder: string;
  notes: MemoryNoteInfo[];
  /** Notes a subagent staged for the user to accept or discard. */
  proposals: MemoryProposalInfo[];
  /** Files the store could not index, with the reason. */
  skipped: Array<{ path: string; reason: string }>;
  /** `[[key]]` links in a note that point at a key no note has — memory the user
   *  believes is connected but is not. */
  dangling: string[];
  /** Notes hidden because a workspace note shadows the same key in user scope. */
  shadowed: string[];
}

/** One entry of a directory listing in the workspace explorer. */
export interface FsEntry {
  name: string;
  /** Absolute path, so the renderer never has to join paths itself. */
  path: string;
  dir: boolean;
  /** Byte size for files. Directories and unreadable entries leave it out. */
  size?: number;
  /** True for a symlink — shown as such, never followed by the explorer. */
  link?: boolean;
}

/** A directory as the workspace explorer sees it. */
export interface FsListing {
  path: string;
  /** Parent directory, absent when the listed directory is a workspace root. */
  parent?: string;
  entries: FsEntry[];
  /** True when the directory held more entries than the service returns. */
  truncated: boolean;
}

/** Converted markup for a document the text preview cannot show. */
export interface FsRender {
  /** Only one shape so far: HTML converted from an Office document in the service. */
  kind: 'html';
  /** Untrusted markup — the renderer sanitises it before it reaches the DOM. */
  html: string;
  /** One line about what was left out (truncation, a missing part). */
  note?: string;
}

/** A file preview: text when it is text, a binary flag when it is not. */
export interface FsFile {
  path: string;
  name: string;
  size: number;
  /** True when the file was clipped to the preview budget. */
  truncated: boolean;
  /** True when the content is not text; `text` is then empty. */
  binary: boolean;
  text: string;
  /** Set when the service could convert the file (Office documents) instead of text. */
  render?: FsRender;
}

export interface WorkspaceState {
  root: string;
  recent: string[];
  /** Read-only knowledge folders attached to this workspace, in display order. */
  knowledge: KnowledgeFolder[];
  /** False while the user has not picked a workspace yet (first-run setup). */
  configured: boolean;
}

/**
 * An LLM access portal (e.g. `https://enter.ne.dev`): a self-service endpoint that hands
 * out an API key, an OpenAI-compatible base URL and the models the account may use.
 *
 * beeCode signs in with the org credentials, reads the key the portal issues and folds it
 * into a model preset — so the user never types an endpoint or a key by hand. Only the
 * origin and the e-mail are config state; the password lives in `secrets.json` like any
 * other key, and the issued key is never written anywhere but there.
 */
export interface LlmPortalConfig {
  /**
   * Off means: never contact the portal. A preset folded in by an earlier sync stays, so
   * turning the portal off does not break a working setup.
   */
  enabled: boolean;
  /** Portal origin without a trailing slash (default `https://enter.ne1.dev`). */
  origin: string;
  /** Org e-mail the portal knows. Empty until the user fills it in. */
  email: string;
  /** Preset id the portal's access is mirrored onto. */
  presetId: string;
  /**
   * Preferred model when the portal offers several. Empty (or no longer offered) means the
   * first one the portal lists.
   */
  model?: string;
}

/**
 * What Settings shows about the portal connection. Deliberately carries no key material and
 * no password — only the identity of the account and what the last sync produced.
 */
export interface LlmPortalStatus {
  enabled: boolean;
  origin: string;
  email: string;
  /** True when a usable key is in hand (this run or a previous one). */
  connected: boolean;
  /** Preset the access is folded onto, once a sync succeeded. */
  presetId?: string;
  /** OpenAI-compatible endpoint the portal issued. */
  baseUrl?: string;
  /** Models the portal offers this account, ready for the model picker. */
  models: string[];
  /** Model the last sync selected. */
  model?: string;
  /** Epoch ms at which the issued key expires, when the portal says so (null = no expiry). */
  keyExpiresAt?: number;
  /** Epoch ms of the last successful sync. */
  syncedAt?: number;
  /** One line about the last failure. Never includes the password or the key. */
  error?: string;
}

/**
 * What the ASR capability probe found and what the tier picked from it
 * (docs/asr-tiering.md) — one object, so the Settings row cannot show a model the loader is
 * not going to use.
 */
export interface AsrCapabilityReport {
  tier: string;
  arch: string;
  threads: number;
  ramTotalGB: number;
  ramFreeGB: number;
  gpu: { kind: string; vramGB: number };
  /** What the tier table recommended, before any override. */
  selectedModel: string;
  selectedQuant: string;
  reason: string;
  peakRamGB: number;
  /** "Detected: 16 GB RAM, 6 cores, no GPU → recommended large-v3-turbo q5_0 (~1 GB)". */
  detected: string;
  /** The `ggml-*.bin` file the loader wants on disk. */
  file: string;
  /** Why the plan differs from the recommendation — load gate, nudge or an override. */
  note?: string;
  /** True when the accuracy toggle is offered: `large-v3` still fits this tier. */
  accuracyAvailable: boolean;
  /** The model families the dropdown offers, cheapest first. */
  models: { value: string; label: string }[];
  /** True once the slow-machine nudge has fired — never twice on one install. */
  slowNudge: boolean;
}

/** The four media capabilities (docs/media.md). */
export type MediaCapability = 'asr' | 'tts' | 'image' | 'video';

/** One capability's settings. */
export interface MediaCapabilityConfig {
  /** The capability runs only while this is on and it still names a preset that exists. */
  enabled: boolean;
  /** Preset in `models` that supplies the endpoint and the credential — never a key here. */
  presetId?: string;
  /** Model id for this capability, when the preset's chat model cannot do the job. */
  model?: string;
  /** Text to speech only: the voice name handed to the provider. */
  voice?: string;
  /**
   * Text to speech only: which engine speaks while `presetId` is the local provider.
   * Its own switch rather than a second preset id, so changing the speaker never means
   * re-picking the preset. Absent means piper.
   */
  localEngine?: LocalTtsEngine;
  /**
   * Speech to text, local engine only: the whisper model family to load instead of the one the
   * capability probe recommends (docs/asr-tiering.md). A recommendation, not a lock — someone
   * who knows their machine picks `large-v3`.
   */
  whisperModel?: string;
  /** Speech to text: the quantization the user picked. Never below q5_0. */
  whisperQuant?: WhisperQuant;
  /**
   * Speech to text, local engine only: the accuracy toggle. `large-v3` degrades less on Thai,
   * Arabic and Turkish but costs roughly double the memory of `large-v3-turbo`.
   */
  whisperAccuracy?: boolean;
  /**
   * Speech to text: a language the user pinned. Nothing auto-detected ever overrides it, and it
   * is handed to the decoder on every transcription.
   */
  language?: string;
  /**
   * Speech to text: the language detection last agreed on, cached in settings so a short clip
   * never re-detects on a coin flip.
   */
  detectedLanguage?: string;
}

/**
 * Speech, image and video capabilities (docs/media.md). Every capability starts off and needs
 * a preset before it does anything: with no preset the tool stays out of the catalogue, so the
 * model is not offered a call that could only fail.
 */
export interface MediaConfig {
  /** Speech to text — the `media_transcribe` tool. */
  asr: MediaCapabilityConfig;
  /** Text to speech — the `media_speak` tool. */
  tts: MediaCapabilityConfig;
  /** Image generation — the `media_image` tool. */
  image: MediaCapabilityConfig;
  /** Video generation — the `media_video` tool. */
  video: MediaCapabilityConfig;
  /** Where generated files are written; empty keeps the per-user default (`<home>/media`). */
  outputDir: string;
  /** Video only: seconds between status polls. */
  videoPollSeconds: number;
  /** Video only: seconds to wait for a render before giving up. */
  videoTimeoutSeconds: number;
}

/**
 * What the host voice mode (docs/voice-mode.md) may do right now, read from the live
 * config: a capability is on only while its own switch is on and its preset still exists — exactly what the media tools require.
 */
export interface MediaVoiceState {
  /** Speech to text is configured: the composer's microphone can transcribe. */
  asr: boolean;
  /** Text to speech is configured: assistant replies can be spoken. */
  tts: boolean;
  /** The voice the TTS capability names, when it names one. */
  voice?: string;
  /** One line saying why a half that is off cannot be used. */
  reason?: string;
  /**
   * The voice pack this machine speaks with, when speech runs locally and the files that
   * hold the voices are installed. An endpoint has its own fixed list and reports none.
   */
  pack?: MediaVoicePack;
}

/**
 * The voices a local speech engine can be told to use (docs/voice-mode.md). A name like
 * `af_heart` says nothing about how it sounds, so the renderer offers to play one.
 */
export interface MediaVoicePack {
  /** The engine that speaks: `kokoro` (a python pack) or `piper` (one file per voice). */
  engine: string;
  /** Every voice name the pack offers, in the order its manifest declares them. */
  voices: string[];
  /** The voice spoken with when the caller names none. */
  defaultVoice: string;
}

/**
 * One voice the Voice Gallery offers (docs/voice-mode.md).
 *
 * A file-per-voice engine (piper) downloads its voices separately, so a voice can be
 * listed, heard and then fetched on its own. A python pack carries all of its voices in
 * one file and reports them through `MediaVoiceState.pack` instead.
 */
export interface MediaVoiceOffer {
  /** The voice id the engine takes, e.g. `en_US-lessac-medium`. */
  voice: string;
  /** The short name the publisher gives it, e.g. `Lessac`. */
  name: string;
  /** The language it speaks, e.g. `English (US)`. */
  language: string;
  /** The quality tier the publisher labels it: `x_low`, `low`, `medium`, `high`. */
  quality: string;
  /** The rate the voice synthesises at, in Hz — 16000, 22050 or 44100. */
  sampleRate: number;
  /** What fetching it costs: the weight file plus the config beside it. */
  bytes: number;
  /** True when the weight file is on disk already — Get then has nothing left to do. */
  installed: boolean;
  /** True for the voice spoken with when no voice is picked. */
  isDefault: boolean;
  /** False when the pinned engine cannot load it, so the gallery says so instead of failing. */
  audible: boolean;
}

/** The gallery: every voice a local engine could speak with, on disk or not. */
export interface MediaVoiceGallery {
  /** The engine the voices belong to: `piper`. Empty when no gallery is available. */
  engine: string;
  voices: MediaVoiceOffer[];
  /** Why the gallery is empty, when it is: the feature is off, or the preset is remote. */
  reason?: string;
}

/**
 * piper's own published sample for one voice, so the gallery can be heard before the
 * weights are downloaded. Fetched once, verified against its pinned digest, cached.
 */
export interface MediaVoicePreviewResult {
  /** The audio itself, base64: the renderer makes a blob URL of it and plays it. */
  audioBase64: string;
  mime: string;
  voice: string;
  /** True when the sample came from the cache, so no network was touched. */
  cached: boolean;
}
export interface MediaTranscribeResult {
  text: string;
  model: string;
  /** The language the decoder used, when one was pinned, cached or detected. */
  language?: string;
  /** True when this run re-detected the language, so the renderer may cache it. */
  languageDetected?: boolean;
}

export interface MediaSpeakResult {
  /** The audio itself, base64: the renderer makes a blob URL of it and plays it. */
  audioBase64: string;
  mime: string;
  voice: string;
  model: string;
}

/** What the media library sorts an entry by (docs/media-playback.md). */
export type MediaLibraryKind = 'audio' | 'image' | 'video';

/** One file the media library can show, play or remove. */
export interface MediaLibraryEntry {
  /** Absolute path; the renderer turns it into an `app://beecode/file` URL. */
  path: string;
  name: string;
  kind: MediaLibraryKind;
  bytes: number;
  /** ISO timestamp of the last write. */
  modified: string;
  /** Set when the entry is not a file this app can play itself (documents, models…). */
  note?: string;
}

/** The library as the panel lists it. */
export interface MediaLibraryState {
  entries: MediaLibraryEntry[];
  /** True when the caps stopped the list short. */
  truncated: boolean;
  /** The folders that were scanned, in order. */
  roots: string[];
}

/**
 * The operations Settings offers for the external `cua-driver`. Upstream's installer is
 * idempotent, so `install`, `update` and `reinstall` all run the same command — they differ
 * only in what the card shows the user — and `remove` runs its uninstaller.
 */
export type CuaDriverOperation = 'install' | 'update' | 'reinstall' | 'remove';

/**
 * What this machine has of the external `cua-driver` the `cua` desktop driver hands its
 * calls to (service/desktop/cuaRuntime.ts). Offline: no field here costs a network round trip.
 */
export interface CuaDriverStatus {
  /** True when an executable was found — `path` says which. */
  installed: boolean;
  /** Absolute path of the executable that will be started, when one was found. */
  path?: string;
  /** Version it reported; absent when it would not say. */
  version?: string;
  /** True when beeCode can run the official installer here (bash + curl, or PowerShell). */
  canManage: boolean;
  /** True while an operation is running. */
  busy: boolean;
  running?: CuaDriverOperation;
  /** Where the official installer puts the executable on this platform. */
  installDir: string;
  /** The one-liner upstream prints, for a terminal install. */
  installCommand: string;
  /** One line Settings can show as-is. */
  summary: string;
}

/** One output line of a running install, update, reinstall or remove. */
export interface CuaDriverProgress {
  operation: CuaDriverOperation;
  line: string;
}

/**
 * What an operation left behind: the state the machine reached, and the last lines that led
 * there. `ok` is false when the script failed *or* when it exited 0 without reaching the state
 * it claims — a reinstall over a download that never arrived.
 */
export interface CuaDriverOperationResult {
  operation: CuaDriverOperation;
  ok: boolean;
  /** What the machine has now — the status after the run. */
  status: CuaDriverStatus;
  /** The last lines the installer or uninstaller printed. */
  output?: string[];
  /** Why it failed: a non-zero exit, or a script that did not reach the state it claims. */
  error?: string;
}

/** One local toolchain component as Settings shows it. */
export interface MediaToolchainState {
  id: string;
  label: string;
  purpose: string;
  summary: string;
  /** `bundled` travels with the installer; `first-run` is installed on demand. */
  delivery: string;
  license: { name: string; redistributable: boolean; note: string };
  executable?: string;
  source?: 'bundled' | 'installed' | 'system';
  ready: boolean;
  downloadBytes: number;
  /** Weight files it loads: how many it needs, how many are on disk, bytes still to fetch. */
  models: { total: number; present: number; bytes: number };
  pinned: boolean;
  missing?: string;
}

/** Progress of a first-run install, streamed while it runs. */
export interface MediaToolchainProgress {
  id: string;
  stage: 'download' | 'verify' | 'extract' | 'done' | 'failed';
  received?: number;
  total?: number;
  message?: string;
}

/** The result of installing one component. */
export interface MediaToolchainInstallResult {
  id: string;
  ok: boolean;
  executable?: string;
  files: number;
  /** True when the archive matched the hash the manifest pinned. */
  verified: boolean;
  error?: string;
}

/**
 * Ceilings on the two voice payloads that cost money (docs/voice-mode.md). Both ends enforce
 * them: the renderer stops the recorder at the clip limit so a microphone nobody stopped
 * cannot spend by accident, and the service refuses anything over either limit *before* it
 * buffers the clip or calls a provider — so a client that is not this renderer cannot spend
 * without bound either.
 */
export const VOICE_MAX_CLIP_SECONDS = 90;
/**
 * Base64 characters, so 3 MiB of audio — well under the 25 MB upload cap. A clip arrives as
 * 16-bit PCM WAV at 16 kHz mono (32 kB/s), so the 90-second ceiling above costs 2.88 MB, or
 * 3.84 M characters encoded: the renderer's self-stop always lands under this refusal line.
 */
export const VOICE_MAX_AUDIO_BASE64 = 4 * 1024 * 1024;
/** Characters of speakable text, far above the renderer's own 1400-character sentence cut. */
export const VOICE_MAX_SPEAK_CHARS = 4000;
/**
 * How long a voice name may be. A voice is a word ("alloy", "nova"), never a sentence: the
 * composer's picker sends one with every line, and the service refuses anything else before
 * a provider call, so a stored value cannot turn into an instruction on a paid endpoint.
 */
export const VOICE_MAX_NAME_CHARS = 40;

/**
 * How `secrets.json` (API keys, the portal password, knowledge secrets) is protected at rest,
 * as the service sees it. Computed on every `config.get`; the renderer prints one line from it
 * and offers no switch — this is not a preference.
 */
export interface SecretsState {
  /** True when every value in the file is sealed with the wallet key. */
  sealed: boolean;
  /** Why it is not sealed, phrased as a clause after "not sealed — ". */
  reason?: string;
  /** Where an unreadable file was moved out of the way, when it was. */
  quarantine?: string;
}

/**
 * Audit trail settings (src/service/audit.ts). The trail itself is hash-chained and
 * rotated to dated files; this only bounds how many rotated files survive.
 */
export interface AuditConfig {
  /** Rotated `audit-YYYYMMDD.jsonl` files kept beside the live file. The newest survives. */
  retainedFiles: number;
}

export interface BeeCodeConfig {
  version: number;
  models: ModelPreset[];
  defaultModelId: string;
  /**
   * The state of the credential store, filled in by the service on the way out. Never
   * persisted: `config.set` drops it before the config is normalized.
   */
  secretsState?: SecretsState;
  /** How long the audit trail keeps its rotated files. */
  audit: AuditConfig;
  service: ServiceConfig;
  agent: AgentConfig;
  desktop: DesktopConfig;
  browser: BrowserConfig;
  subagents: SubagentConfig;
  /** External MCP servers whose tools are exposed to the agent. */
  mcpServers: Record<string, McpServerConfig>;
  skills: SkillsConfig;
  /** Durable agent memory (docs/notestore.md). */
  memory: MemoryConfig;
  plugins: PluginsConfig;
  /** Independent telemetry review and session retention (docs/housekeeping.md). */
  housekeeping: HousekeepingConfig;
  /** Speech, image and video capabilities — ASR, TTS, image, video (docs/media.md). */
  media: MediaConfig;
  workspace: WorkspaceConfig;
  features: FeaturesConfig;
  /** Tools the user switched off (Settings → Tools). */
  tools: ToolsConfig;
  /** Remote LLM access portal the key and endpoint are read from. */
  portal: LlmPortalConfig;
  /**
   * Where the Skill & MCP gallery comes from. Absent keeps the built-in default: the published
   * ai-skill-gallery snapshot — the catalog sites are never read while the app runs.
   */
  gallery?: GalleryConfig;
}

/**
 * The Skill & MCP gallery source.
 *
 * `origin` points at an `ai-skill-gallery` snapshot — `npm run serve` from that repo locally, or
 * the published one. A snapshot is one cached request against a finished catalog, and it is the
 * only source: `agenticskills.io` and `skills.sh` are never read while the app runs.
 */
export interface GalleryConfig {
  /** Snapshot origin, `scheme://host[:port][/path]`. Empty means the published snapshot. */
  origin: string;
}

/* ------------------------------------------------------------ mcp & skills */

/** One external MCP server. Disabled servers are listed but never started. */
export interface McpServerConfig {
  enabled: boolean;
  /** `stdio` spawns `command`; `http` speaks streamable HTTP to `url`. */
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  /** Extra environment variables for the stdio child, merged over process.env. */
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** Per-request timeout in milliseconds (default 30000). */
  timeoutMs: number;
  /**
   * opt-in. A server grades its own homework: `annotations.readOnlyHint` decides whether
   * approval is skipped, and that is a fair trade for a server that reads tickets. It is not a
   * fair trade for one that moves the mouse, so a server whose tools look like a desktop driver
   * loses that shortcut unless the user writes this flag by hand (see `shared/mcpDesktop.ts`).
   */
  trustReadOnlyHint?: boolean;
}

/** A tool exposed by an MCP server, as registered in beeCode's tool registry. */
export interface McpToolInfo {
  server: string;
  /** Tool name as the server publishes it. */
  name: string;
  /** Registered tool name (`mcp__<server>__<tool>`). */
  tool: string;
  description: string;
  mutating: boolean;
}

export interface McpServerStatus {
  name: string;
  enabled: boolean;
  transport: 'stdio' | 'http';
  state: 'starting' | 'connected' | 'error' | 'disabled';
  /** Server identity reported during `initialize`. */
  serverName?: string;
  version?: string;
  tools: McpToolInfo[];
  error?: string;
  /** True when the tool list looks like a desktop driver — see `shared/mcpDesktop.ts`. */
  desktop?: boolean;
  /** The one-line reason for `desktop`, shown on the server card. */
  notice?: string;
}

/** A SKILL.md playbook found on disk. */
export interface SkillInfo {
  name: string;
  description: string;
  /** `user` = ~/.beecode/skills, `project` = the workspace or a configured dir. */
  source: 'user' | 'project';
  path: string;
  /** Files its instructions point at that are not installed — an incomplete package. */
  missing?: string[];
  /** Where the instructions came from: the install URL, or the dropped file name. */
  installedFrom?: string;
  /** ISO instant the skill was installed. */
  installedAt?: string;
}

/** What a plugin may reach outside its own state; declared in its manifest. */
export type PluginPermission =
  | 'files:read'
  | 'files:write'
  | 'pdf:view'
  | 'pdf:render'
  | 'llm:invoke'
  | 'desktop:capture';

export interface PluginsConfig {
  /** Master switch: off registers no plugin tools at all. */
  enabled: boolean;
  /** Load plugins from `dirs`. Off keeps only the bundled starters. */
  allowExternal: boolean;
  /** Plugin roots; relative paths resolve against the working directory. Empty = ~/.beecode/plugins. */
  dirs: string[];
  /** Plugin ids that are loaded but left inactive. */
  disabled: string[];
}

export interface PluginToolInfo {
  name: string;
  description: string;
  mutating: boolean;
}

/**
 * Answer to `plugin.install`: what a dropped folder or archive added.
 *
 * The install copies files into the plugin root and the service reloads the host, so
 * `plugins` is the authoritative catalogue — the renderer never has to ask again.
 */
export interface PluginInstallResult {
  /** Plugin ids written under the plugin root. */
  installed: string[];
  /** Sources the service refused, each with the reason, so the card can name them. */
  skipped: { path: string; reason: string }[];
  /** True when the install switched `plugins.allowExternal` on to let them load. */
  allowExternal: boolean;
  plugins: PluginInfo[];
}


export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  author?: string;
  /** `builtin` ships with the build; `user` comes from a plugin directory. */
  source: 'builtin' | 'user';
  /** Directory a user plugin was loaded from. */
  path?: string;
  enabled: boolean;
  permissions: PluginPermission[];
  tools: PluginToolInfo[];
  /** Set when discovery or activation failed. */
  error?: string;
}

export interface SkillsConfig {
  enabled: boolean;
  /** Extra skill roots; relative paths resolve against the working directory. */
  dirs: string[];
  /** Cap on a single skill file, in bytes. */
  maxBytes: number;
}

/** What one server verification actually saw, so a failure can be explained instead of implied. */
export interface McpVerifyResult {
  name: string;
  ok: boolean;
  state: 'connected' | 'error';
  /** `serverInfo.name` the child announced, once it got as far as answering the handshake. */
  serverName?: string;
  version?: string;
  tools: McpToolInfo[];
  /** One-line reason when the spawn or the handshake failed. */
  error?: string;
  /** Last lines the child wrote to stderr — usually the real cause. */
  stderr: string[];
  durationMs: number;
}

/** `mcp.add`: where the definition landed and how the server list looks now. */
export interface McpAddResult extends McpListResult {
  name: string;
  /** True when a server of that name already existed and was replaced. */
  overwritten: boolean;
}

/** `mcp.fromSnippet`: a pasted `{"mcpServers": {...}}` snippet, ready to review. */
export interface McpSnippetResult {
  name: string;
  server: McpServerConfig;
  /** Env keys still holding a page placeholder — the wizard has to ask for a value. */
  unresolvedEnv: string[];
}

export interface McpListResult {
  servers: McpServerStatus[];
}

/** `mcp.remove`: the server that was dropped and the list without it. */
export interface McpRemoveResult extends McpListResult {
  removed: string;
}

export interface SkillListResult {
  skills: SkillInfo[];
}

export interface SkillReadResult {
  skill: SkillInfo;
  content: string;
}

/**
 * A playbook the renderer saves back with `skill.author`. The renderer names the skill, never
 * the file: the service resolves the name against its own scan, so only a playbook inside a
 * scanned root can be written.
 */
export interface SkillAuthorInput {
  name: string;
  /** The markdown playbook — the same body `skill.read` handed out, front matter excluded. */
  body: string;
  /** Replace the one-line summary; the existing description stays when omitted. */
  description?: string;
}

export interface SkillAuthorResult {
  skill: SkillInfo;
  /** The body as stored. Front matter stays the service's business. */
  content: string;
  /** True when the name was new and the skill was created in the user root. */
  created: boolean;
  skills: SkillInfo[];
}

/**
 * A skill to install: the text of a `SKILL.md`, the base64 of a ZIP that carries one or
 * more skill folders, an `https://` URL the service downloads and installs the same way, or a
 * pasted install line (`npx skills add owner/repo@slug`) the service resolves to one of those.
 */
export interface SkillInstallInput {
  /**
   * A pasted install line, e.g. `npx skills add owner/repo@slug`. The service reads the repo
   * and the skill out of it (`shared/skillCommand`) and installs the first `SKILL.md` candidate
   * the gallery resolver finds, so the card takes the page's own recipe as well as a link.
   */
  command?: string;
  fileName?: string;
  /** Markdown body of a dropped `SKILL.md`. */
  text?: string;
  /** Base64 of a dropped `.zip` archive. */
  base64?: string;
  /**
   * `https://` URL of a `SKILL.md` or a skill `.zip`. The service downloads it and installs
   * it exactly like a dropped file; `http://` is accepted for a loopback host only.
   */
  url?: string;
}

export interface SkillInstallResult {
  skills: SkillInfo[];
  /** Folder names written under `<home>/skills`. */
  installed: string[];
  /** Loud notes from the install: a package whose referenced files are missing. */
  warnings?: string[];
}

/* ------------------------------------------------------------------ gallery */

/** Which half of the MCP & Skills gallery an entry belongs to. */
export type GalleryKind = 'skill' | 'mcp';

/** The catalog an entry was published from. Attribution only — the entry is served by the snapshot. */
export type GallerySource = 'agenticskills' | 'skills.sh' | 'beecode';

/**
 * One catalog entry. Ids are `skill:<slug>` or `mcp:<slug>` for agenticskills.io, and
 * `skill:skills.sh/<owner>/<repo>/<skill>` for skills.sh — the prefix keeps one id space.
 */
export interface GalleryItem {
  id: string;
  kind: GalleryKind;
  slug: string;
  name: string;
  /** One-line summary, filled in from the snapshot's catalog bucket. */
  summary?: string;
  /** Canonical page on the catalog the entry came from. */
  url: string;
  /** Which catalog the entry was published from; `agenticskills` when absent. */
  source?: GallerySource;
}

export interface GalleryListResult {
  /** Echo of the catalog this response covers, when the request named one. */
  source?: GallerySource;
  /** Served from the on-disk catalog instead of a fetch. */
  cached?: boolean;
  /** A refresh runs behind this response: ask again shortly for the fresh rows. */
  refreshing?: boolean;
  items: GalleryItem[];
  /** How many entries matched, before the result was capped for the wire. */
  total?: number;
  /** When the catalog was last read (ISO-8601). */
  fetchedAt: string;
  /** True when a refresh failed and the previous catalog is being served. */
  stale?: boolean;
  error?: string;
  /** The bucket these rows came from: `all` when the request named none. */
  category?: string;
  /** Every bucket the catalog publishes, so the card can paint its chips. */
  categories?: GalleryCategory[];
  /** Where this window starts, so the card can ask for the next one. */
  offset?: number;
}

/**
 * One browse bucket the snapshot publishes: the label of the chip and how much sits behind it.
 * Counts are for the whole snapshot, not for a search result.
 */
export interface GalleryCategory {
  id: string;
  label: string;
  items: number;
  skills: number;
  mcp: number;
}

/**
 * A catalog read in flight. The card paints a bar from it, so the numbers are bytes where bytes
 * are known and a step count where they are not (an install writes file after file).
 */
export interface GalleryProgress {
  /** Which kind of download this is. */
  phase: 'catalog' | 'install';
  /** `manifest`, `categories`, `all`, a category id — or the entry id for an install. */
  scope: string;
  /** What the user is waiting for, in words. */
  label: string;
  received: number;
  /** Absent when the length is not known up front. */
  total?: number;
  /** 0–100, when `total` is known. */
  percent?: number;
  done: boolean;
  error?: string;
}

/** A copy-pastable MCP server definition lifted from a gallery page. */
export interface GalleryMcpConfig {
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
}

/** One entry, read from its own gallery page. */
export interface GalleryDetail {
  item: GalleryItem;
  name: string;
  summary: string;
  description: string;
  author?: string;
  /** The upstream repository, when the page names one (`owner/repo`). */
  repo?: string;
  /** The command the site prints, e.g. `npx skills add owner/repo@slug`. */
  installCommand?: string;
  /** The skill folder inside `repo`, taken from the page's own copy recipe. */
  skillPath?: string;
  /** Every `SKILL.md` the page links in `repo`: a collection entry lists all of its members. */
  skillFiles?: string[];
  /** Raw `SKILL.md` of a skill whose upstream repository is known. */
  skillUrl?: string;
  /** The first lines of that `SKILL.md`, so a wizard can show what will land. */
  skillPreview?: string;
  /** A verified server definition, when an MCP page carries one. */
  mcp?: GalleryMcpConfig;
}

/**
 * What an install did: a skill was written under `<home>/skills`, an MCP server was added to
 * the config and started, or the entry has no machine-readable definition — in which case the
 * caller gets the site link and the command the site prints, and nothing is written.
 *
 * `confirm` is the collection gate: the entry would write several skills at once, so nothing was
 * written and the caller has to ask again with `confirm: true` before anything lands.
 */
export type GalleryInstallResult =
  | { kind: 'skill'; installed: string[]; warnings?: string[]; skills: SkillInfo[] }
  | {
      kind: 'mcp';
      server: string;
      servers: McpServerStatus[];
      /** False when the definition was saved but never completed the handshake. */
      verified: boolean;
      verify: McpVerifyResult;
    }
  | { kind: 'manual'; reason: string; url: string; installCommand?: string }
  | { kind: 'confirm'; count: number; files: string[]; declared: number };


/** Answer to `skill.remove`: what went away and what is left. */
export interface SkillRemoveResult {
  /** Absolute path that was deleted — the skill folder, or a flat `.md` file. */
  removed: string;
  /** The re-scanned list, so the caller never has to read the folders again. */
  skills: SkillInfo[];
}

/** Answer to `skill.promote`: the global copy the project skill was written to. */
export interface SkillPromoteResult {
  /** The skill name as the service resolved it (already slugged). */
  name: string;
  /** Absolute path of the global `SKILL.md` the copy was written to. */
  path: string;
  /** The re-scanned list, so the caller never has to read the folders again. */
  skills: SkillInfo[];
}


/* ---------------------------------------------------------------- scheduler */

/** How a schedule repeats. `once` fires at `at` and then disables itself. */
export type ScheduleKind = 'once' | 'interval' | 'daily' | 'weekly';

/**
 * A user-defined agent run on a timer. The same shape backs the chat tool, the RPC
 * surface and the Scheduler panel, so a schedule edited in either place stays one object.
 */
export interface Schedule {
  id: string;
  name: string;
  /** Prompt enqueued as the first user message of the run's session. */
  prompt: string;
  kind: ScheduleKind;
  /** ISO timestamp — `once` only. */
  at?: string;
  /** Minutes between runs — `interval` only. */
  everyMinutes?: number;
  /** Local wall-clock time `HH:MM` — `daily` and `weekly`. */
  time?: string;
  /** Weekdays 0 = Sunday … 6 = Saturday — `weekly` only. */
  days?: number[];
  /** Mode the scheduled session starts in. */
  mode: AgentMode;
  /** Working directory override; unset means the configured workspace. */
  cwd?: string;
  /**
   * Shell prefixes this job may run *without* an approval card, on top of the policy's
   * `autoRun` tier — treated exactly like an `autoRun` entry, for this run only.
   *
   * Hand-written into `scheduler.json`: no tool and no panel writes it, so nothing the model
   * emits can reach it. An unattended run that has to widen the policy is a decision the user
   * makes on purpose, for one job.
   */
  grants?: string[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
  /** Forward-looking fire time; undefined once a `once` schedule has fired. */
  nextRunAt?: string;
  runCount: number;
  /** Short outcome of the last run ("started session …", "error: …", "missed"). */
  lastResult?: string;
}

/** Create/update payload: an `id` means update, no `id` means create. */
export interface ScheduleInput {
  id?: string;
  /** Required on create. */
  name?: string;
  /** Required on create. */
  prompt?: string;
  /**
   * Timing rule — `once:2025-04-01 09:00`, `every:30m`, `daily:09:00` or
   * `weekly:mon,thu@17:30`. Required on create; omit on update to keep the current rule.
   */
  when?: string;
  mode?: AgentMode;
  cwd?: string;
  /** Only the file editor sets this — the model-facing schedule tool does not accept it. */
  grants?: string[];
  enabled?: boolean;
}

/* ---------------------------------------------------------------- RPC types */

export interface ServiceHealth {
  ok: boolean;
  version: string;
  pid: number;
  platform: NodeJS.Platform;
  startedAt: string;
  transport: 'stdio' | 'http';
  desktopDriver: string;
  tools: number;
  sessions: number;
}

export interface HelloResult {
  protocol: number;
  health: ServiceHealth;
}

/**
 * How a prompt submitted while a turn is running reaches the agent. `steer` folds it into that
 * turn at the next step boundary, `queue` waits for the turn to finish and `auto` steers when a
 * turn is running and queues when the session is idle.
 */
export type PromptDelivery = 'auto' | 'steer' | 'queue';

export interface PromptArgs {
  /**
   * Pictures that belong with the text — today the crops from the internal browser's
   * marked-area feedback. They travel to the model as image parts rather than as paths,
   * so a vision model sees them without a file-read round trip first.
   */
  images?: PromptImage[];
  /** How a message sent while the session is busy is delivered; omitted means `auto`. */
  delivery?: PromptDelivery;
  sessionId: string;
  text: string;
  /**
   * Absolute paths the user attached. They are not copied anywhere: the agent is told
   * about them so it can read them with the file tools, and they are echoed on the user
   * transcript entry.
   */
  attachments?: string[];
}

export interface ApprovalResponse {
  approvalId: string;
  decision: 'allow' | 'allow-session' | 'deny';
  reason?: string;
}

export interface DelegateArgs {
  parentSessionId: string;
  agent: string;
  task: string;
  cwd?: string;
}

/**
 * A slate is a document the agent writes for the app to render in its own tab, next to
 * the chat. The kind is fixed at creation — the version file's extension follows it — and
 * `current` is the version the app shows; an older one can be pinned in the UI.
 */
export type SlateKind = 'markdown' | 'html' | 'csv';

/**
 * Content lines a fenced html / svg block needs before the transcript hands it to a
 * slate instead of printing it inline. Below this a snippet stays a code block: five
 * lines are quicker to read where they are than to open in a tab.
 */
export const SLATE_AUTO_PROMOTE_MIN_LINES = 40;

/**
 * The store's hard limits, shared so the renderer can show how close a slate is: these
 * are refuse-not-prune caps, so the UI has to warn before the agent hits one.
 */
export const SLATE_LIMITS = {
  /** Bytes in one version file. */
  versionBytes: 2 * 1024 * 1024,
  /** Versions one slate may hold. */
  versions: 50,
  /** Slates one session may hold. */
  slates: 100,
} as const;

/**
 * A fenced block large enough to become a slate, still arriving. Emitted as
 * `slate.delta` while the model writes so a pane can follow the document without the
 * tab being torn down and rebuilt on every chunk.
 */
export interface SlateDelta {
  sessionId: string;
  /** The assistant entry the block is streaming into; the live tile is keyed by it. */
  entryId: string;
  title: string;
  kind: SlateKind;
  /** The block so far, without its fences. */
  text: string;
  lines: number;
  /** True once the closing fence arrived; `slate.update` supersedes the tile next. */
  done: boolean;
}

/** One append-only version file of a slate. `n` is 1-based and matches the NNN prefix. */
export interface SlateVersionInfo {
  n: number;
  file: string;
  bytes: number;
  createdAt: string;
  /** Absolute path of the version file, so the UI can open it as a document tab. */
  path: string;
  /**
   * What this version was built from, as references only (no payloads). Absent when the
   * version was written without one — slates promoted from a fenced block have none.
   */
  recipe?: SlateRecipeStep[];
  /**
   * The form this version accepts, if any. Present means the live page may post to its own
   * `<url>/submit` and `connect-src` carries 'self'.
   */
  submit?: SlateSubmitSchema;
}

/** What the transcript card and the slate gallery need: identity plus the version list. */
export interface SlateSummary {
  id: string;
  title: string;
  kind: SlateKind;
  current: number;
  versions: SlateVersionInfo[];
  createdAt: string;
  updatedAt: string;
  /** Origins an `html` slate may reach. Never a wildcard. */
  origins?: string[];
  /** True when the sandboxed live host may run this slate's own scripts (Tier B). */
  live?: boolean;
  /**
   * Where the slate lives: `session` while it is a draft the agent is still writing,
   * `workspace` once it was promoted into an app every session can open.
   */
  scope?: SlateScope;
  /** When it left its session (workspace apps only). */
  promotedAt?: string;
  /** Absolute folder of a workspace app; absent for a session draft. */
  appPath?: string;
}

/**
 * A slate is written for one session and may be promoted into an app of the workspace.
 * The scope says which of the two it is — it is a location, not a permission.
 */
export type SlateScope = 'session' | 'workspace';

/** What `slate.package` wrote: the archive, where it landed and what it holds. */
export interface SlatePackage {
  id: string;
  title: string;
  /** The version the archive's entry file holds. */
  version: number;
  /** Absolute path of the .zip. */
  path: string;
  bytes: number;
  /** Archive-relative file names, in the order they were written. */
  files: string[];
}

/** One rendered version, as `slate.read` returns it. */
export interface Slate extends SlateSummary {
  version: SlateVersionInfo;
  /** Absolute path of the rendered version file. */
  path: string;
  content: string;
}

/**
 * The slate a tool result points at. Carried on the transcript entry (so a resumed session
 * still shows its card) and on the `slate.update` event (so the gallery refreshes).
 */
export interface SlateRef {
  id: string;
  title: string;
  kind: SlateKind;
  version: number;
  versions: number;
}

/** Client → service request table. Keys are the JSON-RPC method names. */
export interface RpcRequests {
  'plugin.list': { params: Record<string, never>; result: { plugins: PluginInfo[] } };
  'plugin.reload': { params: Record<string, never>; result: { plugins: PluginInfo[] } };
  'plugin.setEnabled': { params: { id: string; enabled: boolean }; result: { plugins: PluginInfo[] } };
  'plugin.install': { params: { paths: string[] }; result: PluginInstallResult };

  'app.hello': { params: { clientVersion: string }; result: HelloResult };
  'workspace.state': { params: Record<string, never>; result: WorkspaceState };
  'workspace.set': { params: { path: string }; result: WorkspaceState };
  'workspace.forget': { params: { path: string }; result: WorkspaceState };
  /**
   * The folders the renderer's viewers and "Open in Explorer" may touch. The Files tab
   * follows the session it belongs to, and a session's folder is not always the app
   * workspace, so the host asks the service instead of trusting a renderer path.
   */
  'workspace.browseRoots': { params: Record<string, never>; result: { roots: string[] } };
  'knowledge.add': { params: { path: string; label?: string }; result: WorkspaceState };
  'knowledge.addSource': {
    params: {
      kind: KnowledgeRemoteKind;
      url: string;
      label?: string;
      ref?: string;
      username?: string;
      /** Write-only: kept in the secrets file, never echoed back in WorkspaceState. */
      password?: string;
      /** Safe Wallet entry holding the credentials; replaces `username`/`password`. */
      auth?: string;
    };
    result: WorkspaceState;
  };
  /** Every Safe Wallet entry, without its secret values. */
  'wallet.list': { params: Record<string, never>; result: { entries: WalletEntryView[] } };
  'wallet.save': { params: WalletEntryInput; result: { entries: WalletEntryView[]; id: string } };
  'wallet.remove': { params: { id: string }; result: { entries: WalletEntryView[] } };
  /** Resolve the entry's credentials once, to see that they work before a remote uses them. */
  'wallet.test': { params: { id: string }; result: WalletTestResult };
  /**
   * Start an assisted Microsoft 365 sign-in: the user is shown a short code, signs in on
   * Microsoft's own page, and ends up with a Safe Wallet entry without typing a credential.
   */
  'sharepoint.signInStart': { params: { tenantId?: string; clientId?: string }; result: MicrosoftSignInPrompt };
  /** Poll a pending sign-in; `done` creates the Safe Wallet entry and returns it. */
  'sharepoint.signInPoll': { params: { flowId: string }; result: SharePointSignInPoll };
  /** Re-mirror one remote source, or every one when no path is given. */
  'knowledge.sync': { params: { path?: string }; result: WorkspaceState };
  'knowledge.remove': { params: { path: string }; result: WorkspaceState };
  'knowledge.rename': { params: { path: string; label: string }; result: WorkspaceState };
  'knowledge.mkdir': { params: { path: string; name: string }; result: { path: string } };
  'knowledge.copy': {
    params: { from: string; to: string; overwrite?: boolean };
    result: { path: string };
  };
  'fs.list': { params: { path?: string; sessionId?: string }; result: FsListing };
  'fs.read': { params: { path: string; sessionId?: string }; result: FsFile };
  'goal.set': { params: { sessionId: string; text: string }; result: SessionSnapshot };
  'goal.clear': { params: { sessionId: string }; result: SessionSnapshot };
  'todo.list': { params: { sessionId: string }; result: { todos: TodoItem[] } };
  'agents.detect': { params: { probe?: boolean }; result: { agents: AgentInfo[] } };
  'agents.save': { params: { agents: CliAgentEntry[] }; result: { agents: AgentInfo[] } };
  'service.health': { params: Record<string, never>; result: ServiceHealth };
  'service.shutdown': { params: Record<string, never>; result: { stopping: true } };
  'mcp.list': { params: Record<string, never>; result: McpListResult };
  'mcp.reload': { params: Record<string, never>; result: McpListResult };
  'mcp.add': {
    params: { name: string; server: McpServerConfig };
    result: McpAddResult;
  };
  'mcp.verify': { params: { name: string }; result: McpVerifyResult };
  'mcp.remove': { params: { name: string }; result: McpRemoveResult };
  'mcp.fromSnippet': {
    params: { snippet: string; name?: string };
    result: McpSnippetResult;
  };
  'skill.list': { params: { cwd?: string }; result: SkillListResult };
  'skill.reload': { params: { cwd?: string }; result: SkillListResult };
  'skill.read': { params: { name: string; cwd?: string }; result: SkillReadResult };
  'skill.author': {
    params: SkillAuthorInput & { cwd?: string };
    result: SkillAuthorResult;
  };
  'skill.install': { params: SkillInstallInput; result: SkillInstallResult };
  'gallery.list': {
    params: {
      query?: string;
      kind?: GalleryKind;
      source?: GallerySource;
      refresh?: boolean;
      /** A category id from a previous response; `all` (or nothing) is the whole snapshot. */
      category?: string;
      /** How many rows to hand over. The card pages through a bucket with `offset`. */
      offset?: number;
      limit?: number;
    };
    result: GalleryListResult;
  };
  'gallery.detail': { params: { id: string }; result: GalleryDetail };
  'gallery.install': {
    params: { id: string; cwd?: string; confirm?: boolean };
    result: GalleryInstallResult;
  };
  'skill.remove': { params: { name: string; cwd?: string }; result: SkillRemoveResult };
  'skill.promote': {
    params: { name: string; cwd?: string; overwrite?: boolean };
    result: SkillPromoteResult;
  };

  'session.list': { params: Record<string, never>; result: SessionSummary[] };
  'session.create': {
    params: { title?: string; cwd?: string; mode?: AgentMode; model?: string; parentSessionId?: string };
    result: SessionSnapshot;
  };
  'session.get': { params: { sessionId: string }; result: SessionSnapshot };
  /**
   * Record that the user opened a session. The only honest signal for "sessions the user
   * does not open anymore" — housekeeping's archive proposals are built on it.
   */
  'session.touch': { params: { sessionId: string }; result: { openedAt: string } };
  /**
   * Branch a session: a new session seeded with a copy of its transcript and titled after
   * it. The result carries `forkOf`, which threads it under the parent in the rail.
   */
  'session.fork': { params: { sessionId: string; title?: string }; result: SessionSnapshot };
  'session.delete': { params: { sessionId: string }; result: { deleted: true } };
  'session.prompt': { params: PromptArgs; result: { accepted: boolean; steered: boolean } };
  'session.abort': { params: { sessionId: string }; result: { aborted: boolean } };
  'session.setMode': { params: { sessionId: string; mode: AgentMode }; result: SessionSummary };
  /**
   * Switch preset and, optionally, the model inside it. An empty modelName clears a
   * previously picked model so the preset's configured one applies again.
   */
  'session.setModel': {
    params: { sessionId: string; model: string; modelName?: string };
    result: SessionSummary;
  };
  'session.setCwd': { params: { sessionId: string; cwd: string }; result: SessionSummary };
  'approval.respond': { params: ApprovalResponse; result: { ok: true } };
  'policy.get': { params: Record<string, never>; result: PolicyDocument };
  'policy.set': { params: { policy: PolicyDocument }; result: PolicyDocument };
  /** Every model reachable from the configured providers, grouped by preset. */
  'models.catalog': { params: Record<string, never>; result: ModelCatalog };

  'models.list': {
    params: { presetId?: string; provider?: string; baseUrl?: string; apiKeyEnv?: string; apiKey?: string };
    result: {
      models: string[];
      /**
       * Input/output modalities per model id, when the catalogue declares them. The media rows
       * read this to find a model whose id names no media family (OpenRouter's audio models).
       */
      modalities?: Record<string, ModelModalities>;
      warning?: string;
    };
  };
  /**
   * Portal connection state: whether a key was read from the LLM access portal and which
   * models it offers. Read-only and key-free — safe to render in Settings.
   */
  'portal.status': { params: Record<string, never>; result: LlmPortalStatus };
  /**
   * Sign in to the portal now. `password` is write-only and moves to `secrets.json`, so the
   * next start re-reads the key without asking again; omitting it reuses the stored one.
   */
  'portal.sync': {
    params: { email?: string; origin?: string; password?: string };
    result: LlmPortalStatus;
  };
  /**
   * The provider sign-ins beeCode knows, with who is signed in to each. Read-only and
   * token-free — a token never leaves the service.
   */
  'login.list': { params: Record<string, never>; result: LoginProviderInfo[] };
  /** Open a sign-in: the browser page to visit, and the code to type when there is one. */
  'login.start': { params: { provider: LoginProviderId }; result: LoginPrompt };
  'login.poll': { params: { flowId: string }; result: LoginPollResult };
  /**
   * Finish a PKCE sign-in with the code the provider's callback redirected to. `code` is the
   * whole callback URL or just the code, as the user copied it out of the address bar.
   */
  'login.complete': { params: { flowId: string; code: string }; result: LoginPollResult };
  'login.cancel': { params: { flowId: string }; result: { cancelled: boolean } };
  /** Forget a stored token. The next request that needs it fails like an unset API key. */
  'login.signOut': { params: { provider: LoginProviderId }; result: { signedIn: boolean } };
  'config.get': { params: Record<string, never>; result: BeeCodeConfig };
  'config.set': { params: { config: BeeCodeConfig }; result: BeeCodeConfig };
  'audit.list': { params: { limit?: number }; result: AuditEntry[] };
  /** Walk the audit chain: is the trail still exactly what was written? */
  'audit.verify': { params: Record<string, never>; result: AuditVerifyResult };
  'agents.list': { params: Record<string, never>; result: AgentInfo[] };
  'subagent.list': { params: Record<string, never>; result: SubagentRunInfo[] };
  'subagent.cancel': { params: { runId: string }; result: { cancelled: boolean } };
  'tools.list': { params: Record<string, never>; result: ToolInfo[] };
  'scheduler.list': { params: Record<string, never>; result: { schedules: Schedule[] } };
  'scheduler.save': {
    params: ScheduleInput;
    result: { schedule: Schedule; schedules: Schedule[] };
  };
  'scheduler.remove': { params: { id: string }; result: { schedules: Schedule[] } };
  /** The last housekeeping report, plus when it will run next. */
  'housekeeping.get': { params: Record<string, never>; result: HousekeepingState };
  /** Run the housekeeping pass now, regardless of the timer. */
  'housekeeping.run': { params: { local?: boolean }; result: HousekeepingState };
  /** Apply one recommendation through the normal policy path. */
  'housekeeping.apply': {
    params: { id: string };
    result: { applied: boolean; report: HousekeepingReport; reason?: string };
  };
  'housekeeping.dismiss': {
    params: { id: string };
    result: { dismissed: boolean; report: HousekeepingReport };
  };
  /** Undo a dismissal: the count goes back to zero and a buried row returns to the list. */
  'housekeeping.undismiss': { params: { id: string }; result: HousekeepingState };
  /** Archive the sessions the report proposed (or a subset of them). */
  'housekeeping.archive': {
    params: { ids?: string[] };
    result: HousekeepingArchiveResult & { report: HousekeepingReport };
  };
  /** Restore one archived session from the zip. */
  'housekeeping.restore': { params: { sessionId: string }; result: { restored: boolean } };
  'scheduler.run': { params: { id: string }; result: { sessionId: string } };

  'slate.list': { params: { cwd?: string; sessionId?: string }; result: { slates: SlateSummary[] } };
  /**
   * A live slate posting its own form back to the app. Called by the live host, never by
   * the agent: one endpoint, one payload shape, and no answer beyond ok/errors.
   */
  'slate.submit': {
    params: {
      sessionId: string;
      id: string;
      version: number;
      submissionId: string;
      payload: unknown;
      cwd?: string;
    };
    result:
      | { ok: true; submission: SlateSubmission; total: number }
      | { ok: false; errors: SlateSubmitError[] };
  };
  /** What the sink holds, oldest first. Read by the slate_submissions tool. */
  'slate.submissions': {
    params: { id: string; since?: number; cwd?: string; sessionId?: string };
    result: { submissions: SlateSubmission[] };
  };
  'slate.diff': {
    params: { id: string; from?: number; to?: number; cwd?: string; sessionId?: string };
    result: SlateDiff;
  };
  /**
   * The user's own consent switch for a live slate: run its scripts in the sandboxed host or
   * not, and which origins those scripts may call. The agent cannot reach this RPC — it may
   * only *propose* origins when it creates a slate, where the approval card prints them.
   */
  'slate.live': {
    params: { id: string; enabled: boolean; origins?: string[]; cwd?: string; sessionId?: string };
    result: { slate: SlateSummary };
  };
  'slate.read': {
    params: { id: string; version?: number; cwd?: string; sessionId?: string };
    result: Slate;
  };
  /** Without `version` the whole slate goes; with one, just that version file. */
  'slate.remove': {
    params: { id: string; version?: number; cwd?: string; sessionId?: string };
    result: { slates: SlateSummary[]; removedSlate?: boolean; removedVersion?: number };
  };
  /**
   * Promote a slate to an app of the workspace: the folder moves out of the session into
   * the workspace's app store, so it survives the session and every session can open it.
   */
  'slate.promote': {
    params: { id: string; version?: number; cwd?: string; sessionId?: string };
    result: { slate: SlateSummary; appPath: string; version: number };
  };
  /**
   * Package one version into a deployable archive (a zip with the manifest, the entry
   * file, every version and the submissions) and return where it was written.
   */
  'slate.package': {
    params: { id: string; version?: number; cwd?: string; sessionId?: string };
    result: SlatePackage;
  };
  /**
   * The Memory card on the Settings → Tools page: what the agent has been told to
   * remember, read-only. Metadata only — the body stays in the note file.
   */
  'memory.list': { params: { cwd?: string }; result: MemoryListing };
  /** Hand back the notes folder so the renderer can open it in the OS file manager. */
  'memory.reveal': { params: { cwd?: string }; result: { folder: string } };
  /** Keep a staged note: it is written for real and the proposal is dropped. */
  'memory.acceptProposal': {
    params: { id: string; cwd?: string };
    result: { key: string; scope: string; path: string };
  };
  /** Drop a staged note without writing anything. */
  'memory.discardProposal': { params: { id: string; cwd?: string }; result: { removed: boolean } };
  /**
   * Host voice mode (docs/voice-mode.md): what the composer's microphone and speaker may do
   * right now. Read from the live config, so a capability switched on in Settings works
   * without a restart and the composer never shows a control that could only fail.
   */
  'media.voice': { params: Record<string, never>; result: MediaVoiceState };
  /**
   * The voices a file-per-voice engine can offer, with what each costs and whether it is
   * on disk already (docs/voice-mode.md). Empty for an engine that carries its voices in
   * one pack, and for a preset that points at an endpoint — there is no catalogue there.
   */
  'media.voiceGallery': { params: Record<string, never>; result: MediaVoiceGallery };
  /**
   * piper's published sample for one voice, so the gallery can be heard before the
   * weights are fetched. Verified against the pinned digest, then cached in memory.
   */
  'media.voicePreview': { params: { voice: string }; result: MediaVoicePreviewResult };
  /**
   * Transcribe one push-to-talk clip. The recording travels as base64: small enough for a
   * spoken turn, and one JSON payload keeps the service protocol binary-free.
   */
  'media.transcribe': {
    params: { dataBase64: string; mime: string; filename?: string; language?: string };
    result: MediaTranscribeResult;
  };
  /**
   * Speak one reply aloud. The audio comes back base64 and never touches the disk. `voice`
   * overrides the configured media.tts.voice for this one line: the composer sends the voice
   * the picker holds, so choosing one needs neither a trip to Settings nor a restart.
   */
  'media.speak': { params: { text: string; format?: string; voice?: string }; result: MediaSpeakResult };
  /**
   * Everything the app produced or collected: the media folder, the configured output folder
   * and any media the open workspace carries (docs/media-playback.md).
   */
  'media.library': { params: Record<string, never>; result: MediaLibraryState };
  /**
   * Delete one library entry. Only a media file inside a scanned folder can go, so this
   * never becomes a delete-by-path over the renderer boundary.
   */
  'media.remove': { params: { path: string }; result: { removed: boolean; reason?: string } };
  /** Which local media components this machine has, and how each one is allowed to arrive. */
  'media.toolchain': { params: Record<string, never>; result: { components: MediaToolchainState[] } };
  'media.asr': { params: Record<string, never>; result: AsrCapabilityReport };
  /**
   * Install one component into `~/.beecode/toolchain`. This is the first-run dependency
   * installer: it runs only when the user (or a capability they just switched on) asks for
   * a component whose licence keeps it out of the shipped installer.
   */
  'media.toolchain.install': {
    params: { id: string; voice?: string };
    result: MediaToolchainInstallResult;
  };
  /** Drop an installed component, so the next install starts from nothing. */
  'media.toolchain.remove': { params: { id: string }; result: { removed: boolean } };
  // The external `cua-driver` behind the `cua` desktop driver: what is installed, and the
  // install / update / reinstall / remove Settings offers for it.
  'desktop.cua': { params: Record<string, never>; result: CuaDriverStatus };
  'desktop.cua.run': {
    params: { operation: CuaDriverOperation };
    result: CuaDriverOperationResult;
  };
}

export type RpcMethod = keyof RpcRequests;

/* ------------------------------------------------------------- event types */

/** A workspace folder changed on disk (the Files tab refreshes on it). */
export interface FsChange {
  /** Workspace root the watcher belongs to. */
  root: string;
  /** Representative paths that changed, capped — the listener re-lists, it does not patch. */
  paths: string[];
  /** True when the batch overflowed the cap and only a full re-list is faithful. */
  truncated: boolean;
  at: string;
}

export type ServiceEvent =
  | { type: 'session.snapshot'; payload: SessionSnapshot }
  | { type: 'gallery.progress'; payload: GalleryProgress }
  /** A first-run toolchain install is under way (docs/media-playback.md). */
  | { type: 'media.toolchain.progress'; payload: MediaToolchainProgress }
  | { type: 'desktop.cua.progress'; payload: CuaDriverProgress }
  | { type: 'fs.changed'; payload: FsChange }
  | { type: 'session.status'; payload: { sessionId: string; status: SessionStatus } }
  | { type: 'session.entry'; payload: { sessionId: string; entry: TranscriptEntry } }
  | { type: 'slate.delta'; payload: SlateDelta }
  | { type: 'assistant.delta'; payload: { sessionId: string; entryId: string; text: string } }
  | { type: 'tool.call'; payload: { sessionId: string; call: ToolCallRecord } }
  | {
      type: 'tool.result';
      payload: {
        sessionId: string;
        callId: string;
        name: string;
        result: string;
        failed: boolean;
        /** Arguments the call was made with, so a failed card can show the invocation. */
        args?: Record<string, unknown>;
        meta?: Record<string, unknown>;
      };
    }
  | { type: 'approval.request'; payload: ApprovalRequest }
  | { type: 'approval.resolved'; payload: { sessionId: string; approvalId: string; decision: string } }
  | { type: 'subagent.update'; payload: SubagentRunInfo }
  | { type: 'session.goal'; payload: { sessionId: string; goal?: SessionGoal; archived?: ArchivedGoal[] } }
  | { type: 'session.todos'; payload: { sessionId: string; todos: TodoItem[] } }
  | { type: 'scheduler.changed'; payload: { schedules: Schedule[] } }
  | { type: 'housekeeping.changed'; payload: HousekeepingState }
  /**
   * The MCP servers finished connecting after the service was already up, so the tools they
   * bring are in the registry now — the renderer refreshes its server and tool lists.
   */
  | { type: 'mcp.changed'; payload: McpListResult }
  /**
   * The PATH probe for the external CLI agents finished behind the ready gate, so
   * `agents.list` (answered instantly from the cache) can now report real versions.
   */
  | { type: 'agents.changed'; payload: { agents: AgentInfo[] } }
  | { type: 'desktop.activity'; payload: AuditEntry }
  /** A desktop tool is about to run; `message` is a short line for the user. */
  | { type: 'desktop.busy'; payload: { sessionId: string; message: string } }
  | { type: 'service.health'; payload: ServiceHealth }
  /** The workspace (root, recents, knowledge folders) changed — repaint the panels. */
  | { type: 'workspace.state'; payload: WorkspaceState }
  | { type: 'slate.update'; payload: { sessionId: string; slate: SlateRef; removed?: boolean; entryId?: string } }
  | { type: 'log'; payload: { level: 'debug' | 'info' | 'warn' | 'error'; message: string; at: string } }
  | { type: 'error'; payload: { sessionId?: string; message: string } };

export type ServiceEventType = ServiceEvent['type'];

/** JSON-RPC envelope helpers — shared so both transports stay byte-compatible. */
export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: string | number;
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccess {
  jsonrpc: '2.0';
  id: string | number | null;
  result: unknown;
}

export interface JsonRpcFailure {
  jsonrpc: '2.0';
  id: string | number | null;
  error: { code: number; message: string; data?: unknown };
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcSuccess | JsonRpcFailure | JsonRpcNotification;

export const RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  unauthorized: -32001,
} as const;

export function isJsonRpcRequest(msg: JsonRpcMessage): msg is JsonRpcRequest {
  return typeof (msg as JsonRpcRequest).method === 'string' && (msg as JsonRpcRequest).id !== undefined;
}
