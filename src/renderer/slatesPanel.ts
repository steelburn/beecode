// The Slates panel: every slate of the current session, with its full version history as a
// picker. It sits beside the chat while the user works and is the one place a draft is
// promoted to a package.
//
// Lifted whole out of panels.ts (which had grown past 5,000 lines) along the banner that
// already separated it. It depends on nothing in panels.ts but the callback contract.
import type { SlateSummary } from '../shared/protocol';
import { clear, h } from './dom';
import type { PanelCallbacks } from './panels';

/* ------------------------------------------------------------------- slates */

/**
 * The Slates panel: every slate of the current session, with its full version history as a
 * picker. The SLATE_TAB gallery lists the same slates one click away; this panel keeps them
 * beside the chat while the user works.
 */
export function renderSlates(
  host: HTMLElement,
  slates: SlateSummary[],
  error: string | undefined,
  callbacks: PanelCallbacks,
): void {
  clear(host);
  const section = h('section', { class: 'panel-section slates' });
  section.append(h('h2', { class: 'panel-title', text: 'Slates' }));
  section.append(
    h('p', {
      class: 'hint',
      text: 'Documents the agent wrote in this conversation. A draft lives in .beecode/slates with its session; promote it and it becomes an app of the workspace, in .beecode/apps, that every session can open.',
    }),
  );
  if (error) section.append(h('p', { class: 'hint error', text: error }));
  else if (slates.length === 0) {
    section.append(h('p', { class: 'hint', text: 'No slates yet: the agent creates one with create_slate.' }));
  } else {
    const list = h('div', { class: 'slate-rows' });
    for (const slate of slates) {
      const row = h('div', { class: 'slate-row', dataset: { slateId: slate.id } });
      row.append(h('span', { class: 'slate-row-title', text: slate.title, title: slate.id }));
      const picker = document.createElement('select');
      picker.className = 'slate-row-version';
      picker.title = 'Version to open';
      picker.setAttribute('aria-label', `Version of ${slate.title}`);
      for (const version of [...slate.versions].reverse()) {
        const option = document.createElement('option');
        option.value = String(version.n);
        option.textContent =
          version.n === slate.current ? `v${version.n} (current)` : `v${version.n}`;
        option.selected = version.n === slate.current;
        picker.append(option);
      }
      picker.addEventListener('change', () =>
        callbacks.openSlate?.(slate.id, Number(picker.value)),
      );
      row.append(picker);
      const open = h('button', { type: 'button', class: 'btn ghost small', text: 'Open' });
      open.addEventListener('click', () => callbacks.openSlate?.(slate.id, Number(picker.value)));
      row.append(open);
      if (callbacks.removeSlate) {
        const remove = h('button', {
          type: 'button',
          class: 'btn ghost small',
          text: 'Remove',
          title: 'Delete this slate and all of its versions',
        });
        remove.addEventListener('click', () => void callbacks.removeSlate?.(slate.id));
        row.append(remove);
      }
      // A promoted slate is already an app of the workspace, so only a draft offers the move.
      let promoteForm: HTMLElement | undefined;
      if (callbacks.promoteSlate && slate.scope !== 'workspace') {
        const promote = h('button', {
          type: 'button',
          class: 'btn ghost small',
          text: 'Promote…',
          title: 'Turn this slate into an app of the workspace, where every session can open it',
        });
        promoteForm = h('div', { class: 'slate-row-promote hidden' });
        const write = h('button', {
          type: 'button',
          class: 'btn small',
          text: 'Promote to workspace',
        });
        write.addEventListener('click', () => {
          promoteForm?.classList.add('hidden');
          void callbacks.promoteSlate?.(slate.id, Number(picker.value));
        });
        promote.addEventListener('click', () => promoteForm?.classList.toggle('hidden'));
        promoteForm.append(
          h('p', {
            class: 'hint',
            text: 'Moves every version into .beecode/apps: the slate outlives this session.',
          }),
          write,
        );
        row.append(promote);
      }
      if (callbacks.packageSlate) {
        const pack = h('button', {
          type: 'button',
          class: 'btn ghost small',
          text: 'Package .zip',
          title: 'Write the selected version into a deployable archive in .beecode/exports',
        });
        pack.addEventListener('click', () => void callbacks.packageSlate?.(slate.id, Number(picker.value)));
        row.append(pack);
      }
      list.append(row);
      if (promoteForm) list.append(promoteForm);
    }
    section.append(list);
  }
  host.append(section);
}
