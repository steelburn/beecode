/**
 * First-run setup, as the user meets it: six pages, one decision each.
 *
 * Every page reads live app state instead of a snapshot taken when the dialog opened, so a
 * folder picked here, a key saved in Settings and a mode changed inside a session are the same
 * thing the next page shows. The dialog decides nothing itself — each choice goes through the
 * same call Settings and the composer use, which is also why nothing here needs its own
 * persistence: the main process only remembers that setup happened.
 *
 * The workspace page is the one page that also teaches: managing workspaces is not a setting
 * you find once and remember, so it carries the guide the app shows in Settings → Workspace.
 */
import { AGENT_MODES, MODE_LABELS } from '../shared/modes';
import {
  ONBOARDING_STEPS,
  PROVIDER_KINDS,
  blockingReason,
  isLastStep,
  manualModelProblem,
  nextStep,
  previousStep,
  providerKind,
  startStep,
  type OnboardingFacts,
  type OnboardingStepId,
} from '../shared/onboarding';
import { INTERPRETER_GRANT_LABEL, WORKSPACE_WRITE_GRANT_LABEL } from '../shared/permissionGrants';
import type { AgentMode, LoginProviderId, ProviderId } from '../shared/protocol';
import { clampVerbosity, verbosityLabel } from '../shared/verbosity';
import { clear, h } from './dom';
import { modelPicker } from './modelField';
import type { ModelProbe } from './modelField';
import { themeChoiceGrid, themeChoiceLabel, type ThemeControl } from './themeChoice';
import { fontScaleSlider, type FontScaleControl } from './fontScale';
import { workspaceGuideList } from './workspaceGuide';
import { providerSignInRow, type SignInCallbacks } from './providerSignIn';
import {
  type ChatVerbosityControl,
  chatVerbosityLabel,
  verbositySlider,
} from './chatVerbosity';
import { toggle } from './formControls';

/**
 * What the model page hands the app once the user is done deciding: either the sign-in that
 * makes the portal mint a key, or the provider and key typed under it. There is no third way
 * and no sample to pick, because a model nobody configured cannot answer.
 */
export type OnboardingModelChoice =
  | { kind: 'signin'; origin: string; email: string; password: string }
  | {
      kind: 'key';
      provider: ProviderId;
      baseUrl: string;
      model: string;
      apiKey: string;
      /** Signed in instead of keyed: the token never enters the config, only the name does. */
      login?: LoginProviderId;
    };

/** The form itself, kept across re-renders so switching tabs does not lose what was typed. */
export interface ModelDraft {
  /** Which of the two ways the page is showing. */
  path: 'signin' | 'key';
  origin: string;
  email: string;
  password: string;
  provider: ProviderId;
  baseUrl: string;
  model: string;
  apiKey: string;
  /** The provider sign-in chosen on the "provider and key" tab, if any. */
  login?: LoginProviderId;
}

/** An empty model page: the portal, at the host this app already knows. */
export function initialModelDraft(origin: string): ModelDraft {
  return {
    path: 'signin',
    origin,
    email: '',
    password: '',
    provider: 'anthropic',
    baseUrl: '',
    model: '',
    apiKey: '',
  };
}

