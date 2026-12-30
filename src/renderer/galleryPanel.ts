/**
 * The Skills & MCP gallery card: browse one category at a time, search it, and hand an entry to
 * its wizard.
 *
 * Not nested in the settings panel because the same card is the main-area Gallery tab — one
 * implementation, two mount points.
 *
 * The service does the paging: a category holds thousands of entries, so the card asks for one
 * window and keeps appending as the list is scrolled. Every wait is announced — the catalog
 * download and a skill install both report through `gallery.progress`, which the service pushes.
 */
import type {
  GalleryCategory,
  GalleryDetail,
  GalleryInstallResult,
  GalleryItem,
  GalleryKind,
  GalleryListResult,
  GalleryProgress,
  GallerySource,
  McpServerStatus,
  SkillInfo,
} from '../shared/protocol';
import { clear, h } from './dom';

/** Rows asked for at a time; the list keeps loading the next window as it is scrolled. */
const PAGE = 60;

/** The query the card sends: a bucket, a window and the filters in force. */
export interface GalleryListQuery {
  query?: string;
  kind?: GalleryKind;
  /** One catalog at a time, so the rows of each can paint as it lands. */
  source?: GallerySource;
  refresh?: boolean;
  /** A browse bucket: `all`, or a category id from an earlier response. */
  category?: string;
  offset?: number;
  limit?: number;
}

export interface GalleryCardCallbacks {
  galleryList?(input: GalleryListQuery): Promise<GalleryListResult>;
  galleryDetail?(id: string): Promise<GalleryDetail>;
  galleryInstall?(id: string, confirm?: boolean): Promise<GalleryInstallResult>;
  openMcpWizard?(item: GalleryItem): void;
  /** `from` is the filter the card is showing, so "Install another" can offer the same view. */
  openSkillWizard?(item: GalleryItem, from?: GalleryListQuery): void;
  reloadIntegrations?(): Promise<void>;
  /** Switch the main area to the Gallery tab (the settings card is a pointer to it). */
  openGallery?(): void;
  /** What is installed right now — the Installed pane paints from the live service state. */
  installed?(): GalleryInstalled;
  /** Remove one installed entry; the pane repaints itself when the promise settles. */
  removeServer?(name: string): Promise<unknown>;
  removeSkill?(name: string): Promise<unknown>;
}

/** The Installed pane's input: the service's current view of this machine. */
export interface GalleryInstalled {
  /** Whether `servers`/`skills` have been read at least once — empty is not the same as unread. */
  loaded?: boolean;
  servers?: McpServerStatus[];
  skills?: SkillInfo[];
}

/**
 * The card that is currently waiting for a download.
 *
 * Only one card can be waiting at a time (the settings card and the tab mount the same panel but
 * the user drives one of them), so the service's progress event goes to the last one that asked.
 */
let waiting: ((progress: GalleryProgress) => void) | undefined;

/** Feed one `gallery.progress` event to the card that is waiting for it. */
export function galleryProgress(progress: GalleryProgress): void {
  waiting?.(progress);
}

const cardInputStyle = {
  width: '100%',
  marginTop: '6px',
  padding: '6px 8px',
  border: '1px solid var(--border)',
  borderRadius: '7px',
  fontFamily: 'inherit',
  fontSize: 'var(--font-size-12)',
} as const;

const textInput = (value: string, placeholder: string): HTMLInputElement => {
  const input = h('input', { type: 'text', placeholder });
  Object.assign(input.style, cardInputStyle);
  input.value = value;
  return input;
};

