import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SessionSnapshot, SessionSummary } from '../../shared/protocol';
import { paths } from '../../shared/tools';
import {
  SESSION_TITLE_MAX_CHARS,
  legacyTitleFromPrompt,
  titleFromPrompt,
} from '../../shared/sessionTitle';
import type { LlmMessage } from '../llm/types';
import type { Logger } from '../logger';
import { sessionWorkspace } from './sessionWorkspace';

/** Bump when the on-disk shape changes; older files are then ignored, not migrated. */
const SCHEMA_VERSION = 1;

/** A session as written to `<home>/sessions/<id>.json`. */
export interface PersistedSession extends SessionSnapshot {
  schemaVersion: number;
  /** Conversation carried over so a resumed session keeps its context. */
  messages?: LlmMessage[];
  /** Workspace root the session belongs to (used to filter the history). */
  workspace?: string;
}

/** How many transcripts the directory walk keeps in flight. */
const LIST_CONCURRENCY = 8;

/** Sidecar file, beside the transcripts, holding one summary line per session. */
const INDEX_FILE = '_index.json';

/** Bump when the index shape changes; an older index is rebuilt from the transcripts. */
const INDEX_VERSION = 1;

/**
 * Records the title cap the transcripts have last been brought up to, so the one-time re-clip
 * runs once per cap instead of walking the whole history on every start. Deliberately not a
 * `.json` name: the directory walk reads every `.json` in here as a transcript.
 */
const TITLE_MARKER = '_titles.meta';

/** A cached summary plus the fingerprint of the file it was read from. */
interface IndexEntry {
  mtimeMs: number;
  size: number;
  summary: SessionSummary;
}

/** What the rail needs about a transcript — everything except the conversation it carries. */
function summarize(record: PersistedSession): SessionSummary {
  const { entries, messages, todos, archivedGoals, ...summary } = record;
  void entries;
  void messages;
  void todos;
  void archivedGoals;
  return filedByWorkspace(summary as unknown as SessionSummary);
}

/**
 * A summary as the rail reads it: filed under the folder the session works in.
 *
 * A transcript an older build wrote can name a workspace its working directory has since
 * left (see `sessionWorkspace`); re-filing on read corrects it without rewriting history.
 */
function filedByWorkspace(summary: SessionSummary): SessionSummary {
  const workspace = sessionWorkspace(summary.workspace, summary.cwd);
  return workspace === summary.workspace ? summary : { ...summary, workspace };
}

/** Map with a concurrency cap, keeping the input order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) results[i] = await fn(items[i]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'session';
}

/** The text of a transcript's first user message — the prompt that named the session. */
function firstPromptText(messages: LlmMessage[] | undefined): string {
  const first = messages?.find((message) => message.role === 'user');
  return typeof first?.content === 'string' ? first.content : '';
}

/**
 * Disk-backed session history.
 *
 * One JSON document per session under `~/.beecode/sessions`, written atomically
 * (temp file + rename) and debounced, so a long streaming turn does not hammer
 * the disk. A corrupt or half-written file is skipped rather than fatal: losing
 * one transcript must never stop the app from starting.
 */
export class SessionStore {
  private timers = new Map<string, NodeJS.Timeout>();
  private pending = new Map<string, PersistedSession>();
  private writes = new Map<string, Promise<void>>();
  /**
   * Parsed index of the directory. The session rail asks for this on every snapshot
   * event, so re-reading every transcript each time would be both slow and pointless:
   * a write drops the cache and the next caller rebuilds it.
   */
  private index?: PersistedSession[];
  /** The walk in flight, so the startup restore and the first `session.list` share one pass. */
  private scanning?: Promise<PersistedSession[]>;
  /** Bumped by every write: a scan that raced one must not seed the cache. */
  private generation = 0;
  /** Summaries keyed by session id, each validated against its file's size and mtime. */
  private meta?: Map<string, IndexEntry>;
  /** The index read in flight, shared by everyone who asks while it loads. */
  private metaLoading?: Promise<Map<string, IndexEntry>>;
  /** Pending write of the sidecar index. */
  private metaTimer?: NodeJS.Timeout;

