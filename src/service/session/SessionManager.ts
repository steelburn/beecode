import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type {
  AgentMode,
  ApprovalRequest,
  BeeCodeConfig,
  ServiceEvent,
  SessionSnapshot,
  SessionSummary,
  PromptDelivery,
  SessionOrigin,
  SubagentCapability,
} from '../../shared/protocol';
import type { PromptImage } from '../../shared/promptImages';
import { titleFromPrompt } from '../../shared/sessionTitle';
import type { Logger } from '../logger';
import type { GoalStore, TodoStore } from '../stores';
import { AgentLoop, snapshotSession, summarizeSession } from './AgentLoop';
import type { SessionState } from './AgentLoop';
import type { PersistedSession, SessionStore } from './persistence';
import { sessionWorkspace } from './sessionWorkspace';

export interface SessionManagerDeps {
  loop: AgentLoop;
  config: () => BeeCodeConfig;
  emit: (event: ServiceEvent) => void;
  log: Logger;
  defaultCwd: () => string;
  /** Goal + to-do stores: snapshots and the panel read from them. */
  goals: GoalStore;
  todos: TodoStore;
  /** Disk-backed history. Omitted in tests, which keep sessions in memory only. */
  store?: SessionStore;
}

interface PendingApproval {
  sessionId: string;
  resolve: (decision: 'allow' | 'allow-session' | 'deny') => void;
}

const MAX_SESSIONS = 50;

/**
 * Owns session state, the prompt queue and the approval handshake.
 *
 * Live sessions are kept in memory (bounded), while every completed turn is mirrored
 * to `~/.beecode/sessions/<id>.json` so the history survives a restart. Restored
 * sessions come back read-only-until-used: they hold the transcript and the LLM
 * conversation, so continuing one resumes with full context.
 */
export class SessionManager {
  private sessions = new Map<string, SessionState>();
  private approvals = new Map<string, PendingApproval>();
  private queue = new Map<string, Promise<void>>();

  constructor(private readonly deps: SessionManagerDeps) {}

  /** Snapshot enriched with the goal/to-do state owned by the stores. */
  private snap(session: SessionState): SessionSnapshot {
    return {
      ...snapshotSession(session),
      goal: this.deps.goals.read(session.id),
      todos: this.deps.todos.read(session.id),
      archivedGoals: this.deps.goals.readArchive(session.id),
    };
  }

  /**
   * The snapshot of a session already in memory, without the `openedAt` stamp `open()` adds.
   * For anything that has to tell the rail to re-read its rows without it looking like the user
   * had clicked the session — a background pass must not reset the archive clock.
   */
  snapshotOf(id: string): SessionSnapshot | undefined {
    const session = this.sessions.get(id);
    return session ? this.snap(session) : undefined;
  }

  /**
   * Mirror a session to disk. Debounced: a streaming turn would otherwise write on
   * nearly every token. Subagent (nested) sessions are deliberately not persisted —
   * only the parent turn that spawned them is interesting history.
   */
  private persist(session: SessionState, immediate = false): void {
    const store = this.deps.store;
    if (!store || session.depth > 0) return;
    const record: PersistedSession = {
      ...this.snap(session),
      schemaVersion: 1,
      messages: session.messages,
      workspace: sessionWorkspace(session.workspace, session.cwd),
    };
    if (immediate) void store.save(record);
    else store.saveSoon(record);
  }

  /** Rebuild in-memory state from a persisted record. */
  private stateFrom(record: PersistedSession): SessionState {
    return {
      id: record.id,
      title: record.title,
      cwd: record.cwd || this.deps.defaultCwd(),
      // Older records only stored the workspace alongside the working directory; fall back
      // to that rather than inventing one the session never had.
      workspace: sessionWorkspace(record.workspace, record.cwd) ?? this.deps.defaultCwd(),
      mode: record.mode,
      model: record.model,
      status: 'idle',
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      entries: Array.isArray(record.entries) ? record.entries : [],
      messages: Array.isArray(record.messages) ? record.messages : [],
      usage: record.usage ?? { inputTokens: 0, outputTokens: 0 },
      parentSessionId: record.parentSessionId,
      forkOf: record.forkOf,
      origin: record.origin,
      openedAt: record.openedAt,
      depth: 0,
      steering: [],
      autoApprovedTools: new Set(),
      busy: false,
      restored: true,
    };
  }

