import type { ModelCatalog, ModelPreset } from '../shared/protocol';
import { isChatModel } from '../shared/modelCapability';

/**
 * The options behind the model picker in the top bar.
 *
 * A session stores the *preset* it runs on, and (optionally) the model it picked inside that
 * preset's provider. The picker shows both at once: every configured provider contributes a
 * group, its configured model comes first, and the models the endpoint actually reported
 * follow. Selecting one therefore has to carry two values, which is why an option value is
 * encoded rather than being a bare id.
 *
 * Everything here is pure so the encoding, the grouping and the "keep the current choice
 * visible even when the provider did not list it" rule can be tested without a DOM.
 */

/** Separator inside an option value. A NUL cannot appear in a preset id or a model name. */
const SEP = '\u0000';

export interface ModelChoice {
  /** Preset id — the value a session keeps in its own `model` field. */
  presetId: string;
  /** Model picked from inside the provider; absent means "the preset's configured model". */
  modelName?: string;
}

export function modelValue(choice: ModelChoice): string {
  return choice.modelName ? choice.presetId + SEP + choice.modelName : choice.presetId;
}

export function parseModelValue(value: string): ModelChoice {
  const at = value.indexOf(SEP);
  if (at < 0) return { presetId: value };
  const presetId = value.slice(0, at);
  const modelName = value.slice(at + SEP.length);
  return modelName ? { presetId, modelName } : { presetId };
}

export interface ModelOption {
  value: string;
  label: string;
}

export interface ModelGroup {
  label: string;
  options: ModelOption[];
}

export interface ModelGroupsInput {
  /** What the last catalogue call returned; undefined until it lands or when it failed. */
  catalog?: ModelCatalog;
  /** Configured presets, so the picker has something to show before the catalogue arrives. */
  presets: ModelPreset[];
  /** The session's current choice, kept selectable even if no provider listed it. */
  current?: ModelChoice;
}

/**
 * Build the dropdown groups. Order is stable — the configured presets in config order, their
 * models sorted — because a picker that reshuffles under the pointer is unusable.
 */
export function modelGroups(input: ModelGroupsInput): ModelGroup[] {
  const presets = input.presets ?? [];
  const catalog = input.catalog;
  const groups: ModelGroup[] = [];

  if (catalog?.providers?.length) {
    for (const entry of catalog.providers) {
      const models = [
        ...new Set((entry.models ?? []).map((model) => model.trim()).filter(isChatModel)),
      ].sort((a, b) => a.localeCompare(b));
      const options: ModelOption[] = [
        { value: modelValue({ presetId: entry.presetId }), label: entry.configured },
      ];
      for (const model of models) {
        if (model === entry.configured) continue;
        options.push({ value: modelValue({ presetId: entry.presetId, modelName: model }), label: model });
      }
      const unavailable = !models.length && entry.warning ? ' · list unavailable' : '';
      groups.push({ label: `${entry.label} — ${entry.provider}${unavailable}`, options });
    }
    // A preset that appeared in config after the catalogue was fetched still gets a row.
    const known = new Set(catalog.providers.map((entry) => entry.presetId));
    for (const preset of presets) {
      if (known.has(preset.id)) continue;
      groups.push(presetGroup(preset));
    }
  } else {
    // No catalogue yet: name the providers, not just the preset labels, so the picker still
    // says something true about what is configured.
    for (const preset of presets) groups.push(presetGroup(preset));
  }

  ensureCurrent(groups, input.current);
  return groups.filter((group) => group.options.length > 0);
}

function presetGroup(preset: ModelPreset): ModelGroup {
  return {
    label: `${preset.label || preset.id} — ${preset.provider}`,
    options: [{ value: modelValue({ presetId: preset.id }), label: preset.model }],
  };
}

/**
 * Keep the session's current choice in the list. A model picked earlier may have been retired
 * by the provider: dropping it silently would make the top bar claim a different model than
 * the one the next turn runs on.
 */
function ensureCurrent(groups: ModelGroup[], current: ModelChoice | undefined): void {
  if (!current?.presetId) return;
  const value = modelValue(current);
  if (groups.some((group) => group.options.some((option) => option.value === value))) return;
  const group = groups.find((entry) =>
    entry.options.some((option) => option.value === modelValue({ presetId: current.presetId })),
  );
  const label = current.modelName ? current.modelName + ' (not listed)' : current.presetId;
  const option = { value, label };
  if (group) group.options.push(option);
  else groups.push({ label: current.presetId, options: [option] });
}

/** The label the closed select shows for a value, for the top bar's tooltip. */
export function labelForValue(groups: ModelGroup[], value: string): string | undefined {
  for (const group of groups) {
    const found = group.options.find((option) => option.value === value);
    if (found) return `${found.label} · ${group.label}`;
  }
  return undefined;
}
