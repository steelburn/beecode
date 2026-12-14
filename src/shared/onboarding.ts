/**
 * First-run setup: the steps the wizard has, and what "done" means.
 *
 * Setup is three decisions the app cannot make for the user — where to work, which model to
 * think with, and how much it may do without asking — plus a last page that repeats them back.
 * The sequence lives here as plain data so the renderer can paint it and the main process can
 * persist "this already happened" without either one owning the other's copy.
 */
import type { AgentMode, ModelPreset } from './protocol';

export type OnboardingStepId = 'welcome' | 'workspace' | 'model' | 'permissions' | 'ready';

export interface OnboardingStep {
  id: OnboardingStepId;
  /** Heading at the top of the page. */
  title: string;
  /** One sentence under the heading: what this page is for. */
  lead: string;
}

/**
 * The order is the order of dependency: a workspace has to exist before a session can be
 * opened in it, and a model before that session can answer anything.
 */
export const ONBOARDING_STEPS: readonly OnboardingStep[] = [
  {
    id: 'welcome',
    title: 'Welcome to beeCode',
    lead: 'An agent that runs on your desktop and asks before it touches anything.',
  },
  {
    id: 'workspace',
    title: 'Choose a workspace',
    lead: 'The folder beeCode may read and write. Everything else stays out of reach.',
  },
  {
    id: 'model',
    title: 'Pick a model',
    lead: 'Which endpoint answers. The key is kept out of the config file.',
  },
  {
    id: 'permissions',
    title: 'Decide how much it may do',
    lead: 'You can change this per session; this is only where it starts.',
  },
  {
    id: 'ready',
    title: 'Ready',
    lead: 'What setup recorded. Settings can change all of it later.',
  },
];

/**
 * What the app already knows, so a step can refuse to be left half-decided. Reading the live
 * state instead of a wizard-local copy means Settings and the wizard cannot disagree.
 */
export interface OnboardingFacts {
  /** The folder the agent works in; empty until the user picked one. */
  workspaceRoot: string;
  /** True when a preset the app can actually reach is selected. */
  modelReady: boolean;
}

/**
 * A preset the agent can actually reach: a local model needs no key, every hosted provider
 * needs one stored, or resolvable from the env var the service reports as `hasKey`.
 */
export function presetReady(preset: ModelPreset): boolean {
  return preset.provider === 'ollama' ? true : preset.hasKey === true;
}

/**
 * The gate for the model step: the *selected* preset has to be usable. A configured key on a
 * preset nobody picked does not open a session.
 */
export function modelReady(models: readonly ModelPreset[], defaultModelId: string | undefined): boolean {
  const chosen = models.find((preset) => preset.id === defaultModelId);
  return chosen ? presetReady(chosen) : false;
}

/**
 * Why the user cannot leave this step yet, or undefined when they can. A sentence rather than
 * a boolean: the button stays disabled and says what is missing next to it.
 */
export function blockingReason(step: OnboardingStepId, facts: OnboardingFacts): string | undefined {
  if (step === 'workspace' && !facts.workspaceRoot.trim()) {
    return 'Pick a folder to continue — beeCode needs one place it is allowed to work.';
  }
  if (step === 'model' && !facts.modelReady) {
    return 'Add a key for the chosen provider, or pick one that runs locally.';
  }
  return undefined;
}

export function stepIndexOf(step: OnboardingStepId): number {
  return ONBOARDING_STEPS.findIndex((entry) => entry.id === step);
}

export function stepAt(index: number): OnboardingStep {
  const clamped = Math.min(Math.max(index, 0), ONBOARDING_STEPS.length - 1);
  return ONBOARDING_STEPS[clamped];
}

/** The page after this one, or undefined on the last page. */
export function nextStep(step: OnboardingStepId): OnboardingStepId | undefined {
  const next = ONBOARDING_STEPS[stepIndexOf(step) + 1];
  return next?.id;
}

/** The page before this one, or undefined on the first page. */
export function previousStep(step: OnboardingStepId): OnboardingStepId | undefined {
  const index = stepIndexOf(step);
  return index > 0 ? ONBOARDING_STEPS[index - 1].id : undefined;
}

export function isLastStep(step: OnboardingStepId): boolean {
  return stepIndexOf(step) === ONBOARDING_STEPS.length - 1;
}

/**
 * What the main process remembers between runs. One JSON file under the beeCode home, and the
 * only thing that decides whether the wizard opens on start.
 */
export interface OnboardingState {
  /** Setup ran once — finished or skipped. Either way it does not open by itself again. */
  complete: boolean;
  /** ISO timestamp of that last run. */
  completedAt?: string;
  /** The app version that was running then. */
  version?: string;
  /** True when the user closed the wizard instead of walking to the end. */
  skipped?: boolean;
}

export const ONBOARDING_STATE_DEFAULT: OnboardingState = { complete: false };

/**
 * Tolerant read of the state file: a hand-edited or truncated file must not decide that setup
 * is fine, and it must not throw during startup either.
 */
export function parseOnboardingState(raw: unknown): OnboardingState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...ONBOARDING_STATE_DEFAULT };
  const record = raw as Record<string, unknown>;
  const state: OnboardingState = { complete: record.complete === true };
  if (typeof record.completedAt === 'string' && record.completedAt) state.completedAt = record.completedAt;
  if (typeof record.version === 'string' && record.version) state.version = record.version;
  if (record.skipped === true) state.skipped = true;
  return state;
}

/**
 * Where the wizard starts when it opens. A step that is already satisfied is skipped rather
 * than shown as done: on a re-run the user wants the one decision that is missing, not the
 * two they made months ago.
 */
export function startStep(facts: OnboardingFacts, mode: AgentMode): OnboardingStepId {
  if (!facts.workspaceRoot.trim()) return 'workspace';
  if (!facts.modelReady) return 'model';
  return mode === 'autonomous' ? 'permissions' : 'welcome';
}
