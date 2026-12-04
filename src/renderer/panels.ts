import type {
  AgentInfo,
  AgentMode,
  AppRule,
  AuditEntry,
  BeeCodeConfig,
  CliAgentEntry,
  DesktopAction,
  DesktopConfig,
  GalleryDetail,
  GalleryInstallResult,
  GalleryItem,
  GalleryKind,
  GalleryListResult,
  LlmPortalStatus,
  McpServerConfig,
  McpServerStatus,
  ModelPreset,
  PluginInstallResult,
  PolicyDocument,
  ProviderId,
  Schedule,
  ScheduleInput,
  PluginInfo,
  SkillInfo,
  SkillInstallInput,
  SlateSummary,
  SubagentRunInfo,
  ToolInfo,
} from '../shared/protocol';
import { MODE_LABELS } from '../shared/modes';
import { DESKTOP_ACTIONS } from '../shared/protocol';
import { describeSchedule, formatMoment } from '../shared/schedule';
import type { DirectoryPickerOptions, InstalledApp } from '../shared/bridge';
import { clear, h } from './dom';

export interface PanelCallbacks {
  savePolicy(next: PolicyDocument): Promise<void>;
  saveConfig?(next: BeeCodeConfig): Promise<void>;
  /** Drop a server through the service, so a stale config snapshot cannot resurrect it. */
  removeMcpServer?(name: string): Promise<void>;
  /** Bounce the background service (Settings → General keeps the only button for it). */
  restartService?(): Promise<{ ok: boolean }>;
  /** Probe the configured endpoint for the models it advertises (Settings model picker). */
  listModels?(input: {
    presetId?: string;
    provider?: string;
    baseUrl?: string;
    apiKeyEnv?: string;
    apiKey?: string;
  }): Promise<{ models: string[]; warning?: string }>;
  pickDirectory?(options?: DirectoryPickerOptions): Promise<string | undefined>;
  /** Applications installed on this computer, for the add-app picker. */
  listInstalledApps?(): Promise<InstalledApp[]>;
  /** Native "choose a program" dialog; undefined when it is cancelled. */
  pickExecutable?(): Promise<string | undefined>;
  /** Create (no `id`) or update (with `id`) a schedule; `scheduler.changed` carries it back. */
  saveSchedule?(input: ScheduleInput): Promise<void>;
  removeSchedule?(id: string): Promise<void>;
  /** Fire a schedule immediately, returning the session it started. */
  runSchedule?(id: string): Promise<string>;
  cancelSubagent(runId: string): Promise<void>;
  refreshAudit(): Promise<void>;
  /** Re-read MCP servers and skills from the service after a reload. */
  reloadIntegrations?(): Promise<void>;
  /** Browse the agenticskills.io MCP & Skills gallery. */
  galleryList?(input: { query?: string; kind?: GalleryKind }): Promise<GalleryListResult>;
  /** Read one gallery entry (its description, install command and server definition). */
  galleryDetail?(id: string): Promise<GalleryDetail>;
  /** Install a gallery entry: a skill folder, or an MCP server added to the config. */
  /** Portal connection state for Settings → LLM portal (read-only, holds no key). */
  portalStatus?(): Promise<LlmPortalStatus>;
  /**
   * Sign in to the LLM access portal. The password is write-only — it goes to secrets.json and
   * never comes back through a config read. The returned config is the post-sync one, so the
   * folded preset reaches the draft instead of being overwritten by the next Save.
   */
  portalSync?(input: {
    email?: string;
    origin?: string;
    password?: string;
  }): Promise<{ status: LlmPortalStatus; config: BeeCodeConfig }>;
  galleryInstall?(id: string, confirm?: boolean): Promise<GalleryInstallResult>;
  /** Review → install → verify a gallery MCP server, which is only "added" once it answers. */
  openMcpWizard?(item: GalleryItem): void;
  /** Enable or disable a plugin; the service rebuilds the tool catalogue. */
  togglePlugin?(id: string, enabled: boolean): Promise<void>;
  /** Probe the CLI catalogue (`agents.detect`). */
  detectAgents?(): Promise<AgentInfo[]>;
  /** Persist the CLI agent list (`agents.save`); returns the refreshed catalogue. */
  saveAgents?(agents: CliAgentEntry[]): Promise<AgentInfo[]>;
  /** Install a dropped skill (SKILL.md text or a base64 ZIP); returns the new folder names. */
  installSkill?(input: SkillInstallInput): Promise<string[]>;
  /** Install a plugin folder or .zip (`plugin.install`); returns the refreshed catalogue. */
  installPlugins?(paths: string[]): Promise<PluginInstallResult>;
  /** Delete one installed skill (`skill.remove`); returns the re-scanned list. */
  removeSkill?(name: string): Promise<SkillInfo[]>;
  /** Copy a project skill into the user root (`skill.promote`); returns the rescanned list. */
  promoteSkill?(name: string, overwrite?: boolean): Promise<SkillInfo[]>;
  /** Validate, persist and activate a workspace folder (`workspace.set`). */
  setWorkspace?(path: string): Promise<void>;
  /** Open one version of a slate as a document tab (Slates panel). */
  openSlate?(id: string, version?: number): void;
  /** Delete a slate and everything it versions (`slate.remove`). */
  removeSlate?(id: string): Promise<void>;
  /** Promote a draft into an app of the workspace (`slate.promote`). */
  promoteSlate?(id: string, version: number): Promise<void>;
  /** Write one version into a deployable archive (`slate.package`). */
  packageSlate?(id: string, version: number): Promise<void>;
  /** Drop a folder from the recents, or clear the active root (`workspace.forget`). */
  forgetWorkspace?(path: string): Promise<void>;
}

/* -------------------------------------------------------------------- tools */

/** Order the catalogue is grouped in; a group no tool uses simply never renders. */
const TOOL_GROUP_ORDER: Array<ToolInfo['group']> = [
  'control',
  'files',
  'shell',
  'desktop',
  'browser',
  'agents',
  'skills',
  'slate',
  'scheduler',
  'mcp',
  'plugins',
];

const TOOL_GROUP_LABELS: Record<ToolInfo['group'], string> = {
  control: 'Session & planning',
  files: 'Files',
  shell: 'Shell',
  desktop: 'Desktop',
  browser: 'Browser',
  agents: 'Subagents',
  skills: 'Skills & memory',
  slate: 'Slates',
  scheduler: 'Scheduled runs',
  mcp: 'MCP servers',
  plugins: 'Plugins',
};

/**
 * Settings → Tools: the per-tool switches. This is the only place a tool can be taken out
 * of the model's catalogue; `tools.list` keeps reporting switched-off tools so they can be
 * turned back on, and the service refuses an in-band call to one that is off.
 */
export function renderTools(
  host: HTMLElement,
  tools: ToolInfo[],
  config: BeeCodeConfig,
  onDisabledChange: (disabled: string[]) => Promise<void>,
): void {
  clear(host);
  const off = new Set(config.tools?.disabled ?? []);
  let query = '';

  const summary = h('p', { class: 'sub', text: '' });
  const note = h('p', { class: 'sub', text: '' });
  const list = h('div', {});
  const filter = h('input', { class: 'settings-input', type: 'search', placeholder: 'Filter tools…' });
  filter.addEventListener('input', () => {
    query = filter.value;
    render();
  });

  const save = async (): Promise<void> => {
    try {
      await onDisabledChange([...off].sort());
      note.textContent = '';
    } catch (err) {
      note.textContent = `Could not save the switches: ${err instanceof Error ? err.message : String(err)}`;
    }
  };

  const summaryText = (on: number): string =>
    `${on} of ${tools.length} tools are on. A switched-off tool is not offered to the model ` +
    'and refuses to run if it is called anyway; the next turn already sees the change.';

  const groupHeaders = new Map<string, HTMLElement>();

  /** Recount after a toggle without rebuilding the list, so the row keeps its focus. */
  const refreshCounts = (): void => {
    summary.textContent = summaryText(tools.filter((tool) => !off.has(tool.name)).length);
    for (const [group, header] of groupHeaders) {
      const inGroup = tools.filter((tool) => tool.group === group);
      const groupOn = inGroup.filter((tool) => !off.has(tool.name)).length;
      const label = TOOL_GROUP_LABELS[group as ToolInfo['group']];
      header.textContent = `${label} · ${groupOn}/${inGroup.length}`;
    }
  };

  const flip = (name: string, on: boolean): void => {
    if (on) off.delete(name);
    else off.add(name);
    refreshCounts();
    void save();
  };

  function render(): void {
    groupHeaders.clear();
    summary.textContent = summaryText(tools.filter((tool) => !off.has(tool.name)).length);
    clear(list);
    const needle = query.trim().toLowerCase();
    const visible = tools.filter(
      (tool) =>
        !needle ||
        tool.name.toLowerCase().includes(needle) ||
        tool.description.toLowerCase().includes(needle),
    );
    if (visible.length === 0) {
      list.append(
        h('p', {
          class: 'sub',
          text: tools.length ? 'No tool matches that filter.' : 'The service reported no tools.',
        }),
      );
      return;
    }
    for (const group of TOOL_GROUP_ORDER) {
      const inGroup = visible.filter((tool) => tool.group === group);
      if (inGroup.length === 0) continue;
      const groupOn = inGroup.filter((tool) => !off.has(tool.name)).length;
      const header = h('h4', {
        text: `${TOOL_GROUP_LABELS[group]} · ${groupOn}/${inGroup.length}`,
      });
      groupHeaders.set(group, header);
      const card = h('div', { class: 'card' }, header);
      for (const tool of inGroup) {
        const box = h('input', { type: 'checkbox' });
        box.checked = !off.has(tool.name);
        box.addEventListener('change', () => flip(tool.name, box.checked));
        card.append(
          h(
            'label',
            { class: 'tool-switch', title: tool.description },
            box,
            h('span', { class: 'tool-switch-name', text: tool.name }),
            tool.mutating ? h('span', { class: 'badge', text: 'mutating' }) : null,
            h('span', { class: 'sub', text: tool.description }),
          ),
        );
      }
      list.append(card);
    }
  }

  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Tools' }),
      summary,
      filter,
      note,
    ),
    list,
  );
  render();
}

/* -------------------------------------------------------------- permissions */

/**
 * Plain-language names for the desktop actions. The ids are what the service enforces and
 * mean nothing to the person deciding what to allow, so the editor shows these labels and
 * keeps the raw id only as a tooltip.
 */
const DESKTOP_ACTION_LABELS: Record<DesktopAction, string> = {
  launch: 'Open the app',
  focus: 'Bring to the front',
  close: 'Close the app',
  read: 'See the window',
  invoke: 'Use buttons and menus',
  click: 'Click',
  type: 'Type text',
  key: 'Press keys',
  screenshot: 'Take a screenshot',
  resize: 'Resize the window',
};

/**
 * Permission editor. Every change is written straight through to the service policy,
 * which is the same document the PolicyEngine enforces — there is no second source of
 * truth, and nothing here can grant an action the tool layer does not re-check.
 */
