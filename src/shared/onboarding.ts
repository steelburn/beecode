/**
 * First-run setup: the steps the wizard has, and what "done" means.
 *
 * Setup is four decisions the app cannot make for the user — where to work, which model to
 * think with, how much it may do without asking, and how it should look — plus a last page that
 * repeats them back.
 * The sequence lives here as plain data so the renderer can paint it and the main process can
 * persist "this already happened" without either one owning the other's copy.
 */
import type { AgentMode, LoginProviderId, ModelPreset, ProviderId } from './protocol';

export type OnboardingStepId = 'welcome' | 'workspace' | 'model' | 'permissions' | 'appearance' | 'ready';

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
    id: 'appearance',
    title: 'Pick a colour scheme',
    lead: 'Only paint: the ◐ button in the top bar cycles the same schemes later.',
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

/* ------------------------------------------------------------ pointing at a model */

/**
 * A kind of endpoint — never a model. Setup asks which family the user is pointing at and lets
 * the endpoint say which model ids it serves: a list of samples here would be a guess that goes
 * stale the week a provider ships a new one, and setup is exactly where a wrong guess is worst.
 */
export interface ProviderKind {
  provider: ProviderId;
  label: string;
  /** The host has to be typed: no default is worth guessing for these. */
  needsBaseUrl: boolean;
  baseUrlHint: string;
  /** The shape of a model id, as a stand-in — not a recommendation. */
  modelHint: string;
}

export const PROVIDER_KINDS: readonly ProviderKind[] = [
  { provider: 'anthropic', label: 'Anthropic', needsBaseUrl: false, baseUrlHint: '', modelHint: 'claude-sonnet-4-5' },
  { provider: 'openai', label: 'OpenAI', needsBaseUrl: false, baseUrlHint: '', modelHint: 'gpt-4o' },
  {
    provider: 'azure-openai',
    label: 'Azure OpenAI',
    needsBaseUrl: true,
    baseUrlHint: 'https://<resource>.openai.azure.com',
    modelHint: 'deployment name',
  },
  {
    provider: 'ollama',
    label: 'Ollama (this machine)',
    needsBaseUrl: true,
    baseUrlHint: 'http://127.0.0.1:11434/v1',
    modelHint: 'llama3.1',
  },
  {
    provider: 'openai-compatible',
    label: 'Any OpenAI-compatible endpoint',
    needsBaseUrl: true,
    baseUrlHint: 'https://api.example.com/v1',
    modelHint: 'model id',
  },
];

export function providerKind(provider: string): ProviderKind | undefined {
  return PROVIDER_KINDS.find((kind) => kind.provider === provider);
}

/** What the user typed on the "provider and key" tab. */
export interface ManualModelInput {
  provider: ProviderId;
  baseUrl: string;
  model: string;
  apiKey: string;
  /** The provider sign-in this model runs on instead of a key (see service/providerLogin.ts). */
  login?: LoginProviderId;
}

/**
 * An endpoint on this machine answers without a token; anything reached over the network is
 * assumed to want one, because a missing key is the failure that costs a round trip to find.
 */
export function isLocalEndpoint(baseUrl: string): boolean {
  return /^(https?:\/\/)?(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal)(:|\/|$)/i.test(
    baseUrl.trim(),
  );
}

/** Why the entered model cannot be used yet, or undefined when it can. */
export function manualModelProblem(input: ManualModelInput): string | undefined {
  const kind = providerKind(input.provider);
  if (!kind) return 'Pick the provider this model belongs to.';
  if (kind.needsBaseUrl && !input.baseUrl.trim()) return 'Enter the endpoint this provider answers on.';
  if (!input.model.trim()) return 'Enter the model id — the name the provider expects.';
  if (!input.login && !input.apiKey.trim() && !isLocalEndpoint(input.baseUrl)) {
    return 'Paste the key this endpoint wants.';
  }
  return undefined;
}

/**
 * The preset a hand-configured model becomes. The key rides along as `apiKey` and is stripped
 * into secrets.json on save, so it never reaches config.json.
 */
export function manualModelPreset(input: ManualModelInput): ModelPreset {
  const kind = providerKind(input.provider);
  const model = input.model.trim();
  const preset: ModelPreset = {
    id: 'manual',
    label: kind ? kind.label : model,
    provider: input.provider,
    model,
  };
  const baseUrl = input.baseUrl.trim().replace(/\/+$/, '');
  if (baseUrl) preset.baseUrl = baseUrl;
  // A sign-in replaces the key rather than sitting next to it: the token lives in the service,
  // and a key saved beside it would win or lose depending on which resolver ran first.
  const apiKey = input.apiKey.trim();
  if (input.login) preset.login = input.login;
  else if (apiKey) preset.apiKey = apiKey;
  return preset;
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
    return 'Sign in, or name a provider and paste its key — nothing can answer yet.';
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
