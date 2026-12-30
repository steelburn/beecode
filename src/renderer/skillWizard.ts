/**
 * Skill install wizard — review → install → verify.
 *
 * A gallery skill used to be one click: the folder appeared and the panel said "installed", with
 * nothing on screen saying what had actually been written or where. This walks the user through
 * the `SKILL.md` that will land — the playbook the agent will be handed — then proves the install
 * by reading the file back and checking the skill scanner picked it up.
 */
import type {
  GalleryDetail,
  GalleryInstallResult,
  GalleryItem,
  GalleryKind,
  GalleryListResult,
  SkillInfo,
  SkillListResult,
  SkillReadResult,
} from '../shared/protocol';
import { h } from './dom';

export interface SkillWizardDeps {
  /** Read the gallery entry: description, upstream repo and the `SKILL.md` it links. */
  detail(id: string): Promise<GalleryDetail>;
  /** Copy the skill folder(s) in; `confirm` says yes to a whole collection. */
  install(id: string, confirm?: boolean): Promise<GalleryInstallResult>;
  /** Every skill on disk, to check the new one was picked up. */
  list(): Promise<SkillListResult>;
  /**
   * Other entries of the gallery view the wizard was opened from. Absent when the host has no
   * gallery at hand — "Install another" then just closes, back to the list. `query: ''` widens
   * the view to the whole category, for when the search that found the entry matched nothing
   * else and the picker would otherwise be empty.
   */
  more?(input: { kind?: GalleryKind; limit?: number; query?: string }): Promise<GalleryListResult>;
  /** Read the written `SKILL.md` back. */
  read(name: string): Promise<SkillReadResult>;
  /** The skill list changed on disk; the host re-scans and repaints. */
  changed?(): void | Promise<void>;
  /**
   * Hand the failure to the agent. The prompt lands in the composer rather than being sent
   * outright, so the user reads what will be asked — and one model call happens only when
   * they press the button.
   */
  askAgent?: (prompt: string) => void;
}

interface WizardState {
  loading: boolean;
  error?: string;
  busy?: string;
  detail?: GalleryDetail;
  /** A collection about to be written: nothing has landed yet. */
  gate?: { count: number; files: string[]; declared: number };
  installed?: SkillInfo[];
  /** The install gave up: no `SKILL.md` could be resolved, so nothing is left to write. */
  manual?: Extract<GalleryInstallResult, { kind: 'manual' }>;
  /** Installed names the skill scanner did not report back. */
  missing?: string[];
  preview?: string;
  /** Picking the next entry: "Install another" offers the gallery's, not this one over again. */
  picker?: {
    busy: boolean;
    error?: string;
    items: GalleryItem[];
    installed: Set<string>;
    /** The card's search matched nothing else, so the list is the wider view. */
    widened?: boolean;
  };
}

const PREVIEW_CHARS = 1400;
const PREVIEW_LINES = 26;
const GATED_FILES_SHOWN = 8;
/** How many gallery entries "Install another" offers — one screenful, not a second gallery. */
const ANOTHER_LIMIT = 12;

/** The head of a `SKILL.md`, so the review step shows the playbook rather than a promise. */
export function skillPreviewHead(text: string, lines = PREVIEW_LINES, maxChars = PREVIEW_CHARS): string {
  const clipped = text.length > maxChars ? text.slice(0, maxChars) : text;
  const all = clipped.split(/\r?\n/);
  const shown = all.slice(0, lines).join('\n');
  return all.length > lines || text.length > maxChars ? `${shown}\n…` : shown;
}

/** Where a skill folder lands, as the review step should say it before anything is written. */
export function skillTargetLabel(): string {
  return 'your skills folder (~/.beecode/skills), or the project’s .beecode/skills';
}

/** The folder a skill lives in: `…/skills/<folder>/SKILL.md`. */
const folderOf = (skill: SkillInfo): string => {
  const parts = skill.path.split(/[\\/]/).filter(Boolean);
  return (parts[parts.length - 2] ?? '').toLowerCase();
};

