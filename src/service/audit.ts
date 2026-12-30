import { createHash } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DEFAULT_AUDIT_RETAINED_FILES } from '../shared/defaults';
import type { AuditEntry, AuditVerifyResult } from '../shared/protocol';

/** Rotate the live file once it passes this many bytes. */
const MAX_BYTES = 2 * 1024 * 1024;

/**
 * The `prev` the first record of a complete chain carries. Not a hash of anything: an
 * obvious, greppable marker saying "the chain starts here", so a reader can tell history
 * that begins at the beginning from history whose oldest files retention has deleted
 * (those anchor on a real hash, reported as `anchor` in the verification result).
 */
export const AUDIT_GENESIS = 'genesis';

export interface AuditLogOptions {
  /** Rotate the live file once it passes this many bytes. Tests shrink it. */
  maxBytes?: number;
  /** How many rotated files to keep. The newest rotated file is never the one deleted. */
  retainedFiles?: number;
  /** Clock for the record timestamps and the rotation file name. Tests pin it. */
  now?: () => Date;
}

/**
 * Canonical JSON for hashing: object keys sorted at every level, no whitespace, members
 * whose value is `undefined` dropped exactly as `JSON.stringify` drops them. Field *order*
 * therefore cannot change a hash, so a record written by one build still hashes the same
 * when the next build reads it back.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const members = Object.entries(value as Record<string, unknown>)
    .filter(([, member]) => member !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${members.map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`).join(',')}}`;
}

/**
 * sha256 over the record's canonical JSON, `prev` included and `hash` itself excluded —
 * the value stored on the record. Every field the record shows is therefore covered: an
 * edit to any of them stops the hash matching, and an edit to `prev` stops the next
 * record's link matching.
 */
export function auditRecordHash(record: AuditEntry): string {
  const body: Record<string, unknown> = { ...record };
  delete body.hash;
  return createHash('sha256').update(canonicalJson(body)).digest('hex');
}

/**
 * Walk a chain oldest record first and report the first record that does not verify.
 * Never throws: a file that is not there is skipped (not written yet, or pruned) and an
 * unparseable line is reported as the break rather than blowing up the reader.
 *
 * The chain is contiguous across the rotation files: a record's `prev` is the `hash` of
 * the record before it, even when that record lives in the previous file. The first
 * hashed record of the oldest surviving file anchors the walk — `genesis` for a complete
 * history, or a real hash once retention has deleted older files. A hash chain cannot see
 * a rewrite of its own head (an attacker who recomputes the first record's hash moves the
 * whole anchor); everything after the anchor is covered.
 */
export async function verifyAuditChain(files: string[]): Promise<AuditVerifyResult> {
  const result: AuditVerifyResult = {
    ok: true,
    records: 0,
    preChain: 0,
    files: files.map((file) => basename(file)),
  };
  let expected: string | undefined;
  let index = 0;
  for (const file of files) {
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch {
      continue;
    }
    const rows = raw.split(/\r?\n/);
    for (let line = 0; line < rows.length; line++) {
      const text = rows[line]?.trim() ?? '';
      if (!text) continue;
      let record: AuditEntry;
      try {
        record = JSON.parse(text) as AuditEntry;
      } catch {
        return broken(result, index, undefined, 'corrupt', `${basename(file)} line ${line + 1} is not valid JSON`);
      }
      if (typeof record.hash !== 'string' || !record.hash) {
        if (expected !== undefined) {
          // A hashless record after the chain has started: appended by hand, or by an older
          // build started on top of a chained file. Either way the link is gone.
          return broken(
            result,
            index,
            record.id,
            'unhashed',
            `${basename(file)} line ${line + 1} carries no hash although the chain had already started`,
          );
        }
        // Leading hashless records are 0.4.4 history, written before the chain existed.
        result.preChain += 1;
        result.records += 1;
        index += 1;
        continue;
      }
      if (typeof record.prev !== 'string' || !record.prev) {
        return broken(result, index, record.id, 'link', `record ${record.id} carries a hash but no prev`);
      }
      if (expected === undefined) {
        result.anchor = record.prev;
      } else if (record.prev !== expected) {
        return broken(
          result,
          index,
          record.id,
          'link',
          `record ${record.id} chains to ${digestHint(record.prev)} but the record before it hashes to ${digestHint(expected)} — a record in between was removed or reordered`,
        );
      }
      if (auditRecordHash(record) !== record.hash) {
        return broken(
          result,
          index,
          record.id,
          'hash',
          `record ${record.id} was changed after it was written — its contents no longer hash to the value it carries`,
        );
      }
      expected = record.hash;
      result.records += 1;
      result.verifiedThrough = {
        index,
        id: record.id,
        at: typeof record.at === 'string' ? record.at : '',
      };
      index += 1;
    }
  }
  return result;
}

