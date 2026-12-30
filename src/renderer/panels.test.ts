import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentInfo, AppRule, DesktopAction, MediaCapabilityConfig, PolicyDocument } from '../shared/protocol';
import type { ModelModalities } from '../shared/modelCapability';
import { defaultConfig } from '../shared/defaults';
import { LOCAL_KOKORO_MEDIA_PRESET, LOCAL_MEDIA_PRESET } from '../shared/mediaToolchain';
import { galleryCollectionPrompt } from './galleryPanel';
import {
  adoptAgentCatalogue,
  adoptAgentsDraft,
  adoptSettingsDraft,
  applyMediaModel,
  clearSettingsDraft,
  mediaModelsFor,
  mediaModelsNote,
  mediaProbeKey,
  mediaSettingsRows,
  newAgentsDraft,
  resetAgentsDraft,
  settingsDraftHasWork,
  settingsDraftMoved,
  settingsNoteIsDirty,
  usableAgents,
} from './panels';
import { policyTitlePatternRefusal } from './permissionsPanel';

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
 * The Media card is the only UI for the media tools, so what it draws has to follow the
 * service's own gate (docs/media.md): a row is only really live when its capability is on
 * and its preset still exists in `models`. Nothing is hidden behind a master switch.
 */
test('the Media card draws its rows from the config', () => {
  const base = defaultConfig();
  assert.deepEqual(
    mediaSettingsRows(base).map((row) => row.live),
    [false, false, false, false],
    'every capability ships off, and the card still draws a row for each of them',
  );

  const config = {
    ...base,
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
      { value: 'local', label: 'Local (this machine — no endpoint, no key)' },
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
  assert.ok(
    rows[0].presetOptions.some((option) => option.value === 'local'),
    'speech can be pointed at this machine instead of an endpoint',
  );
  assert.ok(
    rows[2].presetOptions.every((option) => option.value !== 'local'),
    'whisper and piper say nothing about an image, so image generation is not offered them',
  );
  const localConfig = {
    ...config,
    media: {
      ...config.media,
      asr: { ...config.media.asr, enabled: true, presetId: 'local' },
    },
  };
  const localRows = mediaSettingsRows(localConfig);
  assert.equal(localRows[0].live, true, 'the local provider needs no preset in models to be live');
  assert.deepEqual(
    localRows[0].presetOptions.filter((option) => option.value === 'local'),
    [{ value: 'local', label: 'Local (this machine — no endpoint, no key)' }],
    'the local provider is offered once — a second "(missing)" entry would be the one the dropdown shows',
  );
  assert.ok(
    localRows[0].presetOptions.every((option) => !/missing/.test(option.label)),
    'a working local provider is not labelled missing',
  );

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
    models: [{ id: 'preset-a', label: 'Preset A', provider: 'openai' as const, model: 'gpt-4o-mini' }],
  };
  const rows = mediaSettingsRows(config);
  assert.equal(rows[0].live, false);
  assert.equal(rows[0].warning, undefined, 'an unticked row is inert on purpose, so it is quiet');
  assert.equal(config.media.asr.enabled, false, 'the card never edits the config it was handed');
});

