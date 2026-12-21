/**
 * What a transcript entry is worth painting, decided apart from the DOM.
 *
 * The rule lives here so the one that produced the empty rows between the tool cards can be
 * asserted in a test without booting a window.
 */
import type { TranscriptEntry } from '../shared/protocol';

/**
 * Whether the entry earns a `.body` of its own. A step that only called tools carries no
 * text, and a body painted for it shows up as an empty bordered row — so the body exists
 * only when there is something to put in it.
 */
export function entryNeedsBody(entry: Pick<TranscriptEntry, 'text'>): boolean {
  return (entry.text ?? '').trim().length > 0;
}
