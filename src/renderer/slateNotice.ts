import type { SlateKind, SlateSummary } from '../shared/protocol';

/**
 * The cue a slate gets the moment it is created: a notice in the corner of the window and a
 * highlight on the slate itself, both in the gallery and in the sidebar list.
 *
 * Kept pure so the rule is testable without a DOM. The renderer re-reads `slate.list` after
 * every `slate.update`, because that event also fires for each later version — so "created"
 * is the difference between two listings of one session, never the event on its own.
 */

/** How long a created slate stays highlighted; the CSS animation is timed to match. */
export const SLATE_PULSE_MS = 5000;

/** How long the corner notice stays before it fades on its own. */
export const SLATE_NOTICE_MS = 6000;

/** What kind of thing was created, in the words the notice uses. */
const KIND_LABEL: Record<SlateKind, string> = {
  markdown: 'Document',
  html: 'App',
  csv: 'Table',
};

/** The slates of `next` that `previous` did not hold yet. */
export function createdSlates(
  previous: readonly SlateSummary[],
  next: readonly SlateSummary[],
): SlateSummary[] {
  const known = new Set(previous.map((slate) => slate.id));
  return next.filter((slate) => !known.has(slate.id));
}

/**
 * The notice for a batch of creations, or undefined when nothing was created. One creation
 * names the slate; several are counted instead, so the card never grows past a couple of lines.
 * A new version of a slate that already exists reports nothing, which is what makes this safe
 * to call on every refresh.
 */
export function slateCreatedNotice(
  created: readonly SlateSummary[],
): { title: string; body: string } | undefined {
  const first = created[0];
  if (!first) return undefined;
  if (created.length > 1) {
    return {
      title: `${created.length} slates created`,
      body: created.map((slate) => slate.title).join(' · '),
    };
  }
  return { title: `${KIND_LABEL[first.kind] || 'Slate'} created`, body: first.title };
}