test('the model field is a dropdown of the provider models with an override beside it', () => {
  const base = defaultConfig();
  const config = {
    ...base,
    models: [{ id: 'preset-a', label: 'Preset A', provider: 'openai' as const, model: 'gpt-4o-mini' }],
    media: {
      ...base.media,
      asr: { ...base.media.asr, enabled: true, presetId: 'preset-a', model: 'whisper-1' },
      tts: { ...base.media.tts, enabled: true, presetId: 'preset-a', model: 'piper-en-us' },
      image: { ...base.media.image, enabled: true, presetId: 'preset-a' },
    },
  };
  // what `models.list` answered for preset-a: one endpoint, every kind of model it serves
  const reported = {
    'preset-a': {
      models: [
        'gpt-4o-mini',
        'text-embedding-3-small',
        'whisper-1',
        'gpt-4o-transcribe',
        'tts-1',
        'gpt-4o-mini-tts',
        'dall-e-3',
        'gpt-image-1',
        'sora-2',
      ],
    },
  };
  const rows = mediaSettingsRows(config, reported);
  assert.deepEqual(
    rows.map((row) => row.models),
    [
      ['whisper-1', 'gpt-4o-transcribe'],
      ['tts-1', 'gpt-4o-mini-tts'],
      ['dall-e-3', 'gpt-image-1'],
      [],
    ],
    'each row offers the ids the endpoint advertises for that kind of model — no chat models',
  );
  const [asr, tts, , video] = rows;
  assert.equal(asr.modelChoice, 'whisper-1', 'a model the endpoint reports selects in the dropdown');
  assert.equal(asr.modelCustom, '', 'and leaves the override input empty');
  assert.equal(asr.defaultModel, 'gpt-4o-mini', 'the row names the model the preset would use');
  assert.equal(tts.modelChoice, 'custom', 'a model the endpoint does not report is the override');
  assert.equal(tts.modelCustom, 'piper-en-us', 'carried by the text input, not hidden in a blank select');
  assert.equal(video.modelChoice, '', 'no model at all is the preset default');
  assert.equal(video.defaultModel, '', 'and an unset preset leaves nothing to name');
  assert.deepEqual(
    video.models,
    [],
    'a row with no preset has no endpoint to ask, so it offers no list',
  );
  assert.deepEqual(
    rows[2].models,
    ['dall-e-3', 'gpt-image-1'],
    'a row whose preset the endpoint answered for does',
  );

  // Before the probe answers there is no list: the configured id must still be shown, as
  // the override, rather than a dropdown that silently says "preset default".
  const [asrOnly] = mediaSettingsRows(config);
  assert.deepEqual(asrOnly.models, [], 'nothing advertised yet means no dropdown options');
  assert.equal(asrOnly.modelChoice, 'custom', 'so a configured model is the override for now');
  assert.equal(asrOnly.modelCustom, 'whisper-1', 'and it is visible in the box');
});

test('mediaModelsFor narrows one endpoint list to one capability', () => {
  const advertised = [
    'gpt-4o-mini',
    'whisper-1',
    'gpt-4o-transcribe',
    'tts-1',
    'gpt-4o-mini-tts',
    'dall-e-3',
    'gpt-image-1',
    'sora-2',
    'sora-2-pro',
    'whisper-1',
  ];
  assert.deepEqual(
    mediaModelsFor('asr', advertised),
    ['whisper-1', 'gpt-4o-transcribe'],
    'provider order kept, the repeated id appears once',
  );
  assert.deepEqual(mediaModelsFor('tts', advertised), ['tts-1', 'gpt-4o-mini-tts']);
  assert.deepEqual(mediaModelsFor('image', advertised), ['dall-e-3', 'gpt-image-1']);
  assert.deepEqual(mediaModelsFor('video', advertised), ['sora-2', 'sora-2-pro']);
  assert.deepEqual(
    mediaModelsFor('asr', ['gpt-4o-mini', 'text-embedding-3-small']),
    [],
    'a chat-only endpoint offers this capability nothing',
  );
  assert.deepEqual(mediaModelsFor('asr', []), [], 'an endpoint that lists nothing offers nothing');
});

