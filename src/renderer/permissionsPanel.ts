// The Permissions view: the policy editor — the shell tiers (run without asking vs.
// always ask), the blocked commands and words, the app rules and the window-title
// patterns — plus the rule rows it renders.
//
// Lifted whole out of panels.ts along the banner that already separated it. It needs
// the callback contract and the three form widgets; the widgets moved to
// formControls.ts in the same change, so this file imports nothing from panels.ts.
import type {
  AppRule,
  BeeCodeConfig,
  DesktopAction,
  MediaCapability,
  PolicyDocument,
} from '../shared/protocol';
import { DESKTOP_ACTIONS } from '../shared/protocol';
import { DEFAULT_FILESYSTEM_AUTORUN, DEFAULT_SHELL_AUTORUN } from '../shared/defaults';
import { autoRunRefusal } from '../shared/fileAutoRun';
import { INTERPRETER_GRANT_LABEL, WORKSPACE_WRITE_GRANT_LABEL } from '../shared/permissionGrants';
import {
  CHAIN_CHARACTERS,
  EXPANSION_CHARACTERS,
  isChainedCommand,
  tierForPrefix,
  withDefaultAutoRun,
} from '../shared/shellPolicy';
import type { InstalledApp } from '../shared/bridge';
import { clear, h } from './dom';
import { searchSelect } from './searchSelect';
import { inputStyle, textArea, toggle } from './formControls';
import type { PanelCallbacks } from './panels';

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
  drag: 'Drag (draw or select)',
  type: 'Type text',
  key: 'Press keys',
  screenshot: 'Take a screenshot',
  resize: 'Resize the window',
};

/**
 * The reason a policy draft cannot be saved, or `''` when it can.
 *
 * `windowTitlePattern` is the one policy field that is a regular expression, and a pattern
 * that does not compile is a rule that can never match anything — so the save is refused
 * here, with the rule and the pattern named, instead of being stored and failing later
 * inside the permission gate. The field itself is edited in `policy.json`; what reaches this
 * panel is the document that was loaded.
 */
export function policyTitlePatternRefusal(draft: PolicyDocument): string {
  for (const rule of draft.allowedApps ?? []) {
    if (!rule.windowTitlePattern) continue;
    try {
      new RegExp(rule.windowTitlePattern, 'i');
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      return `${rule.id} cannot be saved: its window title pattern ${JSON.stringify(
        rule.windowTitlePattern,
      )} is not a valid regular expression (${why}). Fix it in policy.json.`;
    }
  }
  return '';
}

/**
 * The capabilities that have a local, unbilled preset — the only ones `media.autoRunLocal`
 * can approve. Image and video are hosted only, so they are not offered here.
 */
