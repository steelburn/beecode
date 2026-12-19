import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentInfo } from '../shared/protocol';
import { defaultConfig } from '../shared/defaults';
import { galleryCollectionPrompt } from './galleryPanel';
import { mediaSettingsRows, usableAgents } from './panels';

/**
 * The Subagents tab lists what the loop can delegate to *right now*: an agent has to be
 * installed (on PATH) and enabled in Settings. `available` is the service's verdict on
 * both, so the panel filters on it instead of re-deriving the rule from `detail` text —
 * that is how unticked-but-installed and ticked-but-missing agents both stayed listed.
 */
function agent(id: string, available: boolean, detail: string): AgentInfo {
  return { id, label: id, kind: 'cli', available, detail } as AgentInfo;
}

test('usableAgents keeps installed + enabled agents and drops everything else', () => {
  const agents = [
    agent('opencode', true, '1.19.0'),
    agent('claude', false, 'claude not found on PATH'),
    agent('codex', false, 'found on PATH — enable it to delegate'),
  ];
  assert.deepEqual(
    usableAgents(agents).map((entry) => entry.id),
    ['opencode'],
  );
});

test('usableAgents keeps the internal runner, which is available without a probe', () => {
  const agents = [
    { id: 'internal', label: 'beeCode internal', kind: 'internal', available: true } as AgentInfo,
    agent('opencode', false, 'found on PATH — enable it to delegate'),
  ];
  assert.deepEqual(
    usableAgents(agents).map((entry) => entry.id),
    ['internal'],
  );
  assert.deepEqual(usableAgents([]), []);
});

test('a collection install states how many skills it writes, and which ones', () => {
  assert.equal(
    galleryCollectionPrompt('Design pack', 2, ['skills/web-design/SKILL.md', 'skills/motion/SKILL.md']),
    'Design pack writes 2 skills (web-design, motion) — nothing has been written yet.',
  );
  // Long packs list the first three and no more: the count carries the rest.
  assert.equal(
    galleryCollectionPrompt('Big pack', 12, ['a/SKILL.md', 'b/SKILL.md', 'c/SKILL.md', 'd/SKILL.md']),
    'Big pack writes 12 skills (a, b, c, …) — nothing has been written yet.',
  );
  // A pack whose links went stale says so instead of quietly installing a fraction of it.
  assert.equal(
    galleryCollectionPrompt('Dotnet pack', 1, ['plugins/dotnet-ai/skills/technology-selection/SKILL.md'], 5),
    'Dotnet pack writes 1 skill (technology-selection) — nothing has been written yet. 4 of the 5 members it lists are gone from the repo.',
  );
});

/**
 * The Media (experimental) card is the only UI for the media tools, so what it draws has to
 * follow the service's own gate (docs/experimental-media.md): no rows while the master
 * switch is off, and a row is only really live when its capability is on and its preset
 * still exists in `models`.
 */
test('the Media (experimental) card draws its rows from the config', () => {
  const base = defaultConfig();
  assert.equal(base.features.experimentalMedia, false, 'the feature ships off');
  assert.deepEqual(
    mediaSettingsRows(base),
    [],
    'with the feature off the card has no capability rows to draw',
  );

  const config = {
    ...base,
    features: { ...base.features, experimentalMedia: true },
    models: [
      { id: 'preset-a', label: 'Preset A', provider: 'openai' as const, model: 'gpt-4o-mini' },
      { id: 'preset-b', label: '', provider: 'openai' as const, model: 'whisper-1' },
    ],
    media: {
      ...base.media,
      asr: { ...base.media.asr, enabled: true, presetId: 'preset-a' },
      tts: { ...base.media.tts, enabled: true, presetId: 'gone-preset' },
      image: { ...base.media.image, enabled: false, presetId: 'preset-b' },
    },
  };
  const rows = mediaSettingsRows(config);
  assert.deepEqual(
    rows.map((row) => [row.id, row.tool]),
    [
      ['asr', 'media_transcribe'],
      ['tts', 'media_speak'],
      ['image', 'media_image'],
      ['video', 'media_video'],
    ],
  );
  assert.deepEqual(
    rows[0].presetOptions,
    [
      { value: '', label: '— none —' },
      { value: 'preset-a', label: 'Preset A' },
      { value: 'preset-b', label: 'preset-b' },
    ],
    'the dropdown offers every model, falling back to the id when a preset has no label',
  );
  assert.equal(rows[0].live, true, 'switched on and its preset resolves');
  assert.equal(rows[0].warning, undefined, 'a live row has nothing to warn about');
  assert.equal(rows[1].live, false, 'a preset that is no longer in models registers no tool');
  assert.equal(rows[1].presetId, 'gone-preset', 'the dangling id is still shown, not silently blanked');
  assert.ok(
    rows[1].presetOptions.some((o) => o.value === 'gone-preset' && /missing/.test(o.label)),
    'and it is an option, so the dropdown can show what the warning names',
  );
  assert.ok(
    rows[0].presetOptions.every((o) => o.value !== 'gone-preset'),
    'a live row is not offered another row’s dangling preset',
  );
  assert.match(
    rows[1].warning ?? '',
    /"gone-preset" is no longer in Models/,
    'an inert row names the preset it lost — the switch alone would promise a tool',
  );
  assert.equal(rows[2].live, false, 'the capability is switched off');
  assert.equal(rows[2].warning, undefined, 'nothing to warn about while the switch is off');
  assert.equal(rows[3].presetId, '', 'an unset preset is the empty choice');

  const noPreset = mediaSettingsRows({
    ...config,
    media: { ...config.media, video: { ...config.media.video, enabled: true } },
  });
  assert.match(
    noPreset[3].warning ?? '',
    /No preset selected/,
    'ticked with no preset is the other way a row goes inert',
  );
});

test('reading the Media card rows leaves the config untouched', () => {
  // renderSettings paints from a draft, and repainting happens on every toggle: deriving the
  // rows has to be pure, or the state would feed back into the config being edited.
  const base = defaultConfig();
  const config = {
    ...base,
    features: { ...base.features, experimentalMedia: true },
    models: [{ id: 'preset-a', label: 'Preset A', provider: 'openai' as const, model: 'gpt-4o-mini' }],
  };
  const rows = mediaSettingsRows(config);
  assert.equal(rows[0].live, false);
  assert.equal(rows[0].warning, undefined, 'an unticked row is inert on purpose, so it is quiet');
  assert.equal(config.media.asr.enabled, false, 'the card never edits the config it was handed');
});