test('mediaModelsFor finds the audio models an OpenRouter-shaped catalogue declares', () => {
  // OpenRouter names its audio models like its chat models, so no id pattern of ours matches:
  // what the catalogue declares about a model is the only thing that says it can listen or speak.
  const advertised = [
    'google/gemini-2.5-flash-lite',
    'openai/gpt-audio',
    'openai/gpt-audio-mini',
    'google/lyria-3-clip-preview',
    'deepseek/deepseek-chat',
  ];
  const modalities: Record<string, ModelModalities> = {
    'google/gemini-2.5-flash-lite': {
      input: ['text', 'image', 'file', 'audio', 'video'],
      output: ['text'],
    },
    'openai/gpt-audio': { input: ['text', 'audio'], output: ['text', 'audio'] },
    'openai/gpt-audio-mini': { input: ['text', 'audio'], output: ['text', 'audio'] },
    'google/lyria-3-clip-preview': { input: ['text', 'image'], output: ['text', 'audio'] },
  };

  assert.deepEqual(
    mediaModelsFor('asr', advertised, modalities),
    ['google/gemini-2.5-flash-lite', 'openai/gpt-audio', 'openai/gpt-audio-mini'],
    'audio in — and not the clip model, which produces audio but takes none',
  );
  assert.deepEqual(
    mediaModelsFor('tts', advertised, modalities),
    ['openai/gpt-audio', 'openai/gpt-audio-mini', 'google/lyria-3-clip-preview'],
    'audio out, in the order the endpoint listed them',
  );
  assert.deepEqual(
    mediaModelsFor('asr', advertised),
    [],
    'without the catalogue report the id pattern is all there is, and it matches none of them',
  );
  assert.equal(
    mediaModelsNote('asr', advertised, undefined, modalities),
    '3 of the 5 models this endpoint advertises',
    'the note counts the same matches the dropdown offers',
  );
});

test('mediaModelsFor lets a declared modality overrule a name that only looks like the family', () => {
  // Ids the modality-filtered listings add: `flux` also names video models, and `kling` sits
  // inside `thinkingmachines/inkling`.
  const advertised = [
    'black-forest-labs/flux-3-image',
    'black-forest-labs/flux-3-1-video',
    'thinkingmachines/inkling',
    'google/veo-4',
  ];
  const modalities: Record<string, ModelModalities> = {
    'black-forest-labs/flux-3-image': { input: ['text'], output: ['image'] },
    'black-forest-labs/flux-3-1-video': { input: ['text', 'image'], output: ['video'] },
    'thinkingmachines/inkling': { input: ['text', 'image', 'audio'], output: ['text'] },
  };

  assert.deepEqual(
    mediaModelsFor('image', advertised, modalities),
    ['black-forest-labs/flux-3-image'],
    'a video model named flux is not an image model',
  );
  assert.deepEqual(
    mediaModelsFor('video', advertised, modalities),
    ['black-forest-labs/flux-3-1-video', 'google/veo-4'],
    '`kling` no longer reaches into `inkling`',
  );
});

test('mediaSettingsRows ranks a modality-matched model above the preset default', () => {
  const base = defaultConfig();
  const config = {
    ...base,
    models: [
      {
        id: 'openrouter',
        label: 'OpenRouter',
        provider: 'openai-compatible' as const,
        model: 'anthropic/claude-sonnet-4.5',
        baseUrl: 'https://openrouter.ai/api/v1',
        login: 'openrouter' as const,
      },
    ],
    media: {
      ...base.media,
      asr: { ...base.media.asr, enabled: true, presetId: 'openrouter' },
    },
  };
  const rows = mediaSettingsRows(config, {
    openrouter: {
      models: ['google/gemini-2.5-flash-lite', 'deepseek/deepseek-chat'],
      modalities: {
        'google/gemini-2.5-flash-lite': {
          input: ['text', 'image', 'file', 'audio', 'video'],
          output: ['text'],
        },
      },
    },
  });
  assert.deepEqual(
    rows.find((row) => row.id === 'asr')?.models,
    ['google/gemini-2.5-flash-lite'],
    'a chat model with a sound-alike id is not offered for transcription',
  );
});

test('mediaModelsNote says where the list came from, or why it is empty', () => {
  assert.equal(
    mediaModelsNote('asr', undefined),
    '',
    'nothing to say before the endpoint has answered',
  );
  assert.equal(
    mediaModelsNote('asr', ['gpt-4o-mini', 'whisper-1']),
    '1 of the 2 models this endpoint advertises',
    'says how much of the endpoint list the dropdown got',
  );
  assert.match(
    mediaModelsNote('asr', ['gpt-4o-mini', 'tts-1']),
    /none of the 2 models this endpoint advertises look like speech to text/,
    'a list without speech models says so instead of looking broken',
  );
  assert.match(
    mediaModelsNote('image', []),
    /advertised no models/,
    'an endpoint that listed nothing says that',
  );
  assert.equal(
    mediaModelsNote('asr', [], 'no endpoint answered'),
    'no endpoint answered',
    'a failed probe keeps the warning the service gave',
  );
});