  /**
   * Rehydrate the newest transcripts from disk on startup. Their goal and to-do
   * state is restored into the stores so reopening a session shows the same plan.
   */
  async restore(limit = 30): Promise<number> {
    const store = this.deps.store;
    if (!store) return 0;
    // Only the newest `limit` transcripts are rehydrated, so the index says which those are and
    // just those files are opened. Parsing the whole history to throw most of it away is what
    // this used to cost at startup.
    const newest = (await store.summaries()).slice(0, limit);
    let restored = 0;
    for (const summary of newest) {
      if (this.sessions.has(summary.id) || summary.parentSessionId) continue;
      const record = await store.load(summary.id);
      if (!record || record.parentSessionId) continue;
      this.sessions.set(record.id, this.stateFrom(record));
      this.deps.goals.restore(record.id, record.goal);
      this.deps.goals.restoreArchive(record.id, record.archivedGoals);
      this.deps.todos.restore(record.id, record.todos);
      restored += 1;
    }
    return restored;
  }

  /** Flush queued writes (shutdown path). */
  async flush(): Promise<void> {
    await this.deps.store?.flush();
  }

  /**
   * Open one transcript, loading it from disk when it is not in memory — a history entry
   * the user clicked after the startup restore window. Unknown ids still throw.
   */
  async open(id: string): Promise<SessionSnapshot> {
    if (!this.sessions.has(id)) {
      const record = await this.deps.store?.load(id);
      if (record && !record.parentSessionId) {
        this.sessions.set(record.id, this.stateFrom(record));
        this.deps.goals.restore(record.id, record.goal);
        this.deps.goals.restoreArchive(record.id, record.archivedGoals);
        this.deps.todos.restore(record.id, record.todos);
      }
    }
    // The user opened it: that is the signal the archive proposal is built on, so record it
    // here rather than in the renderer. A failure to persist is never worth failing the open.
    this.stampOpened(id);
    return this.snapshot(id);
  }

  /**
   * Record that the user opened a session. A live session keeps the timestamp in memory (its
   * own writer would otherwise overwrite the file with the copy it holds) and an inactive one
   * is stamped on disk through the store. Returns the timestamp it settled on.
   */
  async touch(id: string): Promise<string> {
    const live = this.sessions.get(id);
    if (live) {
      this.stampOpened(id);
      return live.openedAt ?? new Date().toISOString();
    }
    const at = await this.deps.store?.touch(id);
    if (!at) throw new Error(`session.touch: unknown session ${id}`);
    return at;
  }

