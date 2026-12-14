import type { SlateDelta, SlateSummary } from '../shared/protocol';
import type { SlateDiff } from '../shared/slateDiff';
import { renderSlateDiff, renderSlateDiffError } from './slateDiffView';
import { liveSlateLabel } from './slateLive';
import { clear, h } from './dom';
import { stageOnScreen, watchStage, type StageWatcher } from './nativeStage';
import { galleryLiveUp, parseSlateOrigins } from './slateDocLive';
import type { SlateLiveBounds, SlateLiveState } from '../shared/slateSandbox';

/**
 * The SLATE_TAB pane: every slate the agent wrote in this session, newest last, each with
 * its version list.
 *
 * The gallery never renders a document itself. A slate version is a file, so opening one
 * opens a document tab and the existing markdown / HTML / CSV viewers do the work — that
 * is why a slate needs no renderer of its own.
 */

/** The bounds observer of the live page, re-created on every render. */
let paneObserver: ResizeObserver | null = null;
/** The watcher behind it: same rule as the document pane — follow a move, stand down under an overlay. */
let paneStage: StageWatcher | null = null;

export interface SlateGalleryHandlers {
  /** Compare two versions; the gallery renders the result in its own panel. */
  diffSlate(id: string, from: number, to: number): Promise<SlateDiff>;
  /** Open one version in a tab; without a version the current one is opened. */
  openSlate(id: string, version?: number): void;
  removeSlate(id: string): void;
  /** Promote a draft into an app of the workspace (`slate.promote`). */
  promoteSlate(id: string, version: number): void;
  /** Write one version into a deployable archive (`slate.package`). */
  packageSlate(id: string, version: number): void;
  /** Grant or withdraw execution for a slate, and set the origins it may call. */
  setSlateLive(id: string, enabled: boolean, origins: string[]): Promise<void>;
  /** Run one version in the sandboxed view that covers this pane. */
  runSlateLive(id: string, version: number, bounds: SlateLiveBounds): void;
  /** Keep the sandboxed view aligned with the pane it covers. */
  boundsSlateLive(bounds: SlateLiveBounds): void;
  stopSlateLive(): void;
  /** The same page in the browser the user already has. Only a page that is up has an address. */
  openSlateLiveExternal(): void;
}

export interface SlateGalleryView {
  /** What the sandboxed page is doing, when one is on screen. */
  liveView?: SlateLiveState;
  /** Blocks still streaming in, shown above the finished slates. */
  live?: SlateDelta[];
  slates: SlateSummary[];
  /** Set when the last `slate.list` failed, so the pane can say why it is empty. */
  error?: string;
}

export function renderSlateGallery(
  pane: HTMLElement,
  view: SlateGalleryView,
  handlers: SlateGalleryHandlers,
): void {
  clear(pane);
  const live = h('div', { class: 'slate-live' });
  const diffPanel = h('div', { class: 'slate-diff-panel hidden' });
  /**
   * The strip that survives a run.
   *
   * A live page is a native view painted over the pane, so every control inside the
   * gallery — the tile's Stop, its way out to a browser — ends up *underneath* it and
   * cannot be clicked. This bar is above the rectangle the page fills: the two controls
   * that have to stay reachable while it runs live here.
   */
  const liveBar = h('div', { class: 'slate-live-bar hidden' });
  // Flex order puts these above / below the list without depending on where the
  // gallery appends its own markup.
  pane.append(liveBar, live, diffPanel);
  const list = h('div', { class: 'slate-gallery-list' });
  /**
   * The tile only knows "diff these two versions"; the panel belongs to the gallery, so
   * a diff cannot be orphaned when a tile is re-rendered underneath it.
   */
  const tileHandlers: SlateGalleryHandlers = {
    ...handlers,
    diffSlate: async (id, from, to) => {
      diffPanel.classList.remove('hidden');
      try {
        const result = await handlers.diffSlate(id, from, to);
        renderSlateDiff(diffPanel, result);
        return result;
      } catch (err) {
        renderSlateDiffError(diffPanel, err instanceof Error ? err.message : String(err));
        return { from, to, hunks: [], added: 0, removed: 0, identical: true };
      }
    },
  };
  // The live page fills the pane minus the live bar above it: the bar has to stay
  // outside the page, or the user cannot reach the controls that stop it.
  const pageBox = (): { left: number; top: number; width: number; height: number } => {
    const rect = pane.getBoundingClientRect();
    const skip = Math.round(liveBar.getBoundingClientRect().height);
    return {
      left: Math.round(rect.left),
      top: Math.round(rect.top + skip),
      width: Math.round(rect.width),
      height: Math.round(Math.max(0, rect.height - skip)),
    };
  };
  const paneBounds = (): SlateLiveBounds => {
    const box = pageBox();
    return { x: box.left, y: box.top, width: box.width, height: box.height };
  };
  for (const slate of view.slates) {
    const tile = slateTile(slate, tileHandlers);
    if (slate.kind === 'html') tile.append(liveControls(slate, tileHandlers, view.liveView, paneBounds));
    list.append(tile);
  }
  paneObserver?.disconnect();
  paneObserver = null;
  paneStage?.stop();
  paneStage = null;
  if (view.liveView?.visible) {
    // Before the watcher starts: the bar is what the page has to leave uncovered, so its
    // height must be real by the time the first rectangle is measured.
    fillLiveBar(liveBar, view, handlers);
    // The live page is a native view over this pane: it has to follow a pane that is *moved*
    // by a panel opening above it, and it has to stand down while a dialog covers it.
    paneStage = watchStage({
      rect: () => pageBox(),
      own: () => pane,
      hidden: () => !stageOnScreen(pane),
      report: (bounds) => handlers.boundsSlateLive(bounds),
    });
    paneObserver = new ResizeObserver(() => paneStage?.start());
    paneObserver.observe(pane);
    paneStage.start();
  }
  renderLiveTiles(live, view.live ?? []);

  pane.append(
    h(
      'div',
      { class: 'slate-gallery' },
      h(
        'header',
        { class: 'slate-gallery-head' },
        h('h3', { text: 'Slates' }),
        h('p', {
          text: 'Documents the agent wrote for this session. Opening one shows that version in its own tab.',
        }),
      ),
      view.error
        ? h('p', { class: 'slate-gallery-error', text: `Could not list the slates: ${view.error}` })
        : undefined,
      view.slates.length
        ? list
        : h('p', {
            class: 'slate-gallery-empty',
            text: 'No slates yet. Ask the agent for a document and it lands here instead of in the chat.',
          }),
    ),
  );
}

