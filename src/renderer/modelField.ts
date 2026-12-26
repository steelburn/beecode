/**
 * The model field, shared by Settings → Models and the setup wizard's model page: a text input
 * for the ids the endpoint does not advertise (self-hosted names, aliases) beside a dropdown of
 * the models it did report. The list costs a round-trip to the provider, so it is only probed
 * when a credential is there to send — a stored key, or the token a sign-in holds — and the
 * sign-in row pokes us when that changes.
 */
import { h } from './dom';
import { isChatModel, type ModelModalities } from '../shared/modelCapability';
import { searchSelect } from './searchSelect';

/** What the field writes into: a ModelPreset satisfies this. */
export interface ModelFieldPreset {
  provider: string;
  model: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  hasKey?: boolean;
  login?: string;
}

/** The probe call, as the panel callbacks expose it (`models.list`). */
export type ModelProbe = (input: {
  presetId?: string;
  provider?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  login?: string;
  apiKey?: string;
}) => Promise<{
  models: string[];
  /** Input/output modalities per id, when the catalogue declares them. */
  modalities?: Record<string, ModelModalities>;
  warning?: string;
}>;

/** Model ids last reported per cache key, kept across repaints so a save does not empty the list. */
const modelLists = new Map<string, string[]>();
/** When each list was reported, so a repaint does not probe the endpoint all over again. */
const modelListAt = new Map<string, number>();
/** The probe note that came with the list, so a repaint repeats a warning, not a count. */
const modelListNote = new Map<string, string>();
/** A list this fresh answers a repaint; Refresh and `schedule()` still probe. */
const MODEL_LIST_TTL_MS = 60_000;

export function modelPicker(options: {
  /** Where the reported list is remembered: the preset id (Settings), or the wizard's own key. */
  cacheKey: string;
  /** Preset being edited, so the service finds a key stored in secrets.json under its id. */
  presetId?: string;
  preset: ModelFieldPreset;
  draftKey(): string | undefined;
  listModels?: ModelProbe;
  /** A credential the probe can send: a key is stored, or a sign-in holds a token. */
  canProbe?: () => boolean;
  /** The input look: `settings-input` in Settings, `wizard-input` on the wizard page. */
  inputClass?: string;
  /** A model was picked from the list (not typed) — a host whose gate depends on it repaints. */
  onPick?: (model: string) => void;
  setNote(text: string): void;
}): { el: HTMLElement; schedule(): void } {
  const { preset, setNote } = options;
  const inputClass = options.inputClass ?? 'settings-input';
  const input = h('input', {
    class: inputClass,
    type: 'text',
    autocomplete: 'off',
    placeholder: 'model id',
    on: {
      input: (event: Event) => {
        preset.model = (event.target as HTMLInputElement).value.trim();
        setNote('unsaved changes');
        showPicked();
      },
    },
  });
  input.value = preset.model;

  /**
   * The models the endpoint reported. Picking one writes it into the input instead of replacing
   * it, so an id the provider does not list can still be typed — the empty option is "whatever
   * is in the box".
   */
  let models: string[] = modelLists.get(options.cacheKey) ?? [];
  const picked = h('span');
  const pickedSelect = searchSelect({
    mount: picked,
    list: () => [{ label: '', options: models.map((model) => ({ value: model, label: model })) }],
    value: () => (models.includes(preset.model) ? preset.model : undefined),
    placeholder: () => (models.length ? `Pick a listed model (${models.length})` : 'No models listed'),
    disabled: () => models.length === 0,
    triggerClass: inputClass,
    title: 'Models this endpoint reports',
    searchLabel: 'Filter models',
    searchPlaceholder: 'Filter models…',
    emptyText: 'No model matches',
    onPick: (value) => {
      input.value = value;
      preset.model = value;
      setNote('unsaved changes');
      pickedSelect.refresh();
      options.onPick?.(value);
    },
  });

  const status = h('span', { class: 'sub' });
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** Show the model the input holds, or the placeholder when the endpoint did not report it. */
  const showPicked = (): void => pickedSelect.refresh();

  const fill = (next: string[]): void => {
    models = next;
    modelLists.set(options.cacheKey, next);
    showPicked();
  };
  fill(models);

  const load = async (): Promise<void> => {
    if (!options.listModels) return;
    const mine = (generation += 1);
    status.textContent = 'loading models...';
    try {
      const result = await options.listModels({
        presetId: options.presetId,
        provider: preset.provider,
        baseUrl: preset.baseUrl,
        apiKeyEnv: preset.apiKeyEnv,
        login: preset.login,
        apiKey: options.draftKey(),
      });
      if (mine !== generation) return; // a newer probe already started
      modelListAt.set(options.cacheKey, Date.now());
      fill(result.models.filter(isChatModel));
      status.textContent = result.warning ?? result.models.length + ' models';
      modelListNote.set(options.cacheKey, status.textContent);
    } catch (error) {
      if (mine !== generation) return;
      modelListNote.delete(options.cacheKey);
      status.textContent = (error as Error).message;
    }
  };

  /** Debounced re-probe: typing a base URL or a key fires one request, not one per keystroke. */
  const schedule = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void load(), 700);
  };

  // A credential that already resolves (stored key, env var, sign-in token) is worth probing
  // straight away; without one the endpoint would only answer 401. A sign-in the row has not
  // read yet arrives through `canProbe` + `schedule()` once it does.
  // ...but not again for a repaint: Settings repaints on every save, and a probe per
  // repaint is what made the Models page look like it was reloading the model list.
  const reportedAt = modelListAt.get(options.cacheKey);
  const fresh = reportedAt !== undefined && Date.now() - reportedAt < MODEL_LIST_TTL_MS;
  if (fresh) {
    status.textContent = modelListNote.get(options.cacheKey)
      ?? (models.length ? `${models.length} models` : 'No models listed');
  }
  if (!fresh && (preset.hasKey || options.canProbe?.())) void load();

  // Two rows, as the stylesheet expects: the model id beside its dropdown, then the probe note
  // with its Refresh button. One row put the note, the button and the select in the same narrow
  // grid column, where a long note printed over them both.
  return {
    el: h(
      'div',
      { class: 'settings-model-field' },
      h('div', { class: 'settings-row' }, input, picked),
      h(
        'div',
        { class: 'settings-row' },
        status,
        h('button', { class: 'btn small', type: 'button', text: 'Refresh', on: { click: () => void load() } }),
      ),
    ),
    schedule,
  };
}
