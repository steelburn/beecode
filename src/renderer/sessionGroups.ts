import type { SessionSummary } from '../shared/protocol';

/**
 * Grouping the session rail by workspace.
 *
 * A session belongs to the folder beeCode had open when it was created, and the rail shows
 * every workspace's sessions in one list. That is useful (an old conversation stays
 * reachable) and noisy (most of them belong to a folder you are not looking at), so the rail
 * rolls them up: one header per workspace, the open workspace first and expanded, the others
 * collapsed until you open them.
 *
 * Pure and DOM-free, so the ordering rules can be tested without a renderer.
 */
export interface SessionGroup {
  /** Workspace root the group stands for. '' when the session carried no workspace at all. */
  root: string;
  /** Folder name shown as the header. */
  label: string;
  /** Full path, for the tooltip (falls back to the label when the root is empty). */
  detail: string;
  /** True for the workspace the app currently has open. */
  current: boolean;
  /** True for the group of runs the app started itself — no workspace, always last. */
  background: boolean;
  /** The group's sessions, in the order they came in (newest first). */
  sessions: SessionSummary[];
}

/** Group key for the app's own runs. A NUL prefix cannot collide with a real workspace path. */
export const BACKGROUND_GROUP_KEY = '\u0000background';

/** True when the session was started by the app rather than by the user's chat. */
export function isBackgroundSession(session: Pick<SessionSummary, 'origin'>): boolean {
  return session.origin === 'housekeeping';
}

/** The workspace a session belongs to: its own root, else its working directory. */
export function workspaceOf(session: Pick<SessionSummary, 'workspace' | 'cwd'>): string {
  return (session.workspace ?? session.cwd ?? '').trim();
}

/** Windows compares paths case-insensitively and ignores a trailing separator. */
export function workspaceKey(root: string): string {
  return root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** Folder name of a workspace root — the short form the rail shows. */
export function workspaceLabel(root: string): string {
  const parts = root.split(/[\\/]/).filter((part) => part.length > 0);
  return parts[parts.length - 1] ?? '';
}

/**
 * The workspace path as it fits on one line under the session title.
 *
 * A path is told apart by its tail, so a long one loses its head ("…\vscode\beecode-desktop"
 * style) rather than its last folders: cutting the end would print the same half for every
 * folder under one parent.
 */
export function shortWorkspacePath(root: string, max = 52): string {
  const path = root.trim();
  if (path.length <= max) return path;
  const separator = path.includes('\\') ? '\\' : '/';
  const parts = path.split(/[\\/]/).filter((part) => part.length > 0);
  let tail = '';
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const next = tail ? parts[index] + separator + tail : parts[index];
    // The leading ellipsis and its separator are part of the budget.
    if (next.length + 2 > max) break;
    tail = next;
  }
  if (tail) return '…' + separator + tail;
  const last = parts[parts.length - 1] ?? path;
  return '…' + separator + last.slice(Math.max(0, last.length - (max - 2)));
}

/**
 * Sessions rolled up per workspace: the open workspace first, then the rest by recency. A
 * session with no workspace is kept in its own group rather than dropped — it is still a
 * conversation the user may want to reopen. Runs the app started on its own (housekeeping)
 * leave their workspace and share one 'Background' group at the bottom, so a background
 * pass can never push a conversation down the rail.
 */
export function groupSessions(sessions: SessionSummary[], currentRoot?: string): SessionGroup[] {
  const currentKey = workspaceKey((currentRoot ?? '').trim());
  const groups = new Map<string, SessionGroup>();
  for (const session of sessions) {
    const background = isBackgroundSession(session);
    const root = background ? '' : workspaceOf(session);
    const key = background ? BACKGROUND_GROUP_KEY : workspaceKey(root);
    let group = groups.get(key);
    if (!group) {
      group = background
        ? {
            root: '',
            label: 'Background',
            detail: 'Passes beeCode runs on its own — housekeeping reports and archives',
            current: false,
            background: true,
            sessions: [],
          }
        : {
            root,
            label: workspaceLabel(root) || 'No workspace',
            detail: root || 'Sessions that were never bound to a folder',
            current: key === currentKey && key !== '',
            background: false,
            sessions: [],
          };
      groups.set(key, group);
    }
    group.sessions.push(session);
  }
  const latest = (group: SessionGroup): string =>
    group.sessions.reduce((newest, session) => (session.updatedAt > newest ? session.updatedAt : newest), '');
  return [...groups.values()].sort((left, right) => {
    if (left.current !== right.current) return left.current ? -1 : 1;
    // Background runs sit below every workspace: they are not the user's own work.
    if (left.background !== right.background) return left.background ? 1 : -1;
    return latest(right).localeCompare(latest(left));
  });
}