  constructor(
    private log: Logger,
    private dir: string = paths().sessions,
  ) {}

  /** Forget the parsed directory: the next `list()` reads it again. */
  private dropIndex(): void {
    this.index = undefined;
    this.generation += 1;
  }

  private file(id: string): string {
    return join(this.dir, `${safeId(id)}.json`);
  }

  /** Write immediately. Failures are logged, never thrown at the caller. */
  async save(record: PersistedSession): Promise<void> {
    const path = this.file(record.id);
    const body = JSON.stringify({ ...record, schemaVersion: SCHEMA_VERSION });
    const work = (async () => {
      try {
        await mkdir(this.dir, { recursive: true });
        const tmp = `${path}.tmp`;
        await writeFile(tmp, body, 'utf8');
        await rename(tmp, path);
        this.dropIndex();
        await this.touchMeta(record, path);
      } catch (error) {
        this.log.warn(`session.persist: ${record.id}: ${(error as Error).message}`);
      }
    })();
    this.writes.set(record.id, work);
    await work;
  }

  /** Coalesce bursts (streaming tokens, tool calls) into one write. */
  saveSoon(record: PersistedSession, delayMs = 400): void {
    this.pending.set(record.id, record);
    const existing = this.timers.get(record.id);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(record.id);
      const latest = this.pending.get(record.id);
      if (!latest) return;
      this.pending.delete(record.id);
      void this.save(latest);
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    this.timers.set(record.id, timer);
  }

  /** Flush everything queued (shutdown path). */
  async flush(): Promise<void> {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    const queued = [...this.pending.values()];
    this.pending.clear();
    await Promise.all([...queued.map((record) => this.save(record)), ...this.writes.values()]);
    if (this.metaTimer) {
      clearTimeout(this.metaTimer);
      this.metaTimer = undefined;
    }
    await this.writeMeta();
  }

  async load(id: string): Promise<PersistedSession | undefined> {
    try {
      const raw = await readFile(this.file(id), 'utf8');
      const parsed = JSON.parse(raw) as PersistedSession;
      if (!parsed || typeof parsed.id !== 'string' || parsed.schemaVersion !== SCHEMA_VERSION) {
        return undefined;
      }
      return parsed;
    } catch {
      return undefined;
    }
  }

  /**
   * Stamp `openedAt` on one transcript and return it. Written through `save()`, so the
   * mtime-keyed summary cache and the sidecar index are refreshed with it; the file is left
   * otherwise untouched. Unknown ids read as "nothing to stamp".
   */
  async touch(id: string, at = new Date().toISOString()): Promise<string | undefined> {
    const record = await this.load(id);
    if (!record) return undefined;
    record.openedAt = at;
    await this.save(record);
    return at;
  }

  /**
   * Extend the titles the old 60-character clip cut short.
   *
   * A title is its session's first prompt and that prompt is still in the transcript, so a title
   * that is exactly what the old clip produced is derived again at the current cap. Anything
   * else — a title the user renamed, a fork's — never matches and is left alone. Idempotent, and
   * once per cap: the marker records the cap the history is at, so the next start costs a read.
   */
  async retitle(): Promise<number> {
    const marker = await readFile(join(this.dir, TITLE_MARKER), 'utf8').catch(() => undefined);
    if (marker) {
      try {
        const cap = (JSON.parse(marker) as { cap?: number }).cap ?? 0;
        if (cap >= SESSION_TITLE_MAX_CHARS) return 0;
      } catch {
        // An unreadable marker reads as missing: the pass changes nothing it already changed.
      }
    }
    const names = await readdir(this.dir).catch(() => [] as string[]);
    const ids = names
      .filter((name) => name.endsWith('.json') && name !== INDEX_FILE)
      .map((name) => name.slice(0, -'.json'.length));
    const extended = await mapLimit(ids, LIST_CONCURRENCY, async (id) => {
      const record = await this.load(id).catch(() => undefined);
      const prompt = record ? firstPromptText(record.messages) : '';
      if (!record || !prompt || record.title !== legacyTitleFromPrompt(prompt)) return false;
      const title = titleFromPrompt(prompt);
      if (title === record.title) return false;
      record.title = title;
      await this.save(record);
      return true;
    });
    await mkdir(this.dir, { recursive: true }).catch(() => undefined);
    await writeFile(
      join(this.dir, TITLE_MARKER),
      JSON.stringify({ cap: SESSION_TITLE_MAX_CHARS }),
      'utf8',
    ).catch((error) => this.log.warn(`session.titles: ${(error as Error).message}`));
    return extended.filter(Boolean).length;
  }

