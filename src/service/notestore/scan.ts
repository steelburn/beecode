/**
 * The one markdown scanner behind every knowledge surface (`docs/notestore.md`, phase 3).
 *
 * A memory note and a skill are the same thing on disk — a `.md` file with front matter —
 * and until now each store had its own `readdir`, its own front-matter reader and its own
 * change-detection fingerprint. Two scanners drift: the same broken file was quarantined by
 * one and silently dropped by the other, and the skills side had no way to say "3 files
 * skipped" at all.
 *
 * The scanner only *finds and reads*; accepting a file stays the consumer's business. A
 * note without front matter is rejected by `validate.ts`, a skill without front matter is
 * not (its name falls back to the first heading), and both read that decision from the
 * same `ScannedFile`.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { join, relative } from 'node:path';
import { NoteParseError, parseNote, type NoteValue } from './parse';

/**
 * `flat` — every `*.md` in the root is an item (notes).
 * `dir-per-item` — a folder per item holding one of `candidates`, or a bare `*.md` (skills).
 */
export type ScanLayout = 'flat' | 'dir-per-item';

export interface ScanOptions {
  layout?: ScanLayout;
  /** File names that identify an item folder, in preference order (`dir-per-item`). */
  candidates?: string[];
  /** Basenames to ignore in the root, e.g. the generated `index.md`. */
  skip?: string[];
  /** Ceiling on the file size. A larger file comes back as `oversize`, never truncated. */
  maxBytes?: number;
}

export interface ScannedFile {
  /** Path relative to the root, forward-slashed — what the panel shows the user. */
  path: string;
  /** Item name: the file stem (`flat`) or the folder name (`dir-per-item`). */
  name: string;
  /** Front matter, or undefined when the file has none or it did not parse. */
  front?: Record<string, NoteValue>;
  /**
   * Why the file cannot be used as-is. `no-front-matter` is fatal for a note and fine for a
   * skill; `oversize` and `unreadable` are fatal for both.
   */
  problem?: string;
  /** Body after the front matter — the whole file for `no-front-matter`, '' otherwise. */
  body: string;
  /** The file as it came off disk — '' when it could not be read. */
  text: string;
  bytes: number;
}

const DEFAULT_CANDIDATES = ['SKILL.md'];

/** Every markdown item under `root`, in name order. A missing root is an empty list. */
export async function scanMarkdown(root: string, options: ScanOptions = {}): Promise<ScannedFile[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return []; // Missing root is normal: most users have no notes or skills yet.
  }

  const layout = options.layout ?? 'flat';
  const skip = new Set(options.skip ?? []);
  const out: ScannedFile[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith('.') || skip.has(entry.name)) continue;
    const name = entry.name.replace(/\.md$/i, '');
    let file = '';
    if (entry.isDirectory()) {
      if (layout !== 'dir-per-item') continue;
      file = candidateIn(join(root, entry.name), options.candidates ?? DEFAULT_CANDIDATES) ?? '';
      if (!file) continue;
    } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
      file = join(root, entry.name);
    } else {
      continue;
    }
    out.push(await readOne(root, file, name, options.maxBytes));
  }

  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The change-detection digest for a set of roots: path, mtime and size of every item file.
 * Shared so both stores notice exactly the same edits.
 */
export async function fingerprintRoots(roots: string[], options: ScanOptions = {}): Promise<string> {
  const rows: string[] = [];
  for (const root of roots) {
    for (const file of await scanMarkdown(root, options)) {
      const info = await stat(join(root, file.path)).catch(() => undefined);
      if (info) rows.push(`${file.path}:${info.mtimeMs}:${info.size}`);
    }
  }
  rows.sort();
  return sha1(rows.join('\n'));
}

/** Stable hash used for cache keys and folder names. */
export function sha1(value: string): string {
  return createHash('sha1').update(value).digest('hex');
}

async function readOne(root: string, file: string, name: string, maxBytes?: number): Promise<ScannedFile> {
  const path = relative(root, file).replace(/\\/g, '/');
  const info = await stat(file).catch(() => undefined);
  if (!info) return { path, name, bytes: 0, body: '', text: '', problem: 'unreadable' };
  if (maxBytes && info.size > maxBytes) {
    return { path, name, bytes: info.size, body: '', text: '', problem: 'oversize' };
  }
  const text = await readFile(file, 'utf8').catch(() => undefined);
  if (text === undefined) {
    return { path, name, bytes: info.size, body: '', text: '', problem: 'unreadable' };
  }

  try {
    const parsed = parseNote(text);
    return { path, name, bytes: info.size, text, front: parsed.data, body: parsed.body };
  } catch (error) {
    const reason = error instanceof NoteParseError ? error.reason : 'unreadable';
    // No front matter still leaves a readable markdown file; only notes insist on it.
    const body = reason === 'no-front-matter' ? text : '';
    return { path, name, bytes: info.size, text, body, problem: reason };
  }
}

function candidateIn(dir: string, candidates: string[]): string | undefined {
  for (const candidate of candidates) {
    const file = join(dir, candidate);
    if (existsSync(file)) return file;
  }
  return undefined;
}
