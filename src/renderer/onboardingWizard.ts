/**
 * First-run setup, as the user meets it: five pages, one decision each.
 *
 * Every page reads live app state instead of a snapshot taken when the dialog opened, so a
 * folder picked here, a key saved in Settings and a mode changed inside a session are the same
 * thing the next page shows. The dialog decides nothing itself — each choice goes through the
 * same call Settings and the composer use, which is also why nothing here needs its own
 * persistence: the main process only remembers that setup happened.
 */
import { AGENT_MODES, MODE_LABELS } from '../shared/modes';
import {
  ONBOARDING_STEPS,
  blockingReason,
  isLastStep,
  nextStep,
  previousStep,
  presetReady,
  startStep,
  type OnboardingFacts,
  type OnboardingStepId,
} from '../shared/onboarding';
import type { AgentMode, ModelPreset } from '../shared/protocol';
import { clear, h } from './dom';

/** What the model page collects; an empty `apiKey` means "keep whatever is stored". */
export interface OnboardingModelChoice {
  presetId: string;
  model: string;
  apiKey: string;
}

export interface OnboardingDeps {
  /** Workspace root and whether the selected model can answer — the two gates. */
  facts(): OnboardingFacts;
  mode(): AgentMode;
  presets(): ModelPreset[];
  modelChoice(): OnboardingModelChoice;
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

interface Draft {
  step: OnboardingStepId;
  model: OnboardingModelChoice;
  mode: AgentMode;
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
    model: deps.modelChoice(),
    mode: deps.mode(),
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
   * The facts as the current page sees them. A key typed into the model page counts before it
   * has been saved — the Continue button is what saves it, so gating on the stored config alone
   * would leave the user holding a filled-in form and a dead button.
   */
  const facts = (): OnboardingFacts => {
    const live = deps.facts();
    if (draft.step !== 'model' || live.modelReady) return live;
    const preset = deps.presets().find((entry) => entry.id === draft.model.presetId);
    const typed = preset !== undefined && !presetReady(preset) && draft.model.apiKey.trim() !== '';
    return typed ? { ...live, modelReady: true } : live;
  };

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
    return wrap;
  };

  const saveModel = async (): Promise<boolean> => {
    const error = await deps.saveModel(draft.model);
    if (!error) return true;
    draft.error = error;
    return false;
  };

  const modelPage = (): HTMLElement => {
    const presets = deps.presets();
    const wrap = h('div', { class: 'onboarding-stack' });
    if (!presets.length) {
      wrap.append(h('p', { class: 'onboarding-warn', text: 'No model providers are configured yet. Settings → Model is where a preset is added.' }));
      return wrap;
    }

    const chosen = presets.find((preset) => preset.id === draft.model.presetId) ?? presets[0];
    // The draft follows the list: a preset removed in Settings must not stay selected here.
    if (draft.model.presetId !== chosen.id) {
      draft.model = { presetId: chosen.id, model: chosen.model, apiKey: '' };
    }

    const select = h('select', { class: 'wizard-input', 'aria-label': 'Provider' }) as HTMLSelectElement;
    for (const preset of presets) select.append(h('option', { value: preset.id, text: preset.label }));
    select.value = chosen.id;
    select.addEventListener('change', () => {
      const picked = presets.find((preset) => preset.id === select.value);
      draft.model = { presetId: select.value, model: picked?.model ?? '', apiKey: '' };
      draft.error = undefined;
      render();
    });
    wrap.append(field('Provider', select));

    const modelInput = h('input', { class: 'wizard-input', type: 'text', 'aria-label': 'Model' }) as HTMLInputElement;
    modelInput.value = draft.model.model;
    modelInput.addEventListener('input', () => {
      draft.model.model = modelInput.value;
    });
    wrap.append(field('Model', modelInput, 'The model name the endpoint expects, exactly as it spells it.'));

    if (presetReady(chosen)) {
      wrap.append(h('p', { class: 'onboarding-note', text: 'This provider is already reachable — nothing else to enter.' }));
    } else {
      const keyInput = h('input', {
        class: 'wizard-input',
        type: 'password',
        autocomplete: 'off',
        placeholder: chosen.apiKeyEnv ? `Paste a key, or set ${chosen.apiKeyEnv}` : 'Paste your key',
        'aria-label': 'API key',
      }) as HTMLInputElement;
      keyInput.value = draft.model.apiKey;
      keyInput.addEventListener('input', () => {
        draft.model.apiKey = keyInput.value;
      });
      wrap.append(
        field(
          'API key',
          keyInput,
          chosen.apiKeyEnv
            ? `Stored in secrets.json, not in config.json. Leave empty to use ${chosen.apiKeyEnv} from the environment.`
            : 'Stored in secrets.json, not in config.json.',
        ),
      );
    }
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
    return wrap;
  };

  const readyPage = (): HTMLElement => {
    const facts = deps.facts();
    const preset = deps.presets().find((entry) => entry.id === draft.model.presetId);
    const rows: Array<[string, string]> = [
      ['Workspace', facts.workspaceRoot || 'not chosen yet'],
      ['Model', preset ? `${preset.label} · ${draft.model.model || preset.model}` : 'not chosen yet'],
      ['Starts in', MODE_LABELS[draft.mode].label],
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
    if (draft.step === 'model') return saveModel();
    if (draft.step === 'permissions') {
      const error = await deps.saveMode(draft.mode);
      if (!error) return true;
      draft.error = error;
      return false;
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
