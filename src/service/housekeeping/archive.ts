import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { ArchivedSession, HousekeepingArchiveResult } from '../../shared/protocol';
import { readZipArchive, zipArchive, type ZipFile } from '../../shared/zip';
import type { Logger } from '../logger';

/**
 * Cold storage for transcripts the user stopped opening.
 *
 * Archive, never delete-into-the-void: the session file leaves `<home>/sessions` (so the rail
 * stops listing it and `prune()` stops counting it) and lands inside a per-month zip under
 * `<home>/sessions/archive`. `restoreSession` puts one back, byte for byte, which is what
 * makes the proposal safe to accept.
 *
 * A month zip is merged, not overwritten, so two archive passes in the same month accumulate.
 * Nothing here zips a transcript it could not read: a file that vanished mid-pass is skipped
 * and simply is not counted.
 */

export interface ArchiveRequest {
  /** `<home>/sessions` — where the live transcripts are. */
  sessionsDir: string;
  /** `<home>` — `location` in the result is reported relative to it. */
  home: string;
  /** Session ids the caller proposes to archive. */
  ids: string[];
  /** Ids that must be left alone whatever the caller asked (pinned, streaming, open plan). */
  protect?: Iterable<string>;
  /** Drop whole month archives older than this many days; 0 keeps them forever. */
  deleteAfterDays?: number;
  /** Wall clock, injected so the month bucket and the purge cut-off are testable. */
  now?: Date;
  log?: Logger;
}

export interface PurgeResult {
  /** Archive entries dropped for good. */
  deleted: number;
  /** Month zips removed because they went empty. */
  files: string[];
}

