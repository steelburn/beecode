import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  ArchivedGoal,
  GoalArchiveReason,
  SessionGoal,
  TodoItem,
  TodoStatus,
} from '../shared/protocol';
import { paths } from '../shared/tools';
import { readJsonFile, writeJsonFile } from './logger';

export type {
  ArchivedGoal,
  GoalArchiveReason,
  SessionGoal,
  TodoItem,
  TodoStatus,
} from '../shared/protocol';

const TODO_STATUSES: ReadonlySet<string> = new Set(['pending', 'in_progress', 'completed']);

/** The shape `todo_write` accepts — the fields are loose because they come from the model. */
export interface TodoInput {
  content: string;
  status?: TodoStatus;
  activeForm?: string;
  group?: unknown;
  dependsOn?: unknown;
}

/**
 * `dependsOn` takes an item id (`t2`) or its 1-based position (`2`): a fresh list has no ids
 * yet, but the model does know the order it is writing. Anything else is ignored rather than
 * failing the write.
 */
function normalizeDependsOn(raw: unknown): string[] {
  const out: string[] = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    const text = typeof entry === 'number'
      ? String(entry)
      : typeof entry === 'string'
        ? entry.trim()
        : '';
    if (!text) continue;
    const id = /^t\d+$/i.test(text) ? text.toLowerCase() : /^\d+$/.test(text) ? `t${text}` : '';
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** Drop dependencies that name this item or an item the list no longer contains. */
function pruneDependsOn(items: TodoItem[]): TodoItem[] {
  const known = new Set(items.map((item) => item.id));
  return items.map((item) => {
    if (!item.dependsOn?.length) return item;
    const { dependsOn, ...rest } = item;
    const kept = dependsOn.filter((id) => id !== item.id && known.has(id));
    return kept.length ? { ...rest, dependsOn: kept } : rest;
  });
}

function normalizeTodo(item: TodoInput, idx: number): TodoItem {
  const status = TODO_STATUSES.has(item.status ?? '') ? (item.status as TodoStatus) : 'pending';
  const activeForm = typeof item.activeForm === 'string' && item.activeForm.trim()
    ? item.activeForm.trim().slice(0, 120)
    : undefined;
  const group = typeof item.group === 'string' && item.group.trim()
    ? item.group.trim().slice(0, 60)
    : undefined;
  const dependsOn = normalizeDependsOn(item.dependsOn);
  return {
    id: `t${idx + 1}`,
    content: String(item.content).slice(0, 500),
    status,
    ...(activeForm ? { activeForm } : {}),
    ...(group ? { group } : {}),
    ...(dependsOn.length ? { dependsOn } : {}),
  };
}

export type TodoListener = (sessionId: string, todos: TodoItem[]) => void;

/**
 * Per-session to-do list, mirroring the planner the agent keeps while it works.
 *
 * Adds one item at a time, merges, or replaces the whole list — the same
 * semantics as the ADO Code to-do view. Every write notifies listeners so the
 * session snapshot, the renderer panel and the persisted session file all stay in
 * step without the caller having to remember to refresh them.
 */
export class TodoStore {
  private bySession = new Map<string, TodoItem[]>();
  private listeners = new Set<TodoListener>();

  onWrite(listener: TodoListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  read(sessionId: string): TodoItem[] {
    return this.bySession.get(sessionId) ?? [];
  }

  write(
    sessionId: string,
    items: TodoInput[],
  ): TodoItem[] {
    const next = pruneDependsOn(
      items
        .filter((i) => i && typeof i.content === 'string' && i.content.trim())
        .map((item, idx) => normalizeTodo(item, idx)),
    );
    this.commit(sessionId, next);
    return next;
  }

  /** Replace the list with already-normalized items (restore / RPC). */
  replace(sessionId: string, items: TodoItem[]): TodoItem[] {
    const next = pruneDependsOn(
      (Array.isArray(items) ? items : [])
        .filter((i) => i && typeof i.content === 'string' && i.content.trim())
        .map((item, idx) => normalizeTodo(item, idx)),
    );
    this.commit(sessionId, next);
    return next;
  }

  clear(sessionId: string): void {
    this.bySession.delete(sessionId);
    this.notify(sessionId, []);
  }

  /** Rehydrate without notifying (used while loading a persisted session). */
  restore(sessionId: string, items: TodoItem[] | undefined): void {
    if (!Array.isArray(items) || !items.length) return;
    this.bySession.set(sessionId, pruneDependsOn(items.map((item, idx) => normalizeTodo(item, idx))));
  }

  private commit(sessionId: string, todos: TodoItem[]): void {
    this.bySession.set(sessionId, todos);
    this.notify(sessionId, todos);
  }

  private notify(sessionId: string, todos: TodoItem[]): void {
    for (const listener of this.listeners) listener(sessionId, todos);
  }
}

export type GoalListener = (
  sessionId: string,
  goal?: SessionGoal,
  archived?: ArchivedGoal[],
) => void;

/** How many past goals a session keeps; the oldest fall off the end of the archive. */
export const MAX_ARCHIVED_GOALS = 20;

/** The session's stated objective — the head of the goal/to-do feature. */
export class GoalStore {
  private bySession = new Map<string, SessionGoal>();
  /** Goals that left the live plan, newest first, per session. */
  private archiveBySession = new Map<string, ArchivedGoal[]>();
  private listeners = new Set<GoalListener>();

  onWrite(listener: GoalListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  read(sessionId: string): SessionGoal | undefined {
    return this.bySession.get(sessionId);
  }

  set(sessionId: string, text: string): SessionGoal | undefined {
    const trimmed = String(text ?? '').trim().slice(0, 500);
    if (!trimmed) {
      this.clear(sessionId);
      return undefined;
    }
    const previous = this.bySession.get(sessionId);
    const now = new Date().toISOString();
    const goal: SessionGoal = {
      text: trimmed,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };
    this.commit(sessionId, goal);
    return goal;
  }

  /** The goals this session has already moved past, newest first. */
  readArchive(sessionId: string): ArchivedGoal[] {
    return this.archiveBySession.get(sessionId) ?? [];
  }

  /**
   * Move the live goal into the archive with the steps it ended on, so the next objective
   * starts on a clean list without the last one vanishing. Silent: the goal that replaces it
   * is what gets committed, and that write is what listeners hear about.
   */
  archive(
    sessionId: string,
    reason: GoalArchiveReason,
    todos: TodoItem[],
  ): ArchivedGoal | undefined {
    const goal = this.bySession.get(sessionId);
    if (!goal) return undefined;
    const entry: ArchivedGoal = {
      goal: { ...goal },
      todos: todos.map((item) => ({ ...item })),
      remaining: todos.filter((item) => item.status !== 'completed').length,
      reason,
      archivedAt: new Date().toISOString(),
    };
    this.archiveBySession.set(
      sessionId,
      [entry, ...this.readArchive(sessionId)].slice(0, MAX_ARCHIVED_GOALS),
    );
    this.bySession.delete(sessionId);
    return entry;
  }

  clear(sessionId: string): void {
    if (!this.bySession.delete(sessionId)) return;
    this.notify(sessionId);
  }

  /** Drop the goal and its archive — the session they belonged to is gone. */
  forget(sessionId: string): void {
    this.archiveBySession.delete(sessionId);
    this.bySession.delete(sessionId);
  }

  restore(sessionId: string, goal: SessionGoal | undefined): void {
    if (!goal || typeof goal.text !== 'string' || !goal.text.trim()) return;
    this.bySession.set(sessionId, {
      text: goal.text.trim().slice(0, 500),
      createdAt: goal.createdAt ?? new Date().toISOString(),
      updatedAt: goal.updatedAt ?? new Date().toISOString(),
    });
  }

  /** Put the archived goals back after a reload — no listeners, it IS the restoration. */
  restoreArchive(sessionId: string, archived: ArchivedGoal[] | undefined): void {
    if (!archived?.length) return;
    this.archiveBySession.set(
      sessionId,
      archived.slice(0, MAX_ARCHIVED_GOALS).map((entry) => ({
        goal: { ...entry.goal },
        todos: (entry.todos ?? []).map((item) => ({ ...item })),
        remaining: entry.remaining ?? 0,
        reason: entry.reason === 'completed' ? 'completed' : 'superseded',
        archivedAt: entry.archivedAt,
      })),
    );
  }

  private commit(sessionId: string, goal: SessionGoal): void {
    this.bySession.set(sessionId, goal);
    this.notify(sessionId);
  }

  /** One notification carries both the goal and the archive — the panel mirrors the pair. */
  private notify(sessionId: string): void {
    const goal = this.bySession.get(sessionId);
    const archived = this.readArchive(sessionId);
    for (const listener of this.listeners) listener(sessionId, goal, archived);
  }
}

/* --------------------------------------------------------- goal + to-do glue */

/** Coerce arbitrary goal input (model or user) into a clean one-line objective. */
function normalizeGoalText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, 500);
}

/** Words that say nothing about WHAT a goal is about, so they never identify it. */
const GOAL_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'into', 'than', 'then', 'that', 'this',
  'these', 'those', 'its', 'our', 'your', 'you', 'all', 'any', 'via', 'per',
  'are', 'was', 'were', 'been', 'being', 'has', 'have', 'had', 'does', 'did',
  'will', 'would', 'shall', 'should', 'could', 'must', 'can', 'may', 'might',
  'not', 'but', 'also', 'when', 'while', 'out', 'off', 'own', 'same',
]);

