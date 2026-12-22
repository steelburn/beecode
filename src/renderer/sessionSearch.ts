import type { ArchivedSession, SessionSummary } from '../shared/protocol';

/**
 * The rail's session search.
 *
 * One query box covers both halves of the store: the transcripts still listed in the rail and
 * the ones housekeeping moved into the month zips. An archive hit is not a dead end — the rail
 * shows it as a row that restores on click, which is the only way back to an archived
 * transcript from the UI.
 *
 * Matching is deliberately plain — a case-insensitive substring, weighted by where it lands.
 * The list is small enough to scan on every keystroke, and a fuzzy score would make "why is
 * this one first?" unexplainable, which is exactly the complaint a search box has to avoid.
 */

/** Lower-cased, whitespace-collapsed query; an empty string means "no search". */
export function normalizeQuery(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** 3 = title starts with the query, 2 = title contains it, 1 = the rest (id, workspace) does. */
function weight(title: string, extra: string[], query: string): number | undefined {
  const head = title.toLowerCase();
  if (head.startsWith(query)) return 3;
  if (head.includes(query)) return 2;
  if (extra.some((part) => part.toLowerCase().includes(query))) return 1;
  return undefined;
}

/** Heaviest hit first, newest of equal weight first — the order the rail shows them in. */
function ranked<T>(entries: { row: T; weight: number }[], at: (row: T) => string | undefined): T[] {
  return entries
    .sort((a, b) => b.weight - a.weight || (at(b.row) ?? '').localeCompare(at(a.row) ?? ''))
    .map((entry) => entry.row);
}

/** Transcripts the rail lists that match; an empty query leaves the list untouched. */
export function searchSessions(sessions: SessionSummary[], query: string): SessionSummary[] {
  const needle = normalizeQuery(query);
  if (!needle) return sessions;
  const entries: { row: SessionSummary; weight: number }[] = [];
  for (const session of sessions) {
    const hit = weight(session.title ?? '', [session.id, session.cwd ?? ''], needle);
    if (hit !== undefined) entries.push({ row: session, weight: hit });
  }
  return ranked(entries, (row) => row.updatedAt);
}

/**
 * Archived transcripts that match. An empty query matches nothing: the archive is opt-in, so
 * it never pushes the live rows down until the user actually looks for something.
 */
export function searchArchived(archived: ArchivedSession[], query: string): ArchivedSession[] {
  const needle = normalizeQuery(query);
  if (!needle) return [];
  const entries: { row: ArchivedSession; weight: number }[] = [];
  for (const session of archived) {
    const hit = weight(session.title ?? '', [session.id, session.workspace ?? ''], needle);
    if (hit !== undefined) entries.push({ row: session, weight: hit });
  }
  return ranked(entries, (row) => row.updatedAt ?? row.createdAt ?? row.archivedAt);
}

/** The one-line subtext an archived rail row carries: which month zip, and how much is in it. */
export function archivedRowMeta(row: ArchivedSession): string {
  return [`archived ${row.archivedAt}`, row.messageCount ? `${row.messageCount} message(s)` : '']
    .filter((part) => part.length > 0)
    .join(' · ');
}