/** A row answers to its folder and to its front-matter `name:`. */
const answersTo = (skill: SkillInfo, wanted: Set<string>): boolean =>
  wanted.has(folderOf(skill)) || wanted.has(skill.name.toLowerCase());

/**
 * The skills an install actually wrote, out of the full re-scanned shelf the service answers
 * with. Matching on the folder as well as the name picks up a skill whose front-matter `name:`
 * differs from the folder it landed in.
 */
export function freshlyInstalled(skills: SkillInfo[], written: string[]): SkillInfo[] {
  const wanted = new Set(written.map((name) => name.toLowerCase()));
  if (!wanted.size) return [];
  return skills.filter((skill) => answersTo(skill, wanted));
}

/**
 * Split the landed rows into the entry the user picked and the ones that came with it. A curated
 * entry can install a whole collection, and plain "3 skills" hides which row is the one that was
 * asked for. `picked` carries the entry's labels (slug, name, its own folder in the repo) and
 * matches on the same folder/name fold `freshlyInstalled` uses, so an entry whose front-matter
 * `name:` differs from its folder still counts as chosen.
 */
export function splitInstalled(
  skills: SkillInfo[],
  picked: string[],
): { chosen: SkillInfo[]; bundled: SkillInfo[] } {
  const wanted = new Set(picked.map((label) => label.toLowerCase()).filter(Boolean));
  if (!wanted.size) return { chosen: [], bundled: [...skills] };
  const chosen = skills.filter((skill) => answersTo(skill, wanted));
  return { chosen, bundled: skills.filter((skill) => !chosen.includes(skill)) };
}

/**
 * The rows "Install another" offers: skills from the same gallery view, never the one in hand —
 * re-opening the entry that just installed was the bug this replaced.
 */
export function anotherEntries(items: GalleryItem[], currentId: string): GalleryItem[] {
  return items.filter((next) => next.kind === 'skill' && next.id !== currentId);
}

