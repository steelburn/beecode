import assert from 'node:assert/strict';
import test from 'node:test';
import { countOptions, filterOptionGroups, matchRanges, optionScore, queryTokens, rankOptions } from './optionSearch';

/**
 * The filter behind the searchable model pickers, tested without a DOM: a 400-model list has to
 * put what was typed at the top, and a query that only fits the middle of an id still has to
 * find it.
 */

const options = [
  { value: 'gh/qwen-2.5-72b', label: 'Qwen/Qwen2.5-72B-Instruct' },
  { value: 'deepseek/deepseek-r1', label: 'deepseek/deepseek-r1' },
  { value: 'deepseek/deepseek-r1:free', label: 'deepseek/deepseek-r1:free' },
  { value: 'gh/llama-3.1-8b', label: 'meta-llama/Llama-3.1-8B' },
  { value: 'deepseek/deepseek-r1-distill', label: 'deepseek/deepseek-r1-distill' },
  { value: 'r1', label: 'r1' },
];

test('a query is split into lowercased words', () => {
  assert.deepEqual(queryTokens('  DeepSeek  R1 '), ['deepseek', 'r1']);
  assert.deepEqual(queryTokens('   '), []);
});

test('an exact id beats a prefix, and a prefix beats a match in the middle', () => {
  const ranked = rankOptions(options, 'r1').map((option) => option.label);
  // The id that is nothing but the query, then the ones whose name starts with it (in the
  // order the endpoint reported them), then the one that only carries it mid-label.
  assert.deepEqual(ranked, [
    'r1',
    'deepseek/deepseek-r1',
    'deepseek/deepseek-r1:free',
    'deepseek/deepseek-r1-distill',
  ]);
  assert.ok(optionScore({ value: 'r1', label: 'r1' }, 'r1') > optionScore({ value: 'a/r1x', label: 'a/r1x' }, 'r1'));
});

test('the name after the namespace ranks above a match buried in the label', () => {
  const vendorFirst = [
    { value: 'a', label: 'deepseek/my-command-v2' },
    { value: 'b', label: 'cohere/command-r' },
  ];
  assert.deepEqual(
    rankOptions(vendorFirst, 'command').map((option) => option.label),
    ['cohere/command-r', 'deepseek/my-command-v2'],
  );
});

test('every word has to be somewhere in the option, in any order', () => {
  const ranked = rankOptions(options, 'deepseek free').map((option) => option.label);
  assert.deepEqual(ranked, ['deepseek/deepseek-r1:free']);
  assert.deepEqual(rankOptions(options, 'deepseek zzz'), []);
});

test('a value that differs from its label is still searched', () => {
  const rows = [{ value: 'gh/qwen-2.5-72b', label: 'Qwen2.5 (local)' }];
  assert.equal(rankOptions(rows, 'gh/qwen').length, 1);
});

test('an empty query keeps every option in the order the endpoint reported it', () => {
  assert.deepEqual(rankOptions(options, '').map((option) => option.value), options.map((option) => option.value));
  assert.deepEqual(rankOptions(options, '   ').map((option) => option.value), options.map((option) => option.value));
});

test('a group with no matching option is dropped, and a group named by the query stays whole', () => {
  const groups = [
    { label: 'OpenRouter', options: [{ value: 'a', label: 'deepseek-r1' }, { value: 'b', label: 'qwen3' }] },
    { label: 'Ollama', options: [{ value: 'c', label: 'llama3' }] },
  ];
  assert.deepEqual(
    filterOptionGroups(groups, 'llama').map((group) => group.label),
    ['Ollama'],
  );
  // Typing the provider name cannot empty the list: its rows only show the model ids.
  assert.deepEqual(
    filterOptionGroups(groups, 'openrouter').map((group) => group.options.map((option) => option.label)),
    [['deepseek-r1', 'qwen3']],
  );
  // …but a query that matches both the provider and its rows does not list them twice.
  const both = filterOptionGroups(groups, 'ollama llama');
  assert.deepEqual(both.map((group) => group.label), ['Ollama']);
  assert.equal(countOptions([groups[0], groups[1]]), 3);
});

test('the matched run is highlighted, and a scattered query highlights each word once', () => {
  assert.deepEqual(matchRanges('deepseek/deepseek-r1', 'r1'), [[18, 20]]);
  assert.deepEqual(matchRanges('deepseek/deepseek-r1', 'deepseek-r1'), [[9, 20]]);
  // The whole query is spelled with a space the label spells without one, so the words are
  // matched separately and each merged run is bolded once.
  assert.deepEqual(matchRanges('deepseek/deepseek-r1', 'deep seek'), [[0, 8], [9, 17]]);
  // Touching runs stay separate (the separator between the words is not bolded)…
  assert.deepEqual(matchRanges('llama-3.1', 'llama 3.1'), [[0, 5], [6, 9]]);
  // …while words that overlap in the label merge instead of being bolded twice.
  assert.deepEqual(matchRanges('aaa', 'aa a'), [[0, 3]]);
  assert.deepEqual(matchRanges('llama-3.1', 'zzz'), []);
  assert.deepEqual(matchRanges('llama-3.1', '  '), []);
});
