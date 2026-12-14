/**
 * Knowledge folders on the shared scanner (docs/notestore.md §12, phase 3b).
 *
 * A knowledge folder is a read-only docs tree the user attached. Until now the prompt named
 * the folder and stopped there, so the agent had to guess at paths. The same scanner that
 * indexes notes and skills now names what is in the folder: one line per markdown document
 * with its title, and the count of whatever it could not read.
 */
import { scanMarkdown } from './scan';
import type { NoteValue } from './parse';

/** One markdown document as the prompt block names it. */
export interface KnowledgeDoc {
  /** Path relative to the knowledge root, `/`-separated. */
  path: string;
  title: string;
}

export interface KnowledgeIndex {
  root: string;
  /** The documents the block may name — capped by `limit`, sorted by path. */
  docs: KnowledgeDoc[];
  /** Documents found in the folder, before the cap. */
  total: number;
  /** Files the scanner refused (too large or unreadable) — counted, never silently dropped. */
  skipped: number;
}

/** The walk bounds: deep enough for a docs tree, small enough that a wrong root is cheap. */
export const KNOWLEDGE_SCAN = { layout: 'tree' as const, maxBytes: 512 * 1024, depth: 6, limit: 400 };

/**
 * A document's title: its front-matter `title` when it has one, else its first heading, else
 * the file stem. A knowledge folder is full of documents written by other people, so the
 * front matter is optional here — a document with no front matter is a document, not a fault.
 */
function titleOf(front: Record<string, NoteValue> | undefined, body: string, stem: string): string {
  const declared = front?.title;
  if (typeof declared === 'string' && declared.trim()) return declared.trim().slice(0, 80);
  const heading = /^#{1,3}\s+(.+)$/m.exec(body);
  if (heading) return heading[1].trim().slice(0, 80);
  return stem;
}

/** Scan one knowledge folder. A missing or unreadable root scans as empty, never throws. */
export async function indexKnowledge(
  root: string,
  options: { limit?: number; maxBytes?: number; depth?: number } = {},
): Promise<KnowledgeIndex> {
  const entries = await scanMarkdown(root, { ...KNOWLEDGE_SCAN, ...options });
  const docs: KnowledgeDoc[] = [];
  let skipped = 0;
  for (const entry of entries) {
    if (entry.problem === 'oversize' || entry.problem === 'unreadable') {
      skipped += 1;
      continue;
    }
    docs.push({ path: entry.path, title: titleOf(entry.front, entry.body, entry.name) });
  }
  return { root, docs, total: docs.length, skipped };
}