const LOCAL_MEDIA_LABELS: [MediaCapability, string][] = [
  ['asr', 'Transcription (whisper.cpp)'],
  ['tts', 'Speech (Piper / Kokoro)'],
];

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

  // The draft the next edit starts from is the last one *this panel wrote*, not the policy it
  // was drawn with: the save round-trip re-renders the panel, and two ticks inside that window
  // used to race, the second overwriting the first and the box the user just ticked flipping
  // back on its own.
  let pendingPolicy = policy;

  // A `windowTitlePattern` that does not compile is a rule that can never match, so a save
  // carrying one is refused — with the reason on screen — instead of being stored and failing
  // later inside the permission gate.
  const patternRefusal = h('p', { class: 'sub warn' });
  // A refused `filesystem.autoRun` glob belongs next to the globs, not up in the app rules
  // card where a window-title pattern is refused, so it gets its own line.
  const globRefusal = h('p', { class: 'sub warn' });

  const update = (mutate: (draft: PolicyDocument) => void) => {
    const draft: PolicyDocument = JSON.parse(JSON.stringify(pendingPolicy)) as PolicyDocument;
    mutate(draft);
    const refused = policyTitlePatternRefusal(draft);
    if (refused) {
      patternRefusal.textContent = refused;
      return;
    }
    patternRefusal.textContent = '';
    // A glob that is absolute, climbs out with `..` or matches everything is refused here in
    // the same words the service refuses it in, before it can be stored.
    const globRuled = autoRunRefusal(draft.filesystem.autoRun ?? []);
    if (globRuled) {
      globRefusal.textContent = globRuled;
      return;
    }
    globRefusal.textContent = '';
    pendingPolicy = draft;
    void cb.savePolicy(draft);
  };

  // A prefix the gate will not auto-run is never saved into `autoRun`: it would be refused there
  // anyway, so accepting the line would only hide that it does not work. An interpreter prefix
  // that names a script passes — see `interpreterInvocation` for what that means.
  const tierRefusal = h('p', { class: 'sub warn' });
  const setTier = (tier: 'autoRun' | 'needsApproval', value: string) => {
    const lines = value
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    // The trusted list is the user's deliberate exception, so the check has to see it: a prefix
    // they have already opted in is accepted here exactly as the gate would accept it.
    const trusted = pendingPolicy.shell.trustedAutoRun ?? [];
    const trustedInline = pendingPolicy.shell.trustedInline ?? [];
    // The blanket opt-in is the last input of the tier question: with it on, a prefix typed into
    // the run-without-asking list is no longer refused for being an interpreter.
    const interpreterAutoRun = pendingPolicy.shell.autoRunInterpreter === true;
    const refused =
      tier === 'autoRun'
        ? lines.filter(
            (line) => tierForPrefix(line, trusted, trustedInline, interpreterAutoRun) !== 'autoRun',
          )
        : [];
    if (refused.length) {
      tierRefusal.textContent =
        `${refused.join(', ')} either carries the code it would run or reaches the network, so ` +
        'it is never started without asking — keep it in the asking list, list it under the ' +
        'trusted programs below and then add it here, or name that exact form under the inline ' +
        'opt-in below.';
      return;
    }
    tierRefusal.textContent = '';
    update((draft) => {
      draft.shell[tier] = lines;
    });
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
    // Drawn in a stable, alphabetical order instead of storage order: the policy array may
    // come back in any order, and a list that reshuffles while the user is ticking
    // permissions makes the row they just touched impossible to find again.
    ...[...policy.allowedApps]
      .sort(
        (a, b) =>
          a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id),
      )
      .map((rule) => renderAppRule(rule, update)),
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
      h('p', {
        class: 'sub',
        text: 'Commands beeCode may run without asking, one per line — for example git status or dir. A line that chains a second command (a && b, a | b) or redirects output (> file) never matches one of these: it always asks first.',
      }),
      textArea(policy.shell.autoRun.join('\n'), (value) => setTier('autoRun', value)),
      // One explicit click, never automatic: a user whose autoRun was emptied — by an older
      // build's migration or by hand — gets the default set back without typing it out.
      // It unions, so entries already in the list stay, and needsApproval is not touched.
      h('button', {
        class: 'btn small ghost',
        type: 'button',
        text: 'Restore the default commands',
        title: DEFAULT_SHELL_AUTORUN.join(', '),
        on: {
          click: () =>
            update((draft) => {
              draft.shell.autoRun = withDefaultAutoRun(draft.shell.autoRun, DEFAULT_SHELL_AUTORUN);
            }),
        },
      }),
      h('p', {
        class: 'sub',
        text:
          `A line containing any of ${CHAIN_CHARACTERS.join(' ')} or a line break always needs ` +
          'your approval, whichever command it starts with: those characters can start a second ' +
          'command or redirect output. The rest — ' +
          `${EXPANSION_CHARACTERS.join(' ')} — only expand, escape or group, so a line that ` +
          'mentions one is still one command: a path such as "C:\\Program Files (x86)", or ' +
          'git log --format=%H.',
      }),
      h('p', {
        class: 'sub',
        text: 'Commands that always ask you first, one per line — for example node or npm run. A program that can run other code (node, python, powershell, cmd, …) is never allowed to start on its own unless it is listed as trusted below.',
      }),
      textArea(policy.shell.needsApproval.join('\n'), (value) => setTier('needsApproval', value)),
      tierRefusal,
      patternRefusal,
      // The opt-in has to exist for the refusal above not to be a wall: someone whose whole
      // workflow is `npm run test` can decide that this one program starts on its own. The note
      // says plainly what it means, because the tier guarantee is exactly what it overrides.
      h('p', {
        class: 'sub',
        text: 'Programs you trust to run on their own, one prefix per line — the deliberate exception to the rule above, for example npm run test or node --version. An entry here really does start with nobody watching, so leave it empty unless you mean it.',
      }),
      textArea((policy.shell.trustedAutoRun ?? []).join('\n'), (value) => {
        const entries = value
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        // A prefix that chains is refused here in the same words the service refuses it in: it
        // could never match a single command line, so it would promise nothing.
        const chained = entries.filter((entry) => isChainedCommand(entry));
        if (chained.length) {
          tierRefusal.textContent = `${chained.join(', ')} chains commands, so it cannot be a trusted prefix.`;
          return;
        }
        update((draft) => {
          draft.shell.trustedAutoRun = entries;
        });
      }),
      h('p', {
        class: 'sub',
        text: 'Inline code you trust, one prefix per line — for example python -c or node -e. The narrower opt-in: it lets that one form of that one program start with nobody watching, so python -c covers "python -c print(1)" and not python -m venv or an install. A line that still chains a second command, or that a word below refuses, is unaffected.',
      }),
      textArea((policy.shell.trustedInline ?? []).join('\n'), (value) => {
        const entries = value
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        const chained = entries.filter((entry) => isChainedCommand(entry));
        if (chained.length) {
          tierRefusal.textContent = `${chained.join(', ')} chains commands, so it cannot be a trusted prefix.`;
          return;
        }
        update((draft) => {
          draft.shell.trustedInline = entries;
        });
      }),
      // The blanket switch, and the reason it is a switch with a warning instead of a list: it
      // removes the interpreter rule for every form at once, so the panel says so while it is on.
      toggle(
        INTERPRETER_GRANT_LABEL,
        policy.shell.autoRunInterpreter === true,
        (checked) =>
          update((draft) => {
            draft.shell.autoRunInterpreter = checked;
          }),
      ),
      h('p', {
        class: 'sub',
        text: 'Instead of naming the forms you trust: every form of every interpreter runs without a card — code on the command line (-c, -e, -m), a bare interpreter, npm install and npx or dlx across the network. The two trusted lists above become redundant while this is on.',
      }),
      ...(policy.shell.autoRunInterpreter === true
        ? [
            h('p', {
              class: 'sub warn',
              text: 'Warning: the interpreter restrictions are off. Inline code, a package install from the network and a bare interpreter all run on this computer with nobody watching, including in an unattended session — a command line that arrives from a model, a skill or a document is executed without a card. Only a blocked word below and a line that chains or redirects still stop it.',
            }),
          ]
        : []),
      h('p', { class: 'sub', text: 'Words that must never appear in a command, one per line. This is a safety net on top of the two lists above, not the rule itself: a command containing one of these is refused even when a list would allow it.' }),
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
      h('h4', { text: 'Media' }),
      h('p', {
        class: 'sub',
        text: 'Transcribing with whisper.cpp and speaking with a local engine run on this computer and bill nothing. Approved here, they run without a card — in an unattended session too. A capability pointed at a hosted provider always asks, whatever is set here.',
      }),
      ...LOCAL_MEDIA_LABELS.map(([capability, label]) =>
        toggle(`Run local ${label} without asking`, policy.media.autoRunLocal.includes(capability), (checked) =>
          update((draft) => {
            const rest = draft.media.autoRunLocal.filter((entry) => entry !== capability);
            draft.media.autoRunLocal = checked ? [...rest, capability] : rest;
          }),
        ),
      ),
    ),
  );

  // The one-click way into the write tier: a user whose unattended run has to save a document or
  // a source file should not have to know the glob syntax to say so. It unions, so patterns
  // already there stay, and `autoRunRefusal` above still sees the result before it is stored.
  const grantGlob = (glob: string) =>
    update((draft) => {
      const list = draft.filesystem.autoRun ?? [];
      if (list.some((entry) => entry.trim().toLowerCase() === glob)) return;
      draft.filesystem.autoRun = [...list, glob];
    });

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
      h('p', {
        class: 'sub',
        text: 'Folders beeCode may write without asking first, one pattern per line, relative to the project folder: a write that matches one of these skips the approval card and is still recorded in the audit trail. ** is everything below that folder. Without them an unattended run can keep no scratch file and write no slate.',
      }),
      textArea((policy.filesystem.autoRun ?? []).join('\n'), (value) =>
        update((draft) => {
          draft.filesystem.autoRun = value
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);
        }),
      ),
      globRefusal,
      h(
        'div',
        { class: 'actions-grid', style: 'margin-top:8px' },
        ...['docs/**', 'src/**', 'tests/**', '.local/**'].map((glob) =>
          h('button', {
            class: 'btn small ghost',
            type: 'button',
            text: `Add ${glob}`,
            title: `Let an unattended run write below ${glob.replace('/**', '')} — still recorded in the audit trail`,
            on: { click: () => grantGlob(glob) },
          }),
        ),
      ),
      h('p', {
        class: 'sub',
        text: `Default: ${DEFAULT_FILESYSTEM_AUTORUN.join(', ')}`,
      }),
      // The blanket switch, and the reason it is a switch with a warning instead of a glob: it
      // drops the card for every write the policy already allows, so the panel says so while it
      // is on. The boundary is untouched — confinement, `writable` and the knowledge folders
      // still refuse, and every write still lands in the audit trail.
      toggle(
        WORKSPACE_WRITE_GRANT_LABEL,
        policy.filesystem.autoRunWorkspace === true,
        (checked) =>
          update((draft) => {
            draft.filesystem.autoRunWorkspace = checked;
          }),
      ),
      h('p', {
        class: 'sub',
        text: 'Instead of naming patterns: every write the file policy allows runs without an approval card — anywhere in the project folder and in the other folders beeCode is allowed to use. The pattern list above becomes redundant while this is on. A read-only knowledge folder, a write outside the workspace and "Allow beeCode to change files" switched off are refused exactly as before.',
      }),
      ...(policy.filesystem.autoRunWorkspace === true
        ? [
            h('p', {
              class: 'sub warn',
              text: 'Warning: an unattended run can now create, change or delete any file it can reach without you seeing a card first — source files, tests, configuration, everything under the workspace. Every write is still recorded in the audit trail. Leave this off and use the pattern list when you only want the narrower grant.',
            }),
          ]
        : []),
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
        toggle('Glide the pointer to what it clicks', config.desktop.pointerGlide, (checked) => {
          if (!cb.saveConfig) return;
          void cb.saveConfig({ ...config, desktop: { ...config.desktop, pointerGlide: checked } });
        }),
        toggle('Mark where a click is about to land', config.desktop.pointerMarker, (checked) => {
          if (!cb.saveConfig) return;
          void cb.saveConfig({ ...config, desktop: { ...config.desktop, pointerMarker: checked } });
        }),
        h('p', {
          class: 'sub',
          text: 'On means the mouse pointer travels to its target and settles before the click lands, so you can see where beeCode is about to act. Off means it appears there and clicks at once.',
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

  /** The apps the Start Menu scan found — the picker reads it on every open. */
  let apps: InstalledApp[] = [];
  /** True once the scan answered, so the trigger can say it is still reading. */
  let scanned = false;
  /** The program file of the app picked from the list; '' until one is chosen. */
  let chosenPath = '';

  const chosen = h('p', { class: 'sub', text: 'Nothing chosen yet.' });
  const note = h('p', { class: 'sub', text: '' });

  /** Directory part of an absolute path the picker handed over, '' for a bare name. */
  const folderOf = (filePath: string): string => {
    const cut = Math.max(filePath.lastIndexOf('\\'), filePath.lastIndexOf('/'));
    if (cut <= 0) return '';
    const dir = filePath.slice(0, cut);
    return /^[a-zA-Z]:$/.test(dir) ? `${dir}\\` : dir;
  };
  /** Where the picker found the chosen program, so the rule can carry that folder. */
  let pickedPath = '';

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
    pickedPath = /[\\/]/.test(filePath) ? filePath : '';
    if (!name.value.trim() && displayName.trim()) name.value = displayName.trim();
    if (!id.value.trim()) id.value = exeName.replace(/\.exe$/, '').replace(/[^a-z0-9]+/g, '-');
    chosen.textContent = `${displayName.trim() || exeName} — ${exeName}`;
    chosen.title = filePath;
    note.textContent = '';
  };

  // A Start Menu scan lists well over a hundred programs, which is as unscannable in a
  // native popup as a provider's model list — so the picker filters as you type.
  const picker = h('span', { style: 'display:flex;width:100%;margin-top:6px' });
  const pickerHandle = searchSelect({
    mount: picker,
    // The scan lands after this is built, so the options are read fresh on every open.
    list: () => [
      {
        label: '',
        options: apps.map((app) => ({
          value: app.path ?? app.exe,
          label: app.name,
          hint: app.path ?? app.exe,
        })),
      },
    ],
    value: () => chosenPath,
    triggerClass: 'settings-input',
    title: 'Apps with a Start Menu entry on this computer',
    placeholder: () => {
      if (!scanned) return 'Reading the apps on this computer…';
      return apps.length ? 'Choose an app…' : 'No app list here — use Browse below';
    },
    disabled: () => apps.length === 0,
    searchLabel: 'Filter apps',
    searchPlaceholder: 'Filter apps…',
    emptyText: 'No app matches',
    onPick: (value) => {
      const app = apps.find((entry) => (entry.path ?? entry.exe) === value);
      chosenPath = value;
      pickerHandle.refresh();
      remember(app?.name ?? value, value);
    },
  });

  void (async () => {
    try {
      apps = (await cb.listInstalledApps?.()) ?? [];
    } catch (error) {
      // A failed scan must not look like "this computer has no apps" — say so, and leave
      // Browse as the way out.
      apps = [];
      note.textContent = `Could not read the list of apps (${(error as Error).message}) — use Browse below.`;
    }
    scanned = true;
    pickerHandle.refresh();
  })();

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
        // The program came from Browse, so the picker must not still name a list entry.
        chosenPath = '';
        pickerHandle.refresh();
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
        // The picker knew where the program lives and nothing else will: a deep install
        // (Office under `Microsoft Office\root\Office16`) is on no PATH. Only a rule with
        // one executable carries the folder — a second name typed by hand may live elsewhere.
        const exeFolder =
          exes.length === 1 && pickedPath.replace(/^.*[\\/]/, '').toLowerCase() === exes[0]
            ? folderOf(pickedPath)
            : '';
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
            ...(exeFolder ? { allowedPaths: [exeFolder] } : {}),
            // A new app starts read-only: it can be opened, looked at and screenshotted.
            actions: ['launch', 'focus', 'read', 'screenshot'],
          });
          added = true;
        });
        if (!added) return;
        id.value = '';
        name.value = '';
        exe.value = '';
        chosenPath = '';
        pickerHandle.refresh();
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
    picker,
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