function broken(
  result: AuditVerifyResult,
  index: number,
  id: string | undefined,
  reason: 'corrupt' | 'hash' | 'link' | 'unhashed',
  detail: string,
): AuditVerifyResult {
  return { ...result, ok: false, break: { index, id, reason, detail } };
}

function digestHint(value: string): string {
  return value.length > 12 ? `${value.slice(0, 12)}…` : value;
}

/**
 * Every file of the chain, oldest first: the rotated files, then a 0.4.4 `audit.jsonl.1`
 * left over from the old two-file rotation (it predates every dated file), then the live
 * file — which may not exist yet.
 */
export async function auditChainFiles(file: string): Promise<string[]> {
  const rotated = (await rotatedFiles(file)).map((entry) => entry.path);
  const legacy = `${file}.1`;
  const out = (await exists(legacy)) ? [legacy, ...rotated] : rotated;
  out.push(file);
  return out;
}

/**
 * Rotated files next to the live one, oldest first. Named `<stem>-YYYYMMDD.jsonl`, with
 * `-2`, `-3` appended when one day rotates more than once — sorted on the (day, counter)
 * pair rather than as plain strings, so `-10` does not sort before `-2`.
 */
async function rotatedFiles(file: string): Promise<{ path: string; day: number; seq: number }[]> {
  const dir = dirname(file);
  const pattern = new RegExp(`^${escapeRegExp(stemOf(file))}-(\\d{8})(?:-(\\d+))?\\.jsonl$`);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: { path: string; day: number; seq: number }[] = [];
  for (const name of names) {
    const match = pattern.exec(name);
    if (!match) continue;
    out.push({ path: join(dir, name), day: Number(match[1]), seq: match[2] ? Number(match[2]) : 1 });
  }
  return out.sort((a, b) => a.day - b.day || a.seq - b.seq);
}

/**
 * The hash the next record must chain to: the last record on disk that carries one.
 * A hashless or corrupt tail contributes nothing, so the next record chains from the last
 * record that was properly written and verification points at the line that broke.
 */
async function lastHashOnDisk(files: string[]): Promise<string> {
  for (const file of [...files].reverse()) {
    let lines: string[];
    try {
      lines = splitLines(await readFile(file, 'utf8'));
    } catch {
      continue;
    }
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const record = JSON.parse(lines[i] ?? '') as AuditEntry;
        if (typeof record.hash === 'string' && record.hash) return record.hash;
      } catch {
        /* keep looking further back */
      }
    }
  }
  return AUDIT_GENESIS;
}

function splitLines(raw: string): string[] {
  return raw.split(/\r?\n/).filter(Boolean);
}

function stemOf(file: string): string {
  return basename(file).replace(/\.jsonl$/i, '');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, (match) => `\\${match}`);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Rotation file date, local time so the name matches the day the user remembers. */