export function renderGalleryCard(cb: GalleryCardCallbacks): HTMLElement {
  const state = {
    category: 'all',
    query: '',
    kind: '' as '' | GalleryKind,
    items: [] as GalleryItem[],
    categories: [] as GalleryCategory[],
    total: 0,
    loading: false,
    /** The last window came back short: there is nothing left to page in. */
    exhausted: false,
  };
  /**
   * Whether a list answer (or its failure) has arrived. Until then the chip row has nothing to
   * measure: a lone "All" chip reads as "the categories are gone", so it paints placeholders.
   */
  let categoriesSeen = !cb.galleryList;
  let requestSeq = 0;
  let searchTimer: number | undefined;
  let hideTimer: number | undefined;

  const search = textInput('', 'search skills and MCP servers');
  const kind = h('select', {});
  Object.assign(kind.style, cardInputStyle, { width: 'auto', marginTop: '6px' });
  for (const [value, label] of [
    ['', 'Everything'],
    ['skill', 'Skills'],
    ['mcp', 'MCP servers'],
  ] as const) {
    kind.append(h('option', { value, text: label }));
  }
  const reload = h('button', { class: 'btn small ghost', type: 'button', text: 'Reload' });
  const chips = h('div', { class: 'gallery-chips' });
  /**
   * Skill Categories: the chip row under its own title. Bare chips read as anonymous buttons,
   * and the count says how much the catalog holds before the list is scrolled at all.
   */
  const chipsCount = h('span', { class: 'gallery-categories-count' });
  const categories = h(
    'section',
    { class: 'gallery-categories', 'aria-label': 'Skill Categories' },
    h(
      'div',
      { class: 'gallery-categories-head' },
      h('span', { class: 'gallery-categories-title', text: 'Skill Categories' }),
      chipsCount,
    ),
    chips,
  );

  const fill = h('i', {});
  const track = h('div', { class: 'gallery-progress-track' }, fill);
  const barName = h('span', { class: 'gallery-progress-label' });
  const barPct = h('span', { class: 'gallery-progress-pct' });
  const bar = h(
    'div',
    { class: 'gallery-progress hidden' },
    h('div', { class: 'gallery-progress-head' }, barName, barPct),
    track,
  );

  const note = h('p', { class: 'sub gallery-note' });
  const detailBox = h('div', { class: 'gallery-detail hidden' });
  const confirmRow = h('div', { class: 'gallery-confirm hidden' });
  const results = h('div', { class: 'gallery-results' });
  const more = h('button', { class: 'btn small gallery-more hidden', type: 'button', text: 'Load more' });

  /* --------------------------------------------------------------- progress */

  const hideBar = (): void => {
    bar.classList.add('hidden');
    track.classList.remove('unknown');
    fill.style.width = '0%';
  };

  const paintProgress = (progress: GalleryProgress): void => {
    window.clearTimeout(hideTimer);
    bar.classList.remove('hidden');
    const percent =
      typeof progress.percent === 'number' ? Math.max(0, Math.min(100, progress.percent)) : undefined;
    track.classList.toggle('unknown', !progress.done && percent === undefined);
    fill.style.width = `${percent ?? (progress.done ? 100 : 0)}%`;
    const verb = progress.phase === 'install' ? 'Writing' : 'Downloading';
    barName.textContent = progress.error
      ? `${progress.label} — ${progress.error}`
      : `${verb} ${progress.label}`;
    barPct.textContent = progress.done
      ? 'done'
      : [
          percent === undefined ? '' : `${percent}%`,
          size(progress.received),
          progress.total ? `of ${size(progress.total)}` : '',
        ]
          .filter(Boolean)
          .join(' · ');
    if (progress.done || progress.error) hideTimer = window.setTimeout(hideBar, 900);
  };

  /* ------------------------------------------------------------------- list */

  const labelOf = (id: string): string =>
    state.categories.find((entry) => entry.id === id)?.label ?? (id === 'all' ? 'all categories' : id);

  const paintRow = (item: GalleryItem): HTMLElement => {
    const row = h('div', { class: 'row gallery-row' });
    row.append(
      h(
        'div',
        { class: 'gallery-row-head' },
        h('span', { class: `gallery-badge ${item.kind}`, text: item.kind === 'mcp' ? 'MCP' : 'skill' }),
        h('span', { class: 'gallery-name', text: item.name }),
      ),
    );
    if (item.summary) row.append(h('div', { class: 'sub gallery-summary', text: item.summary }));
    const actions = h('div', { class: 'gallery-row-actions' });
    if (cb.galleryDetail) {
      actions.append(
        h('button', {
          class: 'btn small ghost',
          type: 'button',
          text: 'Details',
          on: { click: () => void showDetails(item) },
        }),
      );
    }
    if (cb.galleryInstall) {
      actions.append(
        h('button', {
          class: 'btn small',
          type: 'button',
          text: 'Install',
          on: { click: () => void install(item) },
        }),
      );
    }
    row.append(actions);
    return row;
  };

  const paintResults = (): void => {
    clear(results);
    if (!state.items.length) {
      results.append(
        h('div', {
          class: 'empty',
          text: state.loading
            ? 'Reading the gallery…'
            : state.query
              ? 'No entry matches that search.'
              : 'This category is empty.',
        }),
      );
      return;
    }
    for (const item of state.items) results.append(paintRow(item));
    more.classList.toggle('hidden', state.exhausted || state.items.length >= state.total);
    note.textContent = [
      `${state.items.length} of ${state.total}`,
      state.query ? `matching “${state.query}”` : '',
      state.category === 'all' ? '' : `in ${labelOf(state.category)}`,
      state.exhausted ? '— that is all of them' : '— scroll for more',
    ]
      .filter(Boolean)
      .join(' ');
  };

  const paintChips = (): void => {
    clear(chips);
    chipsCount.textContent = categoriesSeen ? '' : 'reading the catalog…';
    // A cold start has no buckets to measure yet: placeholders say "still reading", where one
    // chip labelled "All" with no count would say "the categories are gone".
    if (!categoriesSeen) {
      chips.setAttribute('aria-busy', 'true');
      for (let index = 0; index < 4; index += 1) {
        chips.append(h('span', { class: 'gallery-chip skeleton' }));
      }
      return;
    }
    chips.removeAttribute('aria-busy');
    const add = (id: string, label: string, count: number): void => {
      const chip = h('button', {
        type: 'button',
        class: `gallery-chip${id === state.category ? ' on' : ''}`,
        on: { click: () => selectCategory(id) },
      });
      chip.append(h('span', { text: label }));
      if (count > 0) chip.append(h('span', { class: 'gallery-chip-count', text: count.toLocaleString() }));
      chips.append(chip);
    };
    const total = state.categories.reduce((sum, entry) => sum + entry.items, 0);
    chipsCount.textContent = `${state.categories.length} categories · ${total.toLocaleString()} entries`;
    add('all', 'All', total);
    for (const entry of state.categories) add(entry.id, entry.label, entry.items);
  };

  const load = async (mode: { append?: boolean; refresh?: boolean } = {}): Promise<void> => {
    if (!cb.galleryList) return;
    const seq = ++requestSeq;
    const offset = mode.append ? state.items.length : 0;
    state.loading = true;
    waiting = paintProgress;
    if (!mode.append) note.textContent = 'Reading the gallery…';
    try {
      const result = await cb.galleryList({
        ...(state.query ? { query: state.query } : {}),
        ...(state.kind ? { kind: state.kind } : {}),
        category: state.category,
        offset,
        limit: PAGE,
        ...(mode.refresh ? { refresh: true } : {}),
      });
      // A newer request (another chip, another search) owns the list now.
      if (seq !== requestSeq) return;
      if (result.categories?.length) state.categories = result.categories;
      categoriesSeen = true;
      const rows = result.items ?? [];
      state.items = mode.append ? [...state.items, ...rows] : rows;
      state.total = typeof result.total === 'number' ? result.total : state.items.length;
      state.exhausted = rows.length < PAGE || state.items.length >= state.total;
      paintChips();
      paintResults();
      if (result.stale) {
        note.textContent = `${note.textContent ?? ''} — the snapshot could not be refreshed, this is the copy on hand`;
      }
    } catch (error) {
      if (seq !== requestSeq) return;
      note.textContent = `the gallery could not be read — ${message(error)}`;
    } finally {
      if (seq === requestSeq) {
        state.loading = false;
        waiting = undefined;
        // A failed first read would leave the placeholders behind: swap in the bare row.
        if (!categoriesSeen) {
          categoriesSeen = true;
          paintChips();
        }
      }
    }
  };

  const selectCategory = (id: string): void => {
    if (id === state.category) return;
    state.category = id;
    state.items = [];
    state.total = 0;
    state.exhausted = false;
    clear(detailBox);
    detailBox.classList.add('hidden');
    paintChips();
    void load();
  };

  /* ---------------------------------------------------------------- details */

  const showDetails = async (item: GalleryItem): Promise<void> => {
    if (!cb.galleryDetail) return;
    clear(detailBox);
    detailBox.classList.remove('hidden');
    detailBox.append(
      h('div', { class: 'gallery-row-head' }, h('span', { class: 'gallery-name', text: item.name })),
      h('p', { class: 'sub', text: 'reading the entry…' }),
    );
    try {
      const entry = await cb.galleryDetail(item.id);
      clear(detailBox);
      detailBox.append(
        h(
          'div',
          { class: 'gallery-row-head' },
          h('span', {
            class: `gallery-badge ${item.kind}`,
            text: item.kind === 'mcp' ? 'MCP' : 'skill',
          }),
          h('span', { class: 'gallery-name', text: entry.name }),
          entry.author ? h('span', { class: 'sub', text: `by ${entry.author}` }) : null,
        ),
        h('p', { class: 'gallery-detail-text', text: entry.description || entry.summary || 'no description published' }),
      );
      if (entry.installCommand) {
        detailBox.append(h('code', { class: 'gallery-cmd', text: entry.installCommand }));
      }
      if (entry.mcp) {
        detailBox.append(
          h('code', {
            class: 'gallery-cmd',
            text: [entry.mcp.command, ...(entry.mcp.args ?? [])].join(' '),
          }),
        );
      }
      if (entry.skillFiles?.length) {
        detailBox.append(
          h('div', {
            class: 'sub',
            text: `${entry.skillFiles.length} SKILL.md file${entry.skillFiles.length === 1 ? '' : 's'} — ${entry.skillFiles
              .slice(0, 4)
              .join(', ')}${entry.skillFiles.length > 4 ? ', …' : ''}`,
          }),
        );
      }
      const actions = h('div', { class: 'gallery-row-actions' });
      if (cb.galleryInstall) {
        actions.append(
          h('button', {
            class: 'btn small',
            type: 'button',
            text: 'Install',
            on: { click: () => void install(item) },
          }),
        );
      }
      actions.append(
        h('button', {
          class: 'btn small ghost',
          type: 'button',
          text: 'Close',
          on: { click: () => detailBox.classList.add('hidden') },
        }),
      );
      detailBox.append(actions);
    } catch (error) {
      clear(detailBox);
      detailBox.append(
        h('div', { class: 'error', text: `could not read ${item.name} — ${message(error)}` }),
      );
    }
  };

  /* ---------------------------------------------------------------- install */

  const summary = (names: string[]): string => {
    if (!names.length) return 'skill';
    if (names.length <= 3) return names.join(', ');
    return `${names.length} skills (${names.slice(0, 3).join(', ')}, …)`;
  };

  const clearConfirm = (): void => {
    clear(confirmRow);
    confirmRow.classList.add('hidden');
  };

  const install = async (item: GalleryItem, confirmed = false): Promise<void> => {
    if (!cb.galleryInstall) return;
    clearConfirm();
    // Both kinds open a wizard: an MCP server is only installed once it has answered a
    // handshake, and a skill is a folder of instructions worth reading before the agent is
    // handed them. Without a wizard the card still installs in one click.
    if (item.kind === 'mcp' && cb.openMcpWizard) {
      cb.openMcpWizard(item);
      note.textContent = `${item.name}: review the definition, then verify the server.`;
      return;
    }
    if (item.kind === 'skill' && cb.openSkillWizard && !confirmed) {
      cb.openSkillWizard(item, {
        ...(state.query ? { query: state.query } : {}),
        ...(state.kind ? { kind: state.kind } : {}),
        category: state.category,
      });
      note.textContent = `${item.name}: review the files, then write them.`;
      return;
    }
    note.textContent = `Installing ${item.name}…`;
    waiting = paintProgress;
    try {
      const result = await cb.galleryInstall(item.id, confirmed);
      if (result.kind === 'confirm') {
        confirmRow.classList.remove('hidden');
        confirmRow.append(
          h('p', { class: 'sub', text: galleryCollectionPrompt(item.name, result.files.length, result.files, result.declared) }),
          h(
            'div',
            { class: 'gallery-row-actions' },
            h('button', {
              class: 'btn small',
              type: 'button',
              text: `Write ${summary(result.files.map(gallerySkillName))}`,
              on: { click: () => void install(item, true) },
            }),
            h('button', {
              class: 'btn small ghost',
              type: 'button',
              text: 'Cancel',
              on: { click: () => { clearConfirm(); note.textContent = `${item.name}: cancelled — nothing was written.`; } },
            }),
          ),
        );
        note.textContent = `${item.name} installs as a collection — read the list before anything is written.`;
        return;
      }
      if (result.kind === 'manual') {
        note.textContent = `${item.name} has no installable definition — ${result.reason}`;
        confirmRow.classList.remove('hidden');
        confirmRow.append(
          h('code', { class: 'gallery-cmd', text: result.installCommand || result.url }),
          h('div', { class: 'sub', text: 'run that yourself, or open the entry’s page for what the site prints' }),
        );
        return;
      }
      note.textContent =
        result.kind === 'mcp'
          ? `${result.server} was added to the config${result.verified ? ' and answered its handshake' : ' — it never completed a handshake, so check its settings'}.`
          : `${item.name}: wrote ${result.installed.join(', ') || 'nothing'}.`;
      void cb.reloadIntegrations?.();
    } catch (error) {
      note.textContent = `${item.name} failed — ${message(error)}`;
    } finally {
      waiting = undefined;
    }
  };

  /* ----------------------------------------------------------------- wiring */

  search.addEventListener('input', () => {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      state.query = search.value.trim();
      state.items = [];
      void load();
    }, 220);
  });

  kind.addEventListener('change', () => {
    state.kind = kind.value as '' | GalleryKind;
    state.items = [];
    void load();
  });

  reload.addEventListener('click', () => void load({ refresh: true }));
  more.addEventListener('click', () => void load({ append: true }));

  // Infinite scroll: the next window arrives before the list runs out, so browsing never stops
  // at an arbitrary 40 rows.
  results.addEventListener('scroll', () => {
    if (state.loading || state.exhausted) return;
    if (results.scrollTop + results.clientHeight < results.scrollHeight - 200) return;
    void load({ append: true });
  });

  /* ------------------------------------------------------------------ panes */

  // One tab strip, two panes: the catalog, and what is already on this machine. Browsing is the
  // default because installing is what the card is opened for; the Installed pane then answers
  // "what did that actually write?" without leaving the card for Settings.
  const tabBrowse = h('button', {
    class: 'gallery-tab on',
    type: 'button',
    text: 'Browse',
    on: { click: () => setTab('browse') },
  });
  const tabInstalled = h('button', {
    class: 'gallery-tab',
    type: 'button',
    text: 'Installed',
    on: { click: () => setTab('installed') },
  });
  const tabs = h(
    'div',
    { class: 'gallery-tabs', role: 'tablist' },
    tabBrowse,
    tabInstalled,
  );
  const browse = h(
    'div',
    { class: 'gallery-browse' },
    h(
      'div',
      { class: 'gallery-toolbar' },
      search,
      kind,
      reload,
      h('span', { class: 'sub', text: 'the snapshot is cached on disk — reload only to re-read it' }),
    ),
    categories,
    bar,
    detailBox,
    confirmRow,
    results,
    more,
    note,
  );
  const installedPane = h('div', { class: 'gallery-installed hidden' });

  /** The last thing the Installed pane said; it outlives the repaint that follows a removal. */
  let installedMessage = '';

  /** The installed pane is a view of the live service state, never a copy of it. */
  const snapshot = (): GalleryInstalled => cb.installed?.() ?? {};

  /**
   * Nothing on the installed pane is undoable, so the button arms on the first click and removes
   * on the second — no modal, and a stray click changes nothing.
   */
  const removeButton = (label: string, run: (name: string) => Promise<unknown>): HTMLElement => {
    const button = h('button', { class: 'btn small ghost', type: 'button', text: 'Remove' });
    let armed = false;
    button.addEventListener('click', () => {
      if (!armed) {
        armed = true;
        button.classList.add('danger');
        button.textContent = `Remove ${label}?`;
        return;
      }
      button.disabled = true;
      button.textContent = 'Removing…';
      void (async () => {
        try {
          await run(label);
          installedMessage = `${label} removed.`;
        } catch (error) {
          installedMessage = `${label} could not be removed — ${message(error)}`;
        } finally {
          paintInstalled();
        }
      })();
    });
    return button;
  };

  const serverRow = (server: McpServerStatus): HTMLElement => {
    const tools = server.tools.length;
    const facts = [
      server.transport,
      tools ? `${tools} ${tools === 1 ? 'tool' : 'tools'}` : 'no tools listed',
      server.serverName && server.serverName !== server.name ? server.serverName : '',
      server.version ?? '',
    ]
      .filter(Boolean)
      .join(' · ');
    return h(
      'div',
      { class: 'gallery-row' },
      h(
        'div',
        { class: 'gallery-row-head' },
        h('span', { class: 'gallery-name', text: server.name }),
        h('span', { class: `gallery-badge ${server.state}`, text: server.state }),
        h('span', { class: 'sub', text: facts }),
      ),
      server.error ? h('p', { class: 'sub gallery-error', text: server.error }) : null,
      cb.removeServer
        ? h('div', { class: 'gallery-row-actions' }, removeButton(server.name, cb.removeServer))
        : null,
    );
  };

  const skillRow = (skill: SkillInfo): HTMLElement =>
    h(
      'div',
      { class: 'gallery-row' },
      h(
        'div',
        { class: 'gallery-row-head' },
        h('span', { class: 'gallery-name', text: skill.name }),
        h('span', { class: 'badge', text: skill.source }),
        h('span', { class: 'sub', text: skill.description }),
      ),
      h('code', { class: 'gallery-cmd', text: skill.path }),
      cb.removeSkill
        ? h('div', { class: 'gallery-row-actions' }, removeButton(skill.name, cb.removeSkill))
        : null,
    );

  const group = (title: string, rows: HTMLElement[], empty: string): HTMLElement =>
    h(
      'div',
      { class: 'gallery-installed-group' },
      h('div', { class: 'gallery-installed-title', text: title }),
      ...(rows.length ? rows : [h('p', { class: 'sub', text: empty })]),
    );

  /** Paint the Installed pane from the service state; called on every switch to that tab. */
  const paintInstalled = (): void => {
    clear(installedPane);
    const { loaded, servers, skills } = snapshot();
    // An empty list and an unread one look the same, so the caller states which it is. Without
    // the flag, fall back to presence — the pane must never claim "0 installed" it has not seen.
    const read = loaded ?? (servers !== undefined && skills !== undefined);
    const head = h('div', { class: 'gallery-installed-head' });
    const reloadInstalled = h('button', {
      class: 'btn small ghost',
      type: 'button',
      text: 'Reload',
    });
    reloadInstalled.addEventListener('click', () => {
      if (!cb.reloadIntegrations) return;
      reloadInstalled.disabled = true;
      reloadInstalled.textContent = 'Reloading…';
      installedMessage = '';
      void cb
        .reloadIntegrations()
        .then(() => {
          installedMessage = 'Re-read from the service.';
        })
        .catch((error: unknown) => {
          installedMessage = `Could not reload — ${message(error)}`;
        })
        .finally(() => paintInstalled());
    });
    head.append(
      h('span', {
        class: 'sub',
        text: read
          ? `${servers?.length ?? 0} MCP ${servers?.length === 1 ? 'server' : 'servers'} · ${skills?.length ?? 0} ${skills?.length === 1 ? 'skill' : 'skills'} on this machine`
          : 'Reading what is installed…',
      }),
      ...(cb.reloadIntegrations ? [reloadInstalled] : []),
    );
    installedPane.append(
      head,
      group(
        'MCP servers',
        (servers ?? []).map(serverRow),
        read ? 'No MCP server is installed — install one from the MCP category.' : 'Reading…',
      ),
      group(
        'Skills',
        (skills ?? []).map(skillRow),
        read ? 'No skill is installed — install one from the catalog.' : 'Reading…',
      ),
      ...(installedMessage ? [h('p', { class: 'sub gallery-note', text: installedMessage })] : []),
    );
  };

  const setTab = (tab: 'browse' | 'installed'): void => {
    const browsing = tab === 'browse';
    tabBrowse.classList.toggle('on', browsing);
    tabInstalled.classList.toggle('on', !browsing);
    tabBrowse.setAttribute('aria-selected', String(browsing));
    tabInstalled.setAttribute('aria-selected', String(!browsing));
    browse.classList.toggle('hidden', !browsing);
    installedPane.classList.toggle('hidden', browsing);
    if (browsing) {
      if (!state.items.length && !state.loading) void load();
      return;
    }
    paintInstalled();
  };

  const card = h(
    'div',
    { class: 'gallery-card' },
    tabs,
    browse,
    installedPane,
    cb.openGallery
      ? h(
          'div',
          { class: 'gallery-row-actions' },
          h('button', {
            class: 'btn small ghost',
            type: 'button',
            text: 'Open in the main area',
            on: { click: () => cb.openGallery?.() },
          }),
          h('span', { class: 'sub', text: 'the gallery as a tab, next to Chat and Slates' }),
        )
      : null,
  );

  paintChips();
  setTab('browse');
  return card;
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

/** `3.6 MB` — the bar's own units, kept short enough for a corner label. */
function size(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 kB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} kB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