export function renderPermissions(
  host: HTMLElement,
  policy: PolicyDocument | undefined,
  config: BeeCodeConfig | undefined,
  cb: PanelCallbacks,
): void {
  clear(host);
  if (!policy) {
    host.append(h('div', { class: 'empty', text: 'Loading policy…' }));
    return;
  }

  const update = (mutate: (draft: PolicyDocument) => void) => {
    const draft: PolicyDocument = JSON.parse(JSON.stringify(policy)) as PolicyDocument;
    mutate(draft);
    void cb.savePolicy(draft);
  };

  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'What beeCode may do' }),
      h('p', {
        class: 'sub',
        text: 'These rules decide what beeCode is allowed to do on your computer. It starts with nothing allowed: it can only use the apps you add below, and only for the tasks you tick next to them.',
      }),
      h('p', {
        class: 'sub',
        text: 'Anything else is refused, and when beeCode wants to do something outside these rules it stops and asks you first. You can change or undo all of it at any time — the more you allow, the less often you are interrupted.',
      }),
    ),
  );

  const appsCard = h(
    'div',
    { class: 'card' },
    h('h4', { text: 'Apps beeCode may use' }),
    h('p', {
      class: 'sub',
      text: 'Apps that are not on this list are never opened or touched. For each app, tick only the things you are comfortable with beeCode doing.',
    }),
    ...policy.allowedApps.map((rule) => renderAppRule(rule, update)),
    renderAddApp(update, cb),
  );
  host.append(appsCard);

  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Programs that are never touched' }),
      h('p', {
        class: 'sub',
        text: 'Blocked even when the app is allowed above — useful for programs you want beeCode to keep away from entirely. Type one program name per line, for example cmd.exe.',
      }),
      textArea(policy.deniedExe.join('\n'), (value) =>
        update((draft) => {
          draft.deniedExe = value
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);
        }),
      ),
    ),
  );

  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Terminal commands' }),
      h('p', {
        class: 'sub',
        text: 'A terminal is the text window where commands are typed. Leaving this off stops beeCode from running commands on your computer; most people never need it.',
      }),
      toggle('Let beeCode run terminal commands', policy.shell.enabled, (checked) =>
        update((draft) => {
          draft.shell.enabled = checked;
        }),
      ),
      h('p', { class: 'sub', text: 'Commands beeCode may run, one per line — for example git or npm. Anything not listed is refused.' }),
      textArea(policy.shell.allowedCommands.join('\n'), (value) =>
        update((draft) => {
          draft.shell.allowedCommands = value
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);
        }),
      ),
      h('p', { class: 'sub', text: 'Words that must never appear in a command, one per line. A second safety net on top of the list above.' }),
      textArea(policy.shell.blocked.join('\n'), (value) =>
        update((draft) => {
          draft.shell.blocked = value
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);
        }),
      ),
    ),
  );

  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Files and folders' }),
      toggle('Only work inside this project folder', policy.filesystem.workspaceOnly, (checked) =>
        update((draft) => {
          draft.filesystem.workspaceOnly = checked;
        }),
      ),
      h('p', {
        class: 'sub',
        text: 'Recommended. On means beeCode can only open and change things inside the folder you opened; off lets it reach any file on this computer.',
      }),
      toggle('Allow beeCode to change files', policy.filesystem.writable, (checked) =>
        update((draft) => {
          draft.filesystem.writable = checked;
        }),
      ),
      h('p', {
        class: 'sub',
        text: 'Off means look but do not touch: beeCode can read files but cannot save, move, rename or delete them.',
      }),
      ...(policy.filesystem.workspaceOnly
        ? []
        : [
            h('p', { class: 'sub', text: 'Other folders beeCode may use, one full path per line — for example C:\Users\me\Documents.' }),
            textArea(policy.filesystem.allowedRoots.join('\n'), (value) =>
              update((draft) => {
                draft.filesystem.allowedRoots = value
                  .split(/\r?\n/)
                  .map((s) => s.trim())
                  .filter(Boolean);
              }),
            ),
          ]),
    ),
  );

  if (config) {
    host.append(
      h(
        'div',
        { class: 'card' },
        h('h4', { text: 'Desktop control' }),
        h('p', {
          class: 'sub',
          text: 'How beeCode sees and operates windows on this computer. You normally do not need to change anything here.',
        }),
        h('p', {
          class: 'sub',
          text: `Driver: ${config.desktop.driver} · working dir: ${config.agent.workingDir}`,
        }),
        toggle('Let beeCode move the mouse and type', config.desktop.allowInput, (checked) => {
          if (!cb.saveConfig) return;
          void cb.saveConfig({ ...config, desktop: { ...config.desktop, allowInput: checked } });
        }),
        h('p', {
          class: 'sub',
          text: 'Off means beeCode can look at windows but cannot click or type in them.',
        }),
        toggle('Let beeCode hand work to helper agents', config.subagents.enabled, (checked) => {
          if (!cb.saveConfig) return;
          void cb.saveConfig({ ...config, subagents: { ...config.subagents, enabled: checked } });
        }),
        h('p', {
          class: 'sub',
          text: 'Advanced, for tool names: things beeCode may do without asking you first, separated by commas. Leave it empty to be asked every time.',
        }),
        textArea(config.agent.autoApproveTools.join(', '), (value) => {
          if (!cb.saveConfig) return;
          void cb.saveConfig({
            ...config,
            agent: {
              ...config.agent,
              autoApproveTools: value
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
            },
          });
        }),
      ),
    );
  }
}

function renderAppRule(rule: AppRule, update: (mutate: (draft: PolicyDocument) => void) => void): HTMLElement {
  const chips = DESKTOP_ACTIONS.map((action) => {
    const on = rule.actions.includes(action);
    return h(
      'label',
      { class: `chip${on ? ' on' : ''}`, title: action },
      h('input', {
        type: 'checkbox',
        checked: on,
        on: {
          change: (event: Event) => {
            const checked = (event.target as HTMLInputElement).checked;
            update((draft) => {
              const target = draft.allowedApps.find((a) => a.id === rule.id);
              if (!target) return;
              target.actions = checked
                ? [...new Set([...target.actions, action as DesktopAction])]
                : target.actions.filter((a) => a !== action);
            });
          },
        },
      }),
      document.createTextNode(DESKTOP_ACTION_LABELS[action]),
    );
  });

  return h(
    'div',
    { class: 'app-rule' },
    h(
      'div',
      { class: 'head' },
      h('div', null, h('div', { class: 'name', text: rule.name }), h('div', { class: 'exe', text: rule.exe.join(', ') })),
      h('button', {
        class: 'btn ghost small',
        text: '✕',
        title: 'Remove app',
        on: {
          click: () =>
            update((draft) => {
              draft.allowedApps = draft.allowedApps.filter((a) => a.id !== rule.id);
            }),
        },
      }),
    ),
    h('div', { class: 'actions-grid' }, ...chips),
    h(
      'label',
      { class: 'chip' + (rule.autoApprove ? ' on' : '') },
      h('input', {
        type: 'checkbox',
        checked: rule.autoApprove === true,
        on: {
          change: (event: Event) => {
            const checked = (event.target as HTMLInputElement).checked;
            update((draft) => {
              const target = draft.allowedApps.find((a) => a.id === rule.id);
              if (target) target.autoApprove = checked;
            });
          },
        },
      }),
      document.createTextNode('Do it without asking'),
    ),
  );
}

function renderAddApp(
  update: (mutate: (draft: PolicyDocument) => void) => void,
  cb: PanelCallbacks,
): HTMLElement {
  const id = h('input', { type: 'text', placeholder: 'short name for it (e.g. excel)' });
  const name = h('input', { type: 'text', placeholder: 'name you will see (e.g. Excel)' });
  const exe = h('input', { type: 'text', placeholder: 'program file: excel.exe' });
  Object.assign(id.style, inputStyle);
  Object.assign(name.style, inputStyle);
  Object.assign(exe.style, inputStyle);

  const list = h('select', { title: 'Apps with a Start Menu entry on this computer' });
  Object.assign(list.style, inputStyle);
  const loading = h('option', { text: 'Reading the apps on this computer…' });
  loading.value = '';
  list.append(loading);

  const chosen = h('p', { class: 'sub', text: 'Nothing chosen yet.' });
  const note = h('p', { class: 'sub', text: '' });

  /**
   * One place where a chosen program is written down: the picker, the browse dialog and
   * the advanced fields all end up here, so the "Add this app" button only has one shape
   * of input to validate.
   */
  const remember = (displayName: string, filePath: string): void => {
    const file = filePath.split(/[\\/]/).pop() ?? filePath;
    const exeName = file.trim().toLowerCase();
    if (!exeName) return;
    exe.value = exeName;
    if (!name.value.trim() && displayName.trim()) name.value = displayName.trim();
    if (!id.value.trim()) id.value = exeName.replace(/\.exe$/, '').replace(/[^a-z0-9]+/g, '-');
    chosen.textContent = `${displayName.trim() || exeName} — ${exeName}`;
    chosen.title = filePath;
    note.textContent = '';
  };

  void (async () => {
    let apps: InstalledApp[] = [];
    try {
      apps = (await cb.listInstalledApps?.()) ?? [];
    } catch (error) {
      // A failed scan must not look like "this computer has no apps" — say so, and leave
      // Browse as the way out.
      apps = [];
      note.textContent = `Could not read the list of apps (${(error as Error).message}) — use Browse below.`;
    }
    list.replaceChildren();
    const head = h('option', {
      text: apps.length ? 'Choose an app…' : 'No app list here — use Browse below',
    });
    head.value = '';
    list.append(head);
    for (const app of apps) {
      const option = h('option', { text: app.name });
      option.value = app.path ?? app.exe;
      option.title = app.path ?? app.exe;
      list.append(option);
    }
  })();

  list.addEventListener('change', () => {
    const option = list.selectedOptions[0];
    if (!option || !option.value) return;
    remember(option.text, option.value);
  });

  const browse = h('button', {
    class: 'btn small ghost',
    type: 'button',
    text: 'Browse for the program file…',
    title: 'Advanced: pick the .exe yourself, e.g. from Program Files',
    on: {
      click: async () => {
        const picked = await cb.pickExecutable?.();
        if (!picked) return;
        const file = picked.split(/[\\/]/).pop() ?? picked;
        remember(file.replace(/\.exe$/i, ''), picked);
      },
    },
  });

  const add = h('button', {
    class: 'btn small',
    type: 'button',
    text: 'Add this app',
    on: {
      click: () => {
        const appId = id.value
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-+|-+$/g, '');
        const exes = exe.value
          .split(',')
          .map((entry) => entry.trim().toLowerCase())
          .filter(Boolean);
        if (!appId || !exes.length) {
          note.textContent = 'Choose an app first — from the list, or with Browse.';
          return;
        }
        let added = false;
        update((draft) => {
          const existing = draft.allowedApps.find((rule) =>
            rule.exe.some((entry) => exes.includes(entry.toLowerCase())),
          );
          if (existing) {
            note.textContent = `${existing.name} is already in the list above.`;
            return;
          }
          draft.allowedApps.push({
            id: appId,
            name: name.value.trim() || appId,
            exe: exes,
            // A new app starts read-only: it can be opened, looked at and screenshotted.
            actions: ['launch', 'focus', 'read', 'screenshot'],
          });
          added = true;
        });
        if (!added) return;
        id.value = '';
        name.value = '';
        exe.value = '';
        list.value = '';
        chosen.textContent = 'Added — tick what it may do in the list above.';
      },
    },
  });

  return h(
    'div',
    { class: 'app-rule' },
    h('div', { class: 'head' }, h('div', { class: 'name', text: 'Add an app' })),
    h('p', {
      class: 'sub',
      text: 'Pick the app from the list of programs installed on this computer. A new app starts read-only: beeCode may open it, bring it to the front, look at it and take a screenshot — tick more in the list once it is added.',
    }),
    list,
    chosen,
    h('div', { class: 'actions-grid', style: 'margin-top:8px' }, browse),
    h(
      'details',
      { style: 'margin-top:8px' },
      h('summary', { text: 'Advanced: type the program file yourself' }),
      h('p', {
        class: 'sub',
        text: 'The file name is what beeCode matches on, e.g. excel.exe. Separate several names with a comma.',
      }),
      id,
      name,
      exe,
    ),
    h('div', { class: 'actions-grid', style: 'margin-top:8px' }, add),
    note,
  );
}