/**
 * How much of the previous goal's vocabulary the new text must keep to count as the SAME
 * objective merely reworded. Below it the goal is a new objective (archive it); at or above
 * it, an edit (keep the plan).
 */
export const GOAL_SAME_OBJECTIVE_RATIO = 0.7;

/**
 * Content words of a goal: lowercased, hyphens joined ("to-do" -> "todo"), crudely
 * singularised, stopwords dropped.
 */
function goalTokens(text: string): Set<string> {
  const out = new Set<string>();
  const cleaned = normalizeGoalText(text).toLowerCase().replace(/-+/g, '');
  for (const rawToken of cleaned.split(/[^\p{L}\p{N}+#_.]+/u)) {
    let token = rawToken.replace(/^[_.]+|[_.]+$/g, '');
    if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) {
      token = token.slice(0, -1);
    }
    if (token.length < 3 || GOAL_STOPWORDS.has(token)) continue;
    out.add(token);
  }
  return out;
}

/**
 * Jaccard (word-overlap) similarity of two goal texts, 0..1. Used to tell "the same objective,
 * reworded" from "a different objective": a reword keeps the plan, a new objective archives it.
 */
export function goalSimilarity(a: string, b: string): number {
  const left = goalTokens(a);
  const right = goalTokens(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared++;
  return shared / (left.size + right.size - shared);
}

/**
 * True when `next` is a DIFFERENT objective than `previous`, i.e. the previous goal must be
 * archived and its steps cleared instead of treated as a reword. Identical text is never a new
 * objective, and neither is a text that keeps at least {@link GOAL_SAME_OBJECTIVE_RATIO} of the
 * previous goal's content words.
 */
export function isNewObjective(previous: string, next: string): boolean {
  const before = normalizeGoalText(previous);
  const after = normalizeGoalText(next);
  if (!after || after === before) return false;
  return goalSimilarity(before, after) < GOAL_SAME_OBJECTIVE_RATIO;
}

/** What `applyGoal` did, so the tool result can report it. */
export interface GoalWrite {
  /** The goal now live on the session; undefined when the text cleared it. */
  goal?: SessionGoal;
  /** The goal this write moved into the archive, when it replaced one. */
  archived?: ArchivedGoal;
  /** True when a different objective replaced the previous one. */
  superseded: boolean;
}

/**
 * Set the session's goal and keep the plan honest across the change: a reword keeps the steps,
 * a DIFFERENT objective archives the goal it replaces — with the steps it ended on — and
 * starts a clean list, and empty text clears the goal.
 *
 * The `goal_write` tool and the `goal.set` RPC both land here, so the agent and the user get
 * the same answer.
 */
export function applyGoal(
  goals: GoalStore,
  todos: TodoStore,
  sessionId: string,
  text: unknown,
): GoalWrite {
  const next = normalizeGoalText(text);
  if (!next) {
    goals.clear(sessionId);
    return { superseded: false };
  }
  const previous = goals.read(sessionId);
  if (previous && isNewObjective(previous.text, next)) {
    const steps = todos.read(sessionId);
    const done = steps.length > 0 && steps.every((item) => item.status === 'completed');
    const archived = goals.archive(sessionId, done ? 'completed' : 'superseded', steps);
    // The steps belonged to the goal that just left, so the successor starts with none.
    todos.clear(sessionId);
    return { goal: goals.set(sessionId, next), archived, superseded: true };
  }
  return { goal: goals.set(sessionId, next), superseded: false };
}

/** Durable per-workspace notes the agent can write and read back across sessions. */
export class MemoryStore {
  private cache = new Map<string, Record<string, string>>();

  private fileFor(workspace: string): string {
    const slug = createHash('sha1').update(workspace.toLowerCase()).digest('hex').slice(0, 12);
    return join(paths().home, 'memory', `${slug}.json`);
  }

  async read(workspace: string): Promise<Record<string, string>> {
    const cached = this.cache.get(workspace);
    if (cached) return cached;
    const loaded = await readJsonFile<Record<string, string>>(this.fileFor(workspace), {});
    this.cache.set(workspace, loaded);
    return loaded;
  }

  async get(workspace: string, key: string): Promise<string | undefined> {
    return (await this.read(workspace))[key];
  }

  async set(workspace: string, key: string, value: string): Promise<void> {
    const current = { ...(await this.read(workspace)) };
    current[key] = value.slice(0, 4000);
    this.cache.set(workspace, current);
    await writeJsonFile(this.fileFor(workspace), current);
  }

  /** Compact rendering for the system prompt. */
  async describe(workspace: string, maxChars = 2000): Promise<string> {
    const entries = Object.entries(await this.read(workspace));
    if (!entries.length) return '';
    const text = entries.map(([k, v]) => `- ${k}: ${v}`).join('\n');
    return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
  }

  async loadFile(file: string): Promise<void> {
    void file;
    await readFile(join(paths().home, 'memory', '.keep'), 'utf8').catch(() => undefined);
  }
}
