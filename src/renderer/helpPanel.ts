/**
 * The Help card: the whole manual, as a main-area tab.
 *
 * One implementation with two mount points in mind (the Help tab today), and one catalogue
 * behind it — `src/shared/helpTopics.ts`, the same topics the Help MCP server serves. The
 * card owns the reader's place — the open topic and the list's scroll — and it keeps both by
 * moving the highlight in place: opening a topic never rebuilds the list under the pointer.
 */

import { clear, h, renderMarkdown } from './dom';
import { HELP_CATEGORIES, HELP_TOPICS, findHelpTopic, type HelpTopic } from '../shared/helpTopics';
import { helpMatchesQuery } from '../shared/helpSearch';

export interface HelpCardCallbacks {
  /** Take the tab away again: the Help tab is a toggle, not a tab you are stuck in. */
  close(): void;
}

export interface HelpCardOptions {
  /** Topic to open first. Defaults to the first topic in the catalogue. */
  initialTopic?: string;
}

/**
 * Build the Help card.
 *
 * The list is filtered as you type — every word of the query has to appear in a topic —
 * but the article on the right keeps showing whatever you last opened, so a search never
 * blanks the page you were reading.
 */
export function renderHelpCard(
  callbacks: HelpCardCallbacks,
  options: HelpCardOptions = {},
): HTMLElement {
  const first = (options.initialTopic && findHelpTopic(options.initialTopic)) || HELP_TOPICS[0];
  let selectedId = first ? first.id : '';
  let query = '';

  const list = h('nav', { class: 'help-topics', 'aria-label': 'Help topics' });
  const article = h('article', { class: 'help-article' });
  const count = h('span', { class: 'help-count' });
  const search = h('input', {
    type: 'search',
    class: 'help-search',
    placeholder: 'Search the help…',
    'aria-label': 'Search the help',
  }) as HTMLInputElement;

  const card = h(
    'section',
    { class: 'help-card', role: 'region', 'aria-label': 'beeCode help' },
    h(
      'header',
      { class: 'help-header' },
      h(
        'div',
        { class: 'help-heading' },
        h('h2', { text: 'Help' }),
        h('p', {
          class: 'help-sub',
          text:
            'The beeCode manual. The same topics are served to agents over MCP — ' +
            'see “Help as an MCP server”.',
        }),
      ),
      h('button', {
        type: 'button',
        class: 'btn ghost small',
        text: 'Close',
        title: 'Close the help',
        on: { click: () => callbacks.close() },
      }),
    ),
    h('div', { class: 'help-search-row' }, search, count),
    h('div', { class: 'help-columns' }, list, article),
  );

  /** The topics that survive the current query, in catalogue order. */
  function visibleTopics(): HelpTopic[] {
    return query ? HELP_TOPICS.filter((topic) => helpMatchesQuery(topic, query)) : HELP_TOPICS;
  }

  /** Move the highlight to `selectedId` in place: the list keeps its scroll and its focus. */
  function markSelection(): void {
    for (const button of list.querySelectorAll<HTMLButtonElement>('.help-topic')) {
      const active = button.dataset.topic === selectedId;
      button.classList.toggle('active', active);
      button.setAttribute('aria-current', active ? 'true' : 'false');
    }
  }

  function topicButton(topic: HelpTopic): HTMLElement {
    const active = topic.id === selectedId;
    return h(
      'button',
      {
        type: 'button',
        class: `help-topic${active ? ' active' : ''}`,
        title: topic.summary,
        'aria-current': active ? 'true' : 'false',
        dataset: { topic: topic.id },
        on: {
          click: () => {
            selectedId = topic.id;
            // Rebuilding the list here would throw it back to the top, and a reader who
            // clicked a topic halfway down would lose their place in it.
            markSelection();
            paintTopic();
          },
        },
      },
      h('span', { class: 'help-topic-title', text: topic.title }),
      h('span', { class: 'help-topic-summary', text: topic.summary }),
    );
  }

  function paintList(): void {
    clear(list);
    const topics = visibleTopics();
    count.textContent = query
      ? `${topics.length} of ${HELP_TOPICS.length} topics`
      : `${HELP_TOPICS.length} topics`;
    if (topics.length === 0) {
      list.append(
        h('p', {
          class: 'help-empty',
          text: `Nothing in the help matches “${query}”. Try a shorter word — every word of the search has to appear in a topic.`,
        }),
      );
      return;
    }
    for (const category of HELP_CATEGORIES) {
      const inCategory = topics.filter((topic) => topic.category === category);
      if (inCategory.length === 0) continue;
      list.append(h('div', { class: 'help-category', text: category }));
      for (const topic of inCategory) list.append(topicButton(topic));
    }
  }

  function paintTopic(): void {
    const topic = findHelpTopic(selectedId);
    clear(article);
    // A new article starts at its head: the pane keeps its scroll offset across a repaint,
    // so picking another topic would otherwise open it half-scrolled (or bottom-clamped).
    article.scrollTop = 0;
    if (!topic) {
      article.append(h('p', { class: 'help-empty', text: 'Pick a topic on the left.' }));
      return;
    }
    article.append(
      h(
        'header',
        { class: 'help-article-head' },
        h('h3', { text: topic.title }),
        h('p', { class: 'help-article-meta', text: `${topic.category} · ${topic.summary}` }),
      ),
      h('div', { class: 'help-body', html: renderMarkdown(topic.body) }),
    );
  }

  search.addEventListener('input', () => {
    query = search.value.trim();
    paintList();
  });

  paintList();
  paintTopic();
  return card;
}