/** One rail row: a session and how deep it sits inside its thread. */
export interface SessionThreadRow {
  session: SessionSummary;
  /**
   * 0 for the session that starts a thread, 1 for a direct child of it — a fork or a
   * subagent — and so on.
   */
  depth: number;
}

/**
 * The session a child row sits under, when that parent is in the same list. A fork names the
 * session it branched from, a subagent the session that started it — both are parents here, so
 * the rail nests under either.
 */
function parentOf(session: SessionSummary, ids: Set<string>): string | undefined {
  const parent = session.forkOf ?? session.parentSessionId;
  return parent && parent !== session.id && ids.has(parent) ? parent : undefined;
}

/**
 * Creation order, then id: siblings keep the place they were born in. A child that starts
 * running moves its `updatedAt`, and it must not move its row with it.
 */
function byCreation(left: SessionSummary, right: SessionSummary): number {
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/**
 * Roll a group's flat session list up into threads: a child — a fork of a conversation, or the
 * session a subagent was started in — follows the session it came from and renders one level
 * in, so a branch reads as a branch and a running subagent cannot climb above its parent. A
 * child whose parent is gone (deleted, or filed under another workspace) starts a thread of its
 * own instead of hiding.
 */
export function threadSessions(sessions: SessionSummary[]): SessionThreadRow[] {
  const ids = new Set(sessions.map((session) => session.id));
  const children = new Map<string, SessionSummary[]>();
  const roots: SessionSummary[] = [];
  for (const session of sessions) {
    const parent = parentOf(session, ids);
    if (!parent) {
      roots.push(session);
      continue;
    }
    const list = children.get(parent) ?? [];
    list.push(session);
    children.set(parent, list);
  }
  for (const list of children.values()) list.sort(byCreation);
  const rows: SessionThreadRow[] = [];
  const seen = new Set<string>();
  const walk = (session: SessionSummary, depth: number): void => {
    // A cycle (two sessions forked from each other) must not loop.
    if (seen.has(session.id)) return;
    seen.add(session.id);
    rows.push({ session, depth });
    for (const child of children.get(session.id) ?? []) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);
  // Whatever is left is part of a fork cycle; show it rather than lose it.
  for (const session of sessions) walk(session, 0);
  return rows;
}

/** How deep a session sits in the store, whether or not its whole thread is on screen. */
function storeDepth(session: SessionSummary, store: Map<string, SessionSummary>): number {
  let depth = 0;
  let cursor: SessionSummary = session;
  const seen = new Set<string>([session.id]);
  for (;;) {
    const parentId = cursor.forkOf ?? cursor.parentSessionId;
    const parent = parentId ? store.get(parentId) : undefined;
    // A parent that was deleted ends the thread; a cycle must not loop.
    if (!parent || seen.has(parent.id)) return depth;
    seen.add(parent.id);
    depth += 1;
    cursor = parent;
  }
}

/**
 * Thread a search result list.
 *
 * The hits keep the rank the search gave them — except that a hit whose parent also matched is
 * pulled up to sit directly under that parent, the place it holds in the rail, instead of
 * outranking it. Its depth is the one it has in the store, not the number of matched ancestors,
 * so a hit whose parent did not match stays where the search put it and still reads as the
 * branch it is rather than passing for a conversation of its own.
 */
export function threadMatches(
  matches: SessionSummary[],
  sessions: SessionSummary[],
): SessionThreadRow[] {
  const store = new Map(sessions.map((session) => [session.id, session]));
  const ids = new Set(matches.map((session) => session.id));
  const rank = new Map(matches.map((session, index) => [session.id, index]));
  const children = new Map<string, SessionSummary[]>();
  const roots: SessionSummary[] = [];
  for (const session of matches) {
    const parent = parentOf(session, ids);
    if (!parent) {
      roots.push(session);
      continue;
    }
    const siblings = children.get(parent) ?? [];
    siblings.push(session);
    children.set(parent, siblings);
  }
  // Relevance still decides the order between siblings; only the parent link outranks it.
  for (const siblings of children.values()) {
    siblings.sort((left, right) => (rank.get(left.id) ?? 0) - (rank.get(right.id) ?? 0));
  }
  const rows: SessionThreadRow[] = [];
  const seen = new Set<string>();
  const walk = (session: SessionSummary): void => {
    if (seen.has(session.id)) return;
    seen.add(session.id);
    rows.push({ session, depth: storeDepth(session, store) });
    for (const child of children.get(session.id) ?? []) walk(child);
  };
  for (const root of roots) walk(root);
  // Whatever is left is part of a parent cycle; show it rather than lose it.
  for (const session of matches) walk(session);
  return rows;
}
