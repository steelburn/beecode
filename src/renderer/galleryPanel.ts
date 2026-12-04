/**
 * The Skills & MCP gallery card: search the catalogs, pick an entry, hand it to its wizard.
 *
 * Not nested in the settings panel because the same card is the main-area Gallery tab — one
 * implementation, two mount points.
 */
import type {
  GalleryDetail,
  GalleryInstallResult,
  GalleryItem,
  GalleryKind,
  GalleryListResult,
} from '../shared/protocol';
import { clear, h } from './dom';

export interface GalleryCardCallbacks {
  galleryList?(input: { query?: string; kind?: GalleryKind }): Promise<GalleryListResult>;
  galleryDetail?(id: string): Promise<GalleryDetail>;
  galleryInstall?(id: string, confirm?: boolean): Promise<GalleryInstallResult>;
  openMcpWizard?(item: GalleryItem): void;
  openSkillWizard?(item: GalleryItem): void;
  reloadIntegrations?(): Promise<void>;
  /** Switch the main area to the Gallery tab (the settings card is a pointer to it). */
  openGallery?(): void;
}

const cardInputStyle = {
  width: '100%',
  marginTop: '6px',
  padding: '6px 8px',
  background: 'var(--bg-inset)',
  color: 'var(--text)',
  border: '1px solid var(--border)',
  borderRadius: '7px',
  fontFamily: 'inherit',
  fontSize: '12px',
} as const;

const textInput = (value: string, placeholder: string): HTMLInputElement => {
  const input = h('input', { type: 'text', placeholder });
  Object.assign(input.style, cardInputStyle);
  input.value = value;
  return input;
};