/* ------------------------------------------------------------- mcp & skills */

/**
 * The delete control for one skill.
 *
 * Deleting a playbook is destructive, so the first press only arms the button and the
 * second one — within four seconds — removes it. Whether the folder may go at all is the
 * service's call; its refusal (a skill outside the scanned roots) lands in the card note
 * rather than a dialog nobody reads.
 */
function renderSkillRemove(
  skill: SkillInfo,
  cb: PanelCallbacks,
  note: HTMLElement,
): HTMLElement {
  let timer = 0;
  const button = h('button', {
    class: 'btn ghost small skill-remove',
    type: 'button',
    text: 'Delete',
    on: {
      click: async () => {
        if (!timer) {
          button.textContent = 'Confirm delete';
          timer = window.setTimeout(() => {
            timer = 0;
            button.textContent = 'Delete';
          }, 4000);
          return;
        }

        window.clearTimeout(timer);
        timer = 0;
        button.disabled = true;
        try {
          await cb.removeSkill?.(skill.name);
          note.textContent = `Removed ${skill.name} ✓`;
        } catch (error) {
          note.textContent = `Could not remove ${skill.name}: ${
            error instanceof Error ? error.message : String(error)
          }`;
          button.disabled = false;
          button.textContent = 'Delete';
        }
      },
    },
  }) as HTMLButtonElement;
  return button;
}

/**
 * The "make global" control for a project skill.
 *
 * Copying is the safe direction — the project copy stays put — so one press is enough;
 * the service refuses a name that is already global and its message lands in the card
 * note rather than a dialog nobody reads.
 */
function renderSkillPromote(
  skill: SkillInfo,
  cb: PanelCallbacks,
  note: HTMLElement,
): HTMLElement {
  const button = h('button', {
    class: 'btn ghost small skill-promote',
    type: 'button',
    text: 'Make global',
    on: {
      click: async () => {
        button.disabled = true;
        try {
          await cb.promoteSkill?.(skill.name);
          note.textContent = `${skill.name} is available in every workspace ✓`;
        } catch (error) {
          note.textContent = `Could not make ${skill.name} global: ${
            error instanceof Error ? error.message : String(error)
          }`;
          button.disabled = false;
        }
      },
    },
  }) as HTMLButtonElement;
  return button;
}

/**
 * The install controls for plugins: one drop target, two native pickers.
 *
 * A dropped folder or `.zip` goes to the service, which validates the manifest, copies it
 * into the plugin root, switches external plugins on and reloads — so installing is one
 * gesture instead of writing files by hand, editing config and pressing reload.
 */
