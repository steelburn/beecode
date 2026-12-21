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
import { toolMediaHtml } from './toolMedia';

/**
 * The card a finished tool call renders as. `failed` cards keep their arguments in sight
 * and never show a preview: whatever the tool wrote is not to be trusted as a picture when
 * the call itself reported an error.
 *
 * `verbosity` decides only whether the card starts open: a preview, or the detailed chat
 * verbosity, opens it; the reader can always fold it back.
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
  return h(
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
      h('div', { class: 'label', text: 'result' }),
      h('pre', { text: formatJsonForDisplay(result, 6000) }),
    ),
  );
}