test('applyMediaModel: the override wins, an empty one falls back to the dropdown', () => {
  const capability: MediaCapabilityConfig = { enabled: true };
  applyMediaModel(capability, { choice: 'whisper-1', custom: '  whisper-large-v3  ' });
  assert.equal(capability.model, 'whisper-large-v3', 'a typed override beats the dropdown');
  applyMediaModel(capability, { choice: 'tts-1-hd', custom: '' });
  assert.equal(capability.model, 'tts-1-hd', 'clearing the override falls back to the selection');
  applyMediaModel(capability, { choice: 'custom', custom: '   ' });
  assert.equal(capability.model, undefined, 'an empty override on custom is the preset default');
  assert.equal('model' in capability, false, 'preset default leaves the field out, not blank');
  applyMediaModel(capability, { choice: '', custom: 'gpt-image-1' });
  assert.equal(capability.model, 'gpt-image-1', 'typing an override needs no dropdown pick first');
});

/**
 * Saving repaints Settings from the persisted config (`saveConfig` -> `renderPanels`) and
 * the dialog used to build a fresh draft there, so an edit made while the save was in
 * flight was thrown away the moment it landed — and the closure that opened the dialog
 * then painted its own draft back over the new DOM, showing "saved ✓" over a config.json
 * that disagreed. The draft therefore lives outside the render: these are its rules.
 */
test('an unsaved Settings draft is kept across the repaint a save triggers', () => {
  const config = defaultConfig();
  const opened = adoptSettingsDraft(undefined, config);
  assert.equal(opened.dirty, false, "a fresh draft has nothing to lose");

  // the user ticks a capability while `config.set` is on its way
  opened.draft.media.asr.enabled = true;
  assert.equal(settingsNoteIsDirty('unsaved changes'), true, "an edit note marks it dirty");
  opened.dirty = true;

  // the save resolves with the payload as it was sent — the tick is not in it
  const repainted = adoptSettingsDraft(opened, config);
  assert.equal(repainted.draft.media.asr.enabled, true, "the edit survives the repaint");
  assert.equal(repainted.dirty, true, "and the page still knows it is unsaved");
  assert.equal(repainted, opened, "one draft object, so both closures paint the same thing");
});

test('a clean draft is rebuilt from the config, so an outside change reaches the page', () => {
  const config = defaultConfig();
  const opened = adoptSettingsDraft(undefined, config);
  const saved = {
    ...config,
    media: { ...config.media, asr: { ...config.media.asr, enabled: true } },
  };
  const repainted = adoptSettingsDraft(opened, saved);
  assert.notEqual(repainted.draft, opened.draft, "a clean draft is not cached");
  assert.equal(repainted.draft.media.asr.enabled, true, "the newer config wins");
  assert.equal(repainted.dirty, false);
});

test('the Settings draft is a copy, and closing the dialog drops it', () => {
  const config = defaultConfig();
  const held = adoptSettingsDraft(undefined, config);
  held.draft.media.asr.enabled = true;
  held.draft.models.push({ id: "x", label: "X", provider: "openai", model: "m" });
  assert.equal(config.media.asr.enabled, false, "the config handed in is never edited");
  assert.deepEqual(config.models, [], "not even through a nested array");

  clearSettingsDraft();
  const reopened = adoptSettingsDraft(undefined, config);
  assert.equal(reopened.draft.media.asr.enabled, false, "Cancel takes the edits with it");
});

/**
 * "+ Add model" pushes a card with no model name. normalizeConfig drops such a preset, so the
 * config the service returns cannot carry it and only the draft holds it. Treating that as an
 * unsaved edit armed the autosave, and an autosave on a draft that can never be written is a
 * loop: save, repaint, 'unsaved changes', save again — the Models page kept reloading its
 * model list and the card never got as far as a model name.
 */
