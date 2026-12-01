import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelCatalog, ModelPreset } from '../shared/protocol';
import { labelForValue, modelGroups, modelValue, parseModelValue } from './modelOptions';

/**
 * The picker's contract, tested without a DOM: an option value carries preset and model,
 * every configured provider is represented even when its list could not be read, and the
 * session's current choice never disappears from the list.
 */

const presets: ModelPreset[] = [
  { id: 'local', label: 'Local', provider: 'ollama', model: 'llama3' },
  { id: 'cloud', label: 'Cloud', provider: 'openai', model: 'gpt-4o' },
];

const catalog: ModelCatalog = {
  defaultModelId: 'local',
  providers: [
    {
      presetId: 'local',
      label: 'Local',
      provider: 'ollama',
      configured: 'llama3',
      models: ['qwen2.5', 'llama3', 'mistral'],
    },
    {
      presetId: 'cloud',
      label: 'Cloud',
      provider: 'openai',
      configured: 'gpt-4o',
      models: [],
      warning: 'no api key',
    },
  ],
};

test('an option value round-trips preset and model', () => {
  assert.equal(modelValue({ presetId: 'local' }), 'local');
  assert.deepEqual(parseModelValue('local'), { presetId: 'local' });
  const picked = modelValue({ presetId: 'local', modelName: 'qwen2.5' });
  assert.deepEqual(parseModelValue(picked), { presetId: 'local', modelName: 'qwen2.5' });
  // A model id is never mistaken for the separator.
  assert.deepEqual(parseModelValue(modelValue({ presetId: 'local', modelName: 'a:b/c' })), {
    presetId: 'local',
    modelName: 'a:b/c',
  });
});

test('every configured provider gets a group, models sorted and deduped', () => {
  const groups = modelGroups({ catalog, presets });
  assert.equal(groups.length, 2);
  assert.deepEqual(
    groups[0].options.map((option) => option.label),
    ['llama3', 'mistral', 'qwen2.5'],
  );
  // The configured model is the no-model-name value.
  assert.equal(groups[0].options[0].value, 'local');
  assert.match(groups[1].label, /list unavailable$/);
  assert.deepEqual(groups[1].options, [{ value: 'cloud', label: 'gpt-4o' }]);
});

test('without a catalogue the configured presets are still offered', () => {
  const groups = modelGroups({ presets });
  assert.deepEqual(
    groups.map((group) => group.label),
    ['Local — ollama', 'Cloud — openai'],
  );
  assert.equal(groups[1].options[0].label, 'gpt-4o');
});

test('a current model the provider no longer lists stays selectable', () => {
  const groups = modelGroups({ catalog, presets, current: { presetId: 'local', modelName: 'gone' } });
  const values = groups.flatMap((group) => group.options.map((option) => option.value));
  assert.ok(values.includes(modelValue({ presetId: 'local', modelName: 'gone' })));
  const label = groups[0].options.at(-1);
  assert.equal(label?.label, 'gone (not listed)');
});

test('a preset added after the catalogue was fetched still appears', () => {
  const groups = modelGroups({
    catalog,
    presets: [...presets, { id: 'late', label: 'Late', provider: 'ollama', model: 'phi3' }],
  });
  assert.equal(groups.length, 3);
  assert.deepEqual(groups[2].options, [{ value: 'late', label: 'phi3' }]);
});

test('no configured provider means no options rather than a broken select', () => {
  assert.deepEqual(modelGroups({ presets: [] }), []);
});

test('the tooltip names the model and its provider', () => {
  const groups = modelGroups({ catalog, presets });
  assert.match(labelForValue(groups, 'local') ?? '', /llama3 · Local — ollama/);
  assert.equal(labelForValue(groups, 'nope'), undefined);
});
