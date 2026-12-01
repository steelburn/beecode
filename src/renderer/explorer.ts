import type { FsListing, KnowledgeFolder } from '../shared/protocol';
import { clear, h } from './dom';

/**
 * The workspace explorer: a read-only view of the folders under the workspace root.
 *
 * The service returns one directory at a time (and one file preview at a time), so a huge
 * repository never lands in the UI in one go. Nothing here resolves or joins paths — the
 * service hands back absolute paths and the renderer only echoes them back.
 */

export interface ExplorerState {
  /** Directory currently listed; undefined until the first listing arrives. */
  path?: string;
  listing?: FsListing;
  /** Last failure, shown in place of the listing. */
  error?: string;
  /** Read-only knowledge folders the workspace can consult (shared with other workspaces). */
  knowledge?: KnowledgeFolder[];
  /** Knowledge folder that a copy from the workspace lands in. */
  copyTarget?: string;
  /** Text typed into the "new subfolder" field, kept across re-renders. */
  newFolder?: string;
}

export interface ExplorerCallbacks {
  /** List a directory; without a path the service lists the workspace root. */
  open: (path?: string) => void;
  /** Open a file as a tab in the main area — the only place a file is shown. */
  openDoc: (path: string) => void;
  /**
   * Show a path in the OS file manager: the folder currently listed, or the workspace root.
   * The renderer cannot do this itself — the shell lives in the main process.
   */
  reveal: (path?: string) => void;
  /** Attach a folder as shared read-only knowledge. */
  addKnowledge: () => void;
  /** Detach a knowledge folder; nothing on disk is deleted. */
  removeKnowledge: (path: string) => void;
  /** Pick which knowledge folder copies land in. */
  selectKnowledge: (path: string) => void;
  /** Remember what was typed into the new-subfolder field. */
  editKnowledgeName: (name: string) => void;
  /** Create a subfolder inside a knowledge folder. */
  createKnowledgeFolder: (path: string) => void;
  /** Copy a workspace file into the selected knowledge folder. */
  copyToKnowledge: (path: string) => void;
}

export function renderExplorer(host: HTMLElement, state: ExplorerState, cb: ExplorerCallbacks): void {
  clear(host);
  const card = h('div', { class: 'card explorer' });
  card.append(
    h(
      'div',
      { class: 'explorer-head' },
      h('div', { class: 'card-title', text: 'Workspace files' }),
      h(
        'div',
        { class: 'explorer-head-actions' },
        h('button', {
          class: 'btn ghost small',
          type: 'button',
          text: 'Open',
          title: 'Open this folder in Explorer',
          on: { click: () => cb.reveal(state.path) },
        }),
        h('button', {
          class: 'btn ghost small',
          type: 'button',
          text: '⟳',
          title: 'Reload this folder',
          on: { click: () => cb.open(state.path) },
        }),
      ),
    ),
  );

  if (state.error) {
    card.append(h('div', { class: 'explorer-empty', text: state.error }));
    host.append(card);
    return;
  }

  const listing = state.listing;
  if (!listing) {
    card.append(h('div', { class: 'explorer-empty', text: 'Reading the workspace…' }));
    host.append(card);
    return;
  }

  const crumbs = h('div', { class: 'explorer-crumbs' });
  if (listing.parent) {
    crumbs.append(
      h('button', {
        class: 'btn ghost small',
        type: 'button',
        text: '↑ up',
        title: listing.parent,
        on: { click: () => cb.open(listing.parent) },
      }),
    );
  }
  crumbs.append(h('span', { class: 'explorer-path', text: listing.path, title: listing.path }));
  card.append(crumbs);

  if (!listing.entries.length) {
    card.append(h('div', { class: 'explorer-empty', text: 'This folder is empty.' }));
  } else {
    const list = h('div', { class: 'explorer-list' });
    for (const entry of listing.entries) {
      list.append(
        h(
          'div',
          { class: 'explorer-item' },
          h(
            'button',
            {
              class: `explorer-row${entry.dir ? ' dir' : ''}`,
              type: 'button',
              title: entry.path,
              // A file is read in the main area, never in a pane this narrow: the tab there
              // has the room a table, a log or a picture needs.
              on: { click: () => (entry.dir ? cb.open(entry.path) : cb.openDoc(entry.path)) },
            },
            h('span', { class: 'explorer-icon', text: entry.dir ? '▸' : '·' }),
            h('span', { class: 'explorer-name', text: entry.name }),
            entry.link ? h('span', { class: 'explorer-tag', text: 'link' }) : null,
            entry.size === undefined
              ? null
              : h('span', { class: 'explorer-size', text: formatBytes(entry.size) }),
          ),
          // Copying a workspace file into a knowledge folder used to sit on the in-tab
          // preview header; the file is right here, so the button is too.
          entry.dir
            ? null
            : h('button', {
                class: 'btn ghost small explorer-know',
                type: 'button',
                text: 'K+',
                title: 'Copy into a knowledge folder',
                on: { click: () => cb.copyToKnowledge(entry.path) },
              }),
        ),
      );
    }
    if (listing.truncated) {
      list.append(h('div', { class: 'explorer-empty', text: 'This folder holds more entries than are shown.' }));
    }
    card.append(list);
  }

  // The panel is a drop target (the renderer hands the paths to the main process, which
  // copies them here), so it says so rather than relying on the user guessing.
  card.append(
    h('div', {
      class: 'explorer-note',
      text: 'Drop files here to copy them into this folder.',
    }),
  );
  card.append(renderKnowledge(state, cb));
  host.append(card);
}