test('an unfinished card keeps the draft without making it unsaved', () => {
  const config = defaultConfig();
  const opened = adoptSettingsDraft(undefined, config);
  opened.draft.models.push({
    id: "custom",
    label: "Custom model",
    provider: "openai-compatible",
    model: "",
  });
  assert.equal(settingsDraftHasWork(opened), true, "the card is work a save cannot carry");
  assert.equal(opened.dirty, false, "and nothing is unsaved: the autosave must not be armed");

  const repainted = adoptSettingsDraft(opened, config);
  assert.equal(repainted, opened, "the repaint keeps the card");
  assert.equal(repainted.draft.models.length, 1, "so it is still there to be filled in");
});

test('a typed key keeps the draft too, and stops keeping it once it is gone', () => {
  const config = defaultConfig();
  const opened = adoptSettingsDraft(undefined, config);
  opened.keys = { custom: "sk-typed" };
  assert.equal(settingsDraftHasWork(opened), true, "a typed key only lives in the draft");
  assert.equal(adoptSettingsDraft(opened, config), opened, "so it survives a repaint");

  opened.keys = {};
  assert.equal(settingsDraftHasWork(opened), false, "with the key sent there is nothing to keep");
  assert.notEqual(adoptSettingsDraft(opened, config), opened, "the draft is rebuilt from config");
});

test('a save in flight says what it did not carry', () => {
  const config = defaultConfig();
  const { draft } = adoptSettingsDraft(undefined, config);
  const sent = JSON.stringify(draft);
  assert.equal(settingsDraftMoved(sent, draft), false, "nothing moved: saved ✓ is the truth");

  draft.media.asr.enabled = true;
  assert.equal(
    settingsDraftMoved(sent, draft),
    true,
    "an edit made during the flight is not in the payload, so the note must not claim it is",
  );
});

test('only an edit note marks the draft dirty', () => {
  for (const text of [
    "unsaved changes",
    "unsaved changes — press Save",
    "portal signed in — unsaved changes",
  ]) {
    assert.equal(settingsNoteIsDirty(text), true, text);
  }
  for (const text of [
    "saving…",
    "saved ✓",
    "saved ✓ — newer edits are not saved yet",
    "saved ✓ — except the new model, which needs a model name",
    "save failed: boom",
    "workspace saved ✓",
    "",
  ]) {
    assert.equal(settingsNoteIsDirty(text), false, text);
  }
});

/* ------------------------------------------------------------ agents draft */

const cliAgent = (id: string, enabled: boolean): AgentInfo => ({
  id,
  label: id,
  kind: 'cli',
  available: true,
  command: id,
  enabled,
});

test('the agents draft outlives the render, so a tick in flight survives a repaint', () => {
  const catalogue = [cliAgent('claude', false), cliAgent('codex', true)];
  const opened = adoptAgentsDraft(undefined, catalogue);
  assert.equal(opened.on.get('claude'), false);
  assert.equal(opened.on.get('codex'), true);

  // The tick, then the repaint that carries the catalogue the probe last answered.
  opened.version += 1;
  opened.on.set('claude', true);
  const repainted = adoptAgentsDraft(opened, catalogue);
  assert.equal(repainted, opened, 'one draft, so every closure paints the same thing');
  assert.equal(repainted.on.get('claude'), true, 'the tick survives the repaint');
});

test('a CLI that turns up later gets a starting value, a choice already made is kept', () => {
  const opened = adoptAgentsDraft(undefined, [cliAgent('claude', false)]);
  opened.on.set('claude', true);
  const repainted = adoptAgentsDraft(opened, [cliAgent('claude', false), cliAgent('gemini', true)]);
  assert.equal(repainted.on.get('gemini'), true, 'the newcomer comes from the catalogue');
  assert.equal(repainted.on.get('claude'), true, 'the click is not overwritten');
});

