/**
 * The workspace guide as a list.
 *
 * One element for both surfaces — the setup wizard prints it under the folder picker, Settings
 * prints it in a card of its own — so the words and their order come from one place.
 */
import { WORKSPACE_GUIDE } from '../shared/workspaceGuide';
import { h } from './dom';

/** A titled row per entry: the title says what to do, the text says what it does. */
export function workspaceGuideList(): HTMLElement {
  const list = h('ul', { class: 'workspace-guide' });
  for (const entry of WORKSPACE_GUIDE) {
    list.append(
      h(
        'li',
        { class: 'workspace-guide-item' },
        h('span', { class: 'workspace-guide-title', text: entry.title }),
        h('span', { class: 'workspace-guide-text', text: entry.text }),
      ),
    );
  }
  return list;
}