/**
 * Shared knowledge folders: attached once, consulted from every workspace, and read-only for
 * the agent. Only the user writes here — attaching a folder, creating a subfolder or copying a
 * workspace file in — so those verbs live in this panel and nowhere in the tool catalogue.
 */
function renderKnowledge(state: ExplorerState, cb: ExplorerCallbacks): HTMLElement {
  const folders = state.knowledge ?? [];
  const target = state.copyTarget ?? folders[0]?.path;
  const section = h('div', { class: 'explorer-knowledge' });
  section.append(
    h(
      'div',
      { class: 'explorer-crumbs' },
      h('span', { class: 'card-title', text: 'Knowledge (read-only)' }),
      h('button', {
        class: 'btn ghost small',
        type: 'button',
        text: 'add folder',
        title: 'Attach a shared read-only folder',
        on: { click: () => cb.addKnowledge() },
      }),
    ),
  );

  if (folders.length === 0) {
    section.append(
      h('div', {
        class: 'explorer-empty',
        text: 'No knowledge folder attached. The agent can only read these, never write them.',
      }),
    );
    return section;
  }

  for (const folder of folders) {
    const active = target === folder.path;
    section.append(
      h(
        'div',
        { class: `explorer-knowledge-row${active ? ' active' : ''}` },
        h('button', {
          class: 'btn ghost small',
          type: 'button',
          text: active ? '[*]' : '[ ]',
          title: active ? 'Copies land here' : 'Send copies here',
          on: { click: () => cb.selectKnowledge(folder.path) },
        }),
        h(
          'button',
          {
            class: 'explorer-row',
            type: 'button',
            title: folder.path,
            on: { click: () => cb.open(folder.path) },
          },
          h('span', { class: 'explorer-name', text: folder.label }),
        ),
        h('button', {
          class: 'btn ghost small',
          type: 'button',
          text: 'detach',
          title: 'Stop reading this folder; nothing on disk is deleted',
          on: { click: () => cb.removeKnowledge(folder.path) },
        }),
      ),
    );
  }

  if (target) {
    section.append(
      h(
        'div',
        { class: 'explorer-knowledge-row' },
        h('input', {
          class: 'explorer-newfolder',
          type: 'text',
          placeholder: 'new subfolder',
          value: state.newFolder ?? '',
          on: {
            input: (event) => cb.editKnowledgeName((event.target as HTMLInputElement).value),
          },
        }),
        h('button', {
          class: 'btn ghost small',
          type: 'button',
          text: 'create',
          title: 'Create this subfolder inside the selected knowledge folder',
          on: { click: () => cb.createKnowledgeFolder(target) },
        }),
      ),
    );
  }

  return section;
}

/** Sizes are read at a glance, so a compact power-of-two form beats the exact byte count. */
function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
