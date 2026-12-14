/**
 * Proposed notes — what a subagent gets instead of `memory_write` (docs/notestore.md §8).
 *
 * A nested agent may recall memory but may not change what every future session is told, so
 * its write is staged as `proposals/<session>/<key>.md` beside the notes it would have
 * written and the user accepts or discards it. The proposal is a normal note file, so the
 * accept path is a plain `NoteStore.write` and the discard path deletes the file — nothing
 * is remembered until a person says so.
 */
import { mkdir, readdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseNote, serializeNote } from './parse';
import type { NoteValue } from './parse';
import type { NoteInput, NoteOptions, NoteRecord, NoteStore } from './store';
import {
  CATEGORIES,
  KEY_RE,
  MAX_BODY_BYTES,
  MAX_SUMMARY,
  normalizeKey,
  within,
} from './validate';
import type { NoteCategory, NoteScope } from './validate';

/** The folder proposals live in, inside whichever notes root they were staged for. */
export const PROPOSALS_DIR = 'proposals';

/** One staged note as the Memory panel shows it — metadata only, never the body. */
export interface NoteProposal {
  /** `<session>/<key>`: opaque to the renderer, passed straight back to accept or discard. */
  id: string;
  key: string;
  session: string;
  scope: NoteScope;
  category: NoteCategory;
  summary: string;
  updated: string;
}

/** `memory_write`'s shape, minus the fields a subagent does not get to pick freely. */
export interface ProposalInput {
  key: string;
  value: string;
  category?: NoteCategory;
  title?: string;
  summary?: string;
  scope?: NoteScope;
  tags?: string[];
  refs?: string[];
  supersedes?: string[];
}

/**
 * A session id is only ever one folder name here. Everything that is not a plain name
 * character becomes `-`, so a session id can never be `..` or hold a separator.
 */
export function sessionSlug(sessionId: string): string {
  const slug = String(sessionId ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 48);
  return slug || 'session';
}

/** `session/key` is the id; the key is the file name and keeps its own alphabet. */
export function parseProposalId(id: string): { session: string; key: string } {
  const cut = String(id ?? '').indexOf('/');
  if (cut <= 0) throw new Error(`not a proposal id: "${id}"`);
  const session = sessionSlug(id.slice(0, cut));
  const key = normalizeKey(id.slice(cut + 1));
  if (!KEY_RE.test(key)) throw new Error(`not a proposal id: "${id}"`);
  return { session, key };
}

/** A scalar in the front matter is a one-element list as far as the store is concerned. */
function asList(value: NoteValue): string[] {
  return Array.isArray(value) ? value : [value];
}

function oneLine(text: string, max = MAX_SUMMARY): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function summaryOf(body: string): string {
  return oneLine(body.split(/\r?\n/).find((line) => line.trim()) ?? '');
}

/** The id under which a proposal was staged, derived from where it sits on disk. */
function idOf(session: string, key: string): string {
  return `${session}/${key}`;
}

async function proposalRoot(store: NoteStore, cwd: string, scope: NoteScope, options: NoteOptions) {
  const roots = await store.roots(cwd, options);
  const found = roots.find((entry) => entry.scope === scope);
  if (!found) throw new Error(`no ${scope} notes folder to stage a proposal in`);
  return found.dir;
}

/**
 * Stage one note. The same validation the store applies to a write applies here — a
 * proposal that the user could not accept anyway is refused at the moment it is made, so
 * the agent learns immediately instead of the note turning up broken in a review card.
 */
export async function proposeNote(
  store: NoteStore,
  cwd: string,
  input: ProposalInput,
  options: NoteOptions & { session: string },
): Promise<NoteProposal> {
  const key = normalizeKey(input.key);
  if (!KEY_RE.test(key)) throw new Error(`invalid memory key "${input.key}"`);
  const category = input.category ?? 'context';
  if (!CATEGORIES.includes(category)) throw new Error(`invalid memory category "${category}"`);
  if (category === 'instruction') {
    throw new Error('instruction notes are written by the user, never by an agent');
  }
  const body = String(input.value ?? '').trim();
  if (!body) throw new Error('a proposed note needs a body');
  if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) {
    throw new Error('the proposed note is too long for memory (8 KB)');
  }

  const scope: NoteScope = input.scope === 'user' ? 'user' : 'workspace';
  const root = await proposalRoot(store, cwd, scope, options);
  const session = sessionSlug(options.session);
  const dir = join(root, PROPOSALS_DIR, session);
  const file = join(dir, `${key}.md`);
  if (!within(root, file)) throw new Error('proposal path escapes the notes folder');

  const now = new Date().toISOString();
  const data: Record<string, NoteValue> = {
    key,
    category,
    scope,
    trust: 'agent',
    summary: oneLine(input.summary ?? summaryOf(body)),
    created: now,
    updated: now,
  };
  if (input.title?.trim()) data.title = oneLine(input.title, 120);
  if (input.tags?.length) data.tags = input.tags.slice(0, 12);
  if (input.refs?.length) data.refs = input.refs.slice(0, 12);
  if (input.supersedes?.length) data.supersedes = input.supersedes.map(normalizeKey);

  await mkdir(dir, { recursive: true });
  await writeFile(file, serializeNote(data, `${body}\n`), 'utf8');

  return {
    id: idOf(session, key),
    key,
    session,
    scope,
    category,
    summary: String(data.summary),
    updated: now,
  };
}