export interface OnboardingDeps extends SignInCallbacks {
  /** Probe the endpoint for the models it reports, so the model field can list them. */
  listModels?: ModelProbe;
  /** Workspace root and whether the selected model can answer — the two gates. */
  facts(): OnboardingFacts;
  mode(): AgentMode;
  /** Reply detail the permissions page shows (1 terse ... 5 verbose). */
  verbosity(): number;
  /**
   * The two blanket permission switches as the policy has them now. Read live so the page shows
   * the same state Settings → Permissions would.
   */
  autoRun(): AutoRunDraft;
  /**
   * Persist both switches. Resolves to an error message, or undefined on success — the wizard
   * stays on the page rather than closing over a save that did not land.
   */
  saveAutoRun(next: AutoRunDraft): Promise<string | undefined>;
  /** Persist the verbosity choice. Resolves to an error message, or undefined on success. */
  saveVerbosity(level: number): Promise<string | undefined>;
  /**
   * Chat verbosity — the control Settings → Appearance paints. The reply-verbosity slider also
   * drives it, so one answer in setup moves both knobs: the number instructs the model, the
   * level decides how much of a turn the Chat tab paints.
   */
  chat: ChatVerbosityControl;
  /** Origin to prefill on the sign-in page: the portal host this app would talk to. */
  portalOrigin(): string;
  /**
   * The colour schemes the app can show and the one in force now — the same control Settings →
   * Appearance paints and the ◐ panel lists, so the wizard cannot offer a scheme of its own.
   */
  theme: ThemeControl;
  /** Text size, offered beside the scheme: the other half of a comfortable window. */
  fontScale: FontScaleControl;
  /** One line naming the model in use now, for the last page. */
  modelSummary(): string;
  /** Folders the user worked in before, newest first. */
  recents(): string[];
  /** The native picker, followed by the app's own workspace switch. */
  pickWorkspace(): Promise<void>;
  useWorkspace(path: string): Promise<void>;
  /** Persist the key/model decision. Resolves to an error message, or undefined on success. */
  saveModel(choice: OnboardingModelChoice): Promise<string | undefined>;
  /** Persist the mode the next session starts in. */
  saveMode(mode: AgentMode): Promise<string | undefined>;
  /** The wizard left the screen: `finished` is false when it was skipped or escaped. */
  closed(finished: boolean): void;
}

/** The two switches the permissions page offers next to the mode: file writes and interpreters. */
interface AutoRunDraft {
  /** `filesystem.autoRunWorkspace` — every allowed write runs without an approval card. */
  workspace: boolean;
  /** `shell.autoRunInterpreter` — the interpreter rule is dropped for every form at once. */
  interpreter: boolean;
}

interface Draft {
  step: OnboardingStepId;
  model: ModelDraft;
  mode: AgentMode;
  verbosity: number;
  /** The two blanket grants on the permissions page, written into the policy on Continue. */
  autoRun: AutoRunDraft;
  /** A save that failed — shown instead of the blocking reason. */
  error?: string;
  /** True while a pick or a save is in flight: the footer stops taking clicks. */
  busy: boolean;
}

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/**
 * Open the wizard over the app. Returns a handle so the caller can close it from elsewhere
 * (Settings → "Run setup again" opens a fresh one, but a workspace switch can also finish it).
 */
