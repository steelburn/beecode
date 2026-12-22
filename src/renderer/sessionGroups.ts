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

/** One rail row: a session and how deep it sits inside its fork thread. */
export interface SessionThreadRow {
  session: SessionSummary;
  /** 0 for the session that starts a thread, 1 for a direct fork of it, and so on. */
  depth: number;
}

/**
 * Roll a group's flat session list up into threads: a fork follows the session it was forked
 * from and renders one level in, so a branch reads as a branch. A fork whose parent is gone
 * (deleted, or filed under another workspace) starts a thread of its own instead of hiding.
 */
export function threadSessions(sessions: SessionSummary[]): SessionThreadRow[] {
  const ids = new Set(sessions.map((session) => session.id));
  const forks = new Map<string, SessionSummary[]>();
  const roots: SessionSummary[] = [];
  for (const session of sessions) {
    const parent =
      session.forkOf && session.forkOf !== session.id && ids.has(session.forkOf)
        ? session.forkOf
        : undefined;
    if (!parent) {
      roots.push(session);
      continue;
    }
    const list = forks.get(parent) ?? [];
    list.push(session);
    forks.set(parent, list);
  }
  const rows: SessionThreadRow[] = [];
  const seen = new Set<string>();
  const walk = (session: SessionSummary, depth: number): void => {
    // A cycle (two sessions forked from each other) must not loop.
    if (seen.has(session.id)) return;
    seen.add(session.id);
    rows.push({ session, depth });
    for (const child of forks.get(session.id) ?? []) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);
  // Whatever is left is part of a fork cycle; show it rather than lose it.
  for (const session of sessions) walk(session, 0);
  return rows;
}
