/**
 * The matching behind the searchable pickers.
 *
 * A provider can advertise hundreds of models (OpenRouter alone reports 400+), which is more
 * than anyone can scan in a native dropdown. So the list is filtered and ranked by what the
 * user typed. Everything here is pure and works on any `{ value, label }` option, so the
 * top-bar model picker, the Settings model field and the media model override all share one
 * ranking instead of three slightly different ones.
 */

/** One selectable row. `hint` is searched with the label but is not part of it. */
export interface SearchOption {
  value: string;
  label: string;
  hint?: string;
}

/** A named run of options — a configured provider, in the model pickers. */
export interface SearchGroup {
  label: string;
  options: SearchOption[];
}

/** A highlighted span in a label, as [start, end) offsets into the original text. */
export type MatchRange = readonly [number, number];

/** The words a query is made of, lowercased. `"  DeepSeek  R1 "` → `["deepseek", "r1"]`. */
export function queryTokens(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * Where the query sits inside the text, for bolding. The whole query is preferred: someone who
 * typed `deepseek-r1` wants that run lit up, not two separate lit-up pieces of a shorter word.
 * When the run is not there at all (a space the label spells with a slash, say) each word is
 * matched on its own, and the pieces are merged so no character is bolded twice.
 */
export function matchRanges(text: string, query: string): MatchRange[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const haystack = text.toLowerCase();
  // Lowercasing can change length for a few non-ASCII letters, and then the offsets would be
  // wrong: better to highlight nothing than to highlight the wrong letters.
  if (haystack.length !== text.length) return [];
  const whole = occurrences(haystack, needle);
  if (whole.length) return whole;
  return mergeRanges(queryTokens(query).flatMap((token) => occurrences(haystack, token)));
}

function occurrences(haystack: string, needle: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  if (!needle) return out;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    out.push([at, at + needle.length]);
    from = at + needle.length;
  }
  return out;
}

function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const merged: Array<[number, number]> = [];
  for (const range of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  return merged;
}

/** The part of the label after the namespace: `cohere/command-r` → `command-r`. */
function basename(label: string): string {
  const at = Math.max(label.lastIndexOf('/'), label.lastIndexOf(':'));
  return at < 0 ? label : label.slice(at + 1);
}

/**
 * How well an option answers a query, higher being better, 0 meaning it does not match at all.
 *
 * The rungs are deliberately coarse: an exact id beats a prefix, a prefix beats the name after
 * the namespace, that beats the text appearing anywhere, and a query whose words are scattered
 * through the label comes last. Someone typing `r1` into a 400-model list is looking at the
 * front of the list, not at the fact that the row happened to match.
 */
export function optionScore(option: SearchOption, query: string): number {
  const tokens = queryTokens(query);
  if (!tokens.length) return 100;
  const label = option.label.toLowerCase();
  const needle = tokens.join(' ');
  const value = option.value.toLowerCase();
  const hint = (option.hint ?? '').toLowerCase();
  const text = `${label} ${value} ${hint}`;
  if (!tokens.every((token) => text.includes(token))) return 0;
  if (label === needle) return 60;
  if (label.startsWith(needle)) return 50;
  if (basename(label).startsWith(needle)) return 45;
  if (label.includes(needle)) return 40;
  if (tokens.every((token) => label.includes(token))) return 30;
  return 20;
}

/** The matching options of one group, best first — ties keep the order the endpoint reported. */
export function rankOptions<O extends SearchOption>(options: readonly O[], query: string): O[] {
  if (!queryTokens(query).length) return [...options];
  return options
    .map((option, index) => ({ option, index, score: optionScore(option, query) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.option);
}

/**
 * The groups a filter leaves, with each group's options ranked and the empty groups dropped.
 *
 * A query that names the group itself ("openrouter") keeps that group's options whole: the row
 * only shows the model id, so filtering those rows by a provider name would empty the list on
 * the one query that plainly meant "everything from this provider".
 */
export function filterOptionGroups<O extends SearchOption, G extends { label: string; options: readonly O[] }>(
  groups: readonly G[],
  query: string,
): G[] {
  const tokens = queryTokens(query);
  const out: G[] = [];
  for (const group of groups) {
    const hits = rankOptions(group.options, query);
    const named = tokens.length > 0 && group.label !== '' && tokens.every((token) => group.label.toLowerCase().includes(token));
    if (hits.length) out.push(Object.assign({}, group, { options: hits }));
    else if (named) out.push(Object.assign({}, group, { options: [...group.options] }));
  }
  return out;
}

/** How many options the groups hold — the "12 of 431" the picker's footer counts. */
export function countOptions(groups: readonly { options: readonly unknown[] }[]): number {
  return groups.reduce((total, group) => total + group.options.length, 0);
}
