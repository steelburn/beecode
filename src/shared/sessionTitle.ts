/**
 * Session titles.
 *
 * A session is named after the prompt that created it: the line the user typed first is the
 * line they scan the rail for, and it is the only text the rail's search can match on. The
 * title is therefore never paraphrased — only clipped: one line, at most
 * `SESSION_TITLE_MAX_CHARS` characters.
 *
 * 120 characters is twice the original 60. The clip used to land in the middle of a sentence
 * for most prompts (49 of 81 transcripts in a real history had a title of exactly 60), which
 * left the rest of the prompt unsearchable and the hover tooltip unhelpful. The prompt itself
 * stays in the transcript, so clipping the title loses nothing but the display copy.
 */
export const SESSION_TITLE_MAX_CHARS = 120;

/** The cap titles used to be clipped at; `legacyTitleFromPrompt` reproduces it exactly. */
export const LEGACY_SESSION_TITLE_CHARS = 60;

/** One line with no run of spaces: prompts arrive with newlines, indentation and blank lines. */
export function flattenPrompt(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

/**
 * The title a prompt's text yields: one line, clipped at `max` characters.
 *
 * A clip this long lands mid-word more often than not, so it backs up to the last space when
 * there is one in the last 40% of the budget; a single token longer than the budget — a URL, a
 * path — is cut where it stands instead of being dropped whole.
 */
export function titleFromPrompt(text: string, max: number = SESSION_TITLE_MAX_CHARS): string {
  const flat = flattenPrompt(text);
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return (space >= max * 0.6 ? cut.slice(0, space) : cut).trimEnd();
}

/** A subagent's title is short: it is a step inside a conversation, not a conversation. */
export const SUBAGENT_TITLE_MAX_CHARS = 48;

/**
 * The stored title of a subagent session: its task, clipped.
 *
 * The rail nests the row under the session that started it and draws the branch itself — the
 * elbow glyph is the rail's, not the title's — so the task is stored bare. A typed `↳ ` prefix
 * in the title would draw the hierarchy twice, once in the text and once in the glyph.
 */
export function subagentTitle(task: string): string {
  return task.trim().slice(0, SUBAGENT_TITLE_MAX_CHARS);
}

/**
 * What the old 60-character clip produced, character for character: slice the trimmed prompt
 * first, flatten the whitespace afterwards. A migration compares a stored title against this to
 * tell one that was clipped (extend it) from one the user renamed (leave it alone).
 */
export function legacyTitleFromPrompt(text: string): string {
  return text.trim().slice(0, LEGACY_SESSION_TITLE_CHARS).replace(/\s+/g, ' ');
}