function renderPluginInstallZone(cb: PanelCallbacks, note: HTMLElement): HTMLElement {
  const install = async (paths: string[]): Promise<void> => {
    if (!cb.installPlugins) return;
    if (!paths.length) {
      note.textContent = 'Nothing to install — a plugin folder or a .zip is needed.';
      return;
    }

    note.textContent = 'Installing…';
    try {
      const result = await cb.installPlugins(paths);
      const installed = result.installed.length ? [`Installed ${result.installed.join(', ')} ✓`] : [];
      const refused = result.skipped.map((skip) => {
        const name = skip.path.split(/[\\/]/).pop() ?? skip.path;
        return `${name}: ${skip.reason}`;
      });
      note.textContent = [...installed, ...refused].join(' · ') || 'Nothing was installed.';
    } catch (error) {
      note.textContent = `Install failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  };

  const zone = h(
    'div',
    { class: 'skill-drop-zone plugin-drop' },
    h('div', {
      class: 'skill-drop-hint',
      text: 'Drop a plugin folder or a plugin .zip here to install it',
    }),
    h('button', {
      class: 'btn ghost small',
      type: 'button',
      text: 'Choose folder…',
      on: {
        click: async () => {
          const picked = await window.beeCode.pickDirectory({ title: 'Choose a plugin folder' });
          if (picked) await install([picked]);
        },
      },
    }),
    h('button', {
      class: 'btn ghost small',
      type: 'button',
      text: 'Choose .zip…',
      on: {
        click: async () => {
          const picked = await window.beeCode.pickFiles({
            title: 'Choose a plugin .zip',
            extensions: ['zip'],
            multiple: false,
          });
          if (picked.length) await install(picked);
        },
      },
    }),
  );

  zone.addEventListener('dragover', (event) => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    // Claim the drop: the window-level handler would otherwise copy it into the workspace.
    event.preventDefault();
    event.stopPropagation();
    zone.classList.add('over');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (event) => {
    const files = event.dataTransfer?.files;
    if (!files?.length) return;
    event.preventDefault();
    event.stopPropagation();
    zone.classList.remove('over');
    void install(window.beeCode.pathsForFiles([...files]));
  });

  return zone;
}

/**
 * External integrations: which MCP servers the service managed to connect, which tools
 * they contribute and which skills exist on disk. Server definitions are editable here,
 * but an edit only *proposes* a change: it goes back through `config.set`, where the
 * service normalizes it, reconnects and reports what actually came up. The panel renders
 * that report, so it cannot advertise a server or a tool the agent loop does not have.
 */
function renderPluginsCard(plugins: PluginInfo[] | undefined, cb: PanelCallbacks): HTMLElement {
  const card = h(
    'div',
    { class: 'card', style: 'margin-top:18px' },
    h('h4', { text: 'Plugins' }),
    h('p', {
      class: 'sub',
      text: 'Plugins add tools to the agent. The bundled starters cover PDF viewing, PDF generation and Excel export; install your own by dropping a plugin folder or .zip below.',
    }),
  );
  const installNote = h('p', { class: 'sub plugin-drop-note' });
  card.append(renderPluginInstallZone(cb, installNote), installNote);
  if (!plugins) {
    card.append(h('div', { class: 'empty', text: 'Loading plugins…' }));
    return card;
  }
  if (!plugins.length) {
    card.append(
      h('div', {
        class: 'empty',
        text: 'No plugins loaded — plugins.enabled is off, or the plugin failed to activate.',
      }),
    );
    return card;
  }

  for (const plugin of plugins) {
    const button = h('button', { class: 'btn', text: plugin.enabled ? 'Disable' : 'Enable' });
    button.addEventListener('click', () => {
      if (!cb.togglePlugin) return;
      button.disabled = true;
      void cb.togglePlugin(plugin.id, !plugin.enabled).catch(() => {
        button.disabled = false;
      });
    });

    const body = h('div', { class: 'grow' });
    const title = h('strong', {}, plugin.name, ' ', h('span', { class: 'badge', text: plugin.source }));
    if (!plugin.enabled) title.append(' ', h('span', { class: 'badge', text: 'disabled' }));
    if (plugin.error) title.append(' ', h('span', { class: 'badge', text: 'error' }));
    body.append(title);
    body.append(h('div', { class: 'sub', text: plugin.description || 'No description.' }));
    body.append(
      h('div', {
        class: 'sub',
        text: `v${plugin.version} · ${plugin.permissions.length ? plugin.permissions.join(', ') : 'no permissions'}`,
      }),
    );
    body.append(
      h('div', {
        class: 'sub',
        text: plugin.tools.length ? `tools: ${plugin.tools.map((tool) => tool.name).join(', ')}` : 'no tools',
      }),
    );
    if (plugin.error) body.append(h('div', { class: 'sub', text: plugin.error }));
    card.append(h('div', { class: 'row', style: 'align-items:flex-start;gap:12px' }, body, button));
  }

  return card;
}

export function renderIntegrations(
  host: HTMLElement,
  servers: McpServerStatus[] | undefined,
  skills: SkillInfo[] | undefined,
  plugins: PluginInfo[] | undefined,
  config: BeeCodeConfig | undefined,
  cb: PanelCallbacks,
): void {
  clear(host);
  if (!servers || !skills) {
    host.append(h('div', { class: 'empty', text: 'Loading integrations…' }));
    return;
  }

  const configured = config?.mcpServers ?? {};
  const editable = Boolean(config && cb.saveConfig);
  const statusFor = (name: string) => servers.find((entry) => entry.name === name);

  /** Apply one change to a copy of the server map; the service owns it from there. */
  const saveServers = (mutate: (draft: Record<string, McpServerConfig>) => void): void => {
    if (!config || !cb.saveConfig) return;
    const draft = JSON.parse(JSON.stringify(configured)) as Record<string, McpServerConfig>;
    mutate(draft);
    void cb.saveConfig({ ...config, mcpServers: draft });
  };

  const textInput = (value: string, placeholder: string): HTMLInputElement => {
    const input = h('input', { type: 'text', placeholder });
    Object.assign(input.style, inputStyle);
    input.value = value;
    return input;
  };

  const transportSelect = (value: McpServerConfig['transport']): HTMLSelectElement => {
    const select = h(
      'select',
      null,
      h('option', { value: 'stdio', text: 'stdio — spawn a command' }),
      h('option', { value: 'http', text: 'http — streamable HTTP' }),
    );
    Object.assign(select.style, inputStyle);
    select.value = value;
    return select;
  };

  const asTransport = (select: HTMLSelectElement): McpServerConfig['transport'] =>
    select.value === 'http' ? 'http' : 'stdio';

  /** Server names double as tool-name segments, so keep them to the safe alphabet. */
  const asName = (value: string): string => value.trim().replace(/[^A-Za-z0-9._-]+/g, '-');

  function renderServerCard(
    name: string,
    server: McpServerConfig,
    status: McpServerStatus | undefined,
  ): HTMLElement {
    const nameInput = textInput(name, 'server name');
    const transport = transportSelect(server.transport);
    const commandInput = textInput(server.command ?? '', 'command (e.g. npx)');
    const argsInput = textInput((server.args ?? []).join(' '), 'arguments, space separated');
    const urlInput = textInput(server.url ?? '', 'https://host/mcp');
    const envArea = h('textarea', { rows: 3 });
    Object.assign(envArea.style, inputStyle);
    envArea.placeholder = 'KEY=VALUE per line';
    envArea.value = formatEnv(server.env);

    const save = (): void => {
      const nextName = asName(nameInput.value);
      if (!nextName) return;
      const cfg: McpServerConfig = {
        ...server,
        transport: asTransport(transport),
        args: argsInput.value.split(/\s+/).filter(Boolean),
      };
      const command = commandInput.value.trim();
      if (command) cfg.command = command;
      else delete cfg.command;
      const url = urlInput.value.trim();
      if (url) cfg.url = url;
      else delete cfg.url;
      const env = parseEnvLines(envArea.value);
      if (env) cfg.env = env;
      else delete cfg.env;
      saveServers((draft) => {
        delete draft[name];
        draft[nextName] = cfg;
      });
    };

    return h(
      'div',
      { class: 'card' },
      h(
        'h4',
        {},
        name,
        ' ',
        h('span', { class: 'badge', text: status?.state ?? (server.enabled ? 'starting' : 'disabled') }),
        ' ',
        h('span', { class: 'badge', text: server.enabled ? 'enabled' : 'disabled' }),
      ),
      status
        ? h('p', {
            class: 'sub',
            text: [
              status.transport,
              status.serverName ? `${status.serverName} ${status.version ?? ''}`.trim() : '',
              `${status.tools.length} tool${status.tools.length === 1 ? '' : 's'}`,
            ]
              .filter(Boolean)
              .join(' · '),
          })
        : null,
      status?.error ? h('p', { class: 'sub', text: `error: ${status.error}` }) : null,
      ...(status?.tools ?? []).map((tool) =>
        h('p', {
          class: 'sub',
          text: `${tool.tool} — ${tool.description}${tool.mutating ? ' (needs approval)' : ' (read-only)'}`,
        }),
      ),
      editable ? h('p', { class: 'sub', text: 'Definition' }) : null,
      ...(editable ? [nameInput, transport, commandInput, argsInput, urlInput, envArea] : []),
      editable
        ? h(
            'div',
            { class: 'actions', style: 'margin-top:8px' },
            h('button', { class: 'btn small', text: 'Save', on: { click: save } }),
            h('button', {
              class: 'btn small',
              text: server.enabled ? 'Disable' : 'Enable',
              on: {
                click: () =>
                  saveServers((draft) => {
                    const entry = draft[name];
                    if (entry) entry.enabled = !entry.enabled;
                  }),
              },
            }),
            h('button', {
              class: 'btn small danger',
              text: 'Remove',
              on: {
                click: () =>
                  saveServers((draft) => {
                    delete draft[name];
                  }),
              },
            }),
          )
        : null,
    );
  }

  /** A status with no config entry is left over from an earlier config — show, don't hide. */
  function renderOrphan(status: McpServerStatus): HTMLElement {
    return h(
      'div',
      { class: 'card' },
      h('h4', {}, status.name, ' ', h('span', { class: 'badge', text: status.state })),
      h('p', {
        class: 'sub',
        text: `${status.transport} · ${status.tools.length} tools · not in the config this panel last read`,
      }),
      cb.removeMcpServer
        ? h(
            'div',
            { class: 'actions' },
            h('button', {
              class: 'btn small',
              text: 'Remove',
              on: {
                click: () => {
                  void cb.removeMcpServer?.(status.name);
                },
              },
            }),
          )
        : null,
    );
  }

  function renderAddServer(): HTMLElement {
    const nameInput = textInput('', 'server name (e.g. files)');
    const transport = transportSelect('stdio');
    const commandInput = textInput('', 'command (e.g. npx)');
    const urlInput = textInput('', 'https://host/mcp');
    return h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Add a server' }),
      h('p', {
        class: 'sub',
        text: 'Added disabled: review the definition, then enable it to let the service spawn it.',
      }),
      nameInput,
      transport,
      commandInput,
      urlInput,
      h(
        'div',
        { class: 'actions', style: 'margin-top:8px' },
        h('button', {
          class: 'btn small',
          text: 'Add disabled',
          on: {
            click: () => {
              const key = asName(nameInput.value);
              if (!key) return;
              // 30s mirrors the normalizer default in shared/defaults.ts.
              const cfg: McpServerConfig = {
                enabled: false,
                transport: asTransport(transport),
                timeoutMs: 30_000,
                args: [],
              };
              const command = commandInput.value.trim();
              if (command) cfg.command = command;
              const url = urlInput.value.trim();
              if (url) cfg.url = url;
              saveServers((draft) => {
                draft[key] = cfg;
              });
            },
          },
        }),
      ),
    );
  }

  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'MCP servers' }),
      h('p', {
        class: 'sub',
        text: 'Stored under "mcpServers" in config.json and editable below. Their tools reach the agent as mcp__<server>__<tool>; anything without readOnlyHint needs approval, and a server only starts once it is enabled.',
      }),
      h(
        'div',
        { class: 'actions' },
        h('button', {
          class: 'btn small',
          text: 'Reconnect',
          on: { click: () => void cb.reloadIntegrations?.() },
        }),
      ),
    ),
  );

  for (const [name, server] of Object.entries(configured)) {
    host.append(renderServerCard(name, server, statusFor(name)));
  }
  if (!Object.keys(configured).length) {
    host.append(h('div', { class: 'empty', text: 'No MCP servers configured.' }));
  }
  for (const status of servers.filter((entry) => !(entry.name in configured))) {
    host.append(renderOrphan(status));
  }
  if (editable) host.append(renderAddServer());

  host.append(renderPluginsCard(plugins, cb));

  host.append(renderSkillsCard(skills, cb));
  host.append(renderGalleryCard());

  /**
   * Settings → Integrations → Gallery: the public MCP & Skills gallery at agenticskills.io.
   * Nothing is fetched until the user asks, so the panel stays fast and works offline; an
   * install either writes a skill folder or adds a verified MCP server to the config.
   */
  function renderGalleryCard(): HTMLElement {
    const search = textInput('', 'search the gallery');
    const kind = h('select', {});
    Object.assign(kind.style, inputStyle, { width: 'auto', marginTop: '6px' });
    for (const [value, label] of [
      ['', 'Skills & MCP'],
      ['skill', 'Skills'],
      ['mcp', 'MCP servers'],
    ] as const) {
      kind.append(h('option', { value, text: label }));
    }
    const note = h('p', {
      class: 'sub',
      text: 'Loads the catalog from agenticskills.io when you ask for it — nothing is fetched up front.',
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
      // A skill is a folder, so copying it is the whole install. An MCP server is a process: it is
      // only installed once it has answered a handshake, so it goes through the setup wizard.
      if (item.kind === 'mcp' && cb.openMcpWizard) {
        cb.openMcpWizard(item);
        note.textContent = `${item.name}: review the definition, then verify the connection.`;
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

    return h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Gallery' }),
      h('p', {
        class: 'sub',
        text: 'Browse the public MCP & Skills gallery at agenticskills.io. Installing a skill writes it under ~/.beecode/skills; installing an MCP server adds it to the config and starts it, when its page carries a verified definition.',
      }),
      h(
        'div',
        { style: 'display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap' },
        search,
        kind,
        h('button', { class: 'btn small', text: 'Load gallery', on: { click: () => void load() } }),
      ),
      note,
      confirmRow,
      results,
    );
  }
}

/**
 * The skills card: what is installed plus the drop target that installs more.
 *
 * A dropped `SKILL.md` is written to `~/.beecode/skills/<name>/SKILL.md`; a dropped ZIP
 * installs every folder in it that carries a `SKILL.md`, scripts and references included.
 * The service owns the writing and answers with the re-scanned list, so the card never has
 * to guess which roots were read.
 */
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

function renderSkillsCard(skills: SkillInfo[], cb: PanelCallbacks): HTMLElement {
  const card = h('div', { class: 'card skill-drop', style: 'margin-top:18px' });
  const note = h('p', { class: 'sub skill-drop-note' });
  const picker = h('input', { class: 'skill-drop-file', type: 'file' }) as HTMLInputElement;
  picker.multiple = true;
  picker.accept = '.md,.markdown,.zip';

  const install = async (files: FileList | File[]): Promise<void> => {
    const list = Array.from(files);
    if (!list.length) return;
    const installed: string[] = [];
    for (const file of list) {
      try {
        const input: SkillInstallInput = /\.zip$/i.test(file.name)
          ? { fileName: file.name, base64: await base64Of(file) }
          : { fileName: file.name, text: await file.text() };
        installed.push(...((await cb.installSkill?.(input)) ?? []));
      } catch (error) {
        note.textContent = `Could not install ${file.name}: ${(error as Error).message}`;
        return;
      }
    }
    note.textContent = installed.length
      ? `Installed ${installed.join(', ')} ✓`
      : 'Nothing installable in that drop.';
  };

  const urlInput = h('input', { class: 'skill-url-input settings-input', type: 'text', placeholder: 'https://…/SKILL.md or …/skill.zip' }) as HTMLInputElement;
  const urlButton = h('button', { class: 'btn ghost small', type: 'button', text: 'Install from URL' }) as HTMLButtonElement;
  const installFromUrl = async (): Promise<void> => {
    const url = urlInput.value.trim();
    if (!url) {
      note.textContent = 'Paste an https:// URL of a SKILL.md or a skill .zip first.';
      return;
    }
    urlButton.disabled = true;
    note.textContent = `Downloading ${url}…`;
    try {
      const installed = (await cb.installSkill?.({ url })) ?? [];
      note.textContent = installed.length
        ? `Installed ${installed.join(', ')} ✓`
        : 'Nothing installable at that URL.';
      if (installed.length) urlInput.value = '';
    } catch (error) {
      note.textContent = `Could not install from ${url}: ${(error as Error).message}`;
    } finally {
      urlButton.disabled = false;
    }
  };
  urlButton.addEventListener('click', () => void installFromUrl());
  urlInput.addEventListener('keydown', (event) => {
    if ((event as KeyboardEvent).key === 'Enter') void installFromUrl();
  });

  picker.addEventListener('change', () => {
    if (picker.files) void install(picker.files);
    picker.value = '';
  });
  card.addEventListener('dragover', (event) => {
    event.preventDefault();
    card.classList.add('over');
  });
  card.addEventListener('dragleave', () => card.classList.remove('over'));
  card.addEventListener('drop', (event) => {
    event.preventDefault();
    card.classList.remove('over');
    if (event.dataTransfer?.files) void install(event.dataTransfer.files);
  });

  card.append(
    h('h4', { text: 'Skills' }),
    h('p', {
      class: 'sub',
      text: 'SKILL.md playbooks from ~/.beecode/skills, the workspace and any configured skills.dirs. Only names and descriptions sit in the prompt; the body loads when a task matches.',
    }),
    h(
      'div',
      { class: 'skill-drop-zone' },
      h('div', { class: 'skill-drop-hint', text: 'Drop a SKILL.md or a skill .zip here to install it' }),
      h('button', { class: 'btn ghost small', type: 'button', text: 'Choose file…', on: { click: () => picker.click() } }),
      picker,
      note,
    ),
  );

  card.append(h('div', { class: 'skill-url' }, urlInput, urlButton));

  if (!skills.length) card.append(h('div', { class: 'empty', text: 'No skills found.' }));
  // A skill that already exists in the user root has nothing left to promote.
  const globallyNamed = new Set(
    skills.filter((entry) => entry.source === 'user').map((entry) => entry.name),
  );
  for (const skill of skills) {
    const row = h(
      'div',
      { class: 'skill-row' },
      h('h4', {}, skill.name, ' ', h('span', { class: 'badge', text: skill.source })),
      h('p', { class: 'sub', text: skill.description }),
    );
    if (cb.promoteSkill && skill.source !== 'user' && !globallyNamed.has(skill.name)) {
      row.append(renderSkillPromote(skill, cb, note));
    }
    if (cb.removeSkill) row.append(renderSkillRemove(skill, cb, note));
    card.append(row);
  }
  return card;
}

/** Base64 of a dropped file, chunked so a large archive cannot blow the argument limit. */
async function base64Of(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  const step = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += step) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + step));
  }
  return btoa(binary);
}

/* ----------------------------------------------------------------- subagents */

/**
 * Agents the Subagents panel may list: installed (the probe found the CLI on PATH) *and*
 * enabled in Settings — `available` is exactly that conjunction, computed by the service.
 * The whole catalogue stays reachable from the Settings card, so a CLI that is installed
 * but unticked can still be offered there.
 */
export function usableAgents(agents: AgentInfo[]): AgentInfo[] {
  return agents.filter((agent) => agent.available);
}

export function renderSubagents(
  host: HTMLElement,
  runs: SubagentRunInfo[],
  agents: AgentInfo[],
  cb: PanelCallbacks,
): void {
  clear(host);

  // This panel answers "who would run right now", not "what could be installed".
  const usable = usableAgents(agents);

  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Available agents' }),
      h(
        'p',
        {
          class: 'sub',
          text: 'Installed and enabled agents the agent can delegate to. Tick more under Settings → External agents (CLI).',
        },
      ),
      ...(usable.length
        ? usable.map((agent) =>
            h(
              'div',
              { class: 'audit-row' },
              h('span', { class: 'badge allowed', text: agent.kind }),
              h(
                'span',
                null,
                h('strong', { text: agent.label }),
                h('div', { class: 'sub', text: agent.detail ?? 'ready' }),
              ),
            ),
          )
        : // An empty catalogue means the first probe is still running: stay quiet rather
          // than claim nothing is installed.
          agents.length
          ? [
              h('div', {
                class: 'empty',
                text: 'No agent is installed and enabled yet — tick one under Settings → External agents (CLI).',
              }),
            ]
          : []),
    ),
  );

  const card = h('div', { class: 'card' }, h('h4', { text: `Runs (${runs.length})` }));
  if (!runs.length) {
    card.append(h('div', { class: 'empty', text: 'No subagent runs yet. Ask beeCode to delegate something.' }));
  }
  for (const run of [...runs].reverse()) {
    card.append(
      h(
        'div',
        { class: 'sub-run app-rule' },
        h(
          'div',
          { class: 'head' },
          h('div', null, h('div', { class: 'name', text: run.agent }), h('div', { class: 'exe', text: run.task })),
          h('span', { class: `badge ${run.status}`, text: run.status }),
        ),
        run.output ? h('pre', { text: run.output.slice(-2000) }) : null,
        run.error ? h('div', { class: 'sub', text: run.error }) : null,
        ['queued', 'running'].includes(run.status)
          ? h('button', {
              class: 'btn danger small',
              text: 'Cancel',
              on: { click: () => void cb.cancelSubagent(run.id) },
            })
          : null,
      ),
    );
  }
  host.append(card);
}

/* ------------------------------------------------------------------ activity */

export function renderActivity(host: HTMLElement, audit: AuditEntry[], cb: PanelCallbacks): void {
  clear(host);
  const card = h(
    'div',
    { class: 'card' },
    h('h4', { text: 'Desktop activity' }),
    h('p', { class: 'sub', text: 'Every gated action, newest first — also appended to ~/.beecode/audit.jsonl.' }),
    h('button', { class: 'btn small', text: 'Refresh', on: { click: () => void cb.refreshAudit() } }),
  );
  if (!audit.length) card.append(h('div', { class: 'empty', text: 'Nothing yet.' }));
  for (const entry of audit) {
    card.append(
      h(
        'div',
        { class: 'audit-row' },
        h('span', { class: 'time', text: new Date(entry.at).toLocaleTimeString() }),
        h(
          'span',
          { class: 'what' },
          h('span', { class: `badge ${entry.outcome}`, text: entry.action }),
          h('span', { text: entry.app ?? entry.target ?? entry.tool ?? '' }),
          entry.detail ? h('div', { class: 'sub', text: entry.detail }) : null,
        ),
      ),
    );
  }
  host.append(card);
}

/* ------------------------------------------------------------------- widgets */

const inputStyle = {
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

/** Env map → `KEY=VALUE` lines for the editor textarea. */
function formatEnv(env: Record<string, string> | undefined): string {
  return Object.entries(env ?? {})
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}

/** `KEY=VALUE` lines → env map. Blank lines and `#` comments are ignored. */
function parseEnvLines(text: string): Record<string, string> | undefined {
  const entries: Array<[string, string]> = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const at = trimmed.indexOf('=');
    if (at > 0) entries.push([trimmed.slice(0, at).trim(), trimmed.slice(at + 1).trim()]);
  }
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function textArea(value: string, onChange: (value: string) => void): HTMLElement {
  const area = h('textarea', { rows: Math.min(6, Math.max(2, value.split('\n').length)) });
  Object.assign(area.style, inputStyle, { resize: 'vertical', fontFamily: 'ui-monospace, monospace' });
  area.value = value;
  area.addEventListener('change', () => onChange(area.value));
  return area;
}

function toggle(label: string, checked: boolean, onChange: (checked: boolean) => void): HTMLElement {
  /**
   * The state has to appear on the click, not on the next paint. `.chip` hides its input,
   * so the `on` class is the entire visible state of the switch: painting it only at build
   * time left every switch in Settings → General looking dead until Save rebuilt the
   * section, which read as "the toggles do not work".
   */
  const chip = h(
    'label',
    { class: `chip${checked ? ' on' : ''}`, style: 'margin-bottom:8px' },
    h('input', {
      type: 'checkbox',
      checked,
      on: {
        change: (event: Event) => {
          const input = event.target as HTMLInputElement;
          chip.classList.toggle('on', input.checked);
          onChange(input.checked);
        },
      },
    }),
    document.createTextNode(label),
  );
  return chip;
}

/* ---------------------------------------------------------- agent catalogue */

/**
 * External coding agents. The presets are always listed (a CLI found on PATH is offered
 * even when it is not enabled yet); enabling one persists a `subagents.cliAgents` entry
 * through `agents.save`, which probes again and returns the refreshed catalogue.
 */
function renderAgentsCard(
  agents: AgentInfo[],
  cb: PanelCallbacks,
  setNote: (text: string) => void,
): HTMLElement {
  const catalogue = agents.filter((agent) => agent.kind === 'cli');
  /**
   * Enable state of the catalogue, held locally and mutated in place. The card used to
   * rebuild every save from the `agents` snapshot it was rendered with, so a second
   * click that landed before the save round-trip finished reverted the first one.
   */
  const on = new Map(catalogue.map((agent) => [agent.id, agent.enabled === true]));
  /** Commands added in this card that the probed catalogue does not know yet. */
  const extra: CliAgentEntry[] = [];
  /** Checkbox per agent id, so a rejected entry can be put back without a re-render. */
  const boxes = new Map<string, HTMLInputElement>();
  /** Bumped on every click; a save only reconciles a response nobody has superseded. */
  let version = 0;

  const entryFor = (agent: AgentInfo): CliAgentEntry => ({
    id: agent.id,
    label: agent.label,
    command: agent.command ?? agent.id,
    args: agent.args ?? [],
    enabled: on.get(agent.id) === true,
    ...(agent.custom ? { custom: true } : {}),
  });

  /**
   * The list to persist: every enabled agent, plus the user’s own commands even when
   * they are off (`enabled: false`). The old code dropped them, so unticking a custom
   * command deleted it from config.json the next time any other agent was toggled.
   */
  const buildEntries = (): CliAgentEntry[] => {
    const list: CliAgentEntry[] = [];
    for (const agent of catalogue) {
      const entry = entryFor(agent);
      if (!entry.enabled && agent.custom !== true) continue;
      list.push(entry);
    }
    return [...list, ...extra];
  };

  let queue: Promise<void> = Promise.resolve();
  let refreshPending = false;

  /**
   * Persist the model, one request at a time: overlapping `agents.save` calls raced and
   * the slower answer won. A save never re-renders the panel — the checkbox keeps its
   * own state and only an explicit detect (or a new custom row) refreshes the card.
   */
  const persist = (refresh = false): Promise<void> => {
    if (refresh) refreshPending = true;
    queue = queue.then(async () => {
      const stamp = version;
      setNote('saving agents…');
      let saved: AgentInfo[] | undefined;
      try {
        saved = await cb.saveAgents?.(buildEntries());
      } catch (error) {
        setNote(`agents failed: ${(error as Error).message}`);
        return;
      }
      // The service normalises what it is given (duplicate commands and reserved ids are
      // dropped), so the echo is the truth — but only for a list nobody has superseded:
      // applying an older echo would undo the click that came after it.
      if (saved && stamp === version) {
        const live = new Set(saved.map((agent) => agent.id));
        for (const agent of saved) {
          if (agent.kind !== 'cli' || typeof agent.enabled !== 'boolean') continue;
          on.set(agent.id, agent.enabled);
          const box = boxes.get(agent.id);
          if (box) box.checked = agent.enabled;
        }
        for (const agent of catalogue) {
          if (live.has(agent.id) || on.get(agent.id) !== true) continue;
          on.set(agent.id, false);
          const box = boxes.get(agent.id);
          if (box) box.checked = false;
        }
        for (let index = extra.length - 1; index >= 0; index -= 1) {
          if (live.has(extra[index].id)) extra.splice(index, 1);
        }
      }
      setNote('agents saved ✓');
      if (refreshPending) {
        refreshPending = false;
        await cb.detectAgents?.();
      }
    });
    return queue;
  };

  const toggle = (agent: AgentInfo, enabled: boolean): void => {
    version += 1;
    on.set(agent.id, enabled);
    void persist();
  };

  const agentRow = (agent: AgentInfo): HTMLElement => {
    const box = h('input', {
      type: 'checkbox',
      checked: agent.enabled === true,
      on: { change: (event: Event) => toggle(agent, (event.target as HTMLInputElement).checked) },
    });
    boxes.set(agent.id, box);
    return h(
      'div',
      { class: 'agent-row' },
      h('label', { class: 'agent-name' },
        box,
        h('span', { text: agent.label }),
        agent.custom ? h('span', { class: 'badge', text: 'custom' }) : null,
      ),
      h('span', { class: 'agent-detail' },
        h('span', { class: `badge ${agent.onPath ? 'allowed' : 'denied'}`, text: agent.onPath ? 'on PATH' : 'not found' }),
        h('span', { class: 'mono sub', text: agent.command ?? agent.id }),
        agent.version ? h('span', { class: 'sub', text: agent.version }) : null,
      ),
    );
  };

  const rows = catalogue.map(agentRow);

  const customInput = h('input', {
    class: 'settings-input',
    type: 'text',
    placeholder: 'C:\\tools\\my-agent.cmd',
  });
  const addCustom = (): void => {
    const command = customInput.value.trim();
    if (!command) return;
    const label = command.split(/[\\/]/).pop() || command;
    customInput.value = '';
    // Kept aside until the service reports it back, then folded into the catalogue.
    extra.push({ id: label, label, command, args: [], enabled: true, custom: true });
    void persist(true);
  };

  return h(
    'div',
    { class: 'card' },
    h('h4', { text: 'External agents (CLI)' }),
    h('p', {
      class: 'sub',
      text: 'beeCode probes these commands on PATH and reads their version. An enabled agent can be delegated to by subagent_delegate; a missing binary is simply unavailable.',
    }),
    h('div', { class: 'settings-row' },
      h('button', {
        class: 'btn small',
        type: 'button',
        text: 'Detect agents',
        on: {
          click: async () => {
            setNote('probing PATH…');
            try {
              await cb.detectAgents?.();
              setNote('detection finished');
            } catch (error) {
              setNote(`detection failed: ${(error as Error).message}`);
            }
          },
        },
      }),
    ),
    ...rows,
    h('div', { class: 'settings-row' },
      customInput,
      h('button', { class: 'btn small', type: 'button', text: 'Add command', on: { click: addCustom } }),
    ),
  );
}

/* ---------------------------------------------------------------- settings */

const PROVIDER_IDS: ProviderId[] = ['openai', 'anthropic', 'azure-openai', 'ollama', 'openai-compatible'];

/** Model ids last reported per preset id, kept across repaints so a save does not empty the picker. */
const modelLists = new Map<string, string[]>();

/**
 * Model field for one preset: a text input backed by a <datalist> of the models the endpoint
 * reports, plus a Refresh button. The list is re-read whenever the Base URL or a key changes,
 * and a model the endpoint does not advertise can still be typed (self-hosted names, aliases).
 */
function modelPicker(options: {
  preset: { id: string; provider: string; model: string; baseUrl?: string; apiKeyEnv?: string; hasKey?: boolean };
  draftKey(): string | undefined;
  listModels?: PanelCallbacks['listModels'];
  setNote(text: string): void;
}): { el: HTMLElement; schedule(): void } {
  const { preset, setNote } = options;
  const listId = 'model-list-' + preset.id;
  const list = h('datalist', { id: listId });
  const input = h('input', {
    class: 'settings-input',
    type: 'text',
    autocomplete: 'off',
    placeholder: 'model id',
    on: {
      input: (event: Event) => {
        preset.model = (event.target as HTMLInputElement).value.trim();
        setNote('unsaved changes');
      },
    },
  }) as HTMLInputElement;
  input.value = preset.model;
  // `list` is a readonly element property, so bind the datalist by attribute.
  input.setAttribute('list', listId);
  const status = h('span', { class: 'sub' });
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const fill = (models: string[]): void => {
    clear(list);
    for (const model of models) list.append(h('option', { value: model }));
  };
  fill(modelLists.get(preset.id) ?? []);

  const load = async (): Promise<void> => {
    if (!options.listModels) return;
    const mine = (generation += 1);
    status.textContent = 'loading models...';
    try {
      const result = await options.listModels({
        presetId: preset.id,
        provider: preset.provider,
        baseUrl: preset.baseUrl,
        apiKeyEnv: preset.apiKeyEnv,
        apiKey: options.draftKey(),
      });
      if (mine !== generation) return; // a newer probe already started
      modelLists.set(preset.id, result.models);
      fill(result.models);
      status.textContent = result.warning ?? result.models.length + ' models';
    } catch (error) {
      if (mine === generation) status.textContent = (error as Error).message;
    }
  };

  /** Debounced re-probe: typing a base URL or a key fires one request, not one per keystroke. */
  const schedule = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void load(), 700);
  };

  // A key that already resolves (stored, or from the env var) is worth probing straight away;
  // without one the endpoint would only answer 401.
  if (preset.hasKey) void load();

  return {
    el: h(
      'div',
      { class: 'settings-row' },
      input,
      list,
      h('button', { class: 'btn small', type: 'button', text: 'Refresh', on: { click: () => void load() } }),
      status,
    ),
    schedule,
  };
}

function settingsInput(
  value: string,
  onChange: (next: string) => void,
  placeholder = '',
): HTMLInputElement {
  const input = h('input', { class: 'settings-input', type: 'text', placeholder });
  input.value = value;
  input.addEventListener('change', () => onChange(input.value.trim()));
  return input;
}

function settingsField(label: string, control: HTMLElement, help?: string): HTMLElement {
  return h(
    'label',
    { class: 'settings-field' },
    h('span', { text: label }),
    control,
    help ? h('span', { class: 'settings-help', text: help }) : undefined,
  );
}

function uniqueModelId(models: ModelPreset[], seed: string): string {
  const taken = new Set(models.map((model) => model.id));
  if (!taken.has(seed)) return seed;
  let index = 2;
  while (taken.has(`${seed}-${index}`)) index += 1;
  return `${seed}-${index}`;
}

/**
 * Settings panel — the LLM endpoint and the working directory.
 *
 * Edits are staged in a draft and committed with one Save, so a half-typed base URL
 * never reaches the agent service. No key material is collected here: a preset can
 * only NAME the environment variable holding the key, because config.json is world
 * readable user state and must stay shareable.
 */
/* ------------------------------------------- config cards (non-policy state) */

type Note = (text: string) => void;

/** Clamped number input: config.json values are user-editable, so the UI pins the range. */
function settingsNumber(
  value: number,
  onChange: (next: number) => void,
  limits: { min: number; max: number } = { min: 0, max: Number.MAX_SAFE_INTEGER },
): HTMLInputElement {
  const input = h('input', {
    class: 'settings-input',
    type: 'number',
    min: String(limits.min),
    max: String(limits.max),
  });
  input.value = Number.isFinite(value) ? String(value) : String(limits.min);
  input.addEventListener('change', () => {
    const parsed = Number(input.value);
    if (!Number.isFinite(parsed)) {
      input.value = String(value);
      return;
    }
    const clamped = Math.min(limits.max, Math.max(limits.min, Math.round(parsed)));
    input.value = String(clamped);
    onChange(clamped);
  });
  return input;
}

function settingsText(
  value: string,
  onChange: (next: string) => void,
  placeholder = '',
): HTMLInputElement {
  const input = h('input', { class: 'settings-input', type: 'text', placeholder });
  input.value = value;
  input.addEventListener('change', () => onChange(input.value.trim()));
  return input;
}

function settingsChoice<T extends string>(
  values: ReadonlyArray<{ value: T; label: string }>,
  current: T,
  onChange: (next: T) => void,
): HTMLSelectElement {
  const select = h('select', { class: 'settings-input' });
  for (const entry of values) {
    const option = h('option', { text: entry.label });
    option.value = entry.value;
    option.selected = entry.value === current;
    select.append(option);
  }
  select.addEventListener('change', () => onChange(select.value as T));
  return select;
}

/**
 * Every config.json field the Permissions section does not own, editable here.
 *
 * The point is discoverability: an error message may say "raise agent.maxSteps in settings",
 * and settings must then actually contain that field. Rules (what the agent may do) stay in
 * the Permissions section; preferences (how it runs) live here.
 */
function renderConfigCards(draft: BeeCodeConfig, note: Note, cb: PanelCallbacks): HTMLElement[] {
  const touch = (): void => note('unsaved changes');

  const agentCard = h(
    'div',
    { class: 'card' },
    h('h4', { text: 'Agent' }),
    h('p', {
      class: 'sub',
      text: 'How the loop behaves. Max steps is the cap behind "Stopped after N steps without finishing": raise it here for long tasks. Approval rules and the auto-approved tool list stay in Settings → Permissions.',
    }),
    settingsField(
      'Default mode',
      settingsChoice<AgentMode>(
        [
          { value: 'ask', label: MODE_LABELS.ask.label },
          { value: 'plan', label: MODE_LABELS.plan.label },
          { value: 'act', label: MODE_LABELS.act.label },
          { value: 'autonomous', label: MODE_LABELS.autonomous.label },
        ],
        draft.agent.defaultMode,
        (next) => {
          draft.agent.defaultMode = next;
          touch();
        },
      ),
    ),
    settingsField(
      'Max steps',
      settingsNumber(
        draft.agent.maxSteps,
        (next) => {
          draft.agent.maxSteps = next;
          touch();
        },
        { min: 1, max: 500 },
      ),
    ),
    settingsField(
      'Agent working directory',
      settingsText(
        draft.agent.workingDir,
        (next) => {
          draft.agent.workingDir = next;
          touch();
        },
        'empty: follows the workspace folder',
      ),
      'Empty follows the workspace folder. An explicit folder is a second permitted root and survives a switch.',
    ),
  );

  /**
   * "Start the service with the app" and an HTTP port used to sit here and nothing read
   * either of them: the window spawns the service over stdio on launch and owns its life.
   * Two switches that could never do anything are worse than none, so the card keeps the
   * action the supervisor does support — a restart.
   */
  const serviceCard = h(
    'div',
    { class: 'card' },
    h('h4', { text: 'Service' }),
    h('p', {
      class: 'sub',
      text: 'The background agent service starts with the app and speaks JSON-RPC over stdio to this window; the HTTP transport is for headless use and other clients.',
    }),
    h(
      'div',
      { class: 'settings-actions' },
      h('button', {
        class: 'btn small',
        type: 'button',
        text: 'Restart service',
        on: {
          click: (event: Event) => {
            const button = event.currentTarget as HTMLButtonElement;
            button.disabled = true;
            void (cb.restartService?.() ?? Promise.resolve({ ok: false }))
              .then((result) => {
                button.disabled = false;
                note(
                  result?.ok
                    ? 'service restarted'
                    : 'the service did not come back — see the status in the header',
                );
              })
              .catch((error: unknown) => {
                button.disabled = false;
                note(`restart failed: ${(error as Error).message}`);
              });
          },
        },
      }),
    ),
  );

  const desktopCard = h(
    'div',
    { class: 'card' },
    h('h4', { text: 'Desktop control' }),
    h('p', {
      class: 'sub',
      text: 'Whether the agent may see and drive windows at all. The hard stop for input is in Settings → Permissions; this switch puts the driver in mock mode, so the tools see no real window; switch the desktop_* tools themselves off in Settings → Tools.',
    }),
    toggle('Desktop tools enabled', draft.desktop.enabled, (checked) => {
      draft.desktop.enabled = checked;
      touch();
    }),
    settingsField(
      'Driver',
      settingsChoice<DesktopConfig['driver']>(
        [
          { value: 'windows', label: 'windows — UI Automation + CDP' },
          { value: 'mock', label: 'mock — tests and CI' },
        ],
        draft.desktop.driver,
        (next) => {
          draft.desktop.driver = next;
          touch();
        },
      ),
    ),
  );

  const browserCard = h(
    'div',
    { class: 'card' },
    h('h4', { text: 'Internal browser' }),
    h('p', {
      class: 'sub',
      text: 'Cookies and cache are kept per workspace: two workspaces never share a login, and switching back to a workspace restores its session.',
    }),
    toggle('Browser tools enabled', draft.browser.enabled, (checked) => {
      draft.browser.enabled = checked;
      touch();
    }),
    toggle('Middle-click closes a tab', draft.browser.middleClickClosesTabs, (checked) => {
      draft.browser.middleClickClosesTabs = checked;
      touch();
    }),
    toggle('Keep cookies and cache (per workspace)', draft.browser.persistSession, (checked) => {
      draft.browser.persistSession = checked;
      touch();
    }),
    toggle('Run page scripts', draft.browser.allowScripts, (checked) => {
      draft.browser.allowScripts = checked;
      touch();
    }),
    toggle('Show the AI cursor', draft.browser.showCursor, (checked) => {
      draft.browser.showCursor = checked;
      touch();
    }),
    settingsField(
      'Max open tabs',
      settingsNumber(
        draft.browser.maxTabs,
        (next) => {
          draft.browser.maxTabs = next;
          touch();
        },
        { min: 1, max: 32 },
      ),
    ),
    settingsField(
      'Home page',
      settingsText(
        draft.browser.homeUrl,
        (next) => {
          draft.browser.homeUrl = next;
          touch();
        },
        'https://example.com',
      ),
    ),
    settingsField(
      'User agent',
      settingsChoice(
        [
          { value: 'chrome', label: 'Chrome (recommended)' },
          { value: 'chrome-mobile', label: 'Chrome, mobile' },
          { value: 'native', label: 'Electron (native)' },
        ],
        draft.browser.userAgent ?? 'chrome',
        (next) => {
          draft.browser.userAgent = next;
          touch();
        },
      ),
    ),
  );

  const subagentCard = h(
    'div',
    { class: 'card' },
    h('h4', { text: 'Subagents' }),
    h('p', {
      class: 'sub',
      text: 'Delegated runs the parent agent can spawn. Sessions run in parallel too — one slow turn in a session no longer blocks the others.',
    }),
    toggle('Subagent tools enabled', draft.subagents.enabled, (checked) => {
      draft.subagents.enabled = checked;
      touch();
    }),
    settingsField(
      'Max concurrent runs',
      settingsNumber(
        draft.subagents.maxConcurrent,
        (next) => {
          draft.subagents.maxConcurrent = next;
          touch();
        },
        { min: 1, max: 16 },
      ),
    ),
  );

  return [agentCard, serviceCard, desktopCard, browserCard, subagentCard];
}

/**
 * Last portal status this Settings card saw. Cached so a repaint (adding a model, turning the
 * portal off) does not flash the status line while the service is asked again.
 */
let portalStatusCache: LlmPortalStatus | undefined;

export function renderSettings(
  host: HTMLElement,
  config: BeeCodeConfig,
  cb: PanelCallbacks,
  agents: AgentInfo[] = [],
): void {
  const draft: BeeCodeConfig = {
    ...config,
    agent: { ...config.agent },
    workspace: { ...config.workspace, root: config.workspace?.root ?? '', recent: [...(config.workspace?.recent ?? [])] },
    features: {
      ...config.features,
      goalTodo: config.features?.goalTodo ?? true,
      slateLiveByDefault: config.features?.slateLiveByDefault ?? true,
    },
    subagents: { ...config.subagents, cliAgents: (config.subagents.cliAgents ?? []).map((agent) => ({ ...agent })) },
    service: { ...config.service },
    desktop: { ...config.desktop },
    browser: { ...config.browser },
    models: config.models.map((model) => ({ ...model })),
  };
  /** Painted per paint(): the header note and the one in the save bar at the bottom. */
  let notes: HTMLElement[] = [];

  const setNote = (text: string): void => {
    // A repaint replaces the notes; adopt whatever the live DOM holds.
    if (notes.length === 0 || !notes.every((el) => el.isConnected)) {
      notes = [...host.querySelectorAll<HTMLElement>('.settings-note')];
    }
    for (const el of notes) el.textContent = text;
  };

  const save = async (): Promise<void> => {
    if (!cb.saveConfig) return;
    setNote('saving…');
    try {
      await cb.saveConfig({
        ...draft,
        // A key travels only when the user typed one; a blank field keeps the stored key.
        models: draft.models.map((preset) => {
          const typed = keys[preset.id];
          return typed ? { ...preset, apiKey: typed } : { ...preset };
        }),
      });
      for (const id of Object.keys(keys)) delete keys[id];
      paint();
      setNote('saved ✓');
    } catch (error) {
      setNote(`save failed: ${(error as Error).message}`);
    }
  };

  /** Keys typed but not yet saved, by preset id. Write-only: never rendered back. */
  const keys: Record<string, string> = {};

  const paint = (): void => {
    clear(host);
    const note = h('span', { class: 'settings-note' });
    notes = [note];

    /* ----- header ----- */
    host.append(
      h(
        'div',
        { class: 'card settings-head' },
        h('h4', { text: 'Settings' }),
        h('p', {
          class: 'sub',
          text: 'Endpoint, model and working directory. Applied immediately. API keys are stored in secrets.json — never in config.json.',
        }),
        h(
          'div',
          { class: 'settings-actions' },
          h('button', { class: 'btn primary small', type: 'button', text: 'Save', on: { click: () => void save() } }),
          note,
        ),
      ),
    );

    /* ----- model presets ----- */
    draft.models.forEach((preset, index) => {
      const radio = h('input', { type: 'radio', class: 'settings-radio-input' });
      radio.name = 'beecode-default-model';
      radio.checked = draft.defaultModelId === preset.id;
      radio.addEventListener('change', () => {
        draft.defaultModelId = preset.id;
        paint();
      });

      const provider = h('select', { class: 'settings-input' });
      for (const id of PROVIDER_IDS) {
        const option = h('option', { text: id });
        option.value = id;
        option.selected = id === preset.provider;
        provider.append(option);
      }
      const picker = modelPicker({
        preset,
        draftKey: () => keys[preset.id],
        listModels: cb.listModels,
        setNote,
      });
      provider.addEventListener('change', () => {
        preset.provider = provider.value as ProviderId;
        picker.schedule();
        setNote('unsaved changes');
      });

      const contextWindow = h('input', { class: 'settings-input', type: 'number', min: '0' });
      contextWindow.value = preset.contextWindow ? String(preset.contextWindow) : '';
      contextWindow.addEventListener('change', () => {
        const parsed = Number(contextWindow.value);
        preset.contextWindow = Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
        setNote('unsaved changes');
      });

      host.append(
        h(
          'div',
          { class: 'card' },
          h(
            'div',
            { class: 'settings-row' },
            h('label', { class: 'settings-default' }, radio, h('span', { text: 'default' })),
            settingsInput(preset.label, (next) => {
              preset.label = next;
              setNote('unsaved changes');
            }, 'Label'),
            h('span', { class: 'sub mono', text: preset.id }),
            h('button', {
              class: 'btn small danger',
              type: 'button',
              text: 'Remove',
              on: {
                click: () => {
                  if (draft.models.length <= 1) {
                    setNote('at least one model preset is required');
                    return;
                  }
                  draft.models.splice(index, 1);
                  if (draft.defaultModelId === preset.id) draft.defaultModelId = draft.models[0].id;
                  paint();
                },
              },
            }),
          ),
          h(
            'div',
            { class: 'settings-grid' },
            settingsField('Provider', provider),
            settingsField('Model', picker.el),
            settingsField(
              'Base URL',
              settingsInput(preset.baseUrl ?? '', (next) => {
                preset.baseUrl = next || undefined;
                setNote('unsaved changes');
                picker.schedule();
              }, 'https://api.example.com/v1'),
            ),
            settingsField(
              'API key env var (optional)',
              settingsInput(preset.apiKeyEnv ?? '', (next) => {
                preset.apiKeyEnv = next || undefined;
                setNote('unsaved changes');
                picker.schedule();
              }, 'optional, e.g. OPENAI_API_KEY'),
            ),
            settingsField(
              'API key',
              h('input', {
                class: 'settings-input',
                type: 'password',
                autocomplete: 'off',
                placeholder: preset.hasKey ? 'stored — leave blank to keep' : 'paste the key to store it',
                on: {
                  input: (event: Event) => {
                    keys[preset.id] = (event.target as HTMLInputElement).value;
                    setNote('unsaved changes');
                    picker.schedule();
                  },
                },
              }),
            ),
            settingsField('Context window', contextWindow),
          ),
          h('p', {
            class: 'sub',
            text: preset.baseUrl
              ? `Endpoint: ${preset.baseUrl}`
              : 'Endpoint: provider default. Set a Base URL for a custom or self-hosted gateway.',
          }),
          h('p', {
            class: 'sub',
            text: preset.hasKey
              ? 'Key: stored — leave the field blank to keep it.'
              : 'Key: not set — paste one above; a stored key wins over the env var and .env.llm API_KEY',
          }),
        ),
      );
    });

    host.append(
      h(
        'div',
        { class: 'card' },
        h('button', {
          class: 'btn small',
          type: 'button',
          text: '+ Add model',
          on: {
            click: () => {
              draft.models.push({
                id: uniqueModelId(draft.models, 'custom'),
                label: 'Custom model',
                provider: 'openai-compatible',
                model: '',
                baseUrl: '',
                apiKeyEnv: 'BEECODE_LLM_API_KEY',
              });
              paint();
            },
          },
        }),
        h('p', {
          class: 'sub',
          text: 'The key itself is read from the named environment variable at request time — it is never written to config.json.',
        }),
      ),
    );

    /* ----- LLM portal ----- */
    const portal = draft.portal;
    const portalLine = h('p', { class: 'sub' });
    const portalShow = (status: LlmPortalStatus | undefined): void => {
      if (!status) return;
      if (status.error) {
        portalLine.textContent = `portal: ${status.error}`;
        return;
      }
      if (!status.enabled) {
        portalLine.textContent = `Not used — a preset the portal delivered earlier keeps working. Origin: ${status.origin}`;
        return;
      }
      if (!status.connected) {
        portalLine.textContent = `Not signed in — press Connect to read the key, endpoint and models for ${status.email || 'your account'}.`;
        return;
      }
      const count = status.models.length;
      const list = count
        ? `${count} model${count === 1 ? '' : 's'} (${status.models.slice(0, 3).join(', ')}${count > 3 ? ', …' : ''})`
        : 'no model list';
      const expiry = status.keyExpiresAt
        ? `, key valid until ${new Date(status.keyExpiresAt).toLocaleDateString()}`
        : '';
      portalLine.textContent = `Connected as ${status.email} — ${list}${expiry} via ${status.baseUrl ?? status.origin}`;
    };
    portalShow(portalStatusCache);
    if (!portalStatusCache) {
      void cb.portalStatus
        ?.()
        .then((status) => {
          portalStatusCache = status;
          portalShow(status);
        })
        .catch(() => undefined);
    }
    const portalOriginInput = h('input', {
      class: 'settings-input',
      value: portal.origin,
      placeholder: 'https://enter.ne1.dev',
      on: {
        input: (event: Event) => {
          portal.origin = (event.target as HTMLInputElement).value;
          setNote('unsaved changes');
        },
      },
    });
    const portalEmailInput = h('input', {
      class: 'settings-input',
      value: portal.email,
      placeholder: 'you@example.com',
      on: {
        input: (event: Event) => {
          portal.email = (event.target as HTMLInputElement).value;
          setNote('unsaved changes');
        },
      },
    });
    const portalPasswordInput = h('input', {
      class: 'settings-input',
      type: 'password',
      placeholder: 'portal password — kept in secrets.json, never in config.json',
      on: { input: () => setNote('unsaved changes') },
    });
    const connectPortal = async (): Promise<void> => {
      portal.enabled = true;
      const password = portalPasswordInput.value;
      portalPasswordInput.value = '';
      portalLine.textContent = 'signing in to the portal…';
      try {
        const answer = await cb.portalSync?.({
          origin: portal.origin,
          email: portal.email,
          password,
        });
        if (!answer) {
          portalLine.textContent = 'portal sync is not available in this build';
          return;
        }
        portalStatusCache = answer.status;
        // The service folded the portal's preset into the stored config: adopt it so pressing
        // Save does not write this draft's pre-sync model list back over it.
        draft.models = answer.config.models.map((preset) => ({ ...preset, apiKey: undefined }));
        draft.defaultModelId = answer.config.defaultModelId;
        draft.portal = { ...answer.config.portal };
        paint();
        setNote(answer.status.error ? `portal: ${answer.status.error}` : 'portal connected ✓');
      } catch (error) {
        portalLine.textContent = `portal: ${error instanceof Error ? error.message : String(error)}`;
      }
    };

    host.append(
      h(
        'div',
        { class: 'card' },
        h('h4', { text: 'LLM portal' }),
        h('p', {
          class: 'sub',
          text: 'Read the endpoint, the key and the model list straight from an LLM access portal instead of typing them. The issued key AND the password go to secrets.json — config.json only keeps the origin and the account.',
        }),
        portalLine,
        h(
          'div',
          { class: 'settings-grid' },
          settingsField('Origin', portalOriginInput),
          settingsField('Account e-mail', portalEmailInput),
          settingsField('Password', portalPasswordInput),
        ),
        h(
          'div',
          { class: 'settings-row' },
          h('button', {
            class: 'btn small',
            type: 'button',
            text: 'Connect',
            on: { click: () => void connectPortal() },
          }),
          h('button', {
            class: 'btn small',
            type: 'button',
            text: portal.enabled ? 'Turn portal off' : 'Turn portal on',
            on: {
              click: () => {
                portal.enabled = !portal.enabled;
                paint();
                setNote(portal.enabled ? 'portal enabled — unsaved changes' : 'portal off — unsaved changes');
              },
            },
          }),
        ),
      ),
    );

    /* ----- workspace ----- */
    const workspace = draft.workspace;
    const pickWorkspace = async (): Promise<void> => {
      const picked = await cb.pickDirectory?.({
        title: 'Choose a workspace folder',
        defaultPath: workspace.root || workspace.recent[0],
      });
      if (!picked) return;
      setNote('applying the workspace…');
      try {
        await cb.setWorkspace?.(picked);
        setNote('workspace saved ✓');
      } catch (error) {
        setNote(`workspace failed: ${(error as Error).message}`);
      }
    };

    host.append(
      h(
        'div',
        { class: 'card' },
        h('h4', { text: 'Workspace' }),
        h('p', {
          class: 'sub',
          text: 'The folder the agent reads, writes and runs commands in. beeCode never falls back to its installation directory: with no workspace the file and shell tools are refused. Existing sessions keep the folder they were created with.',
        }),
        h(
          'div',
          { class: 'settings-row' },
          h('span', {
            class: 'settings-path',
            text: workspace.root || 'no workspace folder selected',
            title: workspace.root,
          }),
          h('button', {
            class: 'btn small',
            type: 'button',
            text: workspace.root ? 'Change…' : 'Choose…',
            on: { click: () => void pickWorkspace() },
          }),
          workspace.root
            ? h('button', {
                class: 'btn small danger',
                type: 'button',
                text: 'Forget',
                on: {
                  click: async () => {
                    await cb.forgetWorkspace?.(workspace.root);
                    setNote('workspace forgotten');
                  },
                },
              })
            : null,
        ),
        workspace.recent.length
          ? h(
              'div',
              { class: 'settings-recent' },
              h('span', { class: 'sub', text: 'Recent' }),
              ...workspace.recent.map((path) =>
                h('button', {
                  class: 'settings-recent-item',
                  type: 'button',
                  text: path,
                  title: `Use ${path}`,
                  on: {
                    click: async () => {
                      await cb.setWorkspace?.(path);
                      setNote('workspace saved ✓');
                    },
                  },
                }),
              ),
            )
          : null,
      ),
    );

    /* ----- feature switches ----- */
    host.append(
      h(
        'div',
        { class: 'card' },
        h('h4', { text: 'Goal & to-do' }),
        h('p', {
          class: 'sub',
          text: 'Adds the goal_write / todo_write tools and the plan panel above the composer. Turning it off removes the tools from the model schema, so the agent cannot plan into a panel that is hidden.',
        }),
        toggle('Show the goal and the plan', draft.features.goalTodo, (checked) => {
          draft.features.goalTodo = checked;
          setNote('unsaved changes — press Save');
        }),
      ),
    );

    /* ----- slates ----- */
    host.append(
      h(
        'div',
        { class: 'card' },
        h('h4', { text: 'Slates and live pages' }),
        h('p', {
          class: 'sub',
          text: 'A slate version is HTML built by its own scripts, so it opens live: the scripts run in the slate sandbox and the page reaches only the origins the slate declares. The live bar is gone with this on \u2014 the page fills its whole tab.',
        }),
        toggle('Open live pages automatically', draft.features.slateLiveByDefault, (checked) => {
          draft.features.slateLiveByDefault = checked;
          setNote('unsaved changes \u2014 press Save');
        }),
      ),
    );

    /* ----- everything else in config.json ----- */
    host.append(...renderConfigCards(draft, setNote, cb));

    /* ----- external CLI agents ----- */
    host.append(renderAgentsCard(agents, cb, setNote));

    /*
     * The cards run past a screen and the header scrolls away with the only Save button,
     * so a switch flipped at the bottom had nothing to press and was dropped on close.
     */
    const footNote = h('span', { class: 'settings-note' });
    notes.push(footNote);
    host.append(
      h(
        'div',
        { class: 'card settings-actions' },
        h('button', {
          class: 'btn primary small',
          type: 'button',
          text: 'Save changes',
          on: { click: () => void save() },
        }),
        footNote,
      ),
    );
  };

  paint();
}
/* ---------------------------------------------------------------- scheduler */

/** The four modes a scheduled run can start in — the same set the composer offers. */
const SCHEDULE_MODES: AgentMode[] = ['ask', 'plan', 'act', 'autonomous'];

/** Weekday tokens the compact weekly rule uses, indexed like `Schedule.days`. */
const SCHEDULE_DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** What the form starts with — a rule anyone can read at a glance. */
const DEFAULT_WHEN = 'daily:09:00';

/** Render a schedule back into the compact rule the form and the chat tool accept. */
function whenRule(schedule: Schedule): string {
  switch (schedule.kind) {
    case 'once':
      return `once:${schedule.at ?? ""}`;
    case 'interval':
      return `every:${schedule.everyMinutes ?? 60}m`;
    case 'weekly':
      return `weekly:${(schedule.days ?? []).map((day) => SCHEDULE_DAYS[day] ?? String(day)).join(",")}@${schedule.time ?? "09:00"}`;
    case 'daily':
    default:
      return `daily:${schedule.time ?? "09:00"}`;
  }
}

function scheduleError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The Scheduler panel: the same list the `schedule` tool edits, so a schedule created
 * in chat shows up here and one created here is visible to the model.
 *
 * One form above the list instead of a modal: a schedule is a prompt plus a rule, so
 * editing in place keeps the whole set readable while one of them is open.
 */
export function renderScheduler(host: HTMLElement, schedules: Schedule[], cb: PanelCallbacks): void {
  clear(host);

  let editing: string | undefined;

  const title = h('h4', { text: 'New schedule' });
  const nameInput = h('input', {
    class: 'settings-input',
    type: 'text',
    placeholder: 'Morning triage',
  }) as HTMLInputElement;
  const whenInput = h('input', {
    class: 'settings-input',
    type: 'text',
    placeholder: 'daily:09:00',
  }) as HTMLInputElement;
  whenInput.value = DEFAULT_WHEN;
  const promptInput = h('textarea', {
    class: 'settings-input',
    placeholder: 'Summarise my inbox and list what needs a reply',
  }) as HTMLTextAreaElement;
  promptInput.rows = 3;
  const modeInput = h(
    'select',
    { class: 'settings-input' },
    ...SCHEDULE_MODES.map((mode) => h('option', { value: mode, text: MODE_LABELS[mode].label })),
  ) as HTMLSelectElement;
  modeInput.value = 'act';
  const cwdInput = h('input', {
    class: 'settings-input',
    type: 'text',
    placeholder: 'working folder (optional)',
  }) as HTMLInputElement;
  const feedback = h('div', { class: 'hint', text: '' });

  const submit = h('button', { class: 'btn primary small', text: 'Add schedule' });
  const cancel = h('button', { class: 'btn ghost small', text: 'Cancel edit' });
  cancel.hidden = true;

  function reset(): void {
    editing = undefined;
    title.textContent = 'New schedule';
    submit.textContent = 'Add schedule';
    cancel.hidden = true;
    nameInput.value = '';
    promptInput.value = '';
    whenInput.value = DEFAULT_WHEN;
    cwdInput.value = '';
    modeInput.value = 'act';
    feedback.textContent = '';
  }

  function beginEdit(schedule: Schedule): void {
    editing = schedule.id;
    title.textContent = `Edit “${schedule.name}”`;
    submit.textContent = 'Save changes';
    cancel.hidden = false;
    nameInput.value = schedule.name;
    promptInput.value = schedule.prompt;
    whenInput.value = whenRule(schedule);
    cwdInput.value = schedule.cwd ?? '';
    modeInput.value = schedule.mode;
    feedback.textContent = '';
    nameInput.focus();
  }

  async function save(): Promise<void> {
    const cwd = cwdInput.value.trim();
    const input: ScheduleInput = {
      ...(editing ? { id: editing } : {}),
      name: nameInput.value.trim(),
      prompt: promptInput.value.trim(),
      when: whenInput.value.trim(),
      mode: modeInput.value as AgentMode,
      ...(cwd ? { cwd } : {}),
    };
    try {
      await cb.saveSchedule?.(input);
      reset();
    } catch (error) {
      feedback.textContent = scheduleError(error);
    }
  }

  submit.addEventListener('click', () => void save());
  cancel.addEventListener('click', () => reset());

  const actionButton = (
    label: string,
    cls: string,
    onClick: () => void | Promise<void>,
  ): HTMLButtonElement => {
    const button = h('button', { class: cls, text: label });
    button.addEventListener('click', () => void onClick());
    return button;
  };

  const row = (schedule: Schedule): HTMLElement => {
    const actions = h(
      'div',
      { class: 'actions' },
      actionButton('Run now', 'btn small', async () => {
        try {
          const sessionId = await cb.runSchedule?.(schedule.id);
          feedback.textContent = sessionId ? `Started session ${sessionId}` : 'Started';
        } catch (error) {
          feedback.textContent = scheduleError(error);
        }
      }),
      actionButton(schedule.enabled ? 'Pause' : 'Resume', 'btn ghost small', async () => {
        try {
          await cb.saveSchedule?.({ id: schedule.id, enabled: !schedule.enabled });
        } catch (error) {
          feedback.textContent = scheduleError(error);
        }
      }),
      actionButton('Edit', 'btn ghost small', () => beginEdit(schedule)),
      actionButton('Delete', 'btn danger small', async () => {
        try {
          await cb.removeSchedule?.(schedule.id);
        } catch (error) {
          feedback.textContent = scheduleError(error);
        }
      }),
    );

    const status = schedule.enabled
      ? `next ${formatMoment(schedule.nextRunAt)}`
      : 'paused';
    const last = schedule.lastResult
      ? `${schedule.runCount} run${schedule.runCount === 1 ? '' : 's'} · last ${schedule.lastResult}`
      : 'never run';

    return h(
      'div',
      { class: 'app-rule' },
      h('div', { class: 'row' }, h('strong', { class: 'name', text: schedule.name }), h('span', { class: 'badge', text: schedule.kind })),
      h('div', { class: 'sub', text: describeSchedule(schedule) }),
      h('div', { class: 'sub', text: `${status} · ${last}` }),
      schedule.prompt ? h('div', { class: 'sub mono', text: schedule.prompt }) : null,
      actions,
    );
  };

  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Scheduled runs' }),
      h('p', {
        class: 'hint',
        text: 'Timed agent runs. Each fire opens its own session, so a background run never interrupts your chat.',
      }),
      schedules.length === 0
        ? h('p', { class: 'hint', text: 'No schedules yet — add one below, or just ask in chat: “every weekday at 8, summarise my inbox”.' })
        : h('div', { class: 'settings-row' }, ...schedules.map(row)),
    ),
    h(
      'div',
      { class: 'card' },
      title,
      h(
        'div',
        { class: 'settings-field' },
        h('label', { text: 'Name' }),
        nameInput,
      ),
      h(
        'div',
        { class: 'settings-field' },
        h('label', { text: 'Prompt' }),
        promptInput,
      ),
      h(
        'div',
        { class: 'settings-field' },
        h('label', { text: 'When' }),
        whenInput,
        h('p', {
          class: 'hint',
          text: 'once:2025-04-01 09:00 · every:30m · daily:09:00 · weekly:mon,thu@17:30',
        }),
      ),
      h(
        'div',
        { class: 'settings-field' },
        h('label', { text: 'Mode' }),
        modeInput,
      ),
      h(
        'div',
        { class: 'settings-field' },
        h('label', { text: 'Working folder' }),
        cwdInput,
      ),
      h('div', { class: 'actions' }, submit, cancel),
      feedback,
    ),
  );
}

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