/** Every staged note, newest first. A broken proposal is not listed and never breaks the list. */
export async function listProposals(
  store: NoteStore,
  cwd: string,
  options: NoteOptions = {},
): Promise<NoteProposal[]> {
  const out: NoteProposal[] = [];
  for (const { scope, dir: root } of await store.roots(cwd, options)) {
    const base = join(root, PROPOSALS_DIR);
    let sessions: string[] = [];
    try {
      sessions = (await readdir(base, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const session of sessions) {
      let names: string[] = [];
      try {
        names = (await readdir(join(base, session))).filter((name) => name.endsWith('.md'));
      } catch {
        continue;
      }
      for (const name of names) {
        try {
          const text = await readFile(join(base, session, name), 'utf8');
          const parsed = parseNote(text);
          const key = normalizeKey(
            typeof parsed.data.key === 'string' ? parsed.data.key : name.replace(/\.md$/, ''),
          );
          if (!KEY_RE.test(key)) continue;
          const category = String(parsed.data.category ?? 'context');
          out.push({
            id: idOf(session, key),
            key,
            session,
            scope,
            category: (CATEGORIES as readonly string[]).includes(category)
              ? (category as NoteCategory)
              : 'context',
            summary: oneLine(
              typeof parsed.data.summary === 'string' ? parsed.data.summary : summaryOf(parsed.body),
            ),
            updated: String(parsed.data.updated ?? ''),
          });
        } catch {
          continue;
        }
      }
    }
  }
  return out.sort((left, right) => right.updated.localeCompare(left.updated));
}

async function proposalFile(
  store: NoteStore,
  cwd: string,
  id: string,
  options: NoteOptions,
): Promise<{ file: string; scope: NoteScope; session: string; key: string }> {
  const { session, key } = parseProposalId(id);
  for (const { scope, dir: root } of await store.roots(cwd, options)) {
    const file = join(root, PROPOSALS_DIR, session, `${key}.md`);
    if (!within(root, file)) continue;
    try {
      if ((await stat(file)).isFile()) return { file, scope, session, key };
    } catch {
      continue;
    }
  }
  throw new Error(`no proposed note "${id}"`);
}

/** Turn a staged note into a real one. The write happens first: a failure keeps the proposal. */
export async function acceptProposal(
  store: NoteStore,
  cwd: string,
  id: string,
  options: NoteOptions = {},
): Promise<{ key: string; scope: NoteScope; path: string }> {
  const { file, scope, key } = await proposalFile(store, cwd, id, options);
  const parsed = parseNote(await readFile(file, 'utf8'));
  const stored = String(parsed.data.category ?? 'context');
  const input: NoteInput = {
    key,
    category: (CATEGORIES as readonly string[]).includes(stored)
      ? (stored as NoteCategory)
      : 'context',
    scope,
    trust: 'agent',
    body: parsed.body.trim(),
  };
  if (typeof parsed.data.title === 'string') input.title = parsed.data.title;
  if (typeof parsed.data.summary === 'string') input.summary = parsed.data.summary;
  if (parsed.data.tags !== undefined) input.tags = asList(parsed.data.tags);
  if (parsed.data.refs !== undefined) input.refs = asList(parsed.data.refs);
  if (parsed.data.supersedes !== undefined) input.supersedes = asList(parsed.data.supersedes);

  const record: NoteRecord = await store.write(cwd, input, options);
  await rm(file, { force: true });
  await pruneSession(file);
  return { key, scope, path: record.meta.path };
}

/** Drop a staged note without writing anything. */
export async function discardProposal(
  store: NoteStore,
  cwd: string,
  id: string,
  options: NoteOptions = {},
): Promise<boolean> {
  const { file } = await proposalFile(store, cwd, id, options);
  await rm(file, { force: true });
  await pruneSession(file);
  return true;
}

/** An empty `proposals/<session>` folder is noise in the notes dir; remove it. */
async function pruneSession(file: string): Promise<void> {
  const dir = join(file, '..');
  try {
    if ((await readdir(dir)).length === 0) await rmdir(dir);
  } catch {
    // the folder is already gone or another proposal is still in it
  }
}