test('a detect answers only for the clicks nobody has superseded', () => {
  const draft = adoptAgentsDraft(undefined, [cliAgent('claude', false)]);
  const stamp = draft.version;
  draft.on.set('claude', true);
  draft.version += 1;
  // The probe ran before the tick, so its answer must not undo it.
  assert.equal(adoptAgentCatalogue(draft, [cliAgent('claude', false)], stamp), false);
  assert.equal(draft.on.get('claude'), true);
  // With no click in the meantime the answer is the truth.
  assert.equal(adoptAgentCatalogue(draft, [cliAgent('claude', false)], draft.version), true);
  assert.equal(draft.on.get('claude'), false);
});

test('a custom command the probe reports is folded out of the pending list', () => {
  const draft = adoptAgentsDraft(undefined, [cliAgent('claude', false)]);
  draft.extra.push({ id: 'my-agent', label: 'my-agent', command: 'C:\\tools\\my-agent.cmd', args: [], enabled: true, custom: true });
  adoptAgentCatalogue(draft, [cliAgent('claude', false), cliAgent('my-agent', true)], draft.version);
  assert.deepEqual(draft.extra, [], 'it is a catalogue row now, and would be saved twice');
});

test('closing the dialog drops the edits but keeps the save queue', () => {
  const draft = adoptAgentsDraft(undefined, [cliAgent('claude', false)]);
  draft.on.set('claude', true);
  draft.version = 7;
  const queue = Promise.resolve();
  draft.queue = queue;
  resetAgentsDraft(draft);
  assert.equal(draft.seeded, false);
  // Reopening re-reads the catalogue: the unsaved tick is gone, like Cancel.
  const reopened = adoptAgentsDraft(draft, [cliAgent('claude', false)]);
  assert.equal(reopened.on.get('claude'), false);
  assert.equal(reopened.version, 7, 'a save still in flight cannot overlap the next one');
  assert.equal(reopened.queue, queue);
  assert.equal(newAgentsDraft().seeded, false, 'and a fresh draft starts empty');
});

/**
 * The Media card remembers what an endpoint advertised, so a save does not empty the
 * dropdown it just filled. That memory has to follow the fields the answer depends on: the
 * provider a preset runs on is added, pointed elsewhere or signed in to afterwards, and the
 * media rows must then ask again instead of showing the answer to an older question.
 */
test('the media probe cache key follows what the endpoint would answer', () => {
  const preset = {
    id: 'or',
    label: 'OpenRouter',
    provider: 'openai-compatible' as const,
    model: 'anthropic/claude-sonnet-4.5',
    baseUrl: 'https://openrouter.ai/api/v1',
    login: 'openrouter' as const,
  };
  const key = mediaProbeKey(preset);

  assert.equal(key, mediaProbeKey({ ...preset }), 'a repaint of the same preset reuses the answer');
  assert.notEqual(key, mediaProbeKey({ ...preset, id: 'or-2' }), 'another preset is another key');
  assert.notEqual(
    key,
    mediaProbeKey({ ...preset, baseUrl: 'https://gateway.example/v1' }),
    'another endpoint is another question',
  );
  assert.notEqual(
    key,
    mediaProbeKey({ ...preset, login: undefined }),
    'a preset switched off its sign-in answers differently',
  );
  assert.notEqual(key, mediaProbeKey({ ...preset, apiKeyEnv: 'OR_KEY' }));
  assert.notEqual(key, mediaProbeKey({ ...preset, hasKey: true }), 'a key pasted since then');
});

test('a provider added after the card was built is offered to every capability', () => {
  const base = defaultConfig();
  const openrouter = {
    id: 'openrouter',
    label: 'OpenRouter',
    provider: 'openai-compatible' as const,
    model: 'anthropic/claude-sonnet-4.5',
    baseUrl: 'https://openrouter.ai/api/v1',
    login: 'openrouter' as const,
  };
  const config = {
    ...base,
    models: [openrouter],
    media: {
      ...base.media,
      asr: { ...base.media.asr, enabled: true, presetId: 'openrouter' },
      tts: { ...base.media.tts, enabled: true, presetId: 'openrouter' },
    },
  };

  const rows = mediaSettingsRows(config, {
    openrouter: { models: ['openai/whisper-1', 'openai/gpt-4o-mini-tts'] },
  });
  for (const row of rows) {
    assert.ok(
      row.presetOptions.some((option) => option.value === 'openrouter'),
      `${row.id} offers the newly added provider`,
    );
  }
  assert.deepEqual(rows.find((row) => row.id === 'asr')?.models, ['openai/whisper-1']);
  assert.deepEqual(rows.find((row) => row.id === 'tts')?.models, ['openai/gpt-4o-mini-tts']);
});