export function renderGalleryCard(cb: GalleryCardCallbacks): HTMLElement {
  const search = textInput('', 'search the gallery');
  const kind = h('select', {});
  Object.assign(kind.style, cardInputStyle, { width: 'auto', marginTop: '6px' });
  for (const [value, label] of [
    ['', 'Skills & MCP'],
    ['skill', 'Skills'],
    ['mcp', 'MCP servers'],
  ] as const) {
    kind.append(h('option', { value, text: label }));
  }
  const source = h('select', {});
  Object.assign(source.style, cardInputStyle, { width: 'auto', marginTop: '6px' });
  for (const [value, label] of [
    ['', 'Both catalogs'],
    ['agenticskills', 'agenticskills.io'],
    ['skills.sh', 'skills.sh'],
  ] as const) {
    source.append(h('option', { value, text: label }));
  }
  const note = h('p', {
    class: 'sub',
    text: 'Loads agenticskills.io and skills.sh when you ask for it — nothing is fetched up front.',
  });
  // A collection install asks first, and this row is the answer: it is the only place
  // `confirm` is set, which keeps one click on a gallery row from writing a whole pack.
  const confirmRow = h('div', { class: 'row', style: 'display:none;gap:8px;margin:6px 0' });
  const clearConfirm = (): void => {
    confirmRow.hidden = true;
    confirmRow.replaceChildren();
  };
  const results = h('div', {});
  let items: GalleryItem[] = [];
  let loaded = false;

  const renderRows = (): void => {
    clear(results);
    if (!loaded) return;
    const query = search.value.trim().toLowerCase();
    const filtered = items.filter(
      (item) =>
        (!kind.value || item.kind === kind.value) &&
        (!source.value || (item.source ?? 'agenticskills') === source.value) &&
        (!query || `${item.name} ${item.slug} ${item.summary ?? ''}`.toLowerCase().includes(query)),
    );
    if (!filtered.length) {
      results.append(h('div', { class: 'empty', text: 'No entry matches that search.' }));
      return;
    }
    for (const item of filtered.slice(0, 40)) {
      results.append(
        h(
          'div',
          { class: 'row', style: 'align-items:flex-start;gap:12px' },
          h(
            'div',
            {},
            h('strong', { text: item.name }),
            ' ',
            h('span', { class: 'badge', text: item.kind === 'mcp' ? 'MCP' : 'skill' }),
            ' ',
            h('span', {
              class: 'badge',
              text: (item.source ?? 'agenticskills') === 'skills.sh' ? 'skills.sh' : 'agenticskills',
            }),
            h('div', { class: 'sub', text: item.summary ?? item.url }),
          ),
          h('button', {
            class: 'btn small',
            text: 'Details',
            on: { click: () => void showDetails(item) },
          }),
          h('button', {
            class: 'btn small',
            text: 'Install',
            on: { click: () => void install(item) },
          }),
        ),
      );
    }
    if (filtered.length > 40) {
      results.append(
        h('div', { class: 'sub', text: `showing 40 of ${filtered.length} — narrow the search` }),
      );
    }
  };

  const showDetails = async (item: GalleryItem): Promise<void> => {
    if (!cb.galleryDetail) return;
    note.textContent = `Reading ${item.name}…`;
    try {
      const detail = await cb.galleryDetail(item.id);
      note.textContent = [
        detail.name,
        detail.author ? `by ${detail.author}` : '',
        detail.summary || detail.description,
        detail.installCommand ? `command: ${detail.installCommand}` : '',
        detail.mcp ? 'verified server definition available' : '',
        detail.item.url,
      ]
        .filter(Boolean)
        .join(' · ');
    } catch (error) {
      note.textContent = `${item.name}: ${error instanceof Error ? error.message : String(error)}`;
    }
  };

  /** One or two skills by name; a whole collection ("installs as a plugin") by its count. */
  const summary = (names: string[]): string => {
    if (!names.length) return 'skill';
    if (names.length <= 3) return names.join(', ');
    return `${names.length} skills (${names.slice(0, 3).join(', ')}, …)`;
  };

  /**
   * Paint the question a collection install needs. Nothing has been fetched or written at this
   * point; only the button in this row repeats the call, with `confirm: true`.
   */
  const askConfirm = (
    item: GalleryItem,
    count: number,
    files: string[],
    declared: number,
  ): void => {
    clearConfirm();
    confirmRow.hidden = false;
    confirmRow.append(
      h('span', { class: 'sub', text: galleryCollectionPrompt(item.name, count, files, declared) }),
      h('button', {
        class: 'btn small',
        text: `Install ${count} skill${count === 1 ? '' : 's'}`,
        on: {
          click: () => {
            clearConfirm();
            void install(item, true);
          },
        },
      }),
      h('button', {
        class: 'btn small',
        text: 'Cancel',
        on: {
          click: () => {
            clearConfirm();
            note.textContent = `${item.name}: cancelled — nothing was written.`;
          },
        },
      }),
    );
  };

  const install = async (item: GalleryItem, confirmed = false): Promise<void> => {
    if (!cb.galleryInstall) return;
    clearConfirm();
    // Both kinds open a wizard: an MCP server is only installed once it has answered a
    // handshake, and a skill is a folder of instructions worth reading before the agent is
    // handed them. Without a wizard the card still installs in one click.
    if (item.kind === 'mcp' && cb.openMcpWizard) {
      cb.openMcpWizard(item);
      note.textContent = `${item.name}: review the definition, then verify the connection.`;
      return;
    }
    if (item.kind === 'skill' && cb.openSkillWizard) {
      cb.openSkillWizard(item);
      note.textContent = `${item.name}: review the SKILL.md, then install and verify it.`;
      return;
    }
    note.textContent = `Installing ${item.name}…`;
    try {
      const result = await cb.galleryInstall(item.id, confirmed);
      if (result.kind === 'confirm') {
        // The entry is a collection that would seed ~/.beecode/skills with several skills.
        note.textContent = `${item.name}: not installed yet.`;
        askConfirm(item, result.count, result.files, result.declared);
        return;
      }
      note.textContent =
        result.kind === 'skill'
          ? `${item.name}: installed ${summary(result.installed)} — see Skills below.`
          : result.kind === 'mcp'
            ? `${item.name}: added MCP server "${result.server}" — ${
                result.verified
                  ? `verified, ${result.verify.tools.length} tool${result.verify.tools.length === 1 ? '' : 's'}`
                  : `did NOT start: ${result.verify.error ?? 'see the service log'}`
              } — see MCP servers below.`
            : `${item.name}: nothing installed — ${result.reason}${result.installCommand ? ` · ${result.installCommand}` : ` · ${result.url}`}`;
      await cb.reloadIntegrations?.();
    } catch (error) {
      note.textContent = `${item.name}: ${error instanceof Error ? error.message : String(error)}`;
    }
  };

  const load = async (): Promise<void> => {
    if (!cb.galleryList) return;
    note.textContent = 'Loading the catalog from agenticskills.io…';
    try {
      const result = await cb.galleryList({});
      items = result.items;
      loaded = true;
      note.textContent = result.error
        ? `${result.error}${result.stale ? ' — showing the last catalog that loaded.' : ''}`
        : `${items.length} entries (${items.filter((entry) => entry.kind === 'skill').length} skills, ${items.filter((entry) => entry.kind === 'mcp').length} MCP servers) · read ${new Date(result.fetchedAt).toLocaleTimeString()}`;
    } catch (error) {
      loaded = false;
      note.textContent = `Gallery unavailable: ${error instanceof Error ? error.message : String(error)}`;
    }
    renderRows();
  };

  search.oninput = renderRows;
  kind.onchange = renderRows;
  source.onchange = renderRows;

  return h(
    'div',
    { class: 'card' },
    h('h4', { text: 'Gallery' }),
    cb.openGallery
      ? h(
          'div',
          { class: 'row', style: 'gap:8px;margin:4px 0 8px' },
          h('button', {
            class: 'btn small',
            text: 'Open in the main area',
            on: { click: () => cb.openGallery?.() },
          }),
          h('span', { class: 'sub', text: 'the gallery as a tab, next to Chat and Slates' }),
        )
      : null,
    h('p', {
      class: 'sub',
      text: 'Browse the public MCP & Skills catalogs at agenticskills.io and skills.sh. Installing a skill writes it under ~/.beecode/skills; installing an MCP server adds it to the config and starts it, when its page carries a verified definition. Either way a wizard shows what will land before anything is written.',
    }),
    h(
      'div',
      { style: 'display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap' },
      search,
      kind,
      source,
      h('button', { class: 'btn small', text: 'Load gallery', on: { click: () => void load() } }),
    ),
    note,
    confirmRow,
    results,
  );
}

/** `skills/web-design/SKILL.md` → `web-design`, for naming what a collection writes. */
function gallerySkillName(file: string): string {
  const parts = file.split('/');
  return parts.length >= 2 ? (parts[parts.length - 2] ?? file) : file;
}

/**
 * The question a collection install asks before anything is written.
 *
 * Kept pure and exported so the wording is testable without a DOM: the point of the gate is that
 * the user sees *how many* skills land and which ones, not just "install".
 */
export function galleryCollectionPrompt(
  name: string,
  count: number,
  files: string[],
  declared: number = count,
): string {
  const names = files.map(gallerySkillName);
  const shown = names.length <= 3 ? names.join(', ') : `${names.slice(0, 3).join(', ')}, …`;
  // A pack page links members its repo may have moved away; say so rather than quietly
  // installing a fraction of what the entry advertises.
  const stale =
    declared > count
      ? ` ${declared - count} of the ${declared} members it lists are gone from the repo.`
      : '';
  return `${name} writes ${count} skill${count === 1 ? '' : 's'} (${shown}) — nothing has been written yet.${stale}`;
}
