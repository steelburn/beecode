/**
 * The transcript's tool card: one collapsed `<details>` per tool call.
 *
 * It lives apart from `main.ts` so the card can be built from a tool result and a minimal
 * document, without booting the renderer around it. `toolCard.test.ts` uses that to check
 * the path a media tool's result takes: JSON in, preview in place, nothing hidden behind a
 * click. The slate line stays in `main.ts` — opening one means adding a tab.
 */

import type { TranscriptEntry } from '../shared/protocol';
import { type ChatVerbosity, CHAT_VERBOSITY_DEFAULT, toolCardStartsOpen } from './chatVerbosity';
import { formatJsonForDisplay, h } from './dom';
import { decorateCopyables } from './copyables';
import { toolMediaHtml, toolMediaOf } from './toolMedia';

/**
 * The card a finished tool call renders as. `failed` cards keep their arguments in sight
 * and never show a preview: whatever the tool wrote is not to be trusted as a picture when
 * the call itself reported an error.
 *
 * `verbosity` decides whether the card starts open — a preview, or the detailed chat
 * verbosity, opens it and the reader can always fold it back — and, in quiet, whether the
 * JSON receipt behind a preview is painted at all.
 */
export function buildToolResultCard(
  entry: TranscriptEntry,
  verbosity: ChatVerbosity = CHAT_VERBOSITY_DEFAULT,
): HTMLElement {
  const failed = entry.failed === true;
  const result = entry.toolResult ?? entry.text;
  // A tool that wrote a picture, a clip or a recording named its file: show it in the card
  // instead of only the JSON that points at it (see `toolMedia.ts`). Open, because a
  // preview nobody sees is the same as the path it replaces.
  const media = failed ? undefined : toolMediaHtml(result);
  const card = h(
    'details',
    {
      class: `tool-card${failed ? ' failed' : ''}`,
      dataset: { entryId: entry.id },
      open: toolCardStartsOpen(verbosity, media !== undefined),
    },
    h(
      'summary',
      null,
      h('span', { class: 'tname', text: entry.toolName ?? 'tool' }),
      h('span', { class: 'tbadge', text: failed ? 'error' : 'done' }),
    ),
    h(
      'div',
      { class: 'tbody' },
      ...(media === undefined ? [] : [h('div', { class: 'tool-media', html: media })]),
      ...(failed && entry.toolArgs
        ? [
            h('div', { class: 'label', text: 'arguments' }),
            h('pre', { text: formatJsonForDisplay(JSON.stringify(entry.toolArgs), 2000) }),
          ]
        : []),
      // Quiet shows a preview for the media a tool wrote and nothing else, so the JSON
      // receipt naming the path — the thing the preview replaces — stays out of it.
      ...(media !== undefined && verbosity === 'quiet'
        ? []
        : [
            h('div', { class: 'label', text: 'result' }),
            h('pre', { text: formatJsonForDisplay(result, 6000) }),
          ]),
    ),
  );
  // The receipt, the arguments and a media preview are each one click away already, so none
  // of them needs a hand-rolled button: the walk keys off the markup the card was built with
  // (`pre` blocks, a `.tool-media` image) and bolts a copy control onto each.
  decorateCopyables(card);
  return card;
}

/**
 * Whether this tool entry's result names a file worth previewing, and the card therefore holds
 * a picture, a clip or a recording. Quiet verbosity asks this so it keeps that card: the
 * preview is the answer, not detail. A call that reported an error previews nothing.
 */
export function toolEntryHasMedia(entry: TranscriptEntry): boolean {
  if (entry.failed === true) return false;
  return toolMediaOf(entry.toolResult ?? entry.text) !== undefined;
}