test('the Media card offers one local choice per capability — the engine is its own switch', () => {
  const base = defaultConfig();
  const rows = mediaSettingsRows({
    ...base,
  });
  const localOptions = (id: string) =>
    rows.find((row) => row.id === id)?.presetOptions.filter((o) => o.value.startsWith('local')) ?? [];

  assert.deepEqual(
    localOptions('asr').map((o) => o.value),
    [LOCAL_MEDIA_PRESET],
    'transcription has one local engine, so it is offered once',
  );
  assert.deepEqual(
    localOptions('tts').map((o) => o.value),
    [LOCAL_MEDIA_PRESET],
    'speaking offers the same single preset: piper or Kokoro is `localEngine`, not a second id',
  );
  assert.deepEqual(localOptions('image'), [], 'images are never made on this machine');
  assert.deepEqual(localOptions('video'), [], 'neither is video');
});

test('the Media card reports which local engine a tts row speaks with', () => {
  const base = defaultConfig();
  const rowsFor = (media: {
    asr?: Partial<MediaCapabilityConfig>;
    tts?: Partial<MediaCapabilityConfig>;
  }) =>
    mediaSettingsRows({
      ...base,
      media: {
        ...base.media,
        asr: { ...base.media.asr, ...media.asr },
        tts: { ...base.media.tts, ...media.tts },
      },
    });

  const plain = rowsFor({ tts: { enabled: true, presetId: LOCAL_MEDIA_PRESET } });
  assert.equal(
    plain.find((row) => row.id === 'tts')?.localEngine,
    'piper',
    'no switch set means piper, the engine that needs no extra download',
  );

  const kokoro = rowsFor({
    tts: { enabled: true, presetId: LOCAL_MEDIA_PRESET, localEngine: 'kokoro' },
  });
  assert.equal(kokoro.find((row) => row.id === 'tts')?.localEngine, 'kokoro');

  // A config written before the switch named the engine in the preset id.
  const legacy = rowsFor({ tts: { enabled: true, presetId: LOCAL_KOKORO_MEDIA_PRESET } });
  assert.equal(legacy.find((row) => row.id === 'tts')?.localEngine, 'kokoro');

  // Nothing local about an endpoint preset, and transcription has no engine at all.
  const remote = rowsFor({
    tts: { enabled: true, presetId: 'preset-a' },
    asr: { enabled: true, presetId: LOCAL_MEDIA_PRESET },
  });
  assert.equal(remote.find((row) => row.id === 'tts')?.localEngine, undefined);
  assert.equal(remote.find((row) => row.id === 'asr')?.localEngine, undefined);
});

test('a policy draft whose window title pattern does not compile is refused before it is saved', () => {
  const rule = (windowTitlePattern?: string): AppRule => ({
    id: 'mytool',
    name: 'My tool',
    exe: ['mytool.exe'],
    actions: ['read'] as DesktopAction[],
    ...(windowTitlePattern === undefined ? {} : { windowTitlePattern }),
  });
  const draft = (allowedApps: AppRule[]): PolicyDocument => ({ allowedApps }) as PolicyDocument;

  assert.equal(policyTitlePatternRefusal(draft([rule()])), '', 'a rule with no pattern is fine');
  assert.equal(policyTitlePatternRefusal(draft([rule('^My tool — .*$')])), '', 'a valid pattern is fine');

  const reason = policyTitlePatternRefusal(draft([rule('(')]));
  assert.match(reason, /mytool/, 'the message names the rule');
  assert.ok(reason.includes('"("'), 'the message names the pattern that does not compile');
  assert.match(reason, /Fix it in policy\.json/);
});