function stampDay(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

/**
 * Append-only JSONL audit trail. Every desktop action, shell command, file write,
 * policy denial and subagent spawn lands here — this is the "what did the agent do"
 * record that survives a crash and is independent of the chat transcript.
 *
 * Each record carries `prev` (the hash of the record before it) and `hash` (sha256 of the
 * record's canonical JSON with `prev` in it), so an edit or a removed line shows up on the
 * next verify. The chain runs across rotations: the first record of a new file chains to
 * the last record of the file that was rotated away. Records written before this existed
 * have no hash; they read as pre-chain history and the chain starts after them.
 */
export class AuditLog {
  private queue: Promise<void> = Promise.resolve();
  private chain: string | undefined;
  private readonly maxBytes: number;
  private readonly retainedFiles: number;
  private readonly now: () => Date;

  constructor(
    private readonly file: string,
    options: AuditLogOptions = {},
  ) {
    this.maxBytes = options.maxBytes ?? MAX_BYTES;
    this.retainedFiles = Math.max(1, Math.floor(options.retainedFiles ?? DEFAULT_AUDIT_RETAINED_FILES));
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Queue one record. The chain link and the hash are computed inside the queue, so the
   * chain order is the write order; the returned object is the record as it stood before
   * those two fields were added (the live activity event uses it, not the chain).
   */
  record(entry: Omit<AuditEntry, 'id' | 'at' | 'prev' | 'hash'>): AuditEntry {
    const at = this.now();
    const full: AuditEntry = {
      id: `${at.getTime().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      at: at.toISOString(),
      ...entry,
    };
    this.queue = this.queue
      .then(() => this.append(full))
      .catch(() => undefined);
    return full;
  }

  private async append(entry: AuditEntry): Promise<void> {
    const prev = await this.chainHead();
    const linked: AuditEntry = { ...entry, prev };
    const record: AuditEntry = { ...linked, hash: auditRecordHash(linked) };
    await mkdir(dirname(this.file), { recursive: true });
    await this.rotateIfNeeded();
    await appendFile(this.file, `${JSON.stringify(record)}\n`, 'utf8');
    this.chain = record.hash;
  }

  /** The hash the next record chains to, read from disk once per run. */
  private async chainHead(): Promise<string> {
    if (this.chain === undefined) {
      this.chain = await lastHashOnDisk(await auditChainFiles(this.file));
    }
    return this.chain;
  }

  /**
   * Rotate to a dated file once the live one passes the cap. Retention prunes only after
   * the rename has landed, so a rotation that fails cannot also take the older files with
   * it. The chain is untouched: the newly rotated file still ends in the last hash written,
   * and the next record — which lands in the fresh live file — chains to it.
   */
  private async rotateIfNeeded(): Promise<void> {
    let size: number;
    try {
      size = (await stat(this.file)).size;
    } catch {
      return;
    }
    if (size <= this.maxBytes) return;
    await rename(this.file, await this.nextDatedPath());
    await this.prune();
  }

  /** `<stem>-YYYYMMDD.jsonl`, then `-2`, `-3`… when the same day rotates more than once. */
  private async nextDatedPath(): Promise<string> {
    const dir = dirname(this.file);
    const stem = stemOf(this.file);
    const day = stampDay(this.now());
    for (let seq = 1; ; seq += 1) {
      const name = seq === 1 ? `${stem}-${day}.jsonl` : `${stem}-${day}-${seq}.jsonl`;
      const path = join(dir, name);
      if (!(await exists(path))) return path;
    }
  }

  /** Drop the oldest rotated files beyond the retention count; the newest is never deleted. */
  private async prune(): Promise<void> {
    const older = (await auditChainFiles(this.file)).slice(0, -1);
    const keep = Math.max(1, this.retainedFiles);
    for (const path of older.slice(0, Math.max(0, older.length - keep))) {
      try {
        await unlink(path);
      } catch {
        /* already gone */
      }
    }
  }

  /**
   * Most recent entries, newest last. A tail reader, not a history: it takes the live file
   * and then as many rotated files (newest first) as it needs to fill `limit`.
   */
  async recent(limit = 200): Promise<AuditEntry[]> {
    await this.queue;
    const out: AuditEntry[] = [];
    for (const line of await this.tailLines(limit)) {
      try {
        out.push(JSON.parse(line) as AuditEntry);
      } catch {
        /* skip corrupt line */
      }
    }
    return out;
  }

  private async tailLines(limit: number): Promise<string[]> {
    const newestFirst = [...(await auditChainFiles(this.file))].reverse();
    const chunks: string[][] = [];
    let have = 0;
    for (const file of newestFirst) {
      if (have >= limit) break;
      let raw: string;
      try {
        raw = await readFile(file, 'utf8');
      } catch {
        continue;
      }
      const lines = splitLines(raw);
      chunks.push(lines);
      have += lines.length;
    }
    return chunks.reverse().flat().slice(-limit);
  }

  /** Walk the whole chain, across every file it spans, and report the first break. */
  async verify(): Promise<AuditVerifyResult> {
    await this.queue;
    return verifyAuditChain(await auditChainFiles(this.file));
  }

  async flush(): Promise<void> {
    await this.queue;
  }
}
