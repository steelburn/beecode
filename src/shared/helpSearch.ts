/**
 * Searching the help catalogue.
 *
 * Shared by the two help surfaces — the in-app Help tab's search box and the MCP server's
 * `help_search` tool — so "what the app finds" and "what an agent finds" are the same
 * answer. Pure string work, no I/O, no DOM: it runs in the renderer and in a stdio server.
 */

import { HELP_TOPICS, type HelpCategory, type HelpTopic } from './helpTopics';

/** One ranked search result. */
export interface HelpHit {
  id: string;
  title: string;
  category: HelpCategory;
  summary: string;
  /** The body line that matched, trimmed for a list row. */
  snippet: string;
  score: number;
}

/** Longest snippet a hit may carry, so a list row stays a row. */
const SNIPPET_MAX = 160;

/** Words of a query, lowercased. Everything that is not a letter or a digit separates. */
export function helpTokens(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter((word) => word.length > 0);
}

/** Count non-overlapping occurrences of `needle` in `haystack`. */
function occurrences(haystack: string, needle: string): number {
  let count = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    count += 1;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return count;
}

/** The first body line that mentions any of `tokens`, or the summary when none does. */
function snippetFor(topic: HelpTopic, tokens: string[]): string {
  for (const raw of topic.body.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('|') || line.startsWith('#')) continue;
    const lower = line.toLowerCase();
    if (tokens.some((token) => lower.includes(token))) {
      const clean = line.replace(/^[-*]\s+/, '').replace(/[`*]/g, '');
      return clean.length > SNIPPET_MAX ? clean.slice(0, SNIPPET_MAX - 1).trimEnd() + '…' : clean;
    }
  }
  return topic.summary;
}

/**
 * Rank the catalogue against `query`.
 *
 * Every token has to appear somewhere in the topic (title, keywords, summary or body), so
 * a two-word query narrows instead of widening. A match in the title counts most, then a
 * keyword, then the summary, then the body — a topic *about* the word beats one that merely
 * uses it. Ties keep the catalogue's own order, which is roughly "start here first".
 */
export function searchHelp(query: string, limit = 10): HelpHit[] {
  const tokens = helpTokens(query);
  const cap = Math.max(1, Math.min(limit, HELP_TOPICS.length));
  if (tokens.length === 0) return [];

  const scored: { topic: HelpTopic; score: number; order: number }[] = [];
  HELP_TOPICS.forEach((topic, order) => {
    const title = topic.title.toLowerCase();
    const summary = topic.summary.toLowerCase();
    const keywords = topic.keywords.map((word) => word.toLowerCase());
    const body = topic.body.toLowerCase();

    let score = 0;
    for (const token of tokens) {
      const inTitle = title.includes(token);
      const inKeyword = keywords.some((word) => word.includes(token));
      const inSummary = summary.includes(token);
      const inBody = occurrences(body, token);
      if (!inTitle && !inKeyword && !inSummary && inBody === 0) return;
      if (inTitle) score += 12;
      if (inKeyword) score += 6;
      if (inSummary) score += 4;
      score += Math.min(inBody, 5);
    }
    scored.push({ topic, score, order });
  });

  scored.sort((left, right) => right.score - left.score || left.order - right.order);
  return scored.slice(0, cap).map(({ topic, score }) => ({
    id: topic.id,
    title: topic.title,
    category: topic.category,
    summary: topic.summary,
    snippet: snippetFor(topic, tokens),
    score,
  }));
}

/**
 * The ids of the topics that mention the words in a body order — used by the Help tab to
 * keep a topic reachable when the search box filters the list.
 */
export function helpMatchesQuery(topic: HelpTopic, query: string): boolean {
  const tokens = helpTokens(query);
  if (tokens.length === 0) return true;
  const haystack = [topic.title, topic.summary, topic.keywords.join(' '), topic.body]
    .join(' ')
    .toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}