/** `YYYY-MM` in UTC: the bucket one archive pass lands in. */
export function monthKey(at: Date): string {
  return `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** First instant after the month a `YYYY-MM` key names. */
function monthEnd(key: string): Date {
  const [year, month] = key.split('-').map((part) => Number.parseInt(part, 10));
  return new Date(Date.UTC(year, month, 1));
}

export async function archiveSessions(request: ArchiveRequest): Promise<HousekeepingArchiveResult> {
  const now = request.now ?? new Date();
  const archiveDir = join(request.sessionsDir, 'archive');
  const location = relative(request.home, archiveDir).split(sep).join('/');
  const protect = new Set(request.protect ?? []);

  const kept = request.ids.filter((id) => protect.has(id)).length;
  const wanted = request.ids.filter((id) => !protect.has(id));

  const files: ZipFile[] = [];
  const archivedIds: string[] = [];
  let bytes = 0;

  for (const id of wanted) {
    const data = await readFile(join(request.sessionsDir, `${safeId(id)}.json`)).catch(() => undefined);
    if (!data) continue;
    files.push({ name: `${safeId(id)}.json`, data });
    archivedIds.push(id);
    bytes += data.length;
  }

  if (files.length) {
    await mkdir(archiveDir, { recursive: true });
    const target = join(archiveDir, `${monthKey(now)}.zip`);
    const existing = await readZip(target, request.log);
    const merged = new Map(existing.map((entry) => [entry.name, entry.data]));
    for (const file of files) merged.set(file.name, file.data);
    const entries = [...merged.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([name, data]) => ({ name, data }));
    await writeFile(target, zipArchive(entries, now).buffer);
    // Only now that the zip is on disk do the live transcripts go: a crash between the two
    // leaves a duplicate, never a hole.
    for (const id of archivedIds) {
      await rm(join(request.sessionsDir, `${safeId(id)}.json`), { force: true });
    }
  }

  const purge = await purgeArchive({
    sessionsDir: request.sessionsDir,
    ...(request.deleteAfterDays ? { deleteAfterDays: request.deleteAfterDays } : {}),
    now,
    ...(request.log ? { log: request.log } : {}),
  });

  return {
    archived: archivedIds.length,
    bytes,
    kept,
    deleted: purge.deleted,
    location,
  };
}

export interface PurgeRequest {
  sessionsDir: string;
  deleteAfterDays?: number;
  now?: Date;
  log?: Logger;
}

/**
 * Drop archive month-zips that are older than the retention horizon. Age is read off the
 * month in the file name — an entry inside the zip has no timestamp of its own, and a
 * session that went idle in March is not meaningfully younger than the zip it landed in.
 */
export async function purgeArchive(request: PurgeRequest): Promise<PurgeResult> {
  const now = request.now ?? new Date();
  const days = request.deleteAfterDays ?? 0;
  const archiveDir = join(request.sessionsDir, 'archive');
  if (days <= 0) return { deleted: 0, files: [] };

  const names = await readdir(archiveDir).catch(() => [] as string[]);
  let deleted = 0;
  const files: string[] = [];

  for (const name of names) {
    const match = /^(\d{4})-(\d{2})\.zip$/.exec(name);
    if (!match) continue;
    const end = monthEnd(`${match[1]}-${match[2]}`);
    if (now.getTime() - end.getTime() < days * 86_400_000) continue;
    const path = join(archiveDir, name);
    const buffer = await readFile(path).catch(() => undefined);
    if (buffer) {
      try {
        deleted += readZipArchive(buffer).length;
      } catch {
        /* an unreadable zip is still past its date — drop it, do not count it */
      }
    }
    await rm(path, { force: true }).catch(() => undefined);
    files.push(name);
    request.log?.info(`housekeeping: dropped archive ${name} (${days}-day horizon)`);
  }

  return { deleted, files };
}

/**
 * Pull one session back out of the archive and put the entry back where the rail looks for
 * it. Returns false when no month zip holds it, so the panel can say so instead of silently
 * doing nothing.
 */
export async function restoreSession(
  id: string,
  sessionsDir: string,
  now = new Date(),
): Promise<boolean> {
  const archiveDir = join(sessionsDir, 'archive');
  const names = (await readdir(archiveDir).catch(() => [] as string[]))
    .filter((name) => /^\d{4}-\d{2}\.zip$/.test(name))
    .sort()
    .reverse();
  const wanted = `${safeId(id)}.json`;

  for (const name of names) {
    const path = join(archiveDir, name);
    const buffer = await readFile(path).catch(() => undefined);
    if (!buffer) continue;
    let entries;
    try {
      entries = readZipArchive(buffer);
    } catch {
      continue;
    }
    const hit = entries.find((entry) => entry.name === wanted);
    if (!hit) continue;

    await writeFile(join(sessionsDir, wanted), hit.data);
    const rest = entries.filter((entry) => entry.name !== wanted);
    if (rest.length) {
      await writeFile(path, zipArchive(rest, now).buffer);
    } else {
      await rm(path, { force: true });
    }
    return true;
  }
  return false;
}

/** `id` as a file name — the same shape the session store writes. */
function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'session';
}

async function readZip(path: string, log?: Logger): Promise<ZipFile[]> {
  const info = await stat(path).catch(() => undefined);
  if (!info) return [];
  const buffer = await readFile(path).catch(() => undefined);
  if (!buffer) return [];
  try {
    return readZipArchive(buffer);
  } catch {
    log?.warn(`housekeeping: archive ${path} is unreadable, starting it over`);
    return [];
  }
}

/** What one archive directory lists: the sessions the month-zips hold. */
export interface ListArchivedRequest {
  sessionsDir: string;
  log?: Logger;
}

/**
 * Everything the month-zips hold, newest first.
 *
 * The zip is the only place an archived session still exists, so this reads the header of each
 * entry rather than keeping a side index that could drift from the files. Called on demand —
 * panel open, session search — never by the background pass.
 */
export async function listArchived(request: ListArchivedRequest): Promise<ArchivedSession[]> {
  const archiveDir = join(request.sessionsDir, 'archive');
  const names = await readdir(archiveDir).catch(() => [] as string[]);
  const rows: ArchivedSession[] = [];

  for (const name of names) {
    const match = /^(\d{4}-\d{2})\.zip$/.exec(name);
    if (!match) continue;
    const buffer = await readFile(join(archiveDir, name)).catch(() => undefined);
    if (!buffer) continue;
    let entries: ZipFile[];
    try {
      entries = readZipArchive(buffer);
    } catch {
      request.log?.warn(`housekeeping: archive ${name} is unreadable, skipping it`);
      continue;
    }
    for (const entry of entries) {
      const row = archivedRow(entry, match[1]);
      if (row) rows.push(row);
    }
  }

  rows.sort((a, b) =>
    (b.updatedAt ?? b.createdAt ?? '').localeCompare(a.updatedAt ?? a.createdAt ?? ''),
  );
  return rows;
}

/** One zip entry as a row; undefined when the entry is not a session file we can read. */
function archivedRow(entry: ZipFile, archivedAt: string): ArchivedSession | undefined {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(entry.data.toString('utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.length > 0 ? value : undefined;
  // Today's file is the snapshot itself; an older archive wraps it under `session`.
  const wrapped = parsed.session;
  const head = (
    wrapped && typeof wrapped === 'object' ? wrapped : parsed
  ) as Record<string, unknown>;
  const id = text(head.id) ?? entry.name.replace(/\.json$/i, '');
  return {
    id,
    title: text(head.title) ?? text(head.name) ?? id,
    origin: head.origin === 'housekeeping' ? 'housekeeping' : undefined,
    workspace: text(parsed.workspace) ?? text(parsed.folderKey),
    createdAt: text(head.createdAt),
    updatedAt: text(head.updatedAt) ?? text(parsed.savedAt),
    archivedAt,
    messageCount:
      typeof head.messageCount === 'number'
        ? head.messageCount
        : Array.isArray(parsed.messages)
          ? parsed.messages.length
          : undefined,
    bytes: entry.data.length,
  };
}