  /**
   * Full transcripts, newest first. Corrupt files are ignored; the result is cached until the
   * next write. This parses every conversation, so the rail and the startup restore go through
   * `summaries()` instead and open only the sessions they actually need.
   */
  async list(): Promise<PersistedSession[]> {
    if (this.index) return this.index;
    // One walk at a time: two callers would otherwise read the same tens of megabytes twice.
    this.scanning ??= this.scan().finally(() => {
      this.scanning = undefined;
    });
    return this.scanning;
  }

  /**
   * Reads every transcript. A session file carries its whole conversation, so the files are
   * large and JSON.parse dominates the walk: reading them a few at a time instead of one after
   * another is what keeps a long history from being felt at startup.
   */
  private async scan(): Promise<PersistedSession[]> {
    const generation = this.generation;
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return [];
    }
    const ids = names
      .filter((name) => name.endsWith('.json') && name !== INDEX_FILE)
      .map((name) => name.slice(0, -'.json'.length));
    const read = await mapLimit(ids, LIST_CONCURRENCY, (id) => this.load(id));
    const records = read.filter((record): record is PersistedSession => record !== undefined);
    records.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    // A write that landed mid-scan has already dropped the cache; do not put it back.
    if (generation === this.generation) this.index = records;
    return records;
  }

  /**
   * Summaries only — the session rail's view of the history.
   *
   * A transcript carries its whole conversation, so parsing one costs tens of milliseconds and a
   * long history costs seconds; the rail needs a title, a date and a count. The sidecar index
   * keeps the summary of every transcript that has not moved since it was read, so a refresh
   * costs one readdir and a stat per file: only a file whose size or mtime changed is parsed
   * again. An entry the index does not have, a missing or corrupt index, and a transcript that
   * no longer parses all fall back to reading the file, so the index heals instead of going
   * stale.
   */
  async summaries(workspace?: string): Promise<SessionSummary[]> {
    const meta = await this.readMeta();
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return [];
    }
    const ids = names
      .filter((name) => name.endsWith('.json') && name !== INDEX_FILE)
      .map((name) => name.slice(0, -'.json'.length));
    const alive = new Set(ids);
    const progress = { changed: false };
    for (const id of [...meta.keys()]) {
      if (alive.has(id)) continue;
      meta.delete(id);
      progress.changed = true;
    }

    const found = await mapLimit(ids, LIST_CONCURRENCY, (id) =>
      this.summaryFor(id, meta, progress),
    );
    if (progress.changed) this.scheduleMetaWrite();

    const summaries = found.filter((summary): summary is SessionSummary => summary !== undefined);
    summaries.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    return workspace
      ? summaries.filter((summary) => !summary.workspace || summary.workspace === workspace)
      : summaries;
  }

  /** One transcript's summary: from the index while the file is untouched, else from a parse. */
  private async summaryFor(
    id: string,
    meta: Map<string, IndexEntry>,
    progress: { changed: boolean },
  ): Promise<SessionSummary | undefined> {
    const path = this.file(id);
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(path);
    } catch {
      return undefined;
    }
    const cached = meta.get(id);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      const summary = filedByWorkspace(cached.summary);
      // The row was parsed by an older build: a session whose working directory had already
      // left its workspace still carries the stale group here. Correct the entry itself, so the
      // wrong workspace does not outlive this read in `_index.json` either.
      if (summary !== cached.summary) {
        meta.set(id, { ...cached, summary });
        progress.changed = true;
      }
      return summary;
    }
    const record = await this.load(id);
    if (!record) return undefined;
    const summary = summarize(record);
    meta.set(id, { mtimeMs: info.mtimeMs, size: info.size, summary });
    progress.changed = true;
    return summary;
  }

  /** The sidecar index, read once per process; a missing or corrupt file reads as empty. */
  private async readMeta(): Promise<Map<string, IndexEntry>> {
    if (this.meta) return this.meta;
    this.metaLoading ??= (async () => {
      const map = new Map<string, IndexEntry>();
      try {
        const raw = await readFile(this.indexFile(), 'utf8');
        const parsed = JSON.parse(raw) as {
          version?: number;
          entries?: Record<string, IndexEntry>;
        };
        if (parsed?.version === INDEX_VERSION && parsed.entries) {
          for (const [id, entry] of Object.entries(parsed.entries)) {
            const usable =
              entry &&
              typeof entry.mtimeMs === 'number' &&
              typeof entry.size === 'number' &&
              typeof entry.summary?.id === 'string';
            if (usable) map.set(id, entry);
          }
        }
      } catch {
        // No index yet, or one too broken to trust: the transcripts rebuild it.
      }
      this.meta = map;
      return map;
    })().finally(() => {
      this.metaLoading = undefined;
    });
    return this.metaLoading;
  }

  /** Coalesce index writes: a streaming session saves far more often than the rail is asked. */
  private scheduleMetaWrite(): void {
    if (this.metaTimer) clearTimeout(this.metaTimer);
    const timer = setTimeout(() => {
      this.metaTimer = undefined;
      void this.writeMeta();
    }, 1000);
    if (typeof timer.unref === 'function') timer.unref();
    this.metaTimer = timer;
  }

  private async writeMeta(): Promise<void> {
    const meta = this.meta;
    if (!meta) return;
    try {
      await mkdir(this.dir, { recursive: true });
      const tmp = `${this.indexFile()}.tmp`;
      const body = JSON.stringify({ version: INDEX_VERSION, entries: Object.fromEntries(meta) });
      await writeFile(tmp, body, 'utf8');
      await rename(tmp, this.indexFile());
    } catch (error) {
      this.log.warn(`session.index: ${(error as Error).message}`);
    }
  }

  private indexFile(): string {
    return join(this.dir, INDEX_FILE);
  }

  /** Keep the index in step with a transcript this store just wrote. */
  private async touchMeta(record: PersistedSession, path: string): Promise<void> {
    if (!this.meta) return;
    try {
      const info = await stat(path);
      this.meta.set(record.id, {
        mtimeMs: info.mtimeMs,
        size: info.size,
        summary: summarize(record),
      });
      this.scheduleMetaWrite();
    } catch {
      // A stat we could not do costs the next rail refresh one parse, nothing more.
    }
  }

  async delete(id: string): Promise<void> {
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
    this.pending.delete(id);
    this.dropIndex();
    if (this.meta) {
      this.meta.delete(id);
      this.scheduleMetaWrite();
    }
    try {
      await rm(this.file(id), { force: true });
    } catch (error) {
      this.log.warn(`session.delete: ${id}: ${(error as Error).message}`);
    }
  }

  /** Keep the newest `keep` transcripts, never touching `protect`ed ids. */
  async prune(keep = 200, protect: Iterable<string> = []): Promise<void> {
    const keepIds = new Set(protect);
    const records = await this.list();
    const stale = records.filter((record) => !keepIds.has(record.id)).slice(keep);
    for (const record of stale) await this.delete(record.id);
  }
}