export function openOnboardingWizard(deps: OnboardingDeps): { close(): void } {
  const draft: Draft = {
    step: startStep(deps.facts(), deps.mode()),
    model: initialModelDraft(deps.portalOrigin()),
    mode: deps.mode(),
    verbosity: clampVerbosity(deps.verbosity()),
    autoRun: { ...deps.autoRun() },
    busy: false,
  };

  const steps = h('div', { class: 'wizard-steps onboarding-steps' });
  const body = h('div', { class: 'wizard-body' });
  const hint = h('div', { class: 'wizard-hint' });
  const back = h('button', { class: 'btn small', type: 'button' }, 'Back');
  const next = h('button', { class: 'btn primary small', type: 'button' }, 'Continue');
  const skip = h('button', { class: 'btn ghost small', type: 'button' }, 'Do this later');

  const finish = (finished: boolean): void => {
    document.removeEventListener('keydown', onKey);
    backdrop.remove();
    deps.closed(finished);
  };

  // Escape is the same as "later": a half-finished wizard must never be a trap.
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && !draft.busy) finish(false);
  };

  const backdrop = h(
    'div',
    { class: 'modal-backdrop' },
    h(
      'div',
      { class: 'modal wizard onboarding-wizard', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Set up beeCode' },
      h(
        'div',
        { class: 'modal-head' },
        h('h2', { text: 'Set up beeCode' }),
        // A close affordance, not a decision: the workspace gate still blocks work until a
        // folder exists, so "later" cannot leave the app in a broken state.
        skip,
      ),
      steps,
      body,
      h('div', { class: 'modal-foot' }, hint, h('span', { class: 'onboarding-foot-gap' }), back, next),
    ),
  );

  /**
   * The facts as the current page sees them, read live. Both gates — the folder and the model —
   * are decided by state the app has already saved: the model page finishes its own sign-in or
   * key before the footer can advance, so nothing is ever held only in the form.
   */
  const facts = (): OnboardingFacts => deps.facts();

  const field = (label: string, control: HTMLElement, note?: string): HTMLElement =>
    h(
      'div',
      { class: 'onboarding-field' },
      h('span', { class: 'onboarding-field-label', text: label }),
      control,
      note ? h('span', { class: 'onboarding-note', text: note }) : null,
    );

  /* ------------------------------------------------------------------ pages */

  const welcomePage = (): HTMLElement => {
    const list = h('ul', { class: 'onboarding-list' });
    for (const [title, text] of [
      ['It asks before it acts', 'Every write, command and app it drives is a tool call, and each one is shown to you before it runs.'],
      ['One folder, nothing else', 'The workspace you pick next is the only place it reads and writes. The rest of the disk is out of reach.'],
      ['Nothing is decided for good', 'The mode, the model and the folder are all in Settings, and each session can be started in a different mode.'],
    ] as const) {
      list.append(h('li', { class: 'onboarding-list-item' }, h('strong', { text: title }), h('span', { text })));
    }
    return h('div', { class: 'onboarding-stack' }, list);
  };

  const pickWorkspace = async (): Promise<void> => {
    draft.busy = true;
    draft.error = undefined;
    render();
    try {
      await deps.pickWorkspace();
    } catch (err) {
      draft.error = `Could not open that folder: ${(err as Error).message}`;
    } finally {
      draft.busy = false;
      render();
    }
  };

  const useWorkspace = async (path: string): Promise<void> => {
    draft.busy = true;
    draft.error = undefined;
    render();
    try {
      await deps.useWorkspace(path);
    } catch (err) {
      draft.error = `Could not open that folder: ${(err as Error).message}`;
    } finally {
      draft.busy = false;
      render();
    }
  };

  const workspacePage = (): HTMLElement => {
    const root = deps.facts().workspaceRoot;
    const wrap = h('div', { class: 'onboarding-stack' });
    wrap.append(
      h(
        'div',
        { class: 'onboarding-fact' },
        h('span', { class: 'onboarding-field-label', text: 'Workspace' }),
        h('span', { class: 'onboarding-fact-value', text: root || 'not chosen yet', title: root }),
      ),
    );
    const choose = h('button', { class: 'btn small primary', type: 'button' }, root ? 'Choose another folder…' : 'Choose a folder…');
    choose.addEventListener('click', () => void pickWorkspace());
    wrap.append(choose);

    const recents = deps.recents().filter((path) => path !== root).slice(0, 4);
    if (recents.length) {
      wrap.append(h('span', { class: 'onboarding-field-label', text: 'Recent' }));
      const list = h('div', { class: 'onboarding-recents' });
      for (const path of recents) {
        const button = h('button', { class: 'onboarding-recent', type: 'button', title: path }, h('span', { text: baseName(path) }));
        button.addEventListener('click', () => void useWorkspace(path));
        list.append(button);
      }
      wrap.append(list);
    }
    // Managing workspaces is the question the picker raises and cannot answer: what happens to
    // the session in front of you when the folder moves. Same rows as Settings → Workspace.
    wrap.append(
      h('span', { class: 'onboarding-field-label', text: 'Managing workspaces' }),
      workspaceGuideList(),
    );

    return wrap;
  };

  /**
   * The model page: two ways in and nothing pre-decided. Either the portal signs in and hands
   * back a key, or the user names the endpoint and pastes the key themselves — there is no list
   * of samples, because a model nobody configured cannot answer and picking one only looks
   * finished.
   */
  const modelPage = (): HTMLElement => {
    const live = facts();
    const model = draft.model;
    const wrap = h('div', { class: 'onboarding-stack' });

    wrap.append(
      h('p', {
        class: `onboarding-status ${live.modelReady ? 'ok' : ''}`.trim(),
        text: live.modelReady
          ? `Configured: ${deps.modelSummary()}`
          : 'No model is configured yet. Sign in below, or name the provider and paste its key.',
      }),
    );

    const tabs = h('div', { class: 'onboarding-tabs', role: 'tablist' });
    const tabFor = (path: ModelDraft['path'], label: string): HTMLElement => {
      const active = model.path === path;
      const button = h('button', {
        class: `onboarding-tab ${active ? 'active' : ''}`.trim(),
        type: 'button',
        role: 'tab',
        'aria-selected': active ? 'true' : 'false',
        text: label,
      });
      button.addEventListener('click', () => {
        if (model.path === path) return;
        model.path = path;
        draft.error = undefined;
        render();
      });
      return button;
    };
    tabs.append(tabFor('signin', 'Sign in'), tabFor('key', 'Provider and key'));
    wrap.append(tabs);

    const submit = (choice: OnboardingModelChoice): void => {
      void (async () => {
        draft.busy = true;
        draft.error = undefined;
        render();
        try {
          const error = await deps.saveModel(choice);
          if (error) draft.error = error;
          else model.password = '';
        } finally {
          draft.busy = false;
          if (document.body.contains(backdrop)) render();
        }
      })();
    };

    const textField = (
      label: string,
      value: string,
      placeholder: string,
      type: 'text' | 'password' | 'email',
      onInput: (next: string) => void,
      note?: string,
    ): HTMLElement => {
      const input = h('input', { class: 'wizard-input', type, placeholder, autocomplete: 'off', 'aria-label': label }) as HTMLInputElement;
      input.value = value;
      input.addEventListener('input', () => onInput(input.value));
      if (type === 'password') input.value = value;
      return field(label, input, note);
    };

    if (model.path === 'signin') {
      // Read live, never captured when the page was drawn: an end point typed here is the
      // one the sign-in has to use, and the button has to notice the edit as well.
      const endPoint = (): string => model.origin.trim() || deps.portalOrigin();
      const ready = (): boolean => Boolean(endPoint() && model.email.trim() && model.password);
      let refreshGo: () => void = () => {};
      wrap.append(
        textField('End point', model.origin || deps.portalOrigin(), 'https://enter.ne1.dev', 'text', (next) => {
          model.origin = next;
          refreshGo();
        }),
        textField('Account e-mail', model.email, 'you@example.com', 'email', (next) => {
          model.email = next;
          refreshGo();
        }),
        textField(
          'Password',
          model.password,
          '',
          'password',
          (next) => {
            model.password = next;
            refreshGo();
          },
          'Write-only: the password goes to secrets.json and is never written to config.json.',
        ),
      );
      const go = h('button', {
        class: 'btn primary small onboarding-action',
        type: 'button',
        text: draft.busy ? 'Signing in…' : 'Sign in',
      }) as HTMLButtonElement;
      refreshGo = () => {
        go.disabled = draft.busy || !ready();
      };
      refreshGo();
      go.addEventListener('click', () => {
        submit({
          kind: 'signin',
          origin: endPoint(),
          email: model.email.trim(),
          password: model.password,
        });
      });
      wrap.append(
        go,
        h('p', {
          class: 'onboarding-note',
          text: 'Signing in reads the key, the endpoint and the model list from the portal. Nothing is typed here beyond the account.',
        }),
      );
      return wrap;
    }

    const kind = providerKind(model.provider) ?? PROVIDER_KINDS[0];
    const select = h('select', { class: 'wizard-input', 'aria-label': 'Provider' }) as HTMLSelectElement;
    for (const option of PROVIDER_KINDS) select.append(h('option', { value: option.provider, text: option.label }));
    select.value = kind.provider;
    select.addEventListener('change', () => {
      model.provider = select.value as ProviderId;
      draft.model.baseUrl = '';
      draft.error = undefined;
      render();
    });

    // The model list needs a credential to probe with, and the sign-in row is what reports one,
    // so the field is built first and re-probed when a sign-in completes. Nothing is stored
    // under this key: the wizard has no preset id yet.
    let signedIn = false;
    const picker = modelPicker({
      cacheKey: 'onboarding',
      preset: model,
      draftKey: () => model.apiKey,
      listModels: deps.listModels,
      canProbe: () => signedIn,
      inputClass: 'wizard-input',
      setNote: () => {},
      // The wizard gates "Use this model" on the draft, so the page is rebuilt around the pick.
      onPick: () => render(),
    });

    // Signing in replaces the key, so the control sits with the fields it takes over from and
    // the key box disappears while a sign-in is the chosen credential.
    const signInRow = providerSignInRow(draft.model, {
      field: (label, child) => field(label, child),
      callbacks: deps,
      onState: (value) => {
        if (value === signedIn) return;
        signedIn = value;
        if (value) picker.schedule();
      },
      // The wizard has no "unsaved changes" note: every keystroke is already in the draft and
      // nothing here is written until "Use this model".
      setNote: () => undefined,
      // A finished sign-in changes whether the page may be left, so the footer decides again.
      touched: () => render(),
    });
    wrap.append(field('Provider', select, 'The family of endpoint, not a model — pick what you are pointing at.'));

    if (kind.needsBaseUrl) {
      wrap.append(
        textField('End point', model.baseUrl, kind.baseUrlHint, 'text', (next) => {
          model.baseUrl = next;
        }),
      );
    }
    wrap.append(
      field(
        'Model',
        picker.el,
        'Type the id the provider expects, spelled the way it spells it — or pick one it reported.',
      ),
      ...(signInRow ? [signInRow] : []),
      ...(model.login
        ? []
        : [
            textField(
              'API key',
              model.apiKey,
              kind.needsBaseUrl ? 'Paste the key, if this endpoint needs one' : 'Paste your key',
              'password',
              (next) => {
                model.apiKey = next;
              },
              'Stored in secrets.json, never in config.json.',
            ),
          ]),
    );

    const problem = manualModelProblem({
      provider: kind.provider,
      baseUrl: model.baseUrl,
      model: model.model,
      apiKey: model.apiKey,
      login: model.login,
    });
    const go = h('button', {
      class: 'btn primary small onboarding-action',
      type: 'button',
      text: draft.busy ? 'Saving…' : 'Use this model',
    }) as HTMLButtonElement;
    go.disabled = draft.busy || problem !== undefined;
    go.addEventListener('click', () => {
      submit({
        kind: 'key',
        provider: kind.provider,
        baseUrl: model.baseUrl,
        model: model.model,
        apiKey: model.apiKey,
        login: model.login,
      });
    });
    wrap.append(
      go,
      h('p', {
        class: 'onboarding-note',
        text: problem ?? 'Saving this replaces the model list with the one you configured here.',
      }),
    );
    return wrap;
  };

  const permissionsPage = (): HTMLElement => {
    const wrap = h('div', { class: 'onboarding-choices' });
    for (const mode of AGENT_MODES) {
      const entry = MODE_LABELS[mode];
      const id = `onboarding-mode-${mode}`;
      const input = h('input', { type: 'radio', name: 'onboarding-mode', id, value: mode }) as HTMLInputElement;
      input.checked = draft.mode === mode;
      input.addEventListener('change', () => {
        if (!input.checked) return;
        draft.mode = mode;
        // Repaint for the selected row styling; the radio itself already holds the value.
        render();
      });
      wrap.append(
        h(
          'label',
          { class: `onboarding-choice ${draft.mode === mode ? 'selected' : ''}`.trim(), for: id },
          input,
          h(
            'span',
            { class: 'onboarding-choice-text' },
            h('span', { class: 'onboarding-choice-label', text: entry.label }),
            h('span', { class: 'onboarding-choice-hint', text: entry.hint }),
          ),
        ),
      );
    }
    // One slider, two knobs: the number is the reply style, the chat level is what the
    // transcript paints, and the widget applies both and names the level it landed on.
    wrap.append(
      verbositySlider({
        level: draft.verbosity,
        chat: deps.chat,
        onChange: (next) => {
          draft.verbosity = next;
        },
      }),
    );
    // The two blanket grants sit where the mode is chosen: this is the page the user is on when
    // they decide how much the app may do unattended, and they are the same switches Settings →
    // Permissions paints — same labels, and each note says what dropping the card costs.
    wrap.append(
      h(
        'div',
        { class: 'onboarding-stack' },
        h(
          'div',
          { class: 'onboarding-field' },
          toggle(
            WORKSPACE_WRITE_GRANT_LABEL,
            draft.autoRun.workspace,
            (checked) => {
              draft.autoRun.workspace = checked;
            },
          ),
          h('span', {
            class: 'onboarding-note',
            text: 'Instead of naming patterns: every write the file policy allows runs without an approval card — anywhere in the project folder and in the other folders beeCode may use. A write outside the workspace, a read-only knowledge folder, and the workspace rule switched off are refused exactly as before, and every write is still recorded in the audit trail.',
          }),
        ),
        h(
          'div',
          { class: 'onboarding-field' },
          toggle(
            INTERPRETER_GRANT_LABEL,
            draft.autoRun.interpreter,
            (checked) => {
              draft.autoRun.interpreter = checked;
            },
          ),
          h('span', {
            class: 'onboarding-note',
            text: 'Instead of naming the forms you trust: every form of every interpreter runs without a card — code on the command line (-c, -e, -m), a bare interpreter, npm install and npx or dlx across the network. A line that chains a second command, or that a blocked word covers, is unaffected.',
          }),
        ),
      ),
    );
    return wrap;
  };

  /** The scheme in force, named the way the topbar button names it. */
  const schemeLabel = (): string => themeChoiceLabel(deps.theme);

  const readyPage = (): HTMLElement => {
    const facts = deps.facts();
    const rows: Array<[string, string]> = [
      ['Workspace', facts.workspaceRoot || 'not chosen yet'],
      ['Model', deps.modelSummary()],
      ['Starts in', MODE_LABELS[draft.mode].label],
      ['Workspace writes', draft.autoRun.workspace ? 'no approval card' : 'asks first'],
      ['Interpreter commands', draft.autoRun.interpreter ? 'no approval card' : 'asks first'],
      ['Reply verbosity', verbosityLabel(draft.verbosity)],
      ['Chat shows', chatVerbosityLabel(deps.chat.current())],
      ['Colour scheme', schemeLabel()],
    ];
    const wrap = h('div', { class: 'onboarding-stack' });
    const summary = h('dl', { class: 'onboarding-summary' });
    for (const [label, value] of rows) {
      summary.append(h('dt', { text: label }), h('dd', { text: value, title: value }));
    }
    wrap.append(summary);
    wrap.append(
      h('p', {
        class: 'onboarding-note',
        text: 'That is everything setup needs. Settings can change all of it, and every session can start in another mode.',
      }),
    );
    return wrap;
  };

  /**
   * The last decision, and the only one that is not a gate: every scheme works, so the page can
   * be left with the arrow keys alone. Picking one paints the app behind the dialog at once —
   * the grid is repainted from the app's own state, not from a wizard-local copy.
   */
  const appearancePage = (): HTMLElement => {
    const wrap = h('div', { class: 'onboarding-stack' });
    wrap.append(
      h('span', { class: 'onboarding-field-label', text: 'Colour scheme' }),
      themeChoiceGrid(deps.theme),
      h('p', {
        class: 'onboarding-note',
        text: 'Applied as you pick it, so the window behind this dialog is the preview. System follows the operating system; the ◐ button in the top bar opens the same list as cards later.',
      }),
      // The slider brings its own "Text size" heading, so no field label above it.
      fontScaleSlider(deps.fontScale),
      h('p', {
        class: 'onboarding-note',
        text: 'Drag it until the text here is comfortable to read. The slider is in the ◐ panel and in Settings → Appearance too, and the size is remembered.',
      }),
    );
    return wrap;
  };

  const pageFor = (step: OnboardingStepId): HTMLElement => {
    switch (step) {
      case 'welcome':
        return welcomePage();
      case 'workspace':
        return workspacePage();
      case 'model':
        return modelPage();
      case 'permissions':
        return permissionsPage();
      case 'appearance':
        return appearancePage();
      case 'ready':
        return readyPage();
    }
  };

  /* ----------------------------------------------------------------- paint */

  const render = (): void => {
    const index = ONBOARDING_STEPS.findIndex((entry) => entry.id === draft.step);
    clear(steps);
    for (const [position, entry] of ONBOARDING_STEPS.entries()) {
      const state = position === index ? 'current' : position < index ? 'done' : 'todo';
      steps.append(
        h('span', { class: `wizard-step onboarding-step ${state}`, text: `${position + 1}. ${entry.title}` }),
      );
    }

    clear(body);
    body.append(h('p', { class: 'onboarding-lead', text: ONBOARDING_STEPS[index].lead }), pageFor(draft.step));

    // A failed save outranks the gate: the user needs to know *that* is what stopped them.
    const blocked = blockingReason(draft.step, facts());
    hint.textContent = draft.error ?? blocked ?? '';
    hint.classList.toggle('warn', Boolean(draft.error));
    next.disabled = draft.busy || blocked !== undefined;
    next.textContent = isLastStep(draft.step) ? 'Start' : 'Continue';
    back.disabled = draft.busy || previousStep(draft.step) === undefined;
  };

  /* ---------------------------------------------------------------- advance */

  const commit = async (): Promise<boolean> => {
    if (draft.step === 'model') return true;
    if (draft.step === 'permissions') {
      const error = await deps.saveMode(draft.mode);
      if (error) {
        draft.error = error;
        return false;
      }
      const autoRunError = await deps.saveAutoRun({ ...draft.autoRun });
      if (autoRunError) {
        draft.error = autoRunError;
        return false;
      }
      const verbosityError = await deps.saveVerbosity(draft.verbosity);
      if (verbosityError) {
        draft.error = verbosityError;
        return false;
      }
      return true;
    }
    return true;
  };

  next.addEventListener('click', () => {
    void (async () => {
      // The gate is re-read here rather than trusted from the paint: a picker can finish after
      // the last render, and a key can be typed into Settings in another window.
      if (blockingReason(draft.step, facts())) return;
      draft.busy = true;
      render();
      try {
        if (!(await commit())) return;
        const following = nextStep(draft.step);
        if (!following) {
          finish(true);
          return;
        }
        draft.step = following;
        draft.error = undefined;
      } finally {
        draft.busy = false;
        if (document.body.contains(backdrop)) render();
      }
    })();
  });

  back.addEventListener('click', () => {
    const previous = previousStep(draft.step);
    if (!previous) return;
    draft.step = previous;
    draft.error = undefined;
    render();
  });

  skip.addEventListener('click', () => finish(false));

  document.addEventListener('keydown', onKey);
  document.body.append(backdrop);
  render();

  return { close: () => finish(false) };
}