function slateTile(slate: SlateSummary, handlers: SlateGalleryHandlers): HTMLElement {
  const versions = slate.versions.length;
  const current = slate.versions.find((version) => version.n === slate.current) ?? slate.versions[0];
  const open = h('button', {
    type: 'button',
    class: 'btn ghost small',
    text: `Open v${slate.current}`,
    title: 'Open the current version in its own tab',
  });
  open.addEventListener('click', () => handlers.openSlate(slate.id, slate.current));

  const actions = h('div', { class: 'slate-tile-actions' }, open);
  // A single version has nothing to pick, so the picker only exists once it can differ.
  if (versions > 1) {
    const picker = h('select', { class: 'slate-version', title: 'Open an older version' }) as HTMLSelectElement;
    picker.append(h('option', { value: '', text: `v${slate.current} (current)` }));
    for (const version of [...slate.versions].reverse()) {
      if (version.n === slate.current) continue;
      picker.append(
        h('option', {
          value: String(version.n),
          text: `v${version.n} · ${formatBytes(version.bytes)} pinned`,
        }),
      );
    }
    picker.addEventListener('change', () => {
      if (!picker.value) return;
      handlers.openSlate(slate.id, Number(picker.value));
      picker.value = '';
    });
    actions.append(picker);
  }

  /**
   * Diff compares two versions in place: the panel it lands in is the gallery-wide one,
   * so only the pickers live on the tile.
   */
  const diff = h('button', {
    type: 'button',
    class: 'btn ghost small',
    text: 'Diff',
    title: 'Compare two versions of this slate',
  });
  const diffFrom = h('select', { class: 'slate-diff-version hidden', title: 'Older version' }) as HTMLSelectElement;
  const diffTo = h('select', { class: 'slate-diff-version hidden', title: 'Newer version' }) as HTMLSelectElement;
  for (const version of slate.versions) {
    const label = version.n === slate.current ? `v${version.n} (current)` : `v${version.n}`;
    diffFrom.append(h('option', { value: String(version.n), text: label }));
    diffTo.append(h('option', { value: String(version.n), text: label }));
  }
  diffFrom.value = String(slate.current > 1 ? slate.current - 1 : slate.current);
  diffTo.value = String(slate.current);
  const showDiff = h('button', { type: 'button', class: 'btn small hidden', text: 'Show diff' });
  const toggleDiff = (show: boolean): void => {
    for (const node of [diffFrom, diffTo, showDiff]) node.classList.toggle('hidden', !show);
  };
  diff.addEventListener('click', () => toggleDiff(diffFrom.classList.contains('hidden')));
  showDiff.addEventListener('click', () => {
    void handlers.diffSlate(slate.id, Number(diffFrom.value), Number(diffTo.value));
  });

  const remove = h('button', {
    type: 'button',
    class: 'btn ghost small slate-remove',
    text: 'Remove',
    title: 'Delete this slate and every version of it',
  });
  remove.addEventListener('click', () => handlers.removeSlate(slate.id));
  actions.append(diff, diffFrom, diffTo, showDiff);
  actions.append(remove);

  /**
   * Promote is the move from a draft to an app: the store owns the target, so the only
   * choice left is which version the app starts from.
   */
  const which = h('select', {
    class: 'slate-promote-version',
    title: 'Which version the app starts from',
    'aria-label': `Version of ${slate.title}`,
  }) as HTMLSelectElement;
  for (const version of [...slate.versions].reverse()) {
    which.append(
      h('option', {
        value: String(version.n),
        text: version.n === slate.current ? `v${version.n} (current)` : `v${version.n}`,
      }),
    );
  }
  which.value = String(slate.current);
  const promote = h('button', {
    type: 'button',
    class: 'btn ghost small',
    text: 'Promote…',
    title: 'Turn this slate into an app of the workspace, where every session can open it',
  });
  const promoteForm = h(
    'div',
    { class: 'slate-promote hidden' },
    h('p', {
      class: 'hint',
      text: 'Moves every version into .beecode/apps: the slate outlives this session and stops being a draft.',
    }),
    h('button', { type: 'button', class: 'btn small', text: 'Promote to workspace' }),
  );
  promoteForm.lastElementChild?.addEventListener('click', () => {
    promoteForm.classList.add('hidden');
    handlers.promoteSlate(slate.id, Number(which.value));
  });
  promote.addEventListener('click', () => promoteForm.classList.toggle('hidden'));
  if (slate.scope !== 'workspace') actions.append(promote);

  /**
   * Package is the deployable half: the same slate as a zip that unzips into a folder any
   * static host can serve. It reads the version picked above, so an archive can be pinned.
   */
  const pack = h('button', {
    type: 'button',
    class: 'btn ghost small',
    text: 'Package .zip',
    title: 'Write this version into a deployable archive in .beecode/exports',
  });
  pack.addEventListener('click', () => handlers.packageSlate(slate.id, Number(which.value)));
  actions.append(which, pack);

  return h(
    'article',
    { class: 'slate-tile', dataset: { slateId: slate.id } },
    h(
      'div',
      { class: 'slate-tile-head' },
      h('h4', { text: slate.title }),
      h('span', { class: 'slate-tile-kind', text: slate.kind }),
      slate.scope === 'workspace'
        ? h('span', {
            class: 'slate-tile-scope',
            text: 'workspace app',
            title: slate.appPath ?? 'promoted slate — every session can open it',
          })
        : null,
    ),
    h('p', {
      class: 'slate-tile-meta',
      text: `v${slate.current} of ${versions} · ${current ? formatBytes(current.bytes) : 'empty'} · updated ${formatWhen(slate.updatedAt)}`,
    }),
    actions,
    slate.scope === 'workspace' ? null : promoteForm,
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Slate times are shown as a local clock time: the gallery is about this session, today. */
function formatWhen(at: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return at;
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** One tile per streaming block, keyed by the entry it belongs to. */
function renderLiveTiles(container: HTMLElement, deltas: SlateDelta[]): void {
  clear(container);
  container.hidden = deltas.length === 0;
  for (const delta of deltas) container.append(liveTile(delta));
}

function previewOf(text: string): string {
  const lines = text.split('\n');
  return lines.length <= 20 ? text : `${lines.slice(0, 20).join('\n')}\n…`;
}

function liveTile(delta: SlateDelta): HTMLElement {
  return h(
    'article',
    { class: 'slate-live-tile', dataset: { entryId: delta.entryId } },
    h(
      'div',
      { class: 'slate-tile-head' },
      h('h4', { text: delta.title }),
      h('span', { class: 'slate-tile-kind', text: delta.done ? 'finishing' : 'streaming' }),
    ),
    h('p', { class: 'slate-tile-meta', text: liveSlateLabel(delta) }),
    h('pre', { class: 'slate-live-body', text: previewOf(delta.text) }),
  );
}

/**
 * Applies a `slate.delta` to a gallery that is already on screen: the body and the label
 * of the matching tile are rewritten in place, so the pane is never remounted and the
 * scroll position survives. Tiles of finished entries are dropped by the caller.
 */
export function applyLiveSlates(pane: HTMLElement, deltas: SlateDelta[]): void {
  const container = pane.querySelector<HTMLElement>('.slate-live');
  if (!container) return;
  const seen = new Set<string>();
  for (const delta of deltas) {
    seen.add(delta.entryId);
    const selector = `[data-entry-id="${delta.entryId}"]`;
    const tile = container.querySelector<HTMLElement>(selector);
    if (!tile) {
      container.append(liveTile(delta));
      continue;
    }
    const body = tile.querySelector<HTMLElement>('.slate-live-body');
    if (body) body.textContent = previewOf(delta.text);
    const meta = tile.querySelector<HTMLElement>('.slate-tile-meta');
    if (meta) meta.textContent = liveSlateLabel(delta);
    const kind = tile.querySelector<HTMLElement>('.slate-tile-kind');
    if (kind) kind.textContent = delta.done ? 'finishing' : 'streaming';
  }
  for (const tile of Array.from(container.querySelectorAll<HTMLElement>('[data-entry-id]'))) {
    if (!seen.has(tile.dataset.entryId ?? '')) tile.remove();
  }
  container.hidden = deltas.length === 0;
}


/**
 * Fill the live bar for the page that is currently up.
 *
 * Only the *bar* is reachable while a run lasts, so it repeats the two answers the tile
 * gives underneath the page: stop it, or send it to the user's own browser. The address
 * the browser is sent to is served on loopback for exactly as long as the run does, which
 * is the same window the bar is on screen.
 */
function fillLiveBar(
  bar: HTMLElement,
  view: SlateGalleryView,
  handlers: SlateGalleryHandlers,
): void {
  const up = view.liveView;
  if (!up?.visible) return;
  const slate = view.slates.find((entry) => entry.id === up.slateId);
  const external = h('button', {
    type: 'button',
    class: 'btn ghost small slate-live-external',
    text: 'open in browser',
    title: 'Open this live page in your own browser — it keeps running here as well',
  });
  external.addEventListener('click', () => handlers.openSlateLiveExternal());
  const stop = h('button', { type: 'button', class: 'btn small', text: 'Stop' });
  stop.addEventListener('click', () => handlers.stopSlateLive());
  clear(bar);
  bar.append(
    h('span', {
      class: 'slate-live-bar-label',
      text: `${slate ? slate.title : 'Live page'} — running live`,
    }),
    h('span', { class: 'slate-live-bar-spacer' }),
    external,
    stop,
  );
  bar.classList.remove('hidden');
}

/**
 * Consent and the Run/Stop switch for one HTML slate.
 *
 * Both halves sit on the tile because both answer the same question — "may this document
 * run, and what may it reach" — and the agent can answer neither: it may only *propose*
 * origins when it creates the slate, and the approval card prints them there.
 */
function liveControls(
  slate: SlateSummary,
  handlers: SlateGalleryHandlers,
  liveView: SlateLiveState | undefined,
  bounds: () => SlateLiveBounds,
): HTMLElement {
  // One page at a time: the tile whose slate the host names is the one that has a page up.
  const running = galleryLiveUp(liveView, slate.id);
  const allowed = slate.live === true;

  const origins = document.createElement('textarea');
  origins.className = 'slate-live-origins';
  origins.rows = 2;
  origins.spellcheck = false;
  origins.value = (slate.origins ?? []).join('\n');
  origins.placeholder = 'https://api.example.com';
  origins.disabled = !allowed;
  origins.setAttribute('aria-label', 'Origins ' + slate.title + ' may call');

  const consent = document.createElement('input');
  consent.type = 'checkbox';
  consent.checked = allowed;

  const save = (): void => {
    void handlers
      .setSlateLive(slate.id, consent.checked, parseSlateOrigins(origins.value))
      .catch(() => undefined);
  };
  consent.addEventListener('change', () => {
    origins.disabled = !consent.checked;
    save();
  });
  origins.addEventListener('change', save);

  const run = h('button', {
    type: 'button',
    class: 'btn small',
    text: running ? 'Stop' : 'Run v' + slate.current,
  });
  run.addEventListener('click', () => {
    if (running) handlers.stopSlateLive();
    else handlers.runSlateLive(slate.id, slate.current, bounds());
  });

  // The host serves this page on a loopback address exactly as long as the run lasts, so the
  // way out to the user's browser appears with the run and leaves with it.
  const external = running
    ? h('button', {
        type: 'button',
        class: 'btn ghost small slate-live-external',
        text: 'open in browser',
        title: 'Open this live page in your own browser — it keeps running here as well',
      })
    : null;
  external?.addEventListener('click', () => handlers.openSlateLiveExternal());

  const error =
    liveView?.error && liveView.slateId === slate.id
      ? h('span', { class: 'slate-live-error', text: liveView.error })
      : undefined;

  return h(
    'div',
    { class: 'slate-live-controls' },
    h('label', { class: 'slate-live-consent' }, consent, h('span', { text: 'Allow scripts (live)' })),
    origins,
    h('div', { class: 'slate-live-actions' }, run, external, error),
  );
}
