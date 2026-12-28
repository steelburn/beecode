import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultConfig, normalizeConfig, normalizeTools, normalizeWorkspace } from './defaults';
import { LOCAL_KOKORO_MEDIA_PRESET, LOCAL_MEDIA_PRESET } from './mediaToolchain';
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

test('normalizeConfig keeps only a sign-in this build ships', () => {
  const result = normalizeConfig(
    configWith([
      { id: 'a', label: 'A', provider: 'anthropic', model: 'claude-opus-4-1', login: ' Anthropic ' },
      { id: 'b', label: 'B', provider: 'openai', model: 'gpt-4o', login: 'bedrock-signin' },
    ]),
  );
  assert.equal(result.models[0].login, 'anthropic');
  // An unknown name would leave the preset with no credential at all, so it is dropped.
  assert.equal(result.models[1].login, undefined);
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

test('normalizeConfig accepts an empty model list as a first run', () => {
  const result = normalizeConfig(configWith([]));
  assert.deepEqual(result.models, [], 'nothing configured is a valid state, not an error');
  assert.equal(result.defaultModelId, '', 'no default is invented');
});

test('normalizeConfig: unusable presets are dropped, leaving an empty list', () => {
  const result = normalizeConfig(configWith([{ id: 'b', label: 'B', provider: 'openai', model: '' }]));
  assert.deepEqual(result.models, [], 'a preset with no model cannot answer and is not kept');
  assert.equal(result.defaultModelId, '', 'the dropped preset is not left as the default');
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

test('normalizeWorkspace keeps a remote source and its mirror state, and drops a broken one', () => {
  const repaired = normalizeWorkspace(
    {
      root: 'C:\\work\\demo',
      knowledge: [
        {
          path: 'D:\\home\\knowledge-cache\\abc123',
          label: 'handbook',
          addedAt: '2026-01-01T00:00:00.000Z',
          source: { kind: 'git', url: ' https://example.com/org/handbook.git ', ref: 'main', username: 'ignored' },
          syncedAt: '2026-01-02T00:00:00.000Z',
          fileCount: 12.7,
        },
        // A kind nobody ships must not survive as a pseudo-source.
        { path: 'D:\\home\\knowledge-cache\\def456', label: 'junk', source: { kind: 'ftp', url: 'ftp://x/y' } },
      ],
    } as never,
    defaultConfig().workspace,
  );

  assert.equal(repaired.knowledge?.length, 2, 'a remote entry is kept even when its mirror is gone');
  const remote = repaired.knowledge?.[0];
  assert.equal(remote?.source?.kind, 'git');
  assert.equal(remote?.source?.url, 'https://example.com/org/handbook.git');
  assert.equal(remote?.source?.ref, 'main');
  assert.equal(remote?.source?.username, undefined, 'a user name only applies to WebDAV');
  assert.equal(remote?.syncedAt, '2026-01-02T00:00:00.000Z');
  assert.equal(remote?.fileCount, 12, 'a file count is a whole number');
  assert.equal(repaired.knowledge?.[1].source, undefined, 'an unknown kind is dropped, the folder stays');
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

test('normalizeConfig keeps the pointer glide on for a config written before the flag existed', () => {
  // A DesktopConfig from an older build carries no pointerGlide at all, and the glide is the
  // visible half of a click — an upgrade must not silently revert to the invisible jump.
  const raw = configWith([{ id: 'first', label: 'First', provider: 'openai', model: 'gpt-4o' }]);
  delete (raw.desktop as { pointerGlide?: boolean }).pointerGlide;
  assert.equal(normalizeConfig(raw).desktop.pointerGlide, true);

  const off = { ...defaultConfig(), desktop: { ...defaultConfig().desktop, pointerGlide: false } };
  assert.equal(normalizeConfig(off).desktop.pointerGlide, false, 'an explicit off is respected');
});

test('normalizeConfig keeps the desktop marker on for a config written before the flag existed', () => {
  // The marker is the desktop counterpart of the browser cursor: without it a click on an
  // upgraded install is the same teleport nobody can see coming.
  const raw = configWith([{ id: 'first', label: 'First', provider: 'openai', model: 'gpt-4o' }]);
  delete (raw.desktop as { pointerMarker?: boolean }).pointerMarker;
  assert.equal(normalizeConfig(raw).desktop.pointerMarker, true);

  const off = { ...defaultConfig(), desktop: { ...defaultConfig().desktop, pointerMarker: false } };
  assert.equal(normalizeConfig(off).desktop.pointerMarker, false, 'an explicit off is respected');
});

test('normalizeConfig gives an older config a portal block it can turn on', () => {
  const raw = configWith([{ id: 'first', label: 'First', provider: 'openai', model: 'gpt-4o' }]);
  delete (raw as Partial<BeeCodeConfig>).portal;
  const portal = normalizeConfig(raw).portal;
  assert.equal(portal.enabled, false, 'the portal is opt-in');
  assert.equal(portal.origin, 'https://enter.ne1.dev');
  assert.equal(portal.presetId, 'portal');
});

test('normalizeConfig repairs a portal origin fetch could not call', () => {
  const raw = {
    ...defaultConfig(),
    portal: {
      enabled: true,
      origin: 'enter.ne1.dev/',
      email: '  you@beesuite.app  ',
      presetId: 'portal',
    },
  };
  const portal = normalizeConfig(raw).portal;
  assert.equal(portal.enabled, true);
  assert.equal(portal.origin, 'https://enter.ne1.dev');
  assert.equal(portal.email, 'you@beesuite.app');

  const junk = { ...defaultConfig(), portal: { ...defaultConfig().portal, origin: 'ftp://x.test' } };
  assert.equal(normalizeConfig(junk).portal.origin, 'https://enter.ne1.dev');

  const spaced = { ...defaultConfig(), portal: { ...defaultConfig().portal, presetId: 'has space' } };
  assert.equal(normalizeConfig(spaced).portal.presetId, 'portal');
});

test('normalizeConfig defaults and clamps the reply verbosity', () => {
  const raw = configWith([{ id: 'first', label: 'First', provider: 'openai', model: 'gpt-4o' }]);
  delete (raw.agent as { verbosity?: number }).verbosity;
  assert.equal(normalizeConfig(raw).agent.verbosity, 3, 'an old config lands on balanced');

  const high = { ...defaultConfig(), agent: { ...defaultConfig().agent, verbosity: 99 } };
  assert.equal(normalizeConfig(high as BeeCodeConfig).agent.verbosity, 5);
});

test('normalizeConfig defaults developer mode off and preserves it when set', () => {
  const raw = configWith([{ id: 'first', label: 'First', provider: 'openai', model: 'gpt-4o' }]);
  delete (raw.features as { developerMode?: boolean }).developerMode;
  assert.equal(normalizeConfig(raw).features.developerMode, false);

  const on = { ...defaultConfig(), features: { ...defaultConfig().features, developerMode: true } };
  assert.equal(normalizeConfig(on).features.developerMode, true);
});
test('normalizeConfig keeps every media capability off by default', () => {
  const base = defaultConfig();
  assert.equal('experimentalMedia' in base.features, false, 'the retired master switch is gone');
  assert.equal(base.media.asr.enabled, false);
  assert.equal(base.media.tts.enabled, false);
  assert.equal(base.media.image.enabled, false);
  assert.equal(base.media.video.enabled, false);
  assert.equal(base.media.outputDir, '');
  assert.equal(base.media.videoPollSeconds, 5);
  assert.equal(base.media.videoTimeoutSeconds, 600);

  const raw = configWith([{ id: 'first', label: 'First', provider: 'openai', model: 'gpt-4o' }]);
  delete (raw as { media?: unknown }).media;
  const normalized = normalizeConfig(raw);
  assert.equal(normalized.media.asr.enabled, false);
});

test('normalizeConfig drops the retired experimentalMedia master switch', () => {
  // A profile written while the feature was still experimental carries the flag. Reading it
  // must not resurrect anything, and the next save writes the config without it.
  const raw = {
    ...defaultConfig(),
  };
  const normalized = normalizeConfig(raw as unknown as BeeCodeConfig);
  assert.equal('experimentalMedia' in normalized.features, false, 'the master switch is dropped');
  assert.equal(
    normalized.media.asr.enabled,
    false,
    'and it turns on no capability on the way out',
  );
});

test('normalizeConfig trims media settings and drops the ones that are not set', () => {
  const raw = {
    ...defaultConfig(),
    media: {
      asr: { enabled: true, presetId: '  first  ', model: ' whisper-1 ' },
      tts: { enabled: 'yes' },
      image: {},
      video: { enabled: true, presetId: '', model: '', voice: '  ' },
      outputDir: '  generated  ',
      videoPollSeconds: 0,
      videoTimeoutSeconds: 999999,
    },
  };
  const media = normalizeConfig(raw as unknown as BeeCodeConfig).media;
  assert.deepEqual(media.asr, { enabled: true, presetId: 'first', model: 'whisper-1' });
  assert.deepEqual(media.tts, { enabled: false }, 'a non-boolean switch leaves the capability off');
  assert.deepEqual(media.image, { enabled: false });
  assert.deepEqual(media.video, { enabled: true }, 'blank strings are dropped, not stored empty');
  assert.equal(media.outputDir, 'generated');
  assert.equal(media.videoPollSeconds, 1, 'a poll interval of zero would spin');
  assert.equal(media.videoTimeoutSeconds, 3600, 'the wait is capped at an hour');
});

test('normalizeConfig folds a legacy local:kokoro preset into the tts engine switch', () => {
  const base = defaultConfig();
  const withTts = (tts: Record<string, unknown>) =>
    normalizeConfig({
      ...base,
      media: { ...base.media, tts: { enabled: true, ...tts } },
    } as unknown as BeeCodeConfig).media.tts;

  assert.deepEqual(
    withTts({ presetId: LOCAL_KOKORO_MEDIA_PRESET }),
    { enabled: true, presetId: LOCAL_MEDIA_PRESET, localEngine: 'kokoro' },
    'the preset id a pre-switch build wrote still buys Kokoro',
  );
  assert.deepEqual(
    withTts({ presetId: LOCAL_MEDIA_PRESET, localEngine: 'kokoro' }),
    { enabled: true, presetId: LOCAL_MEDIA_PRESET, localEngine: 'kokoro' },
  );
  assert.deepEqual(
    withTts({ presetId: LOCAL_KOKORO_MEDIA_PRESET, localEngine: 'piper' }),
    { enabled: true, presetId: LOCAL_MEDIA_PRESET, localEngine: 'piper' },
    'the switch wins over the old id, so turning Kokoro back off is possible',
  );
  assert.deepEqual(
    withTts({ presetId: LOCAL_MEDIA_PRESET, localEngine: 'siri' }),
    { enabled: true, presetId: LOCAL_MEDIA_PRESET },
    'an engine nobody ships is dropped rather than stored',
  );
});


test('normalizeConfig moves the removed PowerShell driver to the helper', () => {
  const saved = { ...defaultConfig(), desktop: { ...defaultConfig().desktop, driver: 'windows' } };
  const result = normalizeConfig(saved as unknown as ReturnType<typeof defaultConfig>);
  assert.equal(result.desktop.driver, 'helper');
});