export function openSkillInstallWizard(deps: SkillWizardDeps, entry: GalleryItem): void {
  const state: WizardState = { loading: true };
  /** The entry under review. "Install another" swaps it, so it cannot stay the parameter. */
  let item = entry;
  const title = h('span', { text: `Install ${item.name}` });

  const body = h('div', { class: 'wizard-body' });
  const steps = h('div', { class: 'wizard-steps' });
  const close = (): void => {
    document.removeEventListener('keydown', onKey);
    backdrop.remove();
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') close();
  };
  const backdrop = h(
    'div',
    { class: 'modal-backdrop' },
    h(
      'div',
      { class: 'modal wizard' },
      h(
        'div',
        { class: 'modal-head' },
        title,
        h('button', { class: 'btn', text: 'Close', on: { click: close } }),
      ),
      steps,
      body,
    ),
  );
  document.body.append(backdrop);
  document.addEventListener('keydown', onKey);

  const paintSteps = (): void => {
    const reached = state.installed ? 3 : state.busy ? 2 : state.detail ? 1 : 0;
    const labels = ['Review', 'Install', 'Verify'];
    steps.replaceChildren(
      ...labels.map((label, index) =>
        h('span', {
          class: `wizard-step${index <= reached ? ' done' : ''}${index === reached ? ' current' : ''}`,
          text: `${index + 1} ${label}`,
        }),
      ),
    );
  };

  const row = (label: string, ...content: Array<Node | string>): HTMLElement =>
    h('div', { class: 'wizard-row' }, h('span', { text: label }), h('div', {}, ...content));

  // The label names the page this link opens, not where the data came from: the entry itself
  // was read from the published snapshot and nothing on this screen fetches the site.
  const catalogLabel = (detail?: GalleryDetail): string => {
    const source = (detail?.item ?? item).source;
    if (source === 'skills.sh') return 'skills.sh';
    // A curated entry ships with beeCode itself: there is no page to open.
    return source === 'beecode' ? 'beeCode' : 'agenticskills.io';
  };

  const action = (text: string, primary: boolean, onClick: () => void): HTMLElement =>
    h('button', {
      class: primary ? 'btn primary small' : 'btn small',
      text,
      on: { click: onClick },
    });

  const load = (): void => {
    state.loading = true;
    state.error = undefined;
    paint();
    void deps.detail(item.id).then(
      (detail) => {
        state.loading = false;
        state.detail = detail;
        state.manual = undefined;
        paint();
      },
      (error: unknown) => {
        state.loading = false;
        state.error = error instanceof Error ? error.message : String(error);
        paint();
      },
    );
  };

  /**
   * The site's own recipe is context, not a shell command this app runs — say so, because the
   * install here is a copy of the folder, not `npx skills add`.
   */
  const reviewNodes = (detail: GalleryDetail): Array<Node | string> => {
    const nodes: Array<Node | string> = [
      row('Name', h('span', { text: detail.name || item.name })),
      row(
        'Source page',
        h('a', {
          class: 'wizard-link',
          href: detail.item.url,
          target: '_blank',
          rel: 'noreferrer',
          text: `${catalogLabel(detail)} ↗`,
        }),
      ),
    ];
    if (detail.author) nodes.push(row('Author', h('span', { text: detail.author })));
    if (detail.repo) nodes.push(row('Repository', h('code', { class: 'wizard-code', text: detail.repo })));
    if (detail.skillPath) nodes.push(row('Skill folder', h('code', { class: 'wizard-code', text: detail.skillPath })));
    if (detail.skillFiles && detail.skillFiles.length > 1) {
      nodes.push(
        row(
          'Collection',
          h('span', {
            text: `${detail.skillFiles.length} SKILL.md files — installing this entry installs the whole collection`,
          }),
        ),
      );
    }
    nodes.push(row('Written to', h('span', { text: skillTargetLabel() })));
    if (detail.summary) nodes.push(h('p', { class: 'note', text: detail.summary }));
    if (detail.description && detail.description !== detail.summary) {
      nodes.push(h('p', { class: 'note', text: detail.description }));
    }
    if (detail.skillPreview) {
      nodes.push(h('p', { class: 'wizard-hint', text: 'SKILL.md — what the agent will be handed:' }));
      nodes.push(h('pre', { class: 'wizard-log', text: skillPreviewHead(detail.skillPreview) }));
    } else {
      nodes.push(
        h('p', {
          class: 'wizard-missing',
          text: 'The page carries no SKILL.md, so the installer reads the repository itself — check the result on the verify step.',
        }),
      );
    }
    if (detail.installCommand) {
      nodes.push(
        row(
          'Site recipe',
          h('code', { class: 'wizard-code', text: detail.installCommand }),
        ),
      );
      nodes.push(
        h('p', {
          class: 'wizard-hint',
          text: 'Shown for reference: beeCode copies the skill folder itself and does not run that command.',
        }),
      );
    }
    return nodes;
  };

  const gateNodes = (gate: { count: number; files: string[]; declared: number }): Array<Node | string> => {
    const shown = gate.files.slice(0, GATED_FILES_SHOWN);
    const nodes: Array<Node | string> = [
      h('p', {
        class: 'wizard-missing',
        text: `This entry installs ${gate.count} skill${gate.count === 1 ? '' : 's'} — more than the ${gate.declared} the page declared. Nothing has been written yet.`,
      }),
      ...shown.map((file) => h('code', { class: 'wizard-code', text: file })),
    ];
    if (gate.files.length > shown.length) {
      nodes.push(h('p', { class: 'wizard-hint', text: `…and ${gate.files.length - shown.length} more files.` }));
    }
    nodes.push(
      h(
        'div',
        { class: 'wizard-foot' },
        action('Install them all', true, () => void runInstall(true)),
        action('Cancel', false, close),
      ),
    );
    return nodes;
  };

  /** Labels identifying the entry the user picked: slug, name, its own folder in the repo. */
  const pickedLabels = (): string[] => {
    const labels = [item.slug, item.name, state.detail?.name ?? ''];
    const parts = (state.detail?.skillPath ?? '').split(/[\\/]/).filter(Boolean);
    if (parts.length >= 2) labels.push(parts[parts.length - 2]);
    return labels.filter(Boolean);
  };

  const verifyNodes = (installed: SkillInfo[]): Array<Node | string> => {
    const names = installed.map((skill) => skill.name);
    const { chosen, bundled } = splitInstalled(installed, pickedLabels());
    // A collection installs its members alongside the entry, so say which count is which.
    const split =
      bundled.length && installed.length > 1
        ? ` — ${chosen.length ? `${chosen.length} chosen + ${bundled.length} bundled` : `${bundled.length} bundled`}`
        : '';
    const nodes: Array<Node | string> = [
      h('p', {
        class: 'wizard-ok',
        text:
          names.length === 1
            ? `Installed ${names[0]} — the agent can use it from the next turn.`
            : `Installed ${names.length} skills${split} — the agent can use them from the next turn.`,
      }),
    ];
    for (const skill of installed) {
      nodes.push(row(skill.name, h('code', { class: 'wizard-code', text: skill.path })));
      if (bundled.includes(skill)) {
        nodes.push(h('p', { class: 'wizard-hint', text: 'Bundled — came with the entry you picked.' }));
      }
      if (skill.description) nodes.push(h('p', { class: 'note', text: skill.description }));
      nodes.push(row('Loaded from', h('span', { text: skill.source === 'project' ? 'the project' : 'your user folder' })));
    }
    if (state.missing?.length) {
      nodes.push(
        h('p', {
          class: 'wizard-missing',
          text: `Written but not scanned yet: ${state.missing.join(', ')} — reload skills if the agent does not see ${state.missing.length === 1 ? 'it' : 'them'}.`,
        }),
      );
    }
    if (state.preview) {
      nodes.push(h('p', { class: 'wizard-hint', text: 'SKILL.md on disk:' }));
      nodes.push(h('pre', { class: 'wizard-log', text: skillPreviewHead(state.preview) }));
    }
    nodes.push(
      h(
        'div',
        { class: 'wizard-foot' },
        action('Done', true, close),
        action('Install another', false, () => void installAnother()),
      ),
    );
    return nodes;
  };

  /**
   * Prove the install: the scanner should list what the writer returned, and the `SKILL.md` should
   * read back. Both are courtesies — a failure here does not undo the copy.
   */
  const confirmLanded = async (installed: SkillInfo[]): Promise<void> => {
    try {
      const list = await deps.list();
      const known = new Set(list.skills.map((skill) => skill.name));
      state.missing = installed.filter((skill) => !known.has(skill.name)).map((skill) => skill.name);
    } catch {
      // The list is a cross-check only; the writer's answer is the install result.
    }
    const first = installed[0];
    if (first) {
      try {
        const read = await deps.read(first.name);
        state.preview = read.content;
      } catch {
        // A skill whose body cannot be read still shows its path above.
      }
    }
    paint();
  };

  const runInstall = async (confirmed: boolean): Promise<void> => {
    state.busy = confirmed ? 'Writing the collection…' : 'Copying the skill…';
    state.error = undefined;
    state.manual = undefined;
    state.gate = undefined;
    paint();
    try {
      const result = await deps.install(item.id, confirmed || undefined);
      state.busy = undefined;
      if (result.kind === 'confirm') {
        state.gate = { count: result.count, files: result.files, declared: result.declared };
        paint();
        return;
      }
      if (result.kind === 'manual') {
        state.manual = result;
        state.error = `${result.reason} — install it from ${result.url}`;
        paint();
        return;
      }
      if (result.kind !== 'skill') {
        state.error = 'That gallery entry is not a skill.';
        paint();
        return;
      }
      // `result.skills` is the whole re-scanned shelf, not what this install wrote: verifying
      // the full list buries the new skill in every skill the user already owns.
      const landed = freshlyInstalled(result.skills, result.installed);
      if (!landed.length) {
        state.error = `The install wrote ${result.installed.join(', ') || 'nothing'} but the skill scanner does not list it yet — reload skills and check ${skillTargetLabel()}.`;
        paint();
        return;
      }
      state.installed = landed;
      paint();
      try {
        await deps.changed?.();
      } catch {
        // A stale panel is not a failed install.
      }
      await confirmLanded(landed);
    } catch (error) {
      state.busy = undefined;
      state.error = error instanceof Error ? error.message : String(error);
      paint();
    }
  };

  /** Hand the entry the resolver could not place to the agent, then get out of its way. */
  const askAi = (): void => {
    const manual = state.manual;
    if (!manual || !deps.askAgent) return;
    const prompt = skillAiPrompt(item, state.detail, manual);
    close();
    deps.askAgent(prompt);
  };

  /** Step zero: the gallery view the wizard came from, minus the entry already in hand. */
  const pickerNodes = (picker: NonNullable<WizardState['picker']>): Array<Node | string> => {
    const nodes: Array<Node | string> = [
      h('p', {
        class: 'note',
        text: 'Pick another skill to review. Nothing is written until you press Install.',
      }),
    ];
    if (picker.busy) {
      nodes.push(h('p', { class: 'note', text: 'Reading the gallery…' }));
      return nodes;
    }
    if (picker.error) nodes.push(h('p', { class: 'wizard-fail', text: picker.error }));
    if (picker.widened) {
      nodes.push(
        h('p', {
          class: 'wizard-hint',
          text: 'Nothing else matched the search — showing the rest of the gallery.',
        }),
      );
    }
    if (!picker.items.length && !picker.error) {
      nodes.push(
        h('p', {
          class: 'wizard-hint',
          text: 'Nothing else in this view of the gallery — close this and browse.',
        }),
      );
    }
    for (const next of picker.items) {
      nodes.push(
        h(
          'button',
          { class: 'gallery-row wizard-pick', type: 'button', on: { click: () => pick(next) } },
          h('span', { class: 'wizard-pick-name', text: next.name }),
          h('span', {
            class: 'wizard-pick-note',
            text: picker.installed.has(next.name.toLowerCase())
              ? 'Already installed — pick it to review or reinstall.'
              : next.summary ?? '',
          }),
        ),
      );
    }
    nodes.push(h('div', { class: 'wizard-foot' }, action('Close', false, close)));
    return nodes;
  };

  /** Review a different entry — "another" only means something once the entry changes. */
  const pick = (next: GalleryItem): void => {
    item = next;
    title.textContent = `Install ${next.name}`;
    state.picker = undefined;
    state.detail = undefined;
    state.installed = undefined;
    state.missing = undefined;
    state.preview = undefined;
    state.error = undefined;
    load();
  };

  /**
   * Offer the rest of the gallery view instead of re-opening the entry that just installed. With
   * no gallery to ask (`deps.more` absent) the honest fallback is to get out of the way.
   */
  const installAnother = async (): Promise<void> => {
    if (!deps.more) {
      close();
      return;
    }
    state.busy = undefined;
    state.detail = undefined;
    state.installed = undefined;
    state.missing = undefined;
    state.preview = undefined;
    state.error = undefined;
    // The header names the entry under review; while picking, no entry is under review yet.
    title.textContent = 'Install another skill';
    state.picker = { busy: true, items: [], installed: new Set<string>() };
    paint();
    try {
      const [page, shelf] = await Promise.all([
        deps.more({ kind: 'skill', limit: ANOTHER_LIMIT }),
        deps.list(),
      ]);
      let items = anotherEntries(page.items, item.id);
      let widened = false;
      if (!items.length) {
        // The card's search is part of the view it handed over: when it matched this one entry
        // there is nothing left to offer, so ask again without it instead of an empty picker.
        const rest = await deps.more({ kind: 'skill', limit: ANOTHER_LIMIT, query: '' });
        const other = anotherEntries(rest.items, item.id);
        if (other.length) {
          items = other;
          widened = true;
        }
      }
      state.picker = {
        busy: false,
        items,
        widened,
        installed: new Set(shelf.skills.map((skill) => skill.name.toLowerCase())),
      };
    } catch (error) {
      state.picker = {
        busy: false,
        items: [],
        installed: new Set<string>(),
        error: error instanceof Error ? error.message : String(error),
      };
    }
    paint();
  };

  const paint = (): void => {
    paintSteps();
    if (state.loading) {
      body.replaceChildren(h('p', { class: 'note', text: `Reading ${item.name} from the gallery…` }));
      return;
    }
    if (state.picker) {
      body.replaceChildren(...pickerNodes(state.picker));
      return;
    }
    const children: Array<Node | string> = [];
    if (state.error) children.push(h('p', { class: 'wizard-fail', text: state.error }));
    if (state.installed) {
      children.push(...verifyNodes(state.installed));
    } else if (state.detail) {
      children.push(...reviewNodes(state.detail));
      if (state.gate) {
        children.push(...gateNodes(state.gate));
      } else if (state.manual && deps.askAgent) {
        // Pressing Install again would run the same guess that just failed. The one fact it
        // cannot supply — where the file sits — is a question for the agent instead.
        children.push(
          h('p', {
            class: 'wizard-hint',
            text: 'A model can look up where the SKILL.md lives and install it with the skill_install tool. The prompt is put in the message box first — nothing runs until you send it.',
          }),
          h(
            'div',
            { class: 'wizard-foot' },
            action('Fix with AI', true, askAi),
            action('Close', false, close),
          ),
        );
      } else {
        if (state.busy) children.push(h('p', { class: 'note', text: state.busy }));
        children.push(
          h(
            'div',
            { class: 'wizard-foot' },
            action(state.busy ? 'Installing…' : 'Install', true, () => {
              if (!state.busy) void runInstall(false);
            }),
            action('Cancel', false, close),
          ),
        );
      }
    } else {
      children.push(
        h('p', {
          class: 'note',
          text: 'The gallery page could not be read. Try again, or open it in the browser to install by hand.',
        }),
        h(
          'div',
          { class: 'wizard-foot' },
          action('Try again', true, load),
          h('a', {
            class: 'wizard-link',
            href: item.url,
            target: '_blank',
            rel: 'noreferrer',
            text: 'Open the page ↗',
          }),
          action('Close', false, close),
        ),
      );
    }
    body.replaceChildren(...children);
  };

  paint();
  load();
}

/**
 * What "Fix with AI" asks for.
 *
 * The resolver failed on the one fact a guess cannot supply: where the `SKILL.md` sits inside
 * the repository. A model with the `skill_install` tool can look that up and hand over the raw
 * URL; the installer still writes the file, so the provenance is the same as the wizard's.
 */
export function skillAiPrompt(
  item: GalleryItem,
  detail: GalleryDetail | undefined,
  manual: Extract<GalleryInstallResult, { kind: 'manual' }>,
): string {
  const lines: Array<string | undefined> = [
    `Install the skill "${item.name}" — the gallery could not find its SKILL.md on its own.`,
    '',
    detail?.repo ? `Repository: ${detail.repo}` : undefined,
    `Source page: ${manual.url}`,
    detail?.installCommand ? `Site recipe: \`${detail.installCommand}\`` : undefined,
    '',
    `Why it failed: ${manual.reason}`,
    '',
    'Find where the SKILL.md actually lives in that repository, install it with skill_install',
    '(pass the raw file URL), then read it back with the skill tool so we both know it landed.',
  ];
  return lines.filter((line): line is string => line !== undefined).join('\n');
}