  /** Best-effort `openedAt` stamp for a live session (disk-only for a restored one). */
  private stampOpened(id: string, at = new Date().toISOString()): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.openedAt = at;
    this.persist(session);
  }

  /** Write one session now: the goal/to-do stores changed it under the session. */
  persistNow(id: string): void {
    const session = this.sessions.get(id);
    if (session) this.persist(session, true);
  }

  /* ------------------------------------------------------------------ CRUD */

  create(opts: {
    title?: string;
    cwd?: string;
    /** Workspace the session belongs to; defaults to the folder the app has open. */
    workspace?: string;
    mode?: AgentMode;
    model?: string;
    /** Per-run shell grants a scheduled job carries from scheduler.json (user-written). */
    shellGrants?: string[];
    parentSessionId?: string;
    /** Set by the housekeeping runner so its runs group under "Background" in the rail. */
    origin?: SessionOrigin;
    depth?: number;
    /** Tool groups the parent granted a nested session (see SUBAGENT_CAPABILITIES). */
    capabilities?: SubagentCapability[];
    /** Session this one branches from; fork() sets it and copies the transcript across. */
    forkOf?: string;
  } = {}): SessionState {
    const config = this.deps.config();
    const now = new Date().toISOString();
    const cwd = opts.cwd || this.deps.defaultCwd();
    const session: SessionState = {
      id: `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      title: opts.title?.trim() || 'New session',
      cwd,
      workspace: opts.workspace ?? (this.deps.defaultCwd() || cwd),
      mode: opts.mode ?? config.agent.defaultMode,
      model: opts.model ?? config.defaultModelId,
      capabilities: opts.capabilities,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      entries: [],
      messages: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      parentSessionId: opts.parentSessionId,
      origin: opts.origin,
      depth: opts.depth ?? 0,
      forkOf: opts.forkOf,
      shellGrants: opts.shellGrants,
      steering: [],
      autoApprovedTools: new Set(),
      busy: false,
    };
    this.sessions.set(session.id, session);
    this.evictOldSessions();
    this.deps.emit({ type: 'session.snapshot', payload: this.snap(session) });
    this.persist(session, true);
    return session;
  }

  /**
   * Branch a session: a new top-level session that starts from a copy of the parent
   * transcript, so the conversation can be taken a different way without losing the
   * original. The fork is a session in its own right — listed, persisted, runnable — and
   * carries `forkOf`, which is what the rail threads it under its parent by.
   */
  async fork(id: string, opts: { title?: string } = {}): Promise<SessionState> {
    // A history entry of a previous run lives on disk until something opens it.
    await this.open(id);
    const parent = this.get(id);
    const session = this.create({
      title: opts.title?.trim() || this.forkTitle(parent, await this.siblingTitles(parent.id)),
      cwd: parent.cwd,
      workspace: parent.workspace,
      mode: parent.mode,
      model: parent.model,
      forkOf: parent.id,
    });
    // A deep and JSON-faithful copy: the parent keeps streaming into its own transcript
    // while the fork takes its first prompt. Approvals do not carry over (a fork is a new
    // grant), the plan does (the fork continues the same work instead of restarting it).
    session.modelName = parent.modelName;
    session.entries = copyJson(parent.entries);
    session.messages = copyJson(parent.messages);
    session.usage = { ...parent.usage };
    const goal = this.deps.goals.read(parent.id);
    if (goal) this.deps.goals.restore(session.id, { ...goal });
    const todos = this.deps.todos.read(parent.id);
    if (todos.length) this.deps.todos.restore(session.id, copyJson(todos));
    session.updatedAt = new Date().toISOString();
    this.deps.emit({ type: 'session.snapshot', payload: this.snap(session) });
    this.persist(session, true);
    return session;
  }

  /** Titles already used by forks of one session, in memory and on disk. */
  private async siblingTitles(parentId: string): Promise<Set<string>> {
    const all = [...this.list()];
    const stored = this.deps.store ? await this.deps.store.summaries() : [];
    for (const summary of stored) all.push(summary);
    return new Set(all.filter((s) => s.forkOf === parentId).map((s) => s.title));
  }

  /**
   * Title for a fork: the parent's own title plus a fork marker, numbered when that title
   * is taken, so two branches of one conversation stay apart in the rail. A fork of a fork
   * replaces the marker instead of stacking it.
   */
  private forkTitle(parent: SessionState, taken: Set<string>): string {
    const base = parent.title.replace(/\s*\(fork( \d+)?\)$/, '');
    const pick = (n: number): string => {
      const suffix = n > 1 ? ` (fork ${n})` : ' (fork)';
      return `${base.slice(0, 80 - suffix.length)}${suffix}`;
    };
    if (!taken.has(pick(1))) return pick(1);
    for (let n = 2; n < 100; n += 1) {
      if (!taken.has(pick(n))) return pick(n);
    }
    return pick(100);
  }

  get(id: string): SessionState {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`unknown session "${id}"`);
    return session;
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }

  list(): SessionSummary[] {
    return [...this.sessions.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((session) => ({ ...summarizeSession(session), goal: this.deps.goals.read(session.id) }));
  }

  /**
   * Live sessions plus everything found on disk, newest first. Persisted entries
   * missing from memory are the sessions of a previous run.
   */
  async history(workspace?: string): Promise<SessionSummary[]> {
    const live = this.list();
    const store = this.deps.store;
    if (!store) return live;
    const seen = new Set(live.map((session) => session.id));
    const persisted = (await store.summaries(workspace)).filter((session) => !seen.has(session.id));
    return [...live, ...persisted];
  }

  delete(id: string): void {
    const session = this.sessions.get(id);
    if (session?.abort) session.abort.abort();
    this.sessions.delete(id);
    this.queue.delete(id);
    this.deps.goals.forget(id);
    this.deps.todos.clear(id);
    void this.deps.store?.delete(id);
  }

  snapshot(id: string): SessionSnapshot {
    return this.snap(this.get(id));
  }

  setMode(id: string, mode: AgentMode): SessionSummary {
    const session = this.get(id);
    session.mode = mode;
    session.updatedAt = new Date().toISOString();
    this.deps.emit({ type: 'session.status', payload: { sessionId: id, status: session.status } });
    this.persist(session);
    return summarizeSession(session);
  }

  /**
   * Move a session to another working directory; the folder must exist. The workspace it is
   * filed under follows when the move leaves it — see `sessionWorkspace`.
   */
  async setCwd(id: string, cwd: string): Promise<SessionSummary> {
    const session = this.get(id);
    const abs = resolve(cwd.trim());
    const info = await stat(abs).catch(() => undefined);
    if (!info?.isDirectory()) throw new Error(`working directory is not an existing folder: ${abs}`);
    const workspace = sessionWorkspace(session.workspace, abs);
    if (session.cwd === abs && session.workspace === workspace) return summarizeSession(session);
    session.cwd = abs;
    session.workspace = workspace;
    session.updatedAt = new Date().toISOString();
    this.deps.emit({ type: 'session.snapshot', payload: this.snap(session) });
    this.persist(session, true);
    return summarizeSession(session);
  }

  /**
   * Switch the preset and, when the picker chose a model from that provider, the model
   * inside it. An empty or blank modelName clears the pick, so the preset's configured
   * model applies again.
   */
  setModel(id: string, model: string, modelName?: string): SessionSummary {
    const session = this.get(id);
    session.model = model;
    const picked = modelName?.trim();
    if (picked) session.modelName = picked;
    else delete session.modelName;
    session.updatedAt = new Date().toISOString();
    this.persist(session, true);
    this.deps.emit({ type: 'session.snapshot', payload: this.snap(session) });
    return summarizeSession(session);
  }

  count(): number {
    return this.sessions.size;
  }

  /* ---------------------------------------------------------------- prompts */

  /** Queue a prompt; a session runs one turn at a time. While it is busy the message steers. */
  prompt(
    id: string,
    text: string,
    attachments: string[] = [],
    delivery: PromptDelivery = 'auto',
    images: PromptImage[] = [],
  ): { accepted: boolean; steered: boolean } {
    const session = this.get(id);
    if (!text.trim()) throw new Error('prompt is empty');
    // While a turn is running this message steers it. Steering that arrives after the turn's
    // last step is re-queued as the next turn when that turn unwinds, never dropped.
    if (delivery !== 'queue' && session.busy) {
      session.steering.push({ text, attachments, images });
      return { accepted: true, steered: true };
    }
    if (session.entries.length === 0) {
      session.title = titleFromPrompt(text);
    }
    const previous = this.queue.get(id) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.deps.loop.run(session, text, attachments, images))
      .catch((err) => {
        this.deps.log.error('session run failed', { sessionId: id, message: (err as Error).message });
      })
      .finally(() => {
        if (this.queue.get(id) === next) this.queue.delete(id);
        this.requeueSteering(session);
        this.persist(session);
        this.deps.emit({ type: 'session.snapshot', payload: this.snap(session) });
      });
    this.queue.set(id, next);
    return { accepted: true, steered: false };
  }

  /**
   * Steering that arrived after the turn's last step never reached the model. It becomes the
   * next turn instead of being dropped.
   */
  private requeueSteering(session: SessionState): void {
    const pending = session.steering.splice(0);
    for (const message of pending) {
        this.prompt(session.id, message.text, message.attachments, 'queue', message.images ?? []);
      }
  }

  abort(id: string): boolean {
    const session = this.get(id);
    if (!session.abort) return false;
    session.abort.abort();
    // Release any approval wait so the loop can unwind.
    for (const [approvalId, pending] of this.approvals) {
      if (pending.sessionId === id) {
        pending.resolve('deny');
        this.approvals.delete(approvalId);
      }
    }
    session.pendingApproval = undefined;
    return true;
  }

  async waitForIdle(id: string): Promise<void> {
    await (this.queue.get(id) ?? Promise.resolve());
  }

  /* --------------------------------------------------------------- approvals */

  /** Called by the agent loop; resolves when the user answers in the UI. */
  requestApproval(
    session: SessionState,
    request: Omit<ApprovalRequest, 'id' | 'sessionId' | 'requestedAt'>,
  ): Promise<'allow' | 'allow-session' | 'deny'> {
    const approvalId = `a_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const full: ApprovalRequest = {
      ...request,
      id: approvalId,
      sessionId: session.id,
      requestedAt: new Date().toISOString(),
      options: ['allow', 'allow-session', 'deny'],
    };
    session.pendingApproval = full;
    session.updatedAt = full.requestedAt;
    this.deps.emit({ type: 'approval.request', payload: full });

    return new Promise((resolve) => {
      this.approvals.set(approvalId, {
        sessionId: session.id,
        resolve: (decision) => {
          session.pendingApproval = undefined;
          this.deps.emit({
            type: 'approval.resolved',
            payload: { sessionId: session.id, approvalId, decision },
          });
          resolve(decision);
        },
      });
    });
  }

  resolveApproval(approvalId: string, decision: 'allow' | 'allow-session' | 'deny'): boolean {
    const pending = this.approvals.get(approvalId);
    if (!pending) return false;
    this.approvals.delete(approvalId);
    pending.resolve(decision);
    return true;
  }

  /* -------------------------------------------------------------- subagents */

  /**
   * Runs a nested session for an internal subagent and returns its final answer.
   * The child session is kept (read-only tools, depth+1) so the UI can inspect it.
   */
  async runNested(
    task: string,
    opts: { parentSessionId: string; cwd: string; depth: number; capabilities?: SubagentCapability[] },
  ): Promise<{ output: string; sessionId: string }> {
    const parent = this.sessions.get(opts.parentSessionId);
    const child = this.create({
      title: `↳ ${task.slice(0, 48)}`,
      cwd: opts.cwd,
      mode: parent?.mode === 'autonomous' ? 'autonomous' : parent?.mode ?? 'act',
      model: parent?.model,
      parentSessionId: opts.parentSessionId,
      depth: opts.depth,
      capabilities: opts.capabilities,
    });
    await this.deps.loop.run(child, task);
    const finalText = [...child.entries]
      .reverse()
      .find((e) => e.role === 'assistant' && e.text.trim().length > 0);
    const errors = child.entries.filter((e) => e.role === 'system').map((e) => e.text);
    return {
      sessionId: child.id,
      output: finalText?.text ?? errors[errors.length - 1] ?? '(subagent produced no output)',
    };
  }

  private evictOldSessions(): void {
    if (this.sessions.size <= MAX_SESSIONS) return;
    const idle = [...this.sessions.values()]
      .filter((s) => !s.busy && s.depth === 0)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    while (this.sessions.size > MAX_SESSIONS && idle.length) {
      const victim = idle.shift();
      if (victim) this.sessions.delete(victim.id);
    }
  }
}

/** Deep copy through JSON: transcripts, messages and to-dos are exactly the JSON we persist. */
function copyJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
