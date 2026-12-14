/**
 * NoteStore validation and the quarantine buckets (docs/notestore.md §3.3–§3.5).
 * A bad note is quarantined and counted, never allowed to fail the whole store.
 */
import { resolve, sep } from 'node:path';
import type { NoteValue } from './parse';

/** Parity with `skills/store.ts` `slug()`: the same scanner can index skills and notes. */
export const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const CATEGORIES = ['instruction', 'correction', 'preference', 'context'] as const;
export type NoteCategory = (typeof CATEGORIES)[number];

/** Ranking weight per category — the primary sort key of the prompt block (§4.3). */
export const CATEGORY_WEIGHT: Record<NoteCategory, number> = {
  instruction: 4,
  correction: 3,
  preference: 2,
  context: 1,
};

export const SCOPES = ['user', 'workspace'] as const;
export type NoteScope = (typeof SCOPES)[number];

export const TRUSTS = ['user', 'agent'] as const;
export type NoteTrust = (typeof TRUSTS)[number];

/** §3.3: entry cap. Over this the note is quarantined, not silently truncated. */
export const MAX_BODY_BYTES = 8 * 1024;

/** §3.3: `summary` is one line, no markdown, ≤ 80 chars. */
export const MAX_SUMMARY = 80;

/** Normalise a key the way the writer is allowed to: lowercase, `[a-z0-9_-]` only. */
export function normalizeKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 64);
}

export function isCategory(value: string): value is NoteCategory {
  return (CATEGORIES as readonly string[]).includes(value);
}

export function isTrust(value: string): value is NoteTrust {
  return (TRUSTS as readonly string[]).includes(value);
}

/** Containment guard: a notes path must never escape its root, however it was constructed. */
export function within(dir: string, file: string): boolean {
  const root = resolve(dir);
  const target = resolve(file);
  return target === root || target.startsWith(root + sep);
}

/**
 * The quarantine reason for a parsed note, or `undefined` when it is acceptable.
 * `fileKey` is the file name without `.md`: a note whose `key` disagrees with its own
 * file name is quarantined, because the file system is the index's only real key (§4).
 */
export function quarantineReason(
  data: Record<string, NoteValue>,
  body: string,
  fileKey: string,
): string | undefined {
  const key = typeof data.key === 'string' ? data.key : '';
  if (!key) return 'missing-key';
  if (key !== fileKey) return 'key-mismatch';
  if (!KEY_RE.test(key)) return 'invalid-key';
  if (!key) return 'invalid-key';
  const category = typeof data.category === 'string' ? data.category : '';
  if (!category) return 'missing-category';
  if (!isCategory(category)) return 'bad-category';
  const trust = typeof data.trust === 'string' ? data.trust : '';
  if (trust && !isTrust(trust)) return 'bad-trust';
  // §3.3: an instruction is a rule about the agent itself — only the user may write one.
  if (category === 'instruction' && trust === 'agent') return 'instruction-not-agent-writable';
  const updated = typeof data.updated === 'string' ? data.updated : '';
  if (!updated) return 'missing-updated';
  if (Number.isNaN(Date.parse(updated))) return 'bad-updated';
  const expires = typeof data.expires === 'string' ? data.expires : '';
  if (expires && Number.isNaN(Date.parse(expires))) return 'bad-expires';
  if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) return 'body-too-long';
  return undefined;
}

/** §3.5 warnings: indexed, but worth telling the writer about. */
export function warnings(data: Record<string, NoteValue>, body: string, known: Set<string>): string[] {
  const out: string[] = [];
  for (const name of Object.keys(data)) {
    if (!known.has(name)) out.push(`unknown-field:${name}`);
  }
  if (/^#{1,6}\s/m.test(body)) out.push('heading-in-body');
  return out;
}
