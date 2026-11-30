import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultConfig, normalizeConfig, normalizeTools, normalizeWorkspace } from './defaults';
import type { BeeCodeConfig } from './protocol';

function configWith(models: unknown[], overrides: Partial<BeeCodeConfig> = {}): BeeCodeConfig {
  const base = defaultConfig();
  return {
    ...base,
    models: models as BeeCodeConfig['models'],
    defaultModelId: 'first',
    ...overrides,
  };
}

test('normalizeConfig keeps valid presets and derives a stable id', () => {
  const result = normalizeConfig(
    configWith([
      { id: '  My Model! ', label: ' My Model ', provider: 'openai-compatible', model: ' deepseek-v4-flash ' },
    ]),
  );
  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].id, 'my-model');
  assert.equal(result.models[0].label, 'My Model');
  assert.equal(result.models[0].model, 'deepseek-v4-flash');
});

test('normalizeConfig drops presets with no model and de-duplicates ids', () => {
  const result = normalizeConfig(
    configWith([
      { id: 'a', label: 'A', provider: 'openai', model: 'gpt-4o' },
      { id: 'a', label: 'A again', provider: 'openai', model: 'gpt-4o-mini' },
      { id: 'b', label: 'B', provider: 'openai', model: '   ' },
    ]),
  );
  assert.deepEqual(
    result.models.map((model) => model.model),
    ['gpt-4o'],
  );
});

test('normalizeConfig repoints a dangling defaultModelId at the first model', () => {
  const result = normalizeConfig(
    configWith([{ id: 'kept', label: 'Kept', provider: 'openai', model: 'gpt-4o' }], {
      defaultModelId: 'gone',
    }),
  );
  assert.equal(result.defaultModelId, 'kept');
});

test('normalizeConfig strips a trailing slash from a custom base URL', () => {
  const result = normalizeConfig(
    configWith([
      {
        id: 'custom',
        label: 'Custom',
        provider: 'openai-compatible',
        model: 'deepseek-v4-flash',
        baseUrl: 'https://gateway.example.com/v1//',
      },
    ]),
  );
  assert.equal(result.models[0].baseUrl, 'https://gateway.example.com/v1');
});

test('normalizeConfig refuses a config with no usable preset', () => {
  assert.throws(
    () => normalizeConfig(configWith([{ id: 'b', label: 'B', provider: 'openai', model: '' }])),
    /at least one model preset is required/,
  );
});

test('normalizeConfig falls back to the default working directory when blank', () => {
  const base = defaultConfig();
  const result = normalizeConfig({
    ...configWith([{ id: 'a', label: 'A', provider: 'openai', model: 'gpt-4o' }]),
    agent: { ...base.agent, workingDir: '   ' },
  });
  assert.equal(result.agent.workingDir, base.agent.workingDir);
});

test('normalizeTools trims, de-duplicates and sorts the switched-off names', () => {
  const result = normalizeTools(
    { disabled: ['  shell_run ', 'fs_read', 'shell_run', '', 'fs_read'] },
    { disabled: [] },
  );
  assert.deepEqual(result.disabled, ['fs_read', 'shell_run']);
});

test('normalizeWorkspace repairs the knowledge folder list', () => {
  const repaired = normalizeWorkspace(
    {
      root: 'C:\\work\\demo',
      knowledge: [
        { path: 'D:\\lib\\kb\\', label: '', addedAt: '' },
        // Same folder, different case and separator: a shared shelf must not be listed twice.
        { path: 'D:/LIB/KB', label: 'duplicate' },
        { path: '', label: 'no path' },
        { label: 'path is not a string' },
      ],
    } as never,
    defaultConfig().workspace,
  );

  assert.equal(repaired.knowledge?.length, 1);
  assert.equal(repaired.knowledge?.[0].path, 'D:\\lib\\kb');
  assert.equal(repaired.knowledge?.[0].label, 'kb');
  assert.ok(repaired.knowledge?.[0].addedAt, 'a missing timestamp is filled in');
  assert.equal(repaired.root, 'C:\\work\\demo', 'the root survives untouched');
});

test('normalizeConfig gives an older config an empty tool switch list', () => {
  const raw = configWith([{ id: 'first', label: 'First', provider: 'openai', model: 'gpt-4o' }]);
  delete (raw as Partial<BeeCodeConfig>).tools;
  assert.deepEqual(normalizeConfig(raw).tools.disabled, []);
});

test('normalizeConfig replaces an unknown browser user agent instead of passing it through', () => {
  const junk = {
    ...defaultConfig(),
    browser: { ...defaultConfig().browser, userAgent: 'curl/8.4.0' as never },
  };
  assert.equal(normalizeConfig(junk).browser.userAgent, 'chrome');

  const kept = {
    ...defaultConfig(),
    browser: { ...defaultConfig().browser, userAgent: 'chrome-mobile' as const },
  };
  assert.equal(normalizeConfig(kept).browser.userAgent, 'chrome-mobile');
});
