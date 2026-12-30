import { dropHistory, historyEntries, rebaseChanges, revertChanges } from './configHistory';
import type {
  AgentInfo,
  AgentMode,
  AppRule,
  AuditEntry,
  BeeCodeConfig,
  CliAgentEntry,
  DesktopAction,
  DesktopConfig,
  GalleryDetail,
  GalleryInstallResult,
  GalleryItem,
  GalleryKind,
  GalleryListResult,
  LlmPortalStatus,
  LoginPollResult,
  LoginPrompt,
  LoginProviderId,
  LoginProviderInfo,
  McpServerConfig,
  McpServerStatus,
  MediaVoicePack,
  MemoryListing,
  MemoryNoteInfo,
  ModelPreset,
  PluginInstallResult,
  PolicyDocument,
  ProviderId,
  Schedule,
  ScheduleInput,
  PluginInfo,
  SkillAuthorResult,
  SkillInfo,
  SkillInstallInput,
  SkillReadResult,
  SlateSummary,
  SubagentRunInfo,
  ToolInfo,
  WalletEntryInput,
  WalletEntryView,
  WalletTestResult,
} from '../shared/protocol';
import { parseMcpConfigText, uniqueServerName } from '../shared/mcpSetup';
import { parseSkillInstallCommand } from '../shared/skillCommand';
import { tierForPrefix } from '../shared/shellPolicy';
import { MODE_LABELS } from '../shared/modes';
import { cuaDriverCard, type CuaDriverCallbacks } from './cuaDriverCard';
import { VERBOSITY_MAX, VERBOSITY_MIN, clampVerbosity, verbosityLabel } from '../shared/verbosity';
import { type ChatVerbosityControl, chatVerbosityRow } from './chatVerbosity';
import {
  DESKTOP_ACTIONS,
  type MediaCapability,
  type MediaCapabilityConfig,
} from '../shared/protocol';
import {
  declaresMediaCapability,
  refutesMediaCapability,
  type ModelModalities,
} from '../shared/modelCapability';
import { describeKind, describeSchedule, formatMoment, formatWhen } from '../shared/schedule';
import type { DirectoryPickerOptions, InstalledApp } from '../shared/bridge';
import { clear, h } from './dom';
import { policyEntries, restoredAccess } from './policyHistory';
import { renderWalletCard } from './walletPanel';
import { workspaceGuideList } from './workspaceGuide';
import { providerSignInRow } from './providerSignIn';
import { modelPicker, type ModelProbe } from './modelField';
import type { SearchGroup } from './optionSearch';
import { searchSelect } from './searchSelect';
import {
  LOCAL_MEDIA_PRESET,
  LOCAL_TTS_ENGINES,
  isLocalMediaPreset,
  localTtsEngine,
  type LocalTtsEngine,
} from '../shared/mediaToolchain';
import { asrModelField, type AsrModelCallbacks } from './asrModelPanel';
import { mediaToolchainCard, type MediaToolchainCallbacks } from './mediaToolchainPanel';

export interface PanelCallbacks extends MediaToolchainCallbacks, AsrModelCallbacks, CuaDriverCallbacks {
  savePolicy(next: PolicyDocument): Promise<void>;
  /**
   * Chat verbosity — how much of a turn the Chat tab paints. A display preference beside the
   * colour scheme rather than a config value, so the Agents page applies it on press instead
   * of waiting for Save.
   */
  chat: ChatVerbosityControl;
  /**
   * The voices the installed local TTS voice pack can speak in, or undefined when there is no
   * pack (docs/voice-mode.md). Settings lists them and offers a Hear button for each.
   */
  voicePack?(): MediaVoicePack | undefined;
  /** Say the sample sentence in one voice, so a voice can be picked by ear. */
  auditionVoice?(voice?: string): void;
  /** Safe Wallet: save, forget or try one stored credential (see walletPanel.ts). */
  saveWallet?(input: WalletEntryInput): Promise<void>;
  removeWallet?(id: string): Promise<void>;
  testWallet?(id: string): Promise<WalletTestResult>;
  saveConfig?(next: BeeCodeConfig, options?: { record?: boolean; fromDraft?: boolean }): Promise<void>;
  /** Drop a server through the service, so a stale config snapshot cannot resurrect it. */
  removeMcpServer?(name: string): Promise<void>;
  /** Bounce the background service (Settings → General keeps the only button for it). */
  restartService?(): Promise<{ ok: boolean }>;
  /** Open (or close) the Chromium DevTools / Console for the app window. */
  openDevTools?(): Promise<unknown> | void;
  /** Re-open the first-run wizard: the same pages, prefilled from the current config. */
  rerunSetup?(): void;
  /** Probe the configured endpoint for the models it advertises (Settings model picker). */
  listModels?(input: {
    presetId?: string;
    provider?: string;
    baseUrl?: string;
    apiKeyEnv?: string;
    login?: string;
    apiKey?: string;
  }): Promise<{
    models: string[];
    /** Input/output modalities per id, when the catalogue declares them. */
    modalities?: Record<string, ModelModalities>;
    warning?: string;
  }>;
  /** Provider sign-in: subscriptions instead of API keys (see service/providerLogin.ts). */
  loginList?(): Promise<LoginProviderInfo[]>;
  loginStart?(provider: LoginProviderId): Promise<LoginPrompt>;
  loginPoll?(flowId: string): Promise<LoginPollResult>;
  loginComplete?(flowId: string, code: string): Promise<LoginPollResult>;
  loginSignOut?(provider: LoginProviderId): Promise<void>;
  loginCancel?(flowId: string): Promise<void>;
  /** Open a sign-in page in the user's own browser. */
  openExternal?(url: string): void;
  pickDirectory?(options?: DirectoryPickerOptions): Promise<string | undefined>;
  /**
   * The workspaces a scheduled run can start in: the open root first, then the recent ones.
   * A run pointed anywhere else simply arrives as a workspace of its own.
   */
  workspaceChoices?: () => string[];
  /** Applications installed on this computer, for the add-app picker. */
  listInstalledApps?(): Promise<InstalledApp[]>;
  /** Native "choose a program" dialog; undefined when it is cancelled. */
  pickExecutable?(): Promise<string | undefined>;
  /** Create (no `id`) or update (with `id`) a schedule; `scheduler.changed` carries it back. */
  saveSchedule?(input: ScheduleInput): Promise<void>;
  removeSchedule?(id: string): Promise<void>;
  /** Fire a schedule immediately, returning the session it started. */
  runSchedule?(id: string): Promise<string>;
  /** Open a session the Scheduled runs page started, leaving the settings view. */
  openSession?(sessionId: string): Promise<void>;
  /** Repaint the panels: a page that keeps a draft of its own asks for this after a write. */
  repaint?(): void;
  cancelSubagent(runId: string): Promise<void>;
  refreshAudit(): Promise<void>;
  /** Re-read MCP servers and skills from the service after a reload. */
  reloadIntegrations?(): Promise<void>;
  /** Browse the skill gallery: the published ai-skill-gallery snapshot, filtered by category. */
  galleryList?(input: { query?: string; kind?: GalleryKind }): Promise<GalleryListResult>;
  /** Read one gallery entry (its description, install command and server definition). */
  galleryDetail?(id: string): Promise<GalleryDetail>;
  /** Install a gallery entry: a skill folder, or an MCP server added to the config. */
  /** Portal connection state for Settings → LLM portal (read-only, holds no key). */
  portalStatus?(): Promise<LlmPortalStatus>;
  /**
   * Sign in to the LLM access portal. The password is write-only — it goes to secrets.json and
   * never comes back through a config read. The returned config is the post-sync one, so the
   * folded preset reaches the draft instead of being overwritten by the next Save.
   */
  portalSync?(input: {
    email?: string;
    origin?: string;
    password?: string;
  }): Promise<{ status: LlmPortalStatus; config: BeeCodeConfig }>;
  galleryInstall?(id: string, confirm?: boolean): Promise<GalleryInstallResult>;
  /** Review → install → verify a gallery MCP server, which is only "added" once it answers. */
  openMcpWizard?(item: GalleryItem): void;
  /** Walk a gallery skill through review → install → verify. */
  openSkillWizard?(item: GalleryItem): void;
  /** Show the same gallery as a main-area tab. */
  openGallery?(): void;
  /** Enable or disable a plugin; the service rebuilds the tool catalogue. */
  togglePlugin?(id: string, enabled: boolean): Promise<void>;
  /** Probe the CLI catalogue (`agents.detect`). */
  detectAgents?(): Promise<AgentInfo[]>;
  /** Persist the CLI agent list (`agents.save`); returns the refreshed catalogue. */
  saveAgents?(agents: CliAgentEntry[]): Promise<AgentInfo[]>;
  /** Install a dropped skill (SKILL.md text or a base64 ZIP); returns the new folder names. */
  installSkill?(input: SkillInstallInput): Promise<string[]>;
  /** Install a plugin folder or .zip (`plugin.install`); returns the refreshed catalogue. */
  installPlugins?(paths: string[]): Promise<PluginInstallResult>;
  /** Read one skill's playbook for the inline editor (`skill.read`). */
  readSkill?(name: string): Promise<SkillReadResult>;
  /** Save an edited playbook back to the file the scan found (`skill.author`). */
  authorSkill?(name: string, body: string, description?: string): Promise<SkillAuthorResult>;
  /** Delete one installed skill (`skill.remove`); returns the re-scanned list. */
  removeSkill?(name: string): Promise<SkillInfo[]>;
  /** Copy a project skill into the user root (`skill.promote`); returns the rescanned list. */
  promoteSkill?(name: string, overwrite?: boolean): Promise<SkillInfo[]>;
  /** Validate, persist and activate a workspace folder (`workspace.set`). */
  setWorkspace?(path: string): Promise<void>;
  /** Open one version of a slate as a document tab (Slates panel). */
  openSlate?(id: string, version?: number): void;
  /** Delete a slate and everything it versions (`slate.remove`). */
  removeSlate?(id: string): Promise<void>;
  /** Promote a draft into an app of the workspace (`slate.promote`). */
  promoteSlate?(id: string, version: number): Promise<void>;
  /** Write one version into a deployable archive (`slate.package`). */
  packageSlate?(id: string, version: number): Promise<void>;
  /** Drop a folder from the recents, or clear the active root (`workspace.forget`). */
  forgetWorkspace?(path: string): Promise<void>;
}

/* -------------------------------------------------------------------- tools */

/** Order the catalogue is grouped in; a group no tool uses simply never renders. */
const TOOL_GROUP_ORDER: Array<ToolInfo['group']> = [
  'control',
  'files',
  'shell',
  'desktop',
  'browser',
  'agents',
  'skills',
  'slate',
  'scheduler',
  'media',
  'mcp',
  'plugins',
];

/**
 * The four media capabilities, in the order Settings lists them (docs/media.md): the
 * capability id, its label, its tool and how a listed model
 * is recognised as belonging to it. The dropdown offers the provider's own list
 * (`models.list`) narrowed by `match` — the spelling of a dedicated model family — or by the
 * modalities the catalogue declares for that id (`declaresMediaCapability`), which is how
 * OpenRouter's audio models are found. A suggestion list, not a whitelist, so the text input
 * beside it still takes anything else.
 */
export const MEDIA_CAPABILITIES: ReadonlyArray<{
  id: MediaCapability;
  label: string;
  tool: string;
  match: RegExp;
}> = [
  {
    id: 'asr',
    label: 'Speech to text',
    tool: 'media_transcribe',
    match: /whisper|transcrib|asr\b|speech[-_ ]?to[-_ ]?text|parakeet|voxtral|sensevoice/i,
  },
  {
    id: 'tts',
    label: 'Text to speech',
    tool: 'media_speak',
    match: /\btts\b|[-_.]tts\b|text[-_ ]?to[-_ ]?speech|^speech|voice|kokoro|orpheus|bark|playai/i,
  },
  {
    id: 'image',
    label: 'Image generation',
    tool: 'media_image',
    match: /dall[-_ ]?e|image|flux|stable[-_ ]?diffusion|sdxl|imagen|midjourney|ideogram|recraft/i,
  },
  {
    id: 'video',
    label: 'Video generation',
    tool: 'media_video',
    match: /video|\bsora\b|veo\b|\bkling|runway|luma|pika|hailuo|seedance|mochi|\bwan[-_.\d]/i,
  },
];

/**
 * The ids an endpoint advertised that belong to a capability. `models.list` reports every
 * model an endpoint serves — chat, embedding, speech — so the capability's own pattern is
 * what turns that one list into the dropdown for a row. What the catalogue declares about a
 * model's modalities counts too: OpenRouter names its audio models like chat models
 * (`google/gemini-2.5-flash-lite`, `openai/gpt-audio`), so no pattern of ours would find
 * them. Order and spelling are the provider's; a repeated id appears once.
 */
export function mediaModelsFor(
  capability: MediaCapability,
  reported: ReadonlyArray<string>,
  modalities?: Readonly<Record<string, ModelModalities>>,
): string[] {
  const entry = MEDIA_CAPABILITIES.find((row) => row.id === capability);
  if (!entry) return [];
  const models: string[] = [];
  const seen = new Set<string>();
  for (const raw of reported) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    const declared = modalities?.[id];
    const named = entry.match.test(id);
    // A name is a guess, a declaration is the provider's answer: `flux` names an image family
    // but `flux-3-1-video` declares video output, so the declaration decides.
    if (named ? refutesMediaCapability(capability, declared) : !declaresMediaCapability(capability, declared)) {
      continue;
    }
    seen.add(id);
    models.push(id);
  }
  return models;
}

/**
 * One line saying where the dropdown's list came from: how many of the ids the endpoint
 * advertised belong to this capability, or why none of them did. Without it an endpoint
 * that serves no speech model looks like a control that simply failed to load.
 */
export function mediaModelsNote(
  capability: MediaCapability,
  reported: ReadonlyArray<string> | undefined,
  warning?: string,
  modalities?: Readonly<Record<string, ModelModalities>>,
): string {
  if (warning) return warning;
  if (!reported) return '';
  const entry = MEDIA_CAPABILITIES.find((row) => row.id === capability);
  if (!entry) return '';
  const total = reported.length;
  const matched = mediaModelsFor(capability, reported, modalities).length;
  const kind = entry.label.toLowerCase();
  const many = (count: number) => `${count} model${count === 1 ? '' : 's'}`;
  if (matched) return `${matched} of the ${many(total)} this endpoint advertises`;
  if (!total) return 'this endpoint advertised no models — type the model id in the box';
  return `none of the ${many(total)} this endpoint advertises look like ${kind} — type the model id in the box`;
}

/** One row of the Settings → Media card, resolved from the config being edited. */
export interface MediaSettingsRow {
  id: MediaCapability;
  label: string;
  tool: string;
  /** Text to speech only: the engine the row speaks with, while its preset is local. */
  localEngine?: LocalTtsEngine;
  /** The models the dropdown offers — the provider's list, not a whitelist. */
  models: ReadonlyArray<string>;
  /** The model the selected preset uses while this capability overrides nothing. */
  defaultModel: string;
  /** Dropdown value: a suggested model, `''` for the preset default, `'custom'` otherwise. */
  modelChoice: string;
  /** The override input's text — the model only while the dropdown sits on `custom`. */
  modelCustom: string;
  /** The capability's own switch. */
  enabled: boolean;
  /** Preset currently selected, `''` when unset. */
  presetId: string;
  /** Preset dropdown choices: "— none —" plus every model the config knows. */
  presetOptions: Array<{ value: string; label: string }>;
  /** True only when the service would really register the tool for this config. */
  live: boolean;
  /** Set when the capability is ticked but the service still registers nothing. */
  warning?: string;
}

/**
 * The local provider as a preset choice, offered to the two capabilities it serves:
 * whisper.cpp hears and the engine switch picks piper or Kokoro to speak, all on this
 * machine, so a local preset needs no entry in `models` (docs/media-playback.md).
 *
 * One choice per capability, whichever engine speaks: the engine is `media.tts.localEngine`,
 * rendered beside the voice, so changing the speaker never means re-picking the preset.
 */
function localPresetChoices(capability: string): Array<{ value: string; label: string }> {
  if (capability !== 'asr' && capability !== 'tts') return [];
  return [{ value: LOCAL_MEDIA_PRESET, label: 'Local (this machine — no endpoint, no key)' }];
}

/** What `models.list` said about one preset: the ids it advertises, and what they declare. */
export interface MediaModelReport {
  models: ReadonlyArray<string>;
  /** Input/output modalities per id, when the catalogue declares them. */
  modalities?: Readonly<Record<string, ModelModalities>>;
}

/**
 * The Settings → Media card as data (docs/media.md): one row per capability, with the
 * presets that capability may use. `live` mirrors the service's own gate (capability on,
 * preset still in `models`) so an inert row can say so.
 */
export function mediaSettingsRows(
  config: BeeCodeConfig,
  reported: Readonly<Record<string, MediaModelReport>> = {},
): MediaSettingsRow[] {
  const knownPresets = [
    { value: '', label: '— none —' },
    ...(config.models ?? []).map((model) => ({ value: model.id, label: model.label || model.id })),
  ];
  const known = new Set((config.models ?? []).map((model) => model.id));
  return MEDIA_CAPABILITIES.map((row) => {
    const capability = config.media[row.id];
    const presetId = capability?.presetId ?? '';
    const enabled = capability?.enabled === true;
    const localChoices = localPresetChoices(row.id);
    const live =
      enabled &&
      !!presetId &&
      (known.has(presetId) || (localChoices.length > 0 && isLocalMediaPreset(presetId)));
    const defaultModel = known.has(presetId)
      ? config.models.find((model) => model.id === presetId)?.model ?? ''
      : '';
    // The endpoint's own list, narrowed to this capability: `reported` is what `models.list`
    // said about each preset, so a row only offers ids the provider really advertises.
    const report = reported[presetId];
    const models = mediaModelsFor(row.id, report?.models ?? [], report?.modalities);
    const model = capability?.model ?? '';
    // A model the endpoint does not list is a custom override, not a blank dropdown: the
    // row would otherwise hide a value the service is really being asked for.
    const modelChoice = !model ? '' : models.includes(model) ? model : 'custom';
    const modelCustom = modelChoice === 'custom' ? model : '';
    // A dangling id still has to be an option: without it the dropdown falls back to
    // "— none —" and the row would contradict the warning printed under it. The local
    // provider is not in `models` but it is not missing either — `localChoices` already
    // offers it under its real label, and a second entry would be the one shown.
    const presetOptions =
      presetId && !known.has(presetId) && !localChoices.some((option) => option.value === presetId)
        ? [...knownPresets, ...localChoices, { value: presetId, label: `${presetId} (missing)` }]
        : [...knownPresets, ...localChoices];
    return {
      id: row.id,
      label: row.label,
      tool: row.tool,
      models,
      enabled,
      presetId,
      presetOptions,
      defaultModel,
      modelChoice,
      modelCustom,
      live,
      // Only the speaker has an engine, and only while its preset points at this machine.
      ...(row.id === 'tts' && isLocalMediaPreset(presetId)
        ? { localEngine: localTtsEngine(presetId, capability?.localEngine) }
        : {}),
      // A ticked capability with no resolvable preset registers no tool at all, so the
      // switch on its own would promise a tool the model never sees. Say which half is
      // missing, in the same words the service would act on.
      ...(enabled && !live
        ? {
            warning: !presetId
              ? 'No preset selected — this tool is not registered until one is.'
              : `The preset "${presetId}" is no longer in Models — this tool is not registered.`,
          }
        : {}),
    };
  });
}

/**
 * Merge the Media card's two model controls into the one field the config keeps
 * (`media.<capability>.model`): a typed override wins, an empty one falls back to the
 * dropdown, and "preset default" leaves the field unset so the preset's model is used.
 */
export function applyMediaModel(
  capability: MediaCapabilityConfig,
  input: { choice: string; custom: string },
): void {
  const custom = input.custom.trim();
  const choice = input.choice === 'custom' ? '' : input.choice.trim();
  const model = custom || choice;
  if (model) capability.model = model;
  else delete capability.model;
}

/**
 * What `models.list` last said about a preset, kept across repaints so a save does not
 * empty the dropdown it just filled. One answer covers every capability (the endpoint
 * speaks for the whole preset), and only the Refresh button asks again.
 *
 * The cache is keyed by the preset's shape, not by its id: another endpoint, another env var
 * holding the key, or a sign-in the preset did not run on before changes what that endpoint
 * will answer, so the stored answer would be to a question nobody is asking any more. A
 * preset added since then has no entry at all and is therefore asked straight away — which
 * is how a new provider's models reach the Media rows.
 */
const mediaProbeCache = new Map<
  string,
  { models: string[]; modalities?: Record<string, ModelModalities>; warning?: string }
>();

/** The fields that decide what `models.list` answers, joined into one cache key. */
export function mediaProbeKey(preset: ModelPreset): string {
  return [
    preset.id,
    preset.provider,
    preset.baseUrl ?? '',
    preset.login ?? '',
    preset.apiKeyEnv ?? '',
    preset.hasKey ? 'key' : '',
  ].join('|');
}

/**
 * The model control of one capability: a dropdown of the ids the capability's endpoint
 * advertises (`models.list`, narrowed by the capability's own pattern) plus a text input
 * that overrides it (visible, so the pair never hides which one wins). The config keeps a
 * single field, so the two are merged by `applyMediaModel`.
 */
function mediaModelField(
  row: MediaSettingsRow,
  capability: MediaCapabilityConfig,
  preset: ModelPreset | undefined,
  probe: ModelProbe | undefined,
  onChange: () => void,
): HTMLElement {
  let choice = row.modelChoice;
  let custom = row.modelCustom;
  // Set as soon as the user touches either control: before that the pair is only the
  // config rendered back, and a probe that lands afterwards may still re-read it.
  let touched = false;
  let generation = 0;
  const apply = (): void => {
    applyMediaModel(capability, { choice, custom });
    onChange();
  };
  /** The ids the endpoint advertised, re-read by the picker every time it opens. */
  let models: ReadonlyArray<string> = row.models ?? [];
  /** The picker's options: the preset default, the advertised ids, and the override. */
  const modelOptions = (): SearchGroup[] => [
    {
      label: '',
      options: [
        {
          value: '',
          label: row.defaultModel ? `preset default (${row.defaultModel})` : 'preset default',
        },
        ...models.map((model) => ({ value: model, label: model })),
        { value: 'custom', label: 'custom…' },
      ],
    },
  ];
  const select = h('span');
  const selectHandle = searchSelect({
    mount: select,
    list: modelOptions,
    value: () => choice,
    triggerClass: 'settings-input',
    title: 'The model this capability uses',
    searchLabel: 'Filter models',
    searchPlaceholder: 'Filter models…',
    emptyText: 'No model matches',
    onPick: (value) => {
      touched = true;
      choice = value;
      custom = choice === 'custom' ? capability.model ?? '' : '';
      input.value = custom;
      selectHandle.refresh();
      apply();
    },
  });
  const input = settingsText(
    row.modelCustom,
    (next) => {
      touched = true;
      custom = next;
      choice = next ? 'custom' : '';
      selectHandle.refresh();
      apply();
    },
    'custom — overrides the list',
  );
  /**
   * Re-read what the endpoint advertised. A configured value the endpoint turns out to list
   * becomes a picker pick instead of an override — unless the user is typing one right now,
   * which a probe landing mid-keystroke must not overwrite.
   */
  const fill = (next: ReadonlyArray<string>): void => {
    models = next;
    const value = capability.model ?? '';
    if (touched && choice === 'custom' && custom) {
      // the user's own override — the box they are typing in is left alone
    } else if (value && models.includes(value)) {
      choice = value;
      custom = '';
    } else if (value) {
      choice = 'custom';
      custom = value;
    } else if (choice !== 'custom') {
      choice = '';
      custom = '';
    }
    selectHandle.refresh();
    input.value = custom;
  };
  fill(row.models);

  const status = h('span', { class: 'sub' });
  const load = async (): Promise<void> => {
    if (!probe || !preset) return;
    const mine = (generation += 1);
    status.textContent = 'asking the endpoint for its model list…';
    const result = await probe({
      presetId: preset.id,
      provider: preset.provider,
      baseUrl: preset.baseUrl,
      apiKeyEnv: preset.apiKeyEnv,
      login: preset.login,
    });
    if (mine !== generation) return;
    const advertised = result.models ?? [];
    mediaProbeCache.set(mediaProbeKey(preset), {
      models: advertised,
      modalities: result.modalities,
      warning: result.warning,
    });
    fill(mediaModelsFor(row.id, advertised, result.modalities));
    status.textContent = mediaModelsNote(row.id, advertised, result.warning, result.modalities);
  };

  const cached = preset ? mediaProbeCache.get(mediaProbeKey(preset)) : undefined;
  status.textContent = mediaModelsNote(row.id, cached?.models, cached?.warning, cached?.modalities);
  // One probe per preset: every switch and every save repaints this card, and asking the
  // endpoint again on each of those would be a request per click.
  if (preset && probe && !cached) void load();

  return h(
    'div',
    { class: 'settings-model-field' },
    h('div', { class: 'settings-row' }, select, input),
    h(
      'div',
      { class: 'settings-row' },
      status,
      h('button', {
        class: 'btn small',
        type: 'button',
        text: 'Refresh',
        on: { click: () => void load() },
      }),
    ),
  );
}

const TOOL_GROUP_LABELS: Record<ToolInfo['group'], string> = {
  control: 'Session & planning',
  files: 'Files',
  shell: 'Shell',
  desktop: 'Desktop',
  browser: 'Browser',
  agents: 'Subagents',
  skills: 'Skills & memory',
  slate: 'Slates',
  scheduler: 'Scheduled runs',
  media: 'Media',
  mcp: 'MCP servers',
  plugins: 'Plugins',
};

/** The tool groups the user opened. Module-level so closing and reopening Settings keeps
 * the shape the user left the list in; a filter's own opening is never recorded here. */
const openToolGroups = new Set<string>();

/**
 * Settings → Tools: the per-tool switches. This is the only place a tool can be taken out
 * of the model's catalogue; `tools.list` keeps reporting switched-off tools so they can be
 * turned back on, and the service refuses an in-band call to one that is off.
 */
export function renderTools(
  host: HTMLElement,
  tools: ToolInfo[],
  config: BeeCodeConfig,
  onDisabledChange: (disabled: string[]) => Promise<void>,
): void {
  clear(host);
  const off = new Set(config.tools?.disabled ?? []);
  let query = '';

  const summary = h('p', { class: 'sub', text: '' });
  const note = h('p', { class: 'sub', text: '' });
  const list = h('div', { class: 'tool-groups' });
  const filter = h('input', { class: 'settings-input', type: 'search', placeholder: 'Filter tools…' });
  filter.addEventListener('input', () => {
    query = filter.value;
    render();
  });

  const save = async (): Promise<void> => {
    try {
      await onDisabledChange([...off].sort());
      note.textContent = '';
    } catch (err) {
      note.textContent = `Could not save the switches: ${err instanceof Error ? err.message : String(err)}`;
    }
  };

  const summaryText = (on: number): string =>
    `${on} of ${tools.length} tools are on. A switched-off tool is not offered to the model ` +
    'and refuses to run if it is called anyway; the next turn already sees the change.';

  const groupHeaders = new Map<string, HTMLElement>();

  /** Recount after a toggle without rebuilding the list, so the row keeps its focus. */
  const refreshCounts = (): void => {
    summary.textContent = summaryText(tools.filter((tool) => !off.has(tool.name)).length);
    for (const [group, pill] of groupHeaders) {
      const inGroup = tools.filter((tool) => tool.group === group);
      const groupOn = inGroup.filter((tool) => !off.has(tool.name)).length;
      pill.textContent = `${groupOn}/${inGroup.length}`;
      pill.classList.toggle('tool-group-pill-off', groupOn === 0);
    }
  };

  const flip = (name: string, on: boolean): void => {
    if (on) off.delete(name);
    else off.add(name);
    refreshCounts();
    void save();
  };

  function render(): void {
    groupHeaders.clear();
    summary.textContent = summaryText(tools.filter((tool) => !off.has(tool.name)).length);
    clear(list);
    const needle = query.trim().toLowerCase();
    const visible = tools.filter(
      (tool) =>
        !needle ||
        tool.name.toLowerCase().includes(needle) ||
        tool.description.toLowerCase().includes(needle),
    );
    if (visible.length === 0) {
      list.append(
        h('p', {
          class: 'sub',
          text: tools.length ? 'No tool matches that filter.' : 'The service reported no tools.',
        }),
      );
      return;
    }
    for (const group of TOOL_GROUP_ORDER) {
      const inGroup = visible.filter((tool) => tool.group === group);
      if (inGroup.length === 0) continue;
      const groupOn = inGroup.filter((tool) => !off.has(tool.name)).length;
      const pill = h('span', {
        class: `tool-group-pill${groupOn === 0 ? ' tool-group-pill-off' : ''}`,
        text: `${groupOn}/${inGroup.length}`,
      });
      groupHeaders.set(group, pill);
      // A filter opens every group that still has a match, so the hit is on screen at once.
      const autoOpen = needle.length > 0;
      const card = h(
        'details',
        { class: 'card tool-group', open: autoOpen || openToolGroups.has(group) },
        h(
          'summary',
          { class: 'tool-group-head', title: 'Click to show or hide these tools' },
          h('h4', { text: TOOL_GROUP_LABELS[group] }),
          pill,
        ),
      );
      // A group the filter opened is not a choice the user made, so it is not remembered.
      card.addEventListener('toggle', () => {
        if (autoOpen) return;
        if (card.open) openToolGroups.add(group);
        else openToolGroups.delete(group);
      });
      for (const tool of inGroup) {
        const box = h('input', { type: 'checkbox' });
        box.checked = !off.has(tool.name);
        box.addEventListener('change', () => flip(tool.name, box.checked));
        card.append(
          h(
            'label',
            { class: 'tool-switch', title: tool.description },
            box,
            h('span', { class: 'tool-switch-name', text: tool.name }),
            tool.mutating ? h('span', { class: 'badge', text: 'mutating' }) : null,
            h('span', { class: 'sub', text: tool.description }),
          ),
        );
      }
      list.append(card);
    }
  }

  const setAll = (open: boolean): void => {
    for (const group of TOOL_GROUP_ORDER) {
      if (open) openToolGroups.add(group);
      else openToolGroups.delete(group);
    }
    render();
  };
  const expandAll = h('button', {
    class: 'btn ghost',
    text: 'Expand all',
    title: 'Show every group of tools',
    on: { click: () => setAll(true) },
  });
  const collapseAll = h('button', {
    class: 'btn ghost',
    text: 'Collapse all',
    title: 'Hide every group of tools',
    on: { click: () => setAll(false) },
  });

  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Tools' }),
      summary,
      h('div', { class: 'tool-group-controls' }, filter, expandAll, collapseAll),
      note,
    ),
    list,
  );
  render();
}

/* -------------------------------------------------------------------- memory */

/**
 * The Memory section: what the agent has been told to remember, read-only.
 *
 * Read-only on purpose — a note is a file the user owns, so the panel shows it and opens
 * the folder rather than becoming a second editor with its own rules. The body is never
 * sent to the renderer: key, category, scope, trust and a one-line summary is what a user
 * needs to recognise a note, and it is what the agent itself sees.
 */
export function renderMemory(
  host: HTMLElement,
  listing: MemoryListing | null,
  callbacks: {
    reveal(folder: string): void;
    refresh(): void;
    accept(id: string): void;
    discard(id: string): void;
  },
): void {
  const card = h('div', { class: 'card memory-card' });
  const head = h('div', { class: 'memory-head' });
  head.append(h('h4', { text: 'Memory' }));
  head.append(
    h('button', {
      class: 'btn ghost',
      text: 'Refresh',
      title: 'Re-read the notes folder',
      on: { click: () => callbacks.refresh() },
    }),
  );
  card.append(head);

  if (!listing) {
    card.append(h('p', { class: 'sub', text: 'Reading memory…' }));
    host.append(card);
    return;
  }

  const store =
    listing.store === 'notes'
      ? 'Markdown notes — one file per fact, editable in your own editor.'
      : 'Legacy store: one JSON map per workspace. Notes take over once migration runs.';
  card.append(h('p', { class: 'sub', text: store }));

  const folderRow = h('div', { class: 'memory-folder' });
  folderRow.append(h('code', { class: 'memory-path', text: listing.folder }));
  folderRow.append(
    h('button', {
      class: 'btn ghost',
      text: 'Open folder',
      title: 'Show the notes folder in the file manager',
      on: { click: () => callbacks.reveal(listing.folder) },
    }),
  );
  card.append(folderRow);

  // The review card: what a subagent wanted to remember but could not write itself.
  for (const proposal of listing.proposals.slice(0, 8)) {
    const row = h('div', { class: 'memory-row memory-proposal', title: proposal.key });
    row.append(h('span', { class: 'memory-key', text: proposal.key }));
    const meta = h('span', { class: 'memory-meta' });
    meta.append(h('span', { class: 'badge', text: proposal.category }));
    meta.append(
      h('span', {
        class: 'badge badge-proposal',
        text: proposal.scope === 'user' ? 'for every workspace' : 'for this workspace',
      }),
    );
    row.append(meta);
    row.append(
      h('button', {
        class: 'btn ghost',
        text: 'Keep',
        title: 'Write this as a real note',
        on: { click: () => callbacks.accept(proposal.id) },
      }),
    );
    row.append(
      h('button', {
        class: 'btn ghost',
        text: 'Discard',
        title: 'Drop this proposed note',
        on: { click: () => callbacks.discard(proposal.id) },
      }),
    );
    row.append(h('span', { class: 'sub memory-summary', text: proposal.summary || '—' }));
    card.append(row);
  }
  if (listing.proposals.length > 8) {
    card.append(
      h('p', {
        class: 'sub memory-warn',
        text: `… ${listing.proposals.length - 8} more proposed notes — review them here or in the folder`,
      }),
    );
  }

  if (listing.skipped.length) {
    const reasons = [...new Set(listing.skipped.map((item) => item.reason))].sort().join(', ');
    card.append(
      h('p', {
        class: 'sub memory-warn',
        text:
          `! ${listing.skipped.length} file(s) skipped (${reasons}) — the agent cannot see them. ` +
          'Fix the front matter and refresh.',
      }),
    );
  }
  if (listing.shadowed.length) {
    card.append(
      h('p', {
        class: 'sub',
        text: `${listing.shadowed.length} user note(s) hidden behind a workspace note with the same key.`,
      }),
    );
  }
  if (listing.dangling.length) {
    const named = listing.dangling.slice(0, 3).join(', ');
    const more = listing.dangling.length > 3 ? ', …' : '';
    card.append(
      h('p', {
        class: 'sub memory-warn',
        text:
          `${listing.dangling.length} [[link]](s) point at a note that does not exist ` +
          `(${named}${more}) — the agent can follow neither end of that reference.`,
      }),
    );
  }

  host.append(card);

  if (!listing.notes.length) {
    host.append(
      h('p', {
        class: 'sub',
        text: 'No notes yet. The agent writes one when it learns something worth keeping.',
      }),
    );
    return;
  }

  const table = h('div', { class: 'memory-list' });
  const sorted = [...listing.notes].sort(compareMemoryNotes);
  for (const note of sorted) {
    const row = h('div', { class: 'memory-row', title: note.title || note.key });
    row.append(h('span', { class: 'memory-key', text: note.key }));
    const meta = h('span', { class: 'memory-meta' });
    meta.append(h('span', { class: 'badge', text: note.category }));
    meta.append(
      h('span', {
        class: `badge${note.trust === 'user' ? ' badge-user' : ''}`,
        text: note.trust === 'user' ? 'from you' : 'from agent',
      }),
    );
    if (note.scope === 'user') meta.append(h('span', { class: 'badge', text: 'all workspaces' }));
    // A superseded note is hidden from the prompt but still on disk — say so, or the row
    // looks like any other and the user cannot tell why the agent stopped recalling it.
    if (note.supersededBy) {
      meta.append(
        h('span', { class: 'badge', text: `superseded by ${note.supersededBy}` }),
      );
    }
    row.append(meta);
    row.append(h('span', { class: 'memory-when', text: memoryAge(note.updated) }));
    row.append(h('span', { class: 'sub memory-summary', text: note.summary || '—' }));
    table.append(row);
  }
  host.append(table);
}

/** Same order as the prompt block: category weight, then newest, then key. */
function compareMemoryNotes(a: MemoryNoteInfo, b: MemoryNoteInfo): number {
  const weight: Record<MemoryNoteInfo['category'], number> = {
    instruction: 4,
    correction: 3,
    preference: 2,
    context: 1,
  };
  const byWeight = weight[b.category] - weight[a.category];
  if (byWeight !== 0) return byWeight;
  const byDate = Date.parse(b.updated) - Date.parse(a.updated);
  if (!Number.isNaN(byDate) && byDate !== 0) return byDate;
  return a.key.localeCompare(b.key);
}

/** Ages the same way the prompt block does; an unstamped legacy entry shows as "—". */
function memoryAge(iso: string): string {
  if (!iso) return '—';
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return '—';
  const hours = Math.floor(Math.max(0, Date.now() - at) / 3_600_000);
  if (hours < 1) return 'today';
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/* -------------------------------------------------------------- permissions */

/**
 * Plain-language names for the desktop actions. The ids are what the service enforces and
 * mean nothing to the person deciding what to allow, so the editor shows these labels and
 * keeps the raw id only as a tooltip.
 */
const DESKTOP_ACTION_LABELS: Record<DesktopAction, string> = {
  launch: 'Open the app',
  focus: 'Bring to the front',
  close: 'Close the app',
  read: 'See the window',
  invoke: 'Use buttons and menus',
  click: 'Click',
  drag: 'Drag (draw or select)',
  type: 'Type text',
  key: 'Press keys',
  screenshot: 'Take a screenshot',
  resize: 'Resize the window',
};

/**
 * The reason a policy draft cannot be saved, or `''` when it can.
 *
 * `windowTitlePattern` is the one policy field that is a regular expression, and a pattern
 * that does not compile is a rule that can never match anything — so the save is refused
 * here, with the rule and the pattern named, instead of being stored and failing later
 * inside the permission gate. The field itself is edited in `policy.json`; what reaches this
 * panel is the document that was loaded.
 */
export function policyTitlePatternRefusal(draft: PolicyDocument): string {
  for (const rule of draft.allowedApps ?? []) {
    if (!rule.windowTitlePattern) continue;
    try {
      new RegExp(rule.windowTitlePattern, 'i');
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      return `${rule.id} cannot be saved: its window title pattern ${JSON.stringify(
        rule.windowTitlePattern,
      )} is not a valid regular expression (${why}). Fix it in policy.json.`;
    }
  }
  return '';
}

/**
 * Permission editor. Every change is written straight through to the service policy,
 * which is the same document the PolicyEngine enforces — there is no second source of
 * truth, and nothing here can grant an action the tool layer does not re-check.
 */
export function renderPermissions(
  host: HTMLElement,
  policy: PolicyDocument | undefined,
  config: BeeCodeConfig | undefined,
  cb: PanelCallbacks,
): void {
  clear(host);
  if (!policy) {
    host.append(h('div', { class: 'empty', text: 'Loading policy…' }));
    return;
  }

  // The draft the next edit starts from is the last one *this panel wrote*, not the policy it
  // was drawn with: the save round-trip re-renders the panel, and two ticks inside that window
  // used to race, the second overwriting the first and the box the user just ticked flipping
  // back on its own.
  let pendingPolicy = policy;

  // A `windowTitlePattern` that does not compile is a rule that can never match, so a save
  // carrying one is refused — with the reason on screen — instead of being stored and failing
  // later inside the permission gate.
  const patternRefusal = h('p', { class: 'sub warn' });

  const update = (mutate: (draft: PolicyDocument) => void) => {
    const draft: PolicyDocument = JSON.parse(JSON.stringify(pendingPolicy)) as PolicyDocument;
    mutate(draft);
    const refused = policyTitlePatternRefusal(draft);
    if (refused) {
      patternRefusal.textContent = refused;
      return;
    }
    patternRefusal.textContent = '';
    pendingPolicy = draft;
    void cb.savePolicy(draft);
  };

  // A program that can run other code is never saved into `autoRun`: the gate would refuse it
  // anyway, so accepting the line would only hide that it does not work.
  const tierRefusal = h('p', { class: 'sub warn' });
  const setTier = (tier: 'autoRun' | 'needsApproval', value: string) => {
    const lines = value
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const refused = tier === 'autoRun' ? lines.filter((line) => tierForPrefix(line) !== 'autoRun') : [];
    if (refused.length) {
      tierRefusal.textContent = `${refused.join(', ')} cannot be allowed to start without asking — keep it in the asking list.`;
      return;
    }
    tierRefusal.textContent = '';
    update((draft) => {
      draft.shell[tier] = lines;
    });
  };

  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'What beeCode may do' }),
      h('p', {
        class: 'sub',
        text: 'These rules decide what beeCode is allowed to do on your computer. It starts with nothing allowed: it can only use the apps you add below, and only for the tasks you tick next to them.',
      }),
      h('p', {
        class: 'sub',
        text: 'Anything else is refused, and when beeCode wants to do something outside these rules it stops and asks you first. You can change or undo all of it at any time — the more you allow, the less often you are interrupted.',
      }),
    ),
  );

  const appsCard = h(
    'div',
    { class: 'card' },
    h('h4', { text: 'Apps beeCode may use' }),
    h('p', {
      class: 'sub',
      text: 'Apps that are not on this list are never opened or touched. For each app, tick only the things you are comfortable with beeCode doing.',
    }),
    // Drawn in a stable, alphabetical order instead of storage order: the policy array may
    // come back in any order, and a list that reshuffles while the user is ticking
    // permissions makes the row they just touched impossible to find again.
    ...[...policy.allowedApps]
      .sort(
        (a, b) =>
          a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id),
      )
      .map((rule) => renderAppRule(rule, update)),
    renderAddApp(update, cb),
  );
  host.append(appsCard);

  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Programs that are never touched' }),
      h('p', {
        class: 'sub',
        text: 'Blocked even when the app is allowed above — useful for programs you want beeCode to keep away from entirely. Type one program name per line, for example cmd.exe.',
      }),
      textArea(policy.deniedExe.join('\n'), (value) =>
        update((draft) => {
          draft.deniedExe = value
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);
        }),
      ),
    ),
  );

  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Terminal commands' }),
      h('p', {
        class: 'sub',
        text: 'A terminal is the text window where commands are typed. Leaving this off stops beeCode from running commands on your computer; most people never need it.',
      }),
      toggle('Let beeCode run terminal commands', policy.shell.enabled, (checked) =>
        update((draft) => {
          draft.shell.enabled = checked;
        }),
      ),
      h('p', {
        class: 'sub',
        text: 'Commands beeCode may run without asking, one per line — for example git status or dir. A line that chains a second command (a && b, a | b) or redirects output (> file) never matches one of these: it always asks first.',
      }),
      textArea(policy.shell.autoRun.join('\n'), (value) => setTier('autoRun', value)),
      h('p', {
        class: 'sub',
        text: 'Commands that always ask you first, one per line — for example node or npm run. A program that can run other code (node, python, powershell, cmd, …) can never be allowed to start on its own.',
      }),
      textArea(policy.shell.needsApproval.join('\n'), (value) => setTier('needsApproval', value)),
      tierRefusal,
      patternRefusal,
      h('p', { class: 'sub', text: 'Words that must never appear in a command, one per line. This is a safety net on top of the two lists above, not the rule itself: a command containing one of these is refused even when a list would allow it.' }),
      textArea(policy.shell.blocked.join('\n'), (value) =>
        update((draft) => {
          draft.shell.blocked = value
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);
        }),
      ),
    ),
  );

  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Files and folders' }),
      toggle('Only work inside this project folder', policy.filesystem.workspaceOnly, (checked) =>
        update((draft) => {
          draft.filesystem.workspaceOnly = checked;
        }),
      ),
      h('p', {
        class: 'sub',
        text: 'Recommended. On means beeCode can only open and change things inside the folder you opened; off lets it reach any file on this computer.',
      }),
      toggle('Allow beeCode to change files', policy.filesystem.writable, (checked) =>
        update((draft) => {
          draft.filesystem.writable = checked;
        }),
      ),
      h('p', {
        class: 'sub',
        text: 'Off means look but do not touch: beeCode can read files but cannot save, move, rename or delete them.',
      }),
      ...(policy.filesystem.workspaceOnly
        ? []
        : [
            h('p', { class: 'sub', text: 'Other folders beeCode may use, one full path per line — for example C:\Users\me\Documents.' }),
            textArea(policy.filesystem.allowedRoots.join('\n'), (value) =>
              update((draft) => {
                draft.filesystem.allowedRoots = value
                  .split(/\r?\n/)
                  .map((s) => s.trim())
                  .filter(Boolean);
              }),
            ),
          ]),
    ),
  );

  if (config) {
    host.append(
      h(
        'div',
        { class: 'card' },
        h('h4', { text: 'Desktop control' }),
        h('p', {
          class: 'sub',
          text: 'How beeCode sees and operates windows on this computer. You normally do not need to change anything here.',
        }),
        h('p', {
          class: 'sub',
          text: `Driver: ${config.desktop.driver} · working dir: ${config.agent.workingDir}`,
        }),
        toggle('Let beeCode move the mouse and type', config.desktop.allowInput, (checked) => {
          if (!cb.saveConfig) return;
          void cb.saveConfig({ ...config, desktop: { ...config.desktop, allowInput: checked } });
        }),
        h('p', {
          class: 'sub',
          text: 'Off means beeCode can look at windows but cannot click or type in them.',
        }),
        toggle('Glide the pointer to what it clicks', config.desktop.pointerGlide, (checked) => {
          if (!cb.saveConfig) return;
          void cb.saveConfig({ ...config, desktop: { ...config.desktop, pointerGlide: checked } });
        }),
        toggle('Mark where a click is about to land', config.desktop.pointerMarker, (checked) => {
          if (!cb.saveConfig) return;
          void cb.saveConfig({ ...config, desktop: { ...config.desktop, pointerMarker: checked } });
        }),
        h('p', {
          class: 'sub',
          text: 'On means the mouse pointer travels to its target and settles before the click lands, so you can see where beeCode is about to act. Off means it appears there and clicks at once.',
        }),
        toggle('Let beeCode hand work to helper agents', config.subagents.enabled, (checked) => {
          if (!cb.saveConfig) return;
          void cb.saveConfig({ ...config, subagents: { ...config.subagents, enabled: checked } });
        }),
        h('p', {
          class: 'sub',
          text: 'Advanced, for tool names: things beeCode may do without asking you first, separated by commas. Leave it empty to be asked every time.',
        }),
        textArea(config.agent.autoApproveTools.join(', '), (value) => {
          if (!cb.saveConfig) return;
          void cb.saveConfig({
            ...config,
            agent: {
              ...config.agent,
              autoApproveTools: value
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
            },
          });
        }),
      ),
    );
  }
}

function renderAppRule(rule: AppRule, update: (mutate: (draft: PolicyDocument) => void) => void): HTMLElement {
  const chips = DESKTOP_ACTIONS.map((action) => {
    const on = rule.actions.includes(action);
    return h(
      'label',
      { class: `chip${on ? ' on' : ''}`, title: action },
      h('input', {
        type: 'checkbox',
        checked: on,
        on: {
          change: (event: Event) => {
            const checked = (event.target as HTMLInputElement).checked;
            update((draft) => {
              const target = draft.allowedApps.find((a) => a.id === rule.id);
              if (!target) return;
              target.actions = checked
                ? [...new Set([...target.actions, action as DesktopAction])]
                : target.actions.filter((a) => a !== action);
            });
          },
        },
      }),
      document.createTextNode(DESKTOP_ACTION_LABELS[action]),
    );
  });

  return h(
    'div',
    { class: 'app-rule' },
    h(
      'div',
      { class: 'head' },
      h('div', null, h('div', { class: 'name', text: rule.name }), h('div', { class: 'exe', text: rule.exe.join(', ') })),
      h('button', {
        class: 'btn ghost small',
        text: '✕',
        title: 'Remove app',
        on: {
          click: () =>
            update((draft) => {
              draft.allowedApps = draft.allowedApps.filter((a) => a.id !== rule.id);
            }),
        },
      }),
    ),
    h('div', { class: 'actions-grid' }, ...chips),
    h(
      'label',
      { class: 'chip' + (rule.autoApprove ? ' on' : '') },
      h('input', {
        type: 'checkbox',
        checked: rule.autoApprove === true,
        on: {
          change: (event: Event) => {
            const checked = (event.target as HTMLInputElement).checked;
            update((draft) => {
              const target = draft.allowedApps.find((a) => a.id === rule.id);
              if (target) target.autoApprove = checked;
            });
          },
        },
      }),
      document.createTextNode('Do it without asking'),
    ),
  );
}

function renderAddApp(
  update: (mutate: (draft: PolicyDocument) => void) => void,
  cb: PanelCallbacks,
): HTMLElement {
  const id = h('input', { type: 'text', placeholder: 'short name for it (e.g. excel)' });
  const name = h('input', { type: 'text', placeholder: 'name you will see (e.g. Excel)' });
  const exe = h('input', { type: 'text', placeholder: 'program file: excel.exe' });
  Object.assign(id.style, inputStyle);
  Object.assign(name.style, inputStyle);
  Object.assign(exe.style, inputStyle);

  /** The apps the Start Menu scan found — the picker reads it on every open. */
  let apps: InstalledApp[] = [];
  /** True once the scan answered, so the trigger can say it is still reading. */
  let scanned = false;
  /** The program file of the app picked from the list; '' until one is chosen. */
  let chosenPath = '';

  const chosen = h('p', { class: 'sub', text: 'Nothing chosen yet.' });
  const note = h('p', { class: 'sub', text: '' });

  /** Directory part of an absolute path the picker handed over, '' for a bare name. */
  const folderOf = (filePath: string): string => {
    const cut = Math.max(filePath.lastIndexOf('\\'), filePath.lastIndexOf('/'));
    if (cut <= 0) return '';
    const dir = filePath.slice(0, cut);
    return /^[a-zA-Z]:$/.test(dir) ? `${dir}\\` : dir;
  };
  /** Where the picker found the chosen program, so the rule can carry that folder. */
  let pickedPath = '';

  /**
   * One place where a chosen program is written down: the picker, the browse dialog and
   * the advanced fields all end up here, so the "Add this app" button only has one shape
   * of input to validate.
   */
  const remember = (displayName: string, filePath: string): void => {
    const file = filePath.split(/[\\/]/).pop() ?? filePath;
    const exeName = file.trim().toLowerCase();
    if (!exeName) return;
    exe.value = exeName;
    pickedPath = /[\\/]/.test(filePath) ? filePath : '';
    if (!name.value.trim() && displayName.trim()) name.value = displayName.trim();
    if (!id.value.trim()) id.value = exeName.replace(/\.exe$/, '').replace(/[^a-z0-9]+/g, '-');
    chosen.textContent = `${displayName.trim() || exeName} — ${exeName}`;
    chosen.title = filePath;
    note.textContent = '';
  };

  // A Start Menu scan lists well over a hundred programs, which is as unscannable in a
  // native popup as a provider's model list — so the picker filters as you type.
  const picker = h('span', { style: 'display:flex;width:100%;margin-top:6px' });
  const pickerHandle = searchSelect({
    mount: picker,
    // The scan lands after this is built, so the options are read fresh on every open.
    list: () => [
      {
        label: '',
        options: apps.map((app) => ({
          value: app.path ?? app.exe,
          label: app.name,
          hint: app.path ?? app.exe,
        })),
      },
    ],
    value: () => chosenPath,
    triggerClass: 'settings-input',
    title: 'Apps with a Start Menu entry on this computer',
    placeholder: () => {
      if (!scanned) return 'Reading the apps on this computer…';
      return apps.length ? 'Choose an app…' : 'No app list here — use Browse below';
    },
    disabled: () => apps.length === 0,
    searchLabel: 'Filter apps',
    searchPlaceholder: 'Filter apps…',
    emptyText: 'No app matches',
    onPick: (value) => {
      const app = apps.find((entry) => (entry.path ?? entry.exe) === value);
      chosenPath = value;
      pickerHandle.refresh();
      remember(app?.name ?? value, value);
    },
  });

  void (async () => {
    try {
      apps = (await cb.listInstalledApps?.()) ?? [];
    } catch (error) {
      // A failed scan must not look like "this computer has no apps" — say so, and leave
      // Browse as the way out.
      apps = [];
      note.textContent = `Could not read the list of apps (${(error as Error).message}) — use Browse below.`;
    }
    scanned = true;
    pickerHandle.refresh();
  })();

  const browse = h('button', {
    class: 'btn small ghost',
    type: 'button',
    text: 'Browse for the program file…',
    title: 'Advanced: pick the .exe yourself, e.g. from Program Files',
    on: {
      click: async () => {
        const picked = await cb.pickExecutable?.();
        if (!picked) return;
        const file = picked.split(/[\\/]/).pop() ?? picked;
        remember(file.replace(/\.exe$/i, ''), picked);
        // The program came from Browse, so the picker must not still name a list entry.
        chosenPath = '';
        pickerHandle.refresh();
      },
    },
  });

  const add = h('button', {
    class: 'btn small',
    type: 'button',
    text: 'Add this app',
    on: {
      click: () => {
        const appId = id.value
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-+|-+$/g, '');
        const exes = exe.value
          .split(',')
          .map((entry) => entry.trim().toLowerCase())
          .filter(Boolean);
        if (!appId || !exes.length) {
          note.textContent = 'Choose an app first — from the list, or with Browse.';
          return;
        }
        // The picker knew where the program lives and nothing else will: a deep install
        // (Office under `Microsoft Office\root\Office16`) is on no PATH. Only a rule with
        // one executable carries the folder — a second name typed by hand may live elsewhere.
        const exeFolder =
          exes.length === 1 && pickedPath.replace(/^.*[\\/]/, '').toLowerCase() === exes[0]
            ? folderOf(pickedPath)
            : '';
        let added = false;
        update((draft) => {
          const existing = draft.allowedApps.find((rule) =>
            rule.exe.some((entry) => exes.includes(entry.toLowerCase())),
          );
          if (existing) {
            note.textContent = `${existing.name} is already in the list above.`;
            return;
          }
          draft.allowedApps.push({
            id: appId,
            name: name.value.trim() || appId,
            exe: exes,
            ...(exeFolder ? { allowedPaths: [exeFolder] } : {}),
            // A new app starts read-only: it can be opened, looked at and screenshotted.
            actions: ['launch', 'focus', 'read', 'screenshot'],
          });
          added = true;
        });
        if (!added) return;
        id.value = '';
        name.value = '';
        exe.value = '';
        chosenPath = '';
        pickerHandle.refresh();
        chosen.textContent = 'Added — tick what it may do in the list above.';
      },
    },
  });

  return h(
    'div',
    { class: 'app-rule' },
    h('div', { class: 'head' }, h('div', { class: 'name', text: 'Add an app' })),
    h('p', {
      class: 'sub',
      text: 'Pick the app from the list of programs installed on this computer. A new app starts read-only: beeCode may open it, bring it to the front, look at it and take a screenshot — tick more in the list once it is added.',
    }),
    picker,
    chosen,
    h('div', { class: 'actions-grid', style: 'margin-top:8px' }, browse),
    h(
      'details',
      { style: 'margin-top:8px' },
      h('summary', { text: 'Advanced: type the program file yourself' }),
      h('p', {
        class: 'sub',
        text: 'The file name is what beeCode matches on, e.g. excel.exe. Separate several names with a comma.',
      }),
      id,
      name,
      exe,
    ),
    h('div', { class: 'actions-grid', style: 'margin-top:8px' }, add),
    note,
  );
}

/* ----------------------------------------------------- skill authoring */

/**
 * The edit control for one skill.
 *
 * Pressing it swaps the row for the stored playbook: `skill.read` fetches the markdown, Save
 * hands it back through `skill.author`. The file path never crosses the wire — the service
 * writes the one the scan found — so the same button edits a project skill in place and a user
 * skill in `~/.beecode/skills`.
 */
function renderSkillEdit(
  skill: SkillInfo,
  row: HTMLElement,
  cb: PanelCallbacks,
  note: HTMLElement,
): HTMLElement {
  const button = h('button', {
    class: 'btn ghost small skill-edit',
    type: 'button',
    text: 'Edit',
    on: {
      click: async () => {
        if (!cb.readSkill || !cb.authorSkill) return;
        // One editor per row: a second press while the first read is in flight must not stack.
        if (row.querySelector('.skill-editor')) return;
        button.disabled = true;
        try {
          const read = await cb.readSkill(skill.name);
          openSkillEditor(skill, read.content, row, cb, note);
        } catch (error) {
          note.textContent = `Could not open ${skill.name}: ${
            error instanceof Error ? error.message : String(error)
          }`;
        } finally {
          button.disabled = false;
        }
      },
    },
  }) as HTMLButtonElement;
  return button;
}

/**
 * The inline editor for one skill's playbook.
 *
 * Mounted into the row rather than a dialog: the summary being rewritten is one line away from
 * the instructions. A successful save re-renders the card, which replaces the row this editor
 * lives in — so it closes by being replaced, and the refreshed description is the receipt.
 */
function openSkillEditor(
  skill: SkillInfo,
  content: string,
  row: HTMLElement,
  cb: PanelCallbacks,
  note: HTMLElement,
): void {
  const summary = h('input', {
    class: 'settings-input skill-editor-summary',
    type: 'text',
    placeholder: 'One line: when the agent should use this skill',
  }) as HTMLInputElement;
  summary.value = skill.description;

  const body = h('textarea', {
    class: 'settings-input skill-editor-body',
    rows: 14,
    placeholder: 'The instructions the agent follows when it loads this skill…',
  }) as HTMLTextAreaElement;
  // Set after creation: `h` skips a false prop, so spellcheck cannot arrive through props.
  body.spellcheck = false;
  body.value = content.endsWith('\n') ? content : `${content}\n`;

  const problem = h('p', { class: 'sub skill-editor-note', text: '' });

  const close = (): void => {
    editor.remove();
  };

  const save = h('button', {
    class: 'btn primary small',
    type: 'button',
    text: 'Save skill',
    on: {
      click: async () => {
        const text = body.value.trim();
        if (!text) {
          problem.textContent = 'Nothing to save — a skill needs instructions.';
          return;
        }
        save.disabled = true;
        try {
          const result = await cb.authorSkill?.(skill.name, text, summary.value.trim() || undefined);
          close();
          note.textContent = result?.created
            ? `Created ${skill.name} ✓`
            : `Saved ${skill.name} ✓`;
        } catch (error) {
          problem.textContent = `Could not save ${skill.name}: ${
            error instanceof Error ? error.message : String(error)
          }`;
          save.disabled = false;
        }
      },
    },
  }) as HTMLButtonElement;

  const cancel = h('button', {
    class: 'btn ghost small',
    type: 'button',
    text: 'Cancel',
    on: { click: close },
  });

  const editor = h(
    'div',
    { class: 'skill-editor' },
    h('div', { class: 'skill-editor-head', text: `Editing ${skill.name} · ${skill.path}` }),
    summary,
    body,
    h('div', { class: 'actions' }, save, cancel),
    problem,
  );
  row.append(editor);
  body.focus();
}

/* ------------------------------------------------------------- mcp & skills */

/**
 * The delete control for one skill.
 *
 * Deleting a playbook is destructive, so the first press only arms the button and the
 * second one — within four seconds — removes it. Whether the folder may go at all is the
 * service's call; its refusal (a skill outside the scanned roots) lands in the card note
 * rather than a dialog nobody reads.
 */
function renderSkillRemove(
  skill: SkillInfo,
  cb: PanelCallbacks,
  note: HTMLElement,
): HTMLElement {
  let timer = 0;
  const button = h('button', {
    class: 'btn ghost small skill-remove',
    type: 'button',
    text: 'Delete',
    on: {
      click: async () => {
        if (!timer) {
          button.textContent = 'Confirm delete';
          timer = window.setTimeout(() => {
            timer = 0;
            button.textContent = 'Delete';
          }, 4000);
          return;
        }

        window.clearTimeout(timer);
        timer = 0;
        button.disabled = true;
        try {
          await cb.removeSkill?.(skill.name);
          note.textContent = `Removed ${skill.name} ✓`;
        } catch (error) {
          note.textContent = `Could not remove ${skill.name}: ${
            error instanceof Error ? error.message : String(error)
          }`;
          button.disabled = false;
          button.textContent = 'Delete';
        }
      },
    },
  }) as HTMLButtonElement;
  return button;
}

/**
 * The "make global" control for a project skill.
 *
 * Copying is the safe direction — the project copy stays put — so one press is enough;
 * the service refuses a name that is already global and its message lands in the card
 * note rather than a dialog nobody reads.
 */
function renderSkillPromote(
  skill: SkillInfo,
  cb: PanelCallbacks,
  note: HTMLElement,
): HTMLElement {
  const button = h('button', {
    class: 'btn ghost small skill-promote',
    type: 'button',
    text: 'Make global',
    on: {
      click: async () => {
        button.disabled = true;
        try {
          await cb.promoteSkill?.(skill.name);
          note.textContent = `${skill.name} is available in every workspace ✓`;
        } catch (error) {
          note.textContent = `Could not make ${skill.name} global: ${
            error instanceof Error ? error.message : String(error)
          }`;
          button.disabled = false;
        }
      },
    },
  }) as HTMLButtonElement;
  return button;
}

/**
 * The install controls for plugins: one drop target, two native pickers.
 *
 * A dropped folder or `.zip` goes to the service, which validates the manifest, copies it
 * into the plugin root, switches external plugins on and reloads — so installing is one
 * gesture instead of writing files by hand, editing config and pressing reload.
 */
function renderPluginInstallZone(cb: PanelCallbacks, note: HTMLElement): HTMLElement {
  const install = async (paths: string[]): Promise<void> => {
    if (!cb.installPlugins) return;
    if (!paths.length) {
      note.textContent = 'Nothing to install — a plugin folder or a .zip is needed.';
      return;
    }

    note.textContent = 'Installing…';
    try {
      const result = await cb.installPlugins(paths);
      const installed = result.installed.length ? [`Installed ${result.installed.join(', ')} ✓`] : [];
      const refused = result.skipped.map((skip) => {
        const name = skip.path.split(/[\\/]/).pop() ?? skip.path;
        return `${name}: ${skip.reason}`;
      });
      note.textContent = [...installed, ...refused].join(' · ') || 'Nothing was installed.';
    } catch (error) {
      note.textContent = `Install failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  };

  const zone = h(
    'div',
    { class: 'skill-drop-zone plugin-drop' },
    h('div', {
      class: 'skill-drop-hint',
      text: 'Drop a plugin folder or a plugin .zip here to install it',
    }),
    h('button', {
      class: 'btn ghost small',
      type: 'button',
      text: 'Choose folder…',
      on: {
        click: async () => {
          const picked = await window.beeCode.pickDirectory({ title: 'Choose a plugin folder' });
          if (picked) await install([picked]);
        },
      },
    }),
    h('button', {
      class: 'btn ghost small',
      type: 'button',
      text: 'Choose .zip…',
      on: {
        click: async () => {
          const picked = await window.beeCode.pickFiles({
            title: 'Choose a plugin .zip',
            extensions: ['zip'],
            multiple: false,
          });
          if (picked.length) await install(picked);
        },
      },
    }),
  );

  zone.addEventListener('dragover', (event) => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    // Claim the drop: the window-level handler would otherwise copy it into the workspace.
    event.preventDefault();
    event.stopPropagation();
    zone.classList.add('over');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (event) => {
    const files = event.dataTransfer?.files;
    if (!files?.length) return;
    event.preventDefault();
    event.stopPropagation();
    zone.classList.remove('over');
    void install(window.beeCode.pathsForFiles([...files]));
  });

  return zone;
}

/**
 * External integrations: which MCP servers the service managed to connect, which tools
 * they contribute and which skills exist on disk. Server definitions are editable here,
 * but an edit only *proposes* a change: it goes back through `config.set`, where the
 * service normalizes it, reconnects and reports what actually came up. The panel renders
 * that report, so it cannot advertise a server or a tool the agent loop does not have.
 */
function renderPluginsCard(plugins: PluginInfo[] | undefined, cb: PanelCallbacks): HTMLElement {
  const card = h(
    'div',
    { class: 'card', style: 'margin-top:18px' },
    h('h4', { text: 'Plugins' }),
    h('p', {
      class: 'sub',
      text: 'Plugins add tools to the agent. The bundled starters cover PDF viewing, PDF generation and Excel export; install your own by dropping a plugin folder or .zip below.',
    }),
  );
  const installNote = h('p', { class: 'sub plugin-drop-note' });
  card.append(renderPluginInstallZone(cb, installNote), installNote);
  if (!plugins) {
    card.append(h('div', { class: 'empty', text: 'Loading plugins…' }));
    return card;
  }
  if (!plugins.length) {
    card.append(
      h('div', {
        class: 'empty',
        text: 'No plugins loaded — plugins.enabled is off, or the plugin failed to activate.',
      }),
    );
    return card;
  }

  for (const plugin of plugins) {
    const button = h('button', { class: 'btn', text: plugin.enabled ? 'Disable' : 'Enable' });
    button.addEventListener('click', () => {
      if (!cb.togglePlugin) return;
      button.disabled = true;
      void cb.togglePlugin(plugin.id, !plugin.enabled).catch(() => {
        button.disabled = false;
      });
    });

    const body = h('div', { class: 'grow' });
    const title = h('strong', {}, plugin.name, ' ', h('span', { class: 'badge', text: plugin.source }));
    if (!plugin.enabled) title.append(' ', h('span', { class: 'badge', text: 'disabled' }));
    if (plugin.error) title.append(' ', h('span', { class: 'badge', text: 'error' }));
    body.append(title);
    body.append(h('div', { class: 'sub', text: plugin.description || 'No description.' }));
    body.append(
      h('div', {
        class: 'sub',
        text: `v${plugin.version} · ${plugin.permissions.length ? plugin.permissions.join(', ') : 'no permissions'}`,
      }),
    );
    body.append(
      h('div', {
        class: 'sub',
        text: plugin.tools.length ? `tools: ${plugin.tools.map((tool) => tool.name).join(', ')}` : 'no tools',
      }),
    );
    if (plugin.error) body.append(h('div', { class: 'sub', text: plugin.error }));
    card.append(h('div', { class: 'row', style: 'align-items:flex-start;gap:12px' }, body, button));
  }

  return card;
}

export function renderIntegrations(
  host: HTMLElement,
  servers: McpServerStatus[] | undefined,
  skills: SkillInfo[] | undefined,
  plugins: PluginInfo[] | undefined,
  config: BeeCodeConfig | undefined,
  cb: PanelCallbacks,
): void {
  clear(host);
  if (!servers || !skills) {
    host.append(h('div', { class: 'empty', text: 'Loading integrations…' }));
    return;
  }

  const configured = config?.mcpServers ?? {};
  const editable = Boolean(config && cb.saveConfig);
  const statusFor = (name: string) => servers.find((entry) => entry.name === name);

  /** Apply one change to a copy of the server map; the service owns it from there. */
  const saveServers = (mutate: (draft: Record<string, McpServerConfig>) => void): void => {
    if (!config || !cb.saveConfig) return;
    const draft = JSON.parse(JSON.stringify(configured)) as Record<string, McpServerConfig>;
    mutate(draft);
    void cb.saveConfig({ ...config, mcpServers: draft });
  };

  const textInput = (value: string, placeholder: string): HTMLInputElement => {
    const input = h('input', { type: 'text', placeholder });
    Object.assign(input.style, inputStyle);
    input.value = value;
    return input;
  };

  const transportSelect = (value: McpServerConfig['transport']): HTMLSelectElement => {
    const select = h(
      'select',
      null,
      h('option', { value: 'stdio', text: 'stdio — spawn a command' }),
      h('option', { value: 'http', text: 'http — streamable HTTP' }),
    );
    Object.assign(select.style, inputStyle);
    select.value = value;
    return select;
  };

  const asTransport = (select: HTMLSelectElement): McpServerConfig['transport'] =>
    select.value === 'http' ? 'http' : 'stdio';

  /** Server names double as tool-name segments, so keep them to the safe alphabet. */
  const asName = (value: string): string => value.trim().replace(/[^A-Za-z0-9._-]+/g, '-');

  function renderServerCard(
    name: string,
    server: McpServerConfig,
    status: McpServerStatus | undefined,
  ): HTMLElement {
    const nameInput = textInput(name, 'server name');
    const transport = transportSelect(server.transport);
    const commandInput = textInput(server.command ?? '', 'command (e.g. npx)');
    const argsInput = textInput((server.args ?? []).join(' '), 'arguments, space separated');
    const urlInput = textInput(server.url ?? '', 'https://host/mcp');
    const envArea = h('textarea', { rows: 3 });
    Object.assign(envArea.style, inputStyle);
    envArea.placeholder = 'KEY=VALUE per line';
    envArea.value = formatEnv(server.env);

    const save = (): void => {
      const nextName = asName(nameInput.value);
      if (!nextName) return;
      const cfg: McpServerConfig = {
        ...server,
        transport: asTransport(transport),
        args: argsInput.value.split(/\s+/).filter(Boolean),
      };
      const command = commandInput.value.trim();
      if (command) cfg.command = command;
      else delete cfg.command;
      const url = urlInput.value.trim();
      if (url) cfg.url = url;
      else delete cfg.url;
      const env = parseEnvLines(envArea.value);
      if (env) cfg.env = env;
      else delete cfg.env;
      saveServers((draft) => {
        delete draft[name];
        draft[nextName] = cfg;
      });
    };

    return h(
      'div',
      { class: 'card' },
      h(
        'h4',
        {},
        name,
        ' ',
        h('span', { class: 'badge', text: status?.state ?? (server.enabled ? 'starting' : 'disabled') }),
        ' ',
        h('span', { class: 'badge', text: server.enabled ? 'enabled' : 'disabled' }),
      ),
      status
        ? h('p', {
            class: 'sub',
            text: [
              status.transport,
              status.serverName ? `${status.serverName} ${status.version ?? ''}`.trim() : '',
              `${status.tools.length} tool${status.tools.length === 1 ? '' : 's'}`,
            ]
              .filter(Boolean)
              .join(' · '),
          })
        : null,
      status?.error ? h('p', { class: 'sub', text: `error: ${status.error}` }) : null,
      status?.notice ? h('p', { class: 'sub warn', text: status.notice }) : null,
      ...(status?.tools ?? []).map((tool) =>
        h('p', {
          class: 'sub',
          text: `${tool.tool} — ${tool.description}${tool.mutating ? ' (needs approval)' : ' (read-only)'}`,
        }),
      ),
      editable ? h('p', { class: 'sub', text: 'Definition' }) : null,
      ...(editable ? [nameInput, transport, commandInput, argsInput, urlInput, envArea] : []),
      editable
        ? h(
            'div',
            { class: 'actions', style: 'margin-top:8px' },
            h('button', { class: 'btn small', text: 'Save', on: { click: save } }),
            h('button', {
              class: 'btn small',
              text: server.enabled ? 'Disable' : 'Enable',
              on: {
                click: () =>
                  saveServers((draft) => {
                    const entry = draft[name];
                    if (entry) entry.enabled = !entry.enabled;
                  }),
              },
            }),
            h('button', {
              class: 'btn small danger',
              text: 'Remove',
              on: {
                click: () =>
                  saveServers((draft) => {
                    delete draft[name];
                  }),
              },
            }),
          )
        : null,
    );
  }

  /** A status with no config entry is left over from an earlier config — show, don't hide. */
  function renderOrphan(status: McpServerStatus): HTMLElement {
    return h(
      'div',
      { class: 'card' },
      h('h4', {}, status.name, ' ', h('span', { class: 'badge', text: status.state })),
      h('p', {
        class: 'sub',
        text: `${status.transport} · ${status.tools.length} tools · not in the config this panel last read`,
      }),
      cb.removeMcpServer
        ? h(
            'div',
            { class: 'actions' },
            h('button', {
              class: 'btn small',
              text: 'Remove',
              on: {
                click: () => {
                  void cb.removeMcpServer?.(status.name);
                },
              },
            }),
          )
        : null,
    );
  }

  function renderAddServer(): HTMLElement {
    const nameInput = textInput('', 'server name (e.g. files)');
    const transport = transportSelect('stdio');
    const commandInput = textInput('', 'command (e.g. npx)');
    const urlInput = textInput('', 'https://host/mcp');
    // A pasted block is what people actually copy out of a README, so the same card takes it:
    // the textarea and its note live beside the fields they sit under.
    const pasteArea = h('textarea', {
      rows: '5',
      placeholder:
        '{"mcpServers": {"files": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:\\\\data"]}}}',
    }) as HTMLTextAreaElement;
    Object.assign(pasteArea.style, inputStyle, { resize: 'vertical', fontFamily: 'var(--font-mono, monospace)' });
    const pasteNote = h('p', { class: 'sub', text: '' });
    return h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Add a server' }),
      h('p', {
        class: 'sub',
        text: 'Added disabled: review the definition, then enable it to let the service spawn it.',
      }),
      nameInput,
      transport,
      commandInput,
      urlInput,
      h(
        'div',
        { class: 'actions', style: 'margin-top:8px' },
        h('button', {
          class: 'btn small',
          text: 'Add disabled',
          on: {
            click: () => {
              const key = asName(nameInput.value);
              if (!key) return;
              // 30s mirrors the normalizer default in shared/defaults.ts.
              const cfg: McpServerConfig = {
                enabled: false,
                transport: asTransport(transport),
                timeoutMs: 30_000,
                args: [],
              };
              const command = commandInput.value.trim();
              if (command) cfg.command = command;
              const url = urlInput.value.trim();
              if (url) cfg.url = url;
              saveServers((draft) => {
                draft[key] = cfg;
              });
            },
          },
        }),
      ),
      h('p', {
        class: 'sub',
        style: 'margin-top:12px',
        text:
          'Or paste a JSON configuration — an {"mcpServers": {...}} block, a {"servers": {...}} map ' +
          'or one {"command": ...} object adds every server it names, disabled with its command, ' +
          'arguments, env and headers.',
      }),
      pasteArea,
      h(
        'div',
        { class: 'actions', style: 'margin-top:8px' },
        h('button', {
          class: 'btn small',
          text: 'Add from JSON',
          on: {
            click: () => {
              const parsed = parseMcpConfigText(pasteArea.value);
              if (parsed.error) {
                pasteNote.classList.add('warn');
                pasteNote.textContent = parsed.error;
                return;
              }
              saveServers((draft) => {
                for (const entry of parsed.servers) {
                  draft[uniqueServerName(entry.name, Object.keys(draft))] = entry.config;
                }
              });
            },
          },
        }),
      ),
      pasteNote,
    );
  }

  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'MCP servers' }),
      h('p', {
        class: 'sub',
        text: 'Stored under "mcpServers" in config.json and editable below. Their tools reach the agent as mcp__<server>__<tool>; anything without readOnlyHint needs approval, and a server only starts once it is enabled.',
      }),
      h(
        'div',
        { class: 'actions' },
        h('button', {
          class: 'btn small',
          text: 'Reconnect',
          on: { click: () => void cb.reloadIntegrations?.() },
        }),
      ),
    ),
  );

  for (const [name, server] of Object.entries(configured)) {
    host.append(renderServerCard(name, server, statusFor(name)));
  }
  if (!Object.keys(configured).length) {
    host.append(h('div', { class: 'empty', text: 'No MCP servers configured.' }));
  }
  for (const status of servers.filter((entry) => !(entry.name in configured))) {
    host.append(renderOrphan(status));
  }
  if (editable) host.append(renderAddServer());

  host.append(renderPluginsCard(plugins, cb));

  host.append(renderSkillsCard(skills, cb));
  // The gallery itself is a main-area tab now; Settings keeps the way in.
  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Skills & MCP gallery' }),
      h('p', {
        class: 'sub',
        text: 'Every skill and MCP server in the published gallery snapshot, browsable by category, with a wizard that shows what will land before anything is written.',
      }),
      cb.openGallery
        ? h(
            'div',
            { class: 'row' },
            h('button', {
              class: 'btn small',
              text: 'Open the gallery',
              on: { click: () => cb.openGallery?.() },
            }),
          )
        : null,
    ),
  );
}

/**
 * The Safe Wallet, hosted by its own Configuration section instead of sitting at the bottom of
 * MCP & skills. The section only exists while Developer mode is on (see paintSettingsNav).
 */
export function renderWallet(host: HTMLElement, entries: WalletEntryView[] | undefined, cb: PanelCallbacks): void {
  clear(host);
  host.append(renderWalletCard(entries, cb));
}

/**
 * The skills card: what is installed plus the drop target that installs more.
 *
 * A dropped `SKILL.md` is written to `~/.beecode/skills/<name>/SKILL.md`; a dropped ZIP
 * installs every folder in it that carries a `SKILL.md`, scripts and references included.
 * The service owns the writing and answers with the re-scanned list, so the card never has
 * to guess which roots were read.
 */

function renderSkillsCard(skills: SkillInfo[], cb: PanelCallbacks): HTMLElement {
  const card = h('div', { class: 'card skill-drop', style: 'margin-top:18px' });
  const note = h('p', { class: 'sub skill-drop-note' });
  const picker = h('input', { class: 'skill-drop-file', type: 'file' }) as HTMLInputElement;
  picker.multiple = true;
  picker.accept = '.md,.markdown,.zip';

  const install = async (files: FileList | File[]): Promise<void> => {
    const list = Array.from(files);
    if (!list.length) return;
    const installed: string[] = [];
    for (const file of list) {
      try {
        const input: SkillInstallInput = /\.zip$/i.test(file.name)
          ? { fileName: file.name, base64: await base64Of(file) }
          : { fileName: file.name, text: await file.text() };
        installed.push(...((await cb.installSkill?.(input)) ?? []));
      } catch (error) {
        note.textContent = `Could not install ${file.name}: ${(error as Error).message}`;
        return;
      }
    }
    note.textContent = installed.length
      ? `Installed ${installed.join(', ')} ✓`
      : 'Nothing installable in that drop.';
  };

  const urlInput = h('input', { class: 'skill-url-input settings-input', type: 'text', placeholder: 'npx skills add owner/repo, or https://…/SKILL.md or …/skill.zip' }) as HTMLInputElement;
  const urlButton = h('button', { class: 'btn ghost small', type: 'button', text: 'Install' }) as HTMLButtonElement;
  const installFromUrl = async (): Promise<void> => {
    const pasted = urlInput.value.trim();
    // A gallery recipe (`npx skills add owner/repo[@slug]`) goes in the same box as a link: the
    // service resolves the repo to its SKILL.md, so the card only has to say which it read.
    const command = parseSkillInstallCommand(pasted);
    if (!pasted) {
      note.textContent = 'Paste a SKILL.md or .zip https:// URL, or an npx skills add owner/repo line.';
      return;
    }
    urlButton.disabled = true;
    note.textContent = `Installing ${command ? command.repo : pasted}…`;
    try {
      const installed = (await cb.installSkill?.(command ? { command: pasted } : { url: pasted })) ?? [];
      note.textContent = installed.length
        ? `Installed ${installed.join(', ')} ✓`
        : command
          ? `Nothing installable in ${command.repo}.`
          : 'Nothing installable at that URL.';
      if (installed.length) urlInput.value = '';
    } catch (error) {
      note.textContent = `Could not install from ${pasted}: ${(error as Error).message}`;
    } finally {
      urlButton.disabled = false;
    }
  };
  urlButton.addEventListener('click', () => void installFromUrl());
  urlInput.addEventListener('keydown', (event) => {
    if ((event as KeyboardEvent).key === 'Enter') void installFromUrl();
  });

  picker.addEventListener('change', () => {
    if (picker.files) void install(picker.files);
    picker.value = '';
  });
  card.addEventListener('dragover', (event) => {
    event.preventDefault();
    card.classList.add('over');
  });
  card.addEventListener('dragleave', () => card.classList.remove('over'));
  card.addEventListener('drop', (event) => {
    event.preventDefault();
    card.classList.remove('over');
    if (event.dataTransfer?.files) void install(event.dataTransfer.files);
  });

  card.append(
    h('h4', { text: 'Skills' }),
    h('p', {
      class: 'sub',
      text: 'SKILL.md playbooks from ~/.beecode/skills, the workspace and any configured skills.dirs. Only names and descriptions sit in the prompt; the body loads when a task matches.',
    }),
    h(
      'div',
      { class: 'skill-drop-zone' },
      h('div', { class: 'skill-drop-hint', text: 'Drop a SKILL.md or a skill .zip here to install it' }),
      h('button', { class: 'btn ghost small', type: 'button', text: 'Choose file…', on: { click: () => picker.click() } }),
      picker,
      note,
    ),
  );

  card.append(h('div', { class: 'skill-url' }, urlInput, urlButton));

  if (!skills.length) card.append(h('div', { class: 'empty', text: 'No skills found.' }));
  // A skill that already exists in the user root has nothing left to promote.
  const globallyNamed = new Set(
    skills.filter((entry) => entry.source === 'user').map((entry) => entry.name),
  );
  for (const skill of skills) {
    const row = h(
      'div',
      { class: 'skill-row' },
      h('h4', {}, skill.name, ' ', h('span', { class: 'badge', text: skill.source })),
      h('p', { class: 'sub', text: skill.description }),
    );
    if (cb.promoteSkill && skill.source !== 'user' && !globallyNamed.has(skill.name)) {
      row.append(renderSkillPromote(skill, cb, note));
    }
    if (cb.readSkill && cb.authorSkill) row.append(renderSkillEdit(skill, row, cb, note));
    if (cb.removeSkill) row.append(renderSkillRemove(skill, cb, note));
    card.append(row);
  }
  return card;
}

/** Base64 of a dropped file, chunked so a large archive cannot blow the argument limit. */
async function base64Of(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  const step = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += step) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + step));
  }
  return btoa(binary);
}

/* ----------------------------------------------------------------- subagents */

/**
 * Agents the Subagents panel may list: installed (the probe found the CLI on PATH) *and*
 * enabled in Settings — `available` is exactly that conjunction, computed by the service.
 * The whole catalogue stays reachable from the Settings card, so a CLI that is installed
 * but unticked can still be offered there.
 */
export function usableAgents(agents: AgentInfo[]): AgentInfo[] {
  return agents.filter((agent) => agent.available);
}

export function renderSubagents(
  host: HTMLElement,
  runs: SubagentRunInfo[],
  agents: AgentInfo[],
  cb: PanelCallbacks,
): void {
  clear(host);

  // This panel answers "who would run right now", not "what could be installed".
  const usable = usableAgents(agents);

  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Available agents' }),
      h(
        'p',
        {
          class: 'sub',
          text: 'Installed and enabled agents the agent can delegate to. Tick more under Settings → External agents (CLI).',
        },
      ),
      ...(usable.length
        ? usable.map((agent) =>
            h(
              'div',
              { class: 'audit-row' },
              h('span', { class: 'badge allowed', text: agent.kind }),
              h(
                'span',
                null,
                h('strong', { text: agent.label }),
                h('div', { class: 'sub', text: agent.detail ?? 'ready' }),
              ),
            ),
          )
        : // An empty catalogue means the first probe is still running: stay quiet rather
          // than claim nothing is installed.
          agents.length
          ? [
              h('div', {
                class: 'empty',
                text: 'No agent is installed and enabled yet — tick one under Settings → External agents (CLI).',
              }),
            ]
          : []),
    ),
  );

  const card = h('div', { class: 'card' }, h('h4', { text: `Runs (${runs.length})` }));
  if (!runs.length) {
    card.append(h('div', { class: 'empty', text: 'No subagent runs yet. Ask beeCode to delegate something.' }));
  }
  for (const run of [...runs].reverse()) {
    card.append(
      h(
        'div',
        { class: 'sub-run app-rule' },
        h(
          'div',
          { class: 'head' },
          h('div', null, h('div', { class: 'name', text: run.agent }), h('div', { class: 'exe', text: run.task })),
          h('span', { class: `badge ${run.status}`, text: run.status }),
        ),
        run.output ? h('pre', { text: run.output.slice(-2000) }) : null,
        run.error ? h('div', { class: 'sub', text: run.error }) : null,
        ['queued', 'running'].includes(run.status)
          ? h('button', {
              class: 'btn danger small',
              text: 'Cancel',
              on: { click: () => void cb.cancelSubagent(run.id) },
            })
          : null,
      ),
    );
  }
  host.append(card);
}

/* ------------------------------------------------------------------ activity */

export function renderActivity(host: HTMLElement, audit: AuditEntry[], cb: PanelCallbacks): void {
  clear(host);
  const card = h(
    'div',
    { class: 'card' },
    h('h4', { text: 'Desktop activity' }),
    h('p', { class: 'sub', text: 'Every gated action, newest first — also appended to ~/.beecode/audit.jsonl.' }),
    h('button', { class: 'btn small', text: 'Refresh', on: { click: () => void cb.refreshAudit() } }),
  );
  if (!audit.length) card.append(h('div', { class: 'empty', text: 'Nothing yet.' }));
  for (const entry of audit) {
    card.append(
      h(
        'div',
        { class: 'audit-row' },
        h('span', { class: 'time', text: new Date(entry.at).toLocaleTimeString() }),
        h(
          'span',
          { class: 'what' },
          h('span', { class: `badge ${entry.outcome}`, text: entry.action }),
          h('span', { text: entry.app ?? entry.target ?? entry.tool ?? '' }),
          entry.detail ? h('div', { class: 'sub', text: entry.detail }) : null,
        ),
      ),
    );
  }
  host.append(card);
}

/* ------------------------------------------------------------------- widgets */

const inputStyle = {
  width: '100%',
  marginTop: '6px',
  padding: '6px 8px',
  background: 'var(--bg-inset)',
  color: 'var(--text)',
  border: '1px solid var(--border)',
  borderRadius: '7px',
  fontFamily: 'inherit',
  fontSize: 'var(--font-size-12)',
} as const;

/** Env map → `KEY=VALUE` lines for the editor textarea. */
function formatEnv(env: Record<string, string> | undefined): string {
  return Object.entries(env ?? {})
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}

/** `KEY=VALUE` lines → env map. Blank lines and `#` comments are ignored. */
function parseEnvLines(text: string): Record<string, string> | undefined {
  const entries: Array<[string, string]> = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const at = trimmed.indexOf('=');
    if (at > 0) entries.push([trimmed.slice(0, at).trim(), trimmed.slice(at + 1).trim()]);
  }
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function textArea(value: string, onChange: (value: string) => void): HTMLElement {
  const area = h('textarea', { rows: Math.min(6, Math.max(2, value.split('\n').length)) });
  Object.assign(area.style, inputStyle, { resize: 'vertical', fontFamily: 'ui-monospace, monospace' });
  area.value = value;
  area.addEventListener('change', () => onChange(area.value));
  return area;
}

function toggle(label: string, checked: boolean, onChange: (checked: boolean) => void): HTMLElement {
  /**
   * The state has to appear on the click, not on the next paint. `.chip` hides its input,
   * so the `on` class is the entire visible state of the switch: painting it only at build
   * time left every switch in Settings → General looking dead until Save rebuilt the
   * section, which read as "the toggles do not work".
   */
  const chip = h(
    'label',
    { class: `chip${checked ? ' on' : ''}`, style: 'margin-bottom:8px' },
    h('input', {
      type: 'checkbox',
      checked,
      on: {
        change: (event: Event) => {
          const input = event.target as HTMLInputElement;
          chip.classList.toggle('on', input.checked);
          onChange(input.checked);
        },
      },
    }),
    document.createTextNode(label),
  );
  return chip;
}

/* ---------------------------------------------------------- agent catalogue */

/**
 * Enable state of the CLI agent catalogue, held at module scope like `pendingSettings`.
 *
 * It used to live in the render closure, so any repaint rebuilt it from the last probe
 * answer. `agents.save` re-probes every CLI (about ten seconds) and the settings page
 * repaints on its own (the catalogue probe, a detect, switching page), so a click inside
 * that window was replaced by an answer that predated it: the service had already written
 * config.json while the box showed the old value.
 */
export interface AgentsDraftState {
  /** Per-agent enable state, seeded from the catalogue once per dialog. */
  on: Map<string, boolean>;
  /** Commands added in this card that the probed catalogue does not know yet. */
  extra: CliAgentEntry[];
  /** Bumped on every click; a save only reconciles a response nobody has superseded. */
  version: number;
  /** Serialises saves across repaints: two cards must never write at once. */
  queue: Promise<void>;
  /** Checkboxes of the card on screen; a render rebinds them. */
  boxes: Map<string, HTMLInputElement>;
  /** A fresh catalogue was asked for and has not been folded in yet. */
  refreshPending: boolean;
  /** True once the catalogue has seeded `on`; closing the dialog clears it. */
  seeded: boolean;
}

let pendingAgents: AgentsDraftState | undefined;

/** An empty draft: the first render after the dialog opens, and tests. */
export function newAgentsDraft(): AgentsDraftState {
  return {
    on: new Map(),
    extra: [],
    version: 0,
    queue: Promise.resolve(),
    boxes: new Map(),
    refreshPending: false,
    seeded: false,
  };
}

/**
 * Take the shared draft for one render. The first render seeds `on` from the catalogue;
 * every later one keeps it, so a repaint cannot undo a click - while a CLI that showed up
 * in the meantime still gets a starting value.
 */
export function adoptAgentsDraft(
  pending: AgentsDraftState | undefined,
  catalogue: AgentInfo[],
): AgentsDraftState {
  const draft = pending ?? newAgentsDraft();
  if (!draft.seeded) {
    draft.on.clear();
    for (const agent of catalogue) draft.on.set(agent.id, agent.enabled === true);
    draft.seeded = true;
    return draft;
  }
  for (const agent of catalogue) {
    if (!draft.on.has(agent.id)) draft.on.set(agent.id, agent.enabled === true);
  }
  return draft;
}

/**
 * Fold an explicitly probed catalogue into the draft. The answer is the truth, but only
 * for a draft nobody has clicked since `stamp` - otherwise the click wins.
 */
export function adoptAgentCatalogue(
  draft: AgentsDraftState,
  agents: AgentInfo[],
  stamp: number,
): boolean {
  if (stamp !== draft.version) return false;
  let changed = false;
  for (const agent of agents) {
    if (agent.kind !== 'cli' || typeof agent.enabled !== 'boolean') continue;
    if (draft.on.get(agent.id) === agent.enabled) continue;
    draft.on.set(agent.id, agent.enabled);
    const box = draft.boxes.get(agent.id);
    if (box) box.checked = agent.enabled;
    changed = true;
  }
  // A custom command the probe knows now is a catalogue row; the pending copy would be
  // persisted twice.
  const live = new Set(agents.map((agent) => agent.id));
  for (let index = draft.extra.length - 1; index >= 0; index -= 1) {
    if (live.has(draft.extra[index].id)) draft.extra.splice(index, 1);
  }
  return changed;
}

/** Closing the dialog is Cancel: the next render re-reads the catalogue. */
export function resetAgentsDraft(draft: AgentsDraftState): void {
  draft.on.clear();
  draft.extra.length = 0;
  draft.boxes.clear();
  draft.refreshPending = false;
  draft.seeded = false;
  // `version` and `queue` survive: a save still in flight must not overlap the next one.
}

export function clearAgentsDraft(): void {
  if (pendingAgents) resetAgentsDraft(pendingAgents);
}

/**
 * External coding agents. The presets are always listed (a CLI found on PATH is offered
 * even when it is not enabled yet); enabling one persists a `subagents.cliAgents` entry
 * through `agents.save`, which probes again and returns the refreshed catalogue.
 */
function renderAgentsCard(
  agents: AgentInfo[],
  cb: PanelCallbacks,
  setNote: (text: string) => void,
): HTMLElement {
  const catalogue = agents.filter((agent) => agent.kind === 'cli');
  // Out of this render: a repaint reuses the draft instead of rebuilding it, so the click
  // it would otherwise undo survives (see AgentsDraftState).
  const draft = adoptAgentsDraft(pendingAgents, catalogue);
  pendingAgents = draft;
  const on = draft.on;
  /** Commands added in this card that the probed catalogue does not know yet. */
  const extra = draft.extra;
  /** Checkbox per agent id, so a rejected entry can be put back without a re-render. */
  const boxes = draft.boxes;
  boxes.clear();

  const entryFor = (agent: AgentInfo): CliAgentEntry => ({
    id: agent.id,
    label: agent.label,
    command: agent.command ?? agent.id,
    args: agent.args ?? [],
    enabled: on.get(agent.id) === true,
    ...(agent.custom ? { custom: true } : {}),
  });

  /**
   * The list to persist: every enabled agent, plus the user’s own commands even when
   * they are off (`enabled: false`). The old code dropped them, so unticking a custom
   * command deleted it from config.json the next time any other agent was toggled.
   */
  const buildEntries = (): CliAgentEntry[] => {
    const list: CliAgentEntry[] = [];
    for (const agent of catalogue) {
      const entry = entryFor(agent);
      if (!entry.enabled && agent.custom !== true) continue;
      list.push(entry);
    }
    return [...list, ...extra];
  };

  /**
   * Persist the model, one request at a time: overlapping `agents.save` calls raced and
   * the slower answer won. A save never re-renders the panel — the checkbox keeps its
   * own state and only an explicit detect (or a new custom row) refreshes the card.
   */
  const persist = (refresh = false): Promise<void> => {
    if (refresh) draft.refreshPending = true;
    draft.queue = draft.queue.then(async () => {
      const stamp = draft.version;
      setNote('saving agents…');
      let saved: AgentInfo[] | undefined;
      try {
        saved = await cb.saveAgents?.(buildEntries());
      } catch (error) {
        setNote(`agents failed: ${(error as Error).message}`);
        return;
      }
      // The service normalises what it is given (duplicate commands and reserved ids are
      // dropped), so the echo is the truth — but only for a list nobody has superseded:
      // applying an older echo would undo the click that came after it.
      if (saved && stamp === draft.version) {
        const live = new Set(saved.map((agent) => agent.id));
        for (const agent of saved) {
          if (agent.kind !== 'cli' || typeof agent.enabled !== 'boolean') continue;
          on.set(agent.id, agent.enabled);
          const box = boxes.get(agent.id);
          if (box) box.checked = agent.enabled;
        }
        for (const agent of catalogue) {
          if (live.has(agent.id) || on.get(agent.id) !== true) continue;
          on.set(agent.id, false);
          const box = boxes.get(agent.id);
          if (box) box.checked = false;
        }
        for (let index = extra.length - 1; index >= 0; index -= 1) {
          if (live.has(extra[index].id)) extra.splice(index, 1);
        }
      }
      // An echo that has been superseded still saved something; say so instead of
      // claiming the edits still on screen are on disk.
      setNote(
        stamp === draft.version
          ? 'agents saved ✓'
          : 'agents saved ✓ — newer edits are not saved yet',
      );
      if (draft.refreshPending) {
        draft.refreshPending = false;
        await cb.detectAgents?.();
      }
    });
    return draft.queue;
  };

  const toggle = (agent: AgentInfo, enabled: boolean): void => {
    draft.version += 1;
    on.set(agent.id, enabled);
    void persist();
  };

  const agentRow = (agent: AgentInfo): HTMLElement => {
    const box = h('input', {
      type: 'checkbox',
      checked: on.get(agent.id) === true,
      on: { change: (event: Event) => toggle(agent, (event.target as HTMLInputElement).checked) },
    });
    boxes.set(agent.id, box);
    return h(
      'div',
      { class: 'agent-row' },
      h('label', { class: 'agent-name' },
        box,
        h('span', { text: agent.label }),
        agent.custom ? h('span', { class: 'badge', text: 'custom' }) : null,
      ),
      h('span', { class: 'agent-detail' },
        h('span', { class: `badge ${agent.onPath ? 'allowed' : 'denied'}`, text: agent.onPath ? 'on PATH' : 'not found' }),
        h('span', { class: 'mono sub', text: agent.command ?? agent.id }),
        agent.version ? h('span', { class: 'sub', text: agent.version }) : null,
      ),
    );
  };

  const rows = catalogue.map(agentRow);

  const customInput = h('input', {
    class: 'settings-input',
    type: 'text',
    placeholder: 'C:\\tools\\my-agent.cmd',
  });
  const addCustom = (): void => {
    const command = customInput.value.trim();
    if (!command) return;
    const label = command.split(/[\\/]/).pop() || command;
    customInput.value = '';
    // Kept aside until the service reports it back, then folded into the catalogue.
    extra.push({ id: label, label, command, args: [], enabled: true, custom: true });
    void persist(true);
  };

  return h(
    'div',
    { class: 'card' },
    h('h4', { text: 'External agents (CLI)' }),
    h('p', {
      class: 'sub',
      text: 'beeCode probes these commands on PATH and reads their version. An enabled agent can be delegated to by subagent_delegate; a missing binary is simply unavailable.',
    }),
    h('div', { class: 'settings-row' },
      h('button', {
        class: 'btn small',
        type: 'button',
        text: 'Detect agents',
        on: {
          click: async () => {
            setNote('probing PATH…');
            const stamp = draft.version;
            try {
              const probed = await cb.detectAgents?.();
              if (probed) adoptAgentCatalogue(draft, probed, stamp);
              setNote('detection finished');
            } catch (error) {
              setNote(`detection failed: ${(error as Error).message}`);
            }
          },
        },
      }),
    ),
    ...rows,
    h('div', { class: 'settings-row' },
      customInput,
      h('button', { class: 'btn small', type: 'button', text: 'Add command', on: { click: addCustom } }),
    ),
  );
}

/* ---------------------------------------------------------------- settings */

const PROVIDER_IDS: ProviderId[] = ['openai', 'anthropic', 'azure-openai', 'ollama', 'openai-compatible'];

function settingsInput(
  value: string,
  onChange: (next: string) => void,
  placeholder = '',
): HTMLInputElement {
  const input = h('input', { class: 'settings-input', type: 'text', placeholder });
  input.value = value;
  input.addEventListener('change', () => onChange(input.value.trim()));
  return input;
}

function settingsField(label: string, control: HTMLElement, help?: string): HTMLElement {
  return h(
    'label',
    { class: 'settings-field' },
    h('span', { text: label }),
    control,
    help ? h('span', { class: 'settings-help', text: help }) : undefined,
  );
}

function uniqueModelId(models: ModelPreset[], seed: string): string {
  const taken = new Set(models.map((model) => model.id));
  if (!taken.has(seed)) return seed;
  let index = 2;
  while (taken.has(`${seed}-${index}`)) index += 1;
  return `${seed}-${index}`;
}

/**
 * Settings panel — the LLM endpoint and the working directory.
 *
 * Edits are staged in a draft and committed with one Save, so a half-typed base URL
 * never reaches the agent service. No key material is collected here: a preset can
 * only NAME the environment variable holding the key, because config.json is world
 * readable user state and must stay shareable.
 */
/* ------------------------------------------- config cards (non-policy state) */

type Note = (text: string) => void;

/** Clamped number input: config.json values are user-editable, so the UI pins the range. */
function settingsNumber(
  value: number,
  onChange: (next: number) => void,
  limits: { min: number; max: number } = { min: 0, max: Number.MAX_SAFE_INTEGER },
): HTMLInputElement {
  const input = h('input', {
    class: 'settings-input',
    type: 'number',
    min: String(limits.min),
    max: String(limits.max),
  });
  input.value = Number.isFinite(value) ? String(value) : String(limits.min);
  input.addEventListener('change', () => {
    const parsed = Number(input.value);
    if (!Number.isFinite(parsed)) {
      input.value = String(value);
      return;
    }
    const clamped = Math.min(limits.max, Math.max(limits.min, Math.round(parsed)));
    input.value = String(clamped);
    onChange(clamped);
  });
  return input;
}

function settingsRange(
  value: number,
  min: number,
  max: number,
  onChange: (value: number) => void,
  format: (value: number) => string,
): HTMLElement {
  const output = h('span', { class: 'settings-range-value', text: format(value) });
  const input = h('input', {
    class: 'settings-range',
    type: 'range',
    min: String(min),
    max: String(max),
    step: '1',
  }) as HTMLInputElement;
  input.value = String(value);
  input.addEventListener('input', () => {
    output.textContent = format(Number(input.value));
  });
  input.addEventListener('change', () => onChange(Number(input.value)));
  return h('span', { class: 'settings-range-wrap' }, input, output);
}

function settingsText(
  value: string,
  onChange: (next: string) => void,
  placeholder = '',
): HTMLInputElement {
  const input = h('input', { class: 'settings-input', type: 'text', placeholder });
  input.value = value;
  input.addEventListener('change', () => onChange(input.value.trim()));
  return input;
}

function settingsChoice<T extends string>(
  values: ReadonlyArray<{ value: T; label: string }>,
  current: T,
  onChange: (next: T) => void,
): HTMLSelectElement {
  const select = h('select', { class: 'settings-input' });
  for (const entry of values) {
    const option = h('option', { text: entry.label });
    option.value = entry.value;
    option.selected = entry.value === current;
    select.append(option);
  }
  select.addEventListener('change', () => onChange(select.value as T));
  return select;
}

/**
 * The voice field of a local voice pack (docs/voice-mode.md): the voices that were actually
 * installed, each with a Hear button so the choice is made by ear rather than by name. A
 * pack's voices are a closed list — what ships in its manifest — so this replaces the free
 * text field rather than sitting beside it; a typed name it cannot say would only fall back.
 */
function packVoiceField(input: {
  voices: readonly string[];
  defaultVoice: string;
  value: string;
  onPick: (name: string) => void;
  onHear: (name: string) => void;
}): HTMLElement {
  const list = h('div', { class: 'voice-pack' });
  const pick = h('div', { class: 'voice-pack-rows', role: 'radiogroup', 'aria-label': 'Reply voice' });
  const rows: HTMLButtonElement[] = [];
  const paint = (picked: string): void => {
    for (const row of rows) {
      const on = row.dataset.voice === picked;
      row.classList.toggle('is-picked', on);
      row.setAttribute('aria-checked', String(on));
    }
  };
  for (const voice of input.voices) {
    const name = h('button', {
      class: 'voice-pack-name',
      type: 'button',
      role: 'radio',
      text: voice,
      title: voice === input.defaultVoice ? `${voice} — the pack's default` : voice,
    });
    name.dataset.voice = voice;
    name.addEventListener('click', () => {
      // The default voice is written as "no name", the same way the text field left it empty.
      const next = voice === input.defaultVoice && input.value !== voice ? '' : voice;
      input.onPick(next);
      paint(voice);
    });
    rows.push(name);
    const hear = h('button', {
      class: 'voice-pack-hear',
      type: 'button',
      text: 'Hear',
      title: `Hear ${voice}`,
      'aria-label': `Hear ${voice}`,
    });
    hear.addEventListener('click', () => input.onHear(voice));
    pick.append(h('div', { class: 'voice-pack-row' }, name, hear));
  }
  list.append(pick);
  paint(input.value.trim() || input.defaultVoice);
  return list;
}

/** Which Settings page a config card belongs to. General used to hold all of them. */
export type ConfigTab = 'general' | 'media' | 'models' | 'workspace' | 'desktop' | 'agents';

/**
 * The heading card a split page opens with. The sub line carries the whole of the page's
 * explanation, because the cards under it were written to stand alone.
 */
const CONFIG_TAB_HEAD: Record<ConfigTab, { title: string; sub: string }> = {
  general: {
    title: 'General',
    sub: 'App-wide switches: run setup again, the background service and developer mode. Changes are saved automatically.',
  },
  models: {
    title: 'Models',
    sub: 'Endpoint, model and keys. The default is what a new session starts with; API keys go to secrets.json, never to config.json.',
  },
  workspace: {
    title: 'Workspace',
    sub: 'The folder beeCode may read, write and run commands in. Changing it starts new sessions in the new folder — sessions already open keep theirs.',
  },
  desktop: {
    title: 'Desktop',
    sub: 'What beeCode may drive on your desktop, and the browser dock it opens pages in. Screenshots and clicks are tool calls, so Permissions still applies.',
  },
  agents: {
    title: 'Agents',
    sub: 'How the loop behaves and who it may delegate to: the step cap, subagents, and the external CLI agents it can call.',
  },
  media: {
    title: 'Media',
    sub: 'Speech, image and video generation for the agent, and the local toolchain that runs speech on this machine. Changes are saved automatically.',
  },
};

/** The sentence out of a thrown value, for a status line that has no room for a stack. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Every config.json field the Permissions section does not own, editable here.
 *
 * The point is discoverability: an error message may say "raise agent.maxSteps in settings",
 * and settings must then actually contain that field. Rules (what the agent may do) stay in
 * the Permissions section; preferences (how it runs) live here.
 */
function renderConfigCards(
  draft: BeeCodeConfig,
  note: Note,
  cb: PanelCallbacks,
  tab: ConfigTab,
): HTMLElement[] {
  const touch = (): void => note('unsaved changes');

  const agentCard = h(
    'div',
    { class: 'card' },
    h('h4', { text: 'Agent' }),
    h('p', {
      class: 'sub',
      text: 'How the loop behaves. Max steps is the cap behind "Stopped after N steps without finishing": raise it here for long tasks. Approval rules and the auto-approved tool list stay in Settings → Permissions.',
    }),
    settingsField(
      'Default mode',
      settingsChoice<AgentMode>(
        [
          { value: 'ask', label: MODE_LABELS.ask.label },
          { value: 'plan', label: MODE_LABELS.plan.label },
          { value: 'act', label: MODE_LABELS.act.label },
          { value: 'autonomous', label: MODE_LABELS.autonomous.label },
        ],
        draft.agent.defaultMode,
        (next) => {
          draft.agent.defaultMode = next;
          touch();
        },
      ),
    ),
    settingsField(
      'Max steps',
      settingsNumber(
        draft.agent.maxSteps,
        (next) => {
          draft.agent.maxSteps = next;
          touch();
        },
        { min: 1, max: 500 },
      ),
    ),
    settingsField(
      'Reply verbosity',
      settingsRange(
        draft.agent.verbosity,
        VERBOSITY_MIN,
        VERBOSITY_MAX,
        (next) => {
          draft.agent.verbosity = clampVerbosity(next);
          touch();
        },
        (level) => verbosityLabel(level),
      ),
      'How much detail answers carry: 1 terse, 5 verbose.',
    ),
    settingsField(
      'Chat verbosity',
      chatVerbosityRow(cb.chat),
      'What the Chat tab paints: how many tool cards appear, and whether they start open. Applied on press — a display setting beside the colour scheme, not a config.json value.',
    ),
    settingsField(
      'Agent working directory',
      settingsText(
        draft.agent.workingDir,
        (next) => {
          draft.agent.workingDir = next;
          touch();
        },
        'empty: follows the workspace folder',
      ),
      'Empty follows the workspace folder. An explicit folder is a second permitted root and survives a switch.',
    ),
  );

  /**
   * "Start the service with the app" and an HTTP port used to sit here and nothing read
   * either of them: the window spawns the service over stdio on launch and owns its life.
   * Two switches that could never do anything are worse than none, so the card keeps the
   * action the supervisor does support — a restart.
   */
  const serviceCard = h(
    'div',
    { class: 'card' },
    h('h4', { text: 'Service' }),
    h('p', {
      class: 'sub',
      text: 'The background agent service starts with the app and speaks JSON-RPC over stdio to this window; the HTTP transport is for headless use and other clients.',
    }),
    h(
      'div',
      { class: 'settings-actions' },
      h('button', {
        class: 'btn small',
        type: 'button',
        text: 'Restart service',
        on: {
          click: (event: Event) => {
            const button = event.currentTarget as HTMLButtonElement;
            button.disabled = true;
            void (cb.restartService?.() ?? Promise.resolve({ ok: false }))
              .then((result) => {
                button.disabled = false;
                note(
                  result?.ok
                    ? 'service restarted'
                    : 'the service did not come back — see the status in the header',
                );
              })
              .catch((error: unknown) => {
                button.disabled = false;
                note(`restart failed: ${(error as Error).message}`);
              });
          },
        },
      }),
    ),
  );

  // Setup is not a setting, but this is where a user looks when the *starting state* is wrong,
  // and re-walking five pages beats hunting for where a folder or a key is kept.
  const setupCard = h(
    'div',
    { class: 'card' },
    h('h4', { text: 'Setup' }),
    h('p', {
      class: 'sub',
      text: 'The first-run wizard asks for a workspace, a model and the mode sessions start in. Run it again to walk those pages — nothing is reset, each page opens on the answer in use now.',
    }),
    h(
      'div',
      { class: 'settings-actions' },
      h('button', {
        class: 'btn small',
        type: 'button',
        text: 'Run setup again',
        on: { click: () => cb.rerunSetup?.() },
      }),
    ),
  );

  const desktopCard = h(
    'div',
    { class: 'card' },
    h('h4', { text: 'Desktop control' }),
    h('p', {
      class: 'sub',
      text: 'Whether the agent may see and drive windows at all. The hard stop for input is in Settings → Permissions; this switch puts the driver in mock mode, so the tools see no real window; switch the desktop_* tools themselves off in Settings → Tools.',
    }),
    toggle('Desktop tools enabled', draft.desktop.enabled, (checked) => {
      draft.desktop.enabled = checked;
      touch();
    }),
    settingsField(
      'Driver',
      settingsChoice<DesktopConfig['driver']>(
        [
          { value: 'helper', label: 'helper — UI Automation + CDP' },
          { value: 'cua', label: 'cua — an external cua-driver, all platforms' },
          { value: 'mock', label: 'mock — tests and CI' },
        ],
        draft.desktop.driver,
        (next) => {
          draft.desktop.driver = next;
          touch();
        },
      ),
    ),
  );

  const browserCard = h(
    'div',
    { class: 'card' },
    h('h4', { text: 'Internal browser' }),
    h('p', {
      class: 'sub',
      text: 'Cookies and cache are kept per workspace: two workspaces never share a login, and switching back to a workspace restores its session.',
    }),
    toggle('Browser tools enabled', draft.browser.enabled, (checked) => {
      draft.browser.enabled = checked;
      touch();
    }),
    toggle('Middle-click closes a tab', draft.browser.middleClickClosesTabs, (checked) => {
      draft.browser.middleClickClosesTabs = checked;
      touch();
    }),
    toggle('Keep cookies and cache (per workspace)', draft.browser.persistSession, (checked) => {
      draft.browser.persistSession = checked;
      touch();
    }),
    toggle('Run page scripts', draft.browser.allowScripts, (checked) => {
      draft.browser.allowScripts = checked;
      touch();
    }),
    toggle('Show the AI cursor', draft.browser.showCursor, (checked) => {
      draft.browser.showCursor = checked;
      touch();
    }),
    settingsField(
      'Max open tabs',
      settingsNumber(
        draft.browser.maxTabs,
        (next) => {
          draft.browser.maxTabs = next;
          touch();
        },
        { min: 1, max: 32 },
      ),
    ),
    settingsField(
      'Home page',
      settingsText(
        draft.browser.homeUrl,
        (next) => {
          draft.browser.homeUrl = next;
          touch();
        },
        'https://example.com',
      ),
    ),
    settingsField(
      'User agent',
      settingsChoice(
        [
          { value: 'chrome', label: 'Chrome (recommended)' },
          { value: 'chrome-mobile', label: 'Chrome, mobile' },
          { value: 'native', label: 'Electron (native)' },
        ],
        draft.browser.userAgent ?? 'chrome',
        (next) => {
          draft.browser.userAgent = next;
          touch();
        },
      ),
    ),
  );

  const subagentCard = h(
    'div',
    { class: 'card' },
    h('h4', { text: 'Subagents' }),
    h('p', {
      class: 'sub',
      text: 'Delegated runs the parent agent can spawn. Sessions run in parallel too — one slow turn in a session no longer blocks the others.',
    }),
    toggle('Subagent tools enabled', draft.subagents.enabled, (checked) => {
      draft.subagents.enabled = checked;
      touch();
    }),
    settingsField(
      'Max concurrent runs',
      settingsNumber(
        draft.subagents.maxConcurrent,
        (next) => {
          draft.subagents.maxConcurrent = next;
          touch();
        },
        { min: 1, max: 16 },
      ),
    ),
  );

  const devToolsButton = h('button', {
    class: 'btn ghost small',
    type: 'button',
    text: 'Open DevTools (Console)',
  }) as HTMLButtonElement;
  devToolsButton.disabled = !draft.features.developerMode;
  devToolsButton.addEventListener('click', () => {
    void cb.openDevTools?.();
  });
  const developerCard = h(
    'div',
    { class: 'card' },
    h('h4', { text: 'Developer' }),
    h('p', {
      class: 'sub',
      text: 'Developer mode reveals the Console and other browser developer tools for this window (Ctrl+Shift+I).',
    }),
    toggle('Developer mode', draft.features.developerMode, (checked) => {
      draft.features.developerMode = checked;
      devToolsButton.disabled = !checked;
      touch();
    }),
    devToolsButton,
  );

  // The cua driver is the one desktop driver that has to be installed before it can be
  // chosen, so its card carries both halves: the install, update, reinstall and remove that
  // upstream's installer runs, and a switch that saves itself — one click, no restart.
  const cuaCard = cuaDriverCard({
    ...cb,
    cuaDriverCurrent: () => draft.desktop.driver,
    cuaDriverUse: async () => {
      draft.desktop.driver = 'cua';
      draft.desktop.enabled = true;
      await cb.saveConfig?.({ ...draft });
    },
  });

  // One Settings page per group: the same cards, only the ones the page owns.
  const cards: Array<[ConfigTab, HTMLElement]> = [
    ['agents', agentCard],
    ['general', setupCard],
    ['general', serviceCard],
    ['desktop', desktopCard],
    ['desktop', cuaCard],
    ['desktop', browserCard],
    ['agents', subagentCard],
    ['general', developerCard],
  ];
  return cards.filter(([owner]) => owner === tab).map(([, card]) => card);
}

/**
 * Last portal status this Settings card saw. Cached so a repaint (adding a model, turning the
 * portal off) does not flash the status line while the service is asked again.
 */
let portalStatusCache: LlmPortalStatus | undefined;

/**
 * The Settings draft outlives the DOM that built it. A save repaints the dialog from the
 * persisted config the moment `config.set` resolves, and that repaint used to build a
 * fresh draft — so an edit made while the save was still in flight vanished when it
 * landed. Worse, the closure that opened the dialog then painted its own draft back over
 * the new DOM, which is why the page showed "saved ✓" with the edit ticked while
 * config.json did not have it.
 *
 * Held here, like `pendingPolicy`, so every repaint reuses one draft; `dirty` decides
 * whether the persisted config is allowed to replace it.
 */
export interface SettingsDraftState {
  draft: BeeCodeConfig;
  /** True while the draft holds edits the config on disk does not have. */
  dirty: boolean;
  /** Keys typed but not saved yet, by preset id; they outlive a repaint like the draft does. */
  keys?: Record<string, string>;
}

/** Cards with no model name yet: normalizeConfig drops them, so only the draft holds them. */
export function unfinishedModelIds(draft: BeeCodeConfig): Set<string> {
  return new Set(draft.models.filter((preset) => !preset.model.trim()).map((preset) => preset.id));
}

let pendingSettings: SettingsDraftState | undefined;

/** A fresh, editable copy of the persisted config — where a Settings draft starts. */
function cloneSettingsDraft(config: BeeCodeConfig): BeeCodeConfig {
  return {
    ...config,
    agent: { ...config.agent },
    workspace: { ...config.workspace, root: config.workspace?.root ?? '', recent: [...(config.workspace?.recent ?? [])] },
    features: {
      ...config.features,
      goalTodo: config.features?.goalTodo ?? true,
      slateLiveByDefault: config.features?.slateLiveByDefault ?? true,
    },
    subagents: { ...config.subagents, cliAgents: (config.subagents.cliAgents ?? []).map((agent) => ({ ...agent })) },
    service: { ...config.service },
    desktop: { ...config.desktop },
    browser: { ...config.browser },
    media: {
      asr: { ...config.media.asr },
      tts: { ...config.media.tts },
      image: { ...config.media.image },
      video: { ...config.media.video },
      outputDir: config.media.outputDir,
      videoPollSeconds: config.media.videoPollSeconds,
      videoTimeoutSeconds: config.media.videoTimeoutSeconds,
    },
    models: config.models.map((model) => ({ ...model })),
  };
}

/**
 * Which draft the next render paints: the unsaved one the user is still typing into, or a
 * clean copy of `config`. A clean draft is always rebuilt — that is how an outside change
 * reaches the page — while a dirty one is kept, which is what lets an edit survive the
 * repaint a save triggers, and a look at another Settings page. The page is only a view of
 * the draft, so the object is updated in place and every closure keeps sharing it.
 */
export function adoptSettingsDraft(
  pending: SettingsDraftState | undefined,
  config: BeeCodeConfig,
): SettingsDraftState {
  // A dirty draft is kept so an edit survives the repaint a save triggers; a draft holding
  // work the config cannot describe is kept for the same reason (settingsDraftHasWork).
  // Only a dirty one is "unsaved", and only that one may arm the autosave.
  if (pending && (pending.dirty || settingsDraftHasWork(pending))) return pending;
  return { draft: cloneSettingsDraft(config), dirty: false };
}

/**
 * Work a save cannot carry, so rebuilding the draft from `config` would delete it: a card
 * with no model name yet (normalizeConfig drops those, so the service drops them from the
 * config it returns) and a key the user typed that has not been sent yet. It is not an
 * unsaved edit — nothing can be written until the card gets its model name — so it keeps the
 * draft alive across a repaint without ever arming the autosave.
 */
export function settingsDraftHasWork(pending: SettingsDraftState): boolean {
  return unfinishedModelIds(pending.draft).size > 0 || Object.keys(pending.keys ?? {}).length > 0;
}

/** The note an edit sets — the only signal that the draft is ahead of the config. */
export function settingsNoteIsDirty(text: string): boolean {
  return /unsaved/i.test(text);
}

/** After a save resolves: did the draft change while the payload was in flight? */
export function settingsDraftMoved(sent: string, draft: BeeCodeConfig): boolean {
  return JSON.stringify(draft) !== sent;
}

/** Keep a held draft from writing old values back over a change saved from somewhere else. */
export function rebaseSettingsDraft(before: BeeCodeConfig, after: BeeCodeConfig): void {
  if (pendingSettings) rebaseChanges(pendingSettings.draft, before, after);
}

/** Forget the draft — the dialog was closed, so its unsaved edits go with it. */
export function clearSettingsDraft(): void {
  // Closing the dialog must not drop an edit that is still waiting for its auto-save.
  flushAutoSave();
  pendingSettings = undefined;
}

const AUTO_SAVE_MS = 600;
let autoSaveTimer: ReturnType<typeof setTimeout> | undefined;
let autoSaveNow: (() => Promise<void>) | undefined;
let undoListOpen = false;

function flushAutoSave(): void {
  if (autoSaveTimer === undefined) return;
  clearTimeout(autoSaveTimer);
  autoSaveTimer = undefined;
  void autoSaveNow?.();
}

/** A save repaints the dialog: that takes the caret from a text field and shuts an open dropdown. */
function isTypingIn(host: HTMLElement): boolean {
  const el = typeof document === 'undefined' ? null : (document.activeElement as HTMLInputElement | null);
  if (!el || !host.contains?.(el)) return false;
  return el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || (el.tagName === 'INPUT' && !/^(checkbox|radio|button|range)$/.test(el.type));
}

export function renderSettings(
  host: HTMLElement,
  config: BeeCodeConfig,
  cb: PanelCallbacks,
  agents: AgentInfo[] = [],
  tab: ConfigTab = 'general',
): void {
  const held = adoptSettingsDraft(pendingSettings, config);
  pendingSettings = held;
  const draft: BeeCodeConfig = held.draft;
  /** Painted per paint(): the header note and the one in the save bar at the bottom. */
  let notes: HTMLElement[] = [];

  /** Text only: no dirty mark, no autosave. Reporting state is not an edit. */
  const writeNote = (text: string): void => {
    // A repaint replaces the notes; adopt whatever the live DOM holds.
    if (notes.length === 0 || !notes.every((el) => el.isConnected)) {
      notes = [...host.querySelectorAll<HTMLElement>('.settings-note')];
    }
    for (const el of notes) el.textContent = text;
  };

  /**
   * An edit. The 'unsaved …' note is the only mark that this draft is ahead of the config, so
   * it is also what keeps the draft across the repaint a save triggers — and what arms the
   * autosave. A repaint must write through writeNote(): arming the autosave from a repaint
   * turned every save into the next save, 600 ms apart, for as long as Settings stayed open.
   */
  const setNote = (text: string): void => {
    if (settingsNoteIsDirty(text)) held.dirty = true;
    writeNote(text);
    if (settingsNoteIsDirty(text)) scheduleSave();
  };

  const scheduleSave = (): void => {
    if (!cb.saveConfig) return;
    clearTimeout(autoSaveTimer);
    autoSaveNow = save;
    autoSaveTimer = setTimeout(() => {
      if (isTypingIn(host)) return scheduleSave();
      autoSaveTimer = undefined;
      void save();
    }, AUTO_SAVE_MS);
  };

  const save = async (): Promise<void> => {
    if (!cb.saveConfig) return;
    setNote('saving…');
    // What is on its way right now: an edit made while the save is in flight is not in
    // it, so the note must not claim everything is saved.
    const sent = JSON.stringify(draft);
    const sentKeys: Record<string, string> = { ...keys };
    try {
      await cb.saveConfig({
        ...draft,
        // A key travels only when the user typed one; a blank field keeps the stored key.
        models: draft.models.map((preset) => {
          const typed = keys[preset.id];
          return typed ? { ...preset, apiKey: typed } : { ...preset };
        }),
      }, { fromDraft: true });
      // Only the keys that actually travelled are cleared — one typed during the flight
      // is still an unsaved edit.
      // So is the key of an unfinished card: the saved config left that card out.
      const unfinished = unfinishedModelIds(draft);
      for (const id of Object.keys(sentKeys)) {
        if (keys[id] === sentKeys[id] && !unfinished.has(id)) delete keys[id];
      }
      const moved =
        settingsDraftMoved(sent, draft) || Object.keys(keys).some((id) => !unfinished.has(id));
      // Only an edit that outran the save leaves the draft dirty. A new card with no model
      // name is not an edit that can be written — `config` cannot hold it — so the draft
      // stays dirty only from `moved`; adoptSettingsDraft keeps the card anyway
      // (settingsDraftHasWork). Marking the card dirty is what kept the note on 'unsaved
      // changes' for as long as it existed, and an 'unsaved' note arms the autosave.
      held.dirty = moved;
      if (notes[0]?.isConnected !== false) paint();
      setNote(
        moved
          ? 'saved ✓ — newer edits are not saved yet'
          : unfinished.size
            ? 'saved ✓ — except the new model, which needs a model name'
            : 'saved ✓',
      );
      if (moved) scheduleSave();
    } catch (error) {
      setNote(`save failed: ${(error as Error).message}`);
    }
  };

  /** Keys typed but not yet saved, by preset id. A stored key is never rendered back. */
  const keys: Record<string, string> = (held.keys ??= {});

  const undo = async (ids: number[]): Promise<void> => {
    if (!cb.saveConfig || !ids.length) return;
    // A pending edit goes in first, so the undo is applied on top of it.
    clearTimeout(autoSaveTimer);
    autoSaveTimer = undefined;
    if (held.dirty) await save();
    if (unfinishedModelIds(draft).size) {
      setNote('undo: give the new model a model name, or remove it, first');
      return;
    }
    if (held.dirty) return;
    try {
      const next = revertChanges(draft, ids);
      await cb.saveConfig(next, { record: false });
      dropHistory(ids);
      pendingSettings = undefined;
      renderSettings(host, next, cb, agents, tab);
    } catch (error) {
      setNote(`undo failed: ${(error as Error).message}`);
    }
  };

  const undoCard = (): HTMLElement => {
    const selected = new Set<number>();
    const rows = historyEntries().map((entry) => {
      const box = h('input', { type: 'checkbox' }) as HTMLInputElement;
      box.addEventListener('change', () => {
        if (box.checked) selected.add(entry.id);
        else selected.delete(entry.id);
      });
      const time = new Date(entry.time).toLocaleTimeString();
      return h('label', { class: 'undo-row' }, box, h('span', { text: ` ${time} — ${entry.label}` }));
    });
    return h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Recent changes' }),
      h('p', {
        class: 'sub',
        text: rows.length
          ? 'Tick the changes to revert. This session only, last 20. API keys cannot be restored.'
          : 'No changes in this session yet.',
      }),
      ...rows,
      undoButton(
        () => [...selected],
        (ids) => configRestores(draft, ids),
        (ids) => void undo(ids),
      ),
    );
  };

  const paint = (): void => {
    clear(host);
    const note = h('span', { class: 'settings-note' });
    notes = [note];

    /* ----- header ----- */
    host.append(
      h(
        'div',
        { class: 'card settings-head' },
        h('h4', { text: CONFIG_TAB_HEAD[tab].title }),
        h('p', {
          class: 'sub',
          text: CONFIG_TAB_HEAD[tab].sub,
        }),
        h(
          'div',
          { class: 'settings-actions' },
          h('button', {
            class: 'btn small',
            type: 'button',
            text: 'Undo Changes',
            on: {
              click: () => {
                undoListOpen = !undoListOpen;
                paint();
              },
            },
          }),
          note,
        ),
      ),
    );
    if (undoListOpen) host.append(undoCard());

    if (tab === 'models') {
      /* ----- model presets ----- */
      if (!draft.models.length) {
        // A fresh install ships no presets, so this is the first thing the page shows.
        host.append(
          h(
            'div',
            { class: 'card' },
            h('h4', { text: 'No model yet' }),
            h('p', {
              class: 'sub',
              text: 'beeCode ships no presets. Run setup to sign in or name a provider and paste its key, or add a model below.',
            }),
          ),
        );
      }
      draft.models.forEach((preset, index) => {
        const radio = h('input', { type: 'radio', class: 'settings-radio-input' });
        radio.name = 'beecode-default-model';
        radio.checked = draft.defaultModelId === preset.id;
        radio.addEventListener('change', () => {
          draft.defaultModelId = preset.id;
          paint();
          setNote('unsaved changes');
        });

        const provider = h('select', { class: 'settings-input' });
        for (const id of PROVIDER_IDS) {
          const option = h('option', { text: id });
          option.value = id;
          option.selected = id === preset.provider;
          provider.append(option);
        }
        // The sign-in row reads the token store; until it reports a token there is nothing to
        // probe with, so the picker asks it before spending a request.
        let signedIn = false;
        const picker = modelPicker({
          cacheKey: preset.id,
          presetId: preset.id,
          preset,
          draftKey: () => keys[preset.id],
          listModels: cb.listModels,
          canProbe: () => signedIn,
          setNote,
        });
        provider.addEventListener('change', () => {
          preset.provider = provider.value as ProviderId;
          picker.schedule();
          setNote('unsaved changes');
        });

        const contextWindow = h('input', { class: 'settings-input', type: 'number', min: '0' });
        contextWindow.value = preset.contextWindow ? String(preset.contextWindow) : '';
        contextWindow.addEventListener('change', () => {
          const parsed = Number(contextWindow.value);
          preset.contextWindow = Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
          setNote('unsaved changes');
        });

        // The model field pairs an override input with the advertised-model dropdown. In one
        // column of the card grid the two controls collided, so it takes the whole row.
        const modelField = settingsField('Model', picker.el);
        modelField.classList.add('settings-field-wide');

        host.append(
          h(
            'div',
            { class: 'card' },
            h(
              'div',
              { class: 'preset-head' },
              h('label', { class: 'settings-default' }, radio, h('span', { text: 'default' })),
              settingsInput(preset.label, (next) => {
                preset.label = next;
                setNote('unsaved changes');
              }, 'Model name'),
              h('span', { class: 'preset-id', text: preset.id, title: preset.id }),
              h('button', {
                class: 'btn small danger',
                type: 'button',
                text: 'Remove',
                on: {
                  click: () => {
                    // Removing the last one is allowed: an empty list is the state a fresh
                    // install starts in, and setup can configure a model again.
                    draft.models.splice(index, 1);
                    if (draft.defaultModelId === preset.id) draft.defaultModelId = draft.models[0]?.id ?? '';
                    paint();
                    // Without this the draft is not dirty: nothing autosaves and the next
                    // render starts again from the stored list, card included.
                    setNote('unsaved changes');
                  },
                },
              }),
            ),
            h(
              'div',
              { class: 'preset-grid preset-body' },
              settingsField('Provider', provider),
              settingsField(
                'Base URL',
                settingsInput(preset.baseUrl ?? '', (next) => {
                  preset.baseUrl = next || undefined;
                  setNote('unsaved changes');
                  picker.schedule();
                }, 'https://api.example.com/v1'),
              ),
              modelField,
              providerSignInRow(preset, {
                field: settingsField,
                callbacks: cb,
                setNote,
                onState: (value) => {
                  if (value === signedIn) return;
                  signedIn = value;
                  // Signing in changes what the endpoint answers, so what the media rows were
                  // told about it is stale from this moment on.
                  mediaProbeCache.clear();
                  if (value) picker.schedule();
                },
                touched: (repaint) => {
                  setNote('unsaved changes');
                  picker.schedule();
                  if (repaint) paint();
                },
              }),
              settingsField(
                'API key',
                h('input', {
                  class: 'settings-input',
                  type: 'password',
                  autocomplete: 'off',
                  value: keys[preset.id] ?? '',
                  placeholder: preset.hasKey ? 'stored — leave blank to keep' : 'paste the key to store it',
                  on: {
                    input: (event: Event) => {
                      keys[preset.id] = (event.target as HTMLInputElement).value;
                      setNote('unsaved changes');
                      picker.schedule();
                    },
                  },
                }),
              ),
              // One line about how the key is kept at rest. Not a switch: it is not a
              // preference, and the renderer learns the state, never a value.
              ...(config.secretsState
                ? [
                    h('p', {
                      class: 'sub',
                      text: config.secretsState.sealed
                        ? 'Keys are sealed with the wallet key (AES-256-GCM) in secrets.json.'
                        : `Keys are not sealed — ${config.secretsState.reason ?? 'the store is unavailable'}.`,
                    }),
                  ]
                : []),
              settingsField(
                'API key env var',
                settingsInput(preset.apiKeyEnv ?? '', (next) => {
                  preset.apiKeyEnv = next || undefined;
                  setNote('unsaved changes');
                  picker.schedule();
                }, 'optional, e.g. OPENAI_API_KEY'),
                'Read from the environment at request time — never written to config.json.',
              ),
              settingsField('Context window', contextWindow),
            ),
            h(
              'div',
              { class: 'preset-foot' },
              h('p', {
                class: 'sub',
                text: preset.baseUrl
                  ? `Endpoint: ${preset.baseUrl}`
                  : 'Endpoint: provider default. Set a Base URL for a custom or self-hosted gateway.',
              }),
              h('p', {
                class: 'sub',
                text: preset.hasKey
                  ? 'Key: stored — leave the field blank to keep it.'
                  : 'Key: not set — paste one above; a stored key wins over the env var and .env.llm API_KEY',
              }),
            ),
          ),
        );
      });

      host.append(
        h(
          'div',
          { class: 'card' },
          h('button', {
            class: 'btn small',
            type: 'button',
            text: '+ Add model',
            on: {
              click: () => {
                draft.models.push({
                  id: uniqueModelId(draft.models, 'custom'),
                  label: 'Custom model',
                  provider: 'openai-compatible',
                  model: '',
                  baseUrl: '',
                  apiKeyEnv: 'BEECODE_LLM_API_KEY',
                });
                // Nothing to save yet: the card has no model name, so adoptSettingsDraft
                // keeps the draft (settingsDraftHasWork) without calling it unsaved.
                paint();
              },
            },
          }),
          h('p', {
            class: 'sub',
            text: 'The key itself is read from the named environment variable at request time — it is never written to config.json.',
          }),
        ),
      );

      /* ----- LLM portal ----- */
      const portal = draft.portal;
      const portalLine = h('p', { class: 'sub' });
      const portalShow = (status: LlmPortalStatus | undefined): void => {
        if (!status) return;
        if (status.error) {
          portalLine.textContent = `portal: ${status.error}`;
          return;
        }
        if (!status.enabled) {
          portalLine.textContent = `Not used — a preset the portal delivered earlier keeps working. Origin: ${status.origin}`;
          return;
        }
        if (!status.connected) {
          portalLine.textContent = `Not signed in — press Connect to read the key, endpoint and models for ${status.email || 'your account'}.`;
          return;
        }
        const count = status.models.length;
        const list = count
          ? `${count} model${count === 1 ? '' : 's'} (${status.models.slice(0, 3).join(', ')}${count > 3 ? ', …' : ''})`
          : 'no model list';
        const expiry = status.keyExpiresAt
          ? `, key valid until ${new Date(status.keyExpiresAt).toLocaleDateString()}`
          : '';
        portalLine.textContent = `Connected as ${status.email} — ${list}${expiry} via ${status.baseUrl ?? status.origin}`;
      };
      portalShow(portalStatusCache);
      if (!portalStatusCache) {
        void cb.portalStatus
          ?.()
          .then((status) => {
            portalStatusCache = status;
            portalShow(status);
          })
          .catch(() => undefined);
      }
      const portalOriginInput = h('input', {
        class: 'settings-input',
        value: portal.origin,
        placeholder: 'https://enter.ne1.dev',
        on: {
          input: (event: Event) => {
            portal.origin = (event.target as HTMLInputElement).value;
            setNote('unsaved changes');
          },
        },
      });
      const portalEmailInput = h('input', {
        class: 'settings-input',
        value: portal.email,
        placeholder: 'you@example.com',
        on: {
          input: (event: Event) => {
            portal.email = (event.target as HTMLInputElement).value;
            setNote('unsaved changes');
          },
        },
      });
      const portalPasswordInput = h('input', {
        class: 'settings-input',
        type: 'password',
        placeholder: 'portal password — kept in secrets.json, never in config.json',
        on: { input: () => setNote('unsaved changes') },
      });
      const connectPortal = async (): Promise<void> => {
        portal.enabled = true;
        const password = portalPasswordInput.value;
        portalPasswordInput.value = '';
        portalLine.textContent = 'signing in to the portal…';
        try {
          const answer = await cb.portalSync?.({
            origin: portal.origin,
            email: portal.email,
            password,
          });
          if (!answer) {
            portalLine.textContent = 'portal sync is not available in this build';
            return;
          }
          portalStatusCache = answer.status;
          // The service folded the portal's preset into the stored config: adopt it so pressing
          // Save does not write this draft's pre-sync model list back over it.
          draft.models = answer.config.models.map((preset) => ({ ...preset, apiKey: undefined }));
          draft.defaultModelId = answer.config.defaultModelId;
          draft.portal = { ...answer.config.portal };
          paint();
          setNote(answer.status.error ? `portal: ${answer.status.error}` : 'portal connected ✓');
        } catch (error) {
          portalLine.textContent = `portal: ${error instanceof Error ? error.message : String(error)}`;
        }
      };

      host.append(
        h(
          'div',
          { class: 'card' },
          h('h4', { text: 'LLM portal' }),
          h('p', {
            class: 'sub',
            text: 'Read the endpoint, the key and the model list straight from an LLM access portal instead of typing them. The issued key AND the password go to secrets.json — config.json only keeps the origin and the account.',
          }),
          portalLine,
          h(
            'div',
            { class: 'settings-grid' },
            settingsField('Origin', portalOriginInput),
            settingsField('Account e-mail', portalEmailInput),
            settingsField('Password', portalPasswordInput),
          ),
          h(
            'div',
            { class: 'settings-row' },
            h('button', {
              class: 'btn small',
              type: 'button',
              text: 'Connect',
              on: { click: () => void connectPortal() },
            }),
            h('button', {
              class: 'btn small',
              type: 'button',
              text: portal.enabled ? 'Turn portal off' : 'Turn portal on',
              on: {
                click: () => {
                  portal.enabled = !portal.enabled;
                  paint();
                  setNote(portal.enabled ? 'portal enabled — unsaved changes' : 'portal off — unsaved changes');
                },
              },
            }),
          ),
        ),
      );
    }

    if (tab === 'media') {
      /* ----- media: speech, images and video (docs/media.md) ----- */
      const mediaCard = h(
        'div',
        { class: 'card' },
        h('h4', { text: 'Media' }),
        h('p', {
          class: 'sub',
          text:
            'Speech to text, text to speech, image and video generation for the agent. A ' +
            'capability runs while it is ticked and its preset still exists — until then the tools ' +
            'are not registered at all, so the ' +
            'model never sees them. Every call is billed by the preset’s provider — unless the ' +
            'capability names “Local”, which runs whisper.cpp and piper on this machine, with ' +
            'no endpoint and no key, once the media toolchain is installed. Speech to ' +
            'text and text to speech also power voice mode in the composer (docs/voice-mode.md): ' +
            'a microphone button appears there once speech to text is on, and a speaker toggle ' +
            'reads replies back once text to speech is on.',
        }),
      );
      // What the endpoint already reported per preset, so the first paint of a repaint
      // does not flash "custom" for a model the provider does list.
      const mediaReported: Record<string, MediaModelReport> = {};
      for (const preset of draft.models) {
        const cached = mediaProbeCache.get(mediaProbeKey(preset));
        if (cached) mediaReported[preset.id] = cached;
      }
      for (const row of mediaSettingsRows(draft, mediaReported)) {
        const capability = draft.media[row.id];
        mediaCard.append(
          toggle(`${row.label} — \`${row.tool}\``, row.enabled, (checked) => {
            capability.enabled = checked;
            // repaint so the row's own warning appears or clears with the switch
            paint();
            setNote('unsaved changes');
          }),
          settingsField(
            `${row.label} preset`,
            settingsChoice(
              row.presetOptions,
              row.presetId,
              (next) => {
                if (next) capability.presetId = next;
                else delete capability.presetId;
                // the row's "preset default (<model>)" label follows the preset it names
                paint();
                setNote('unsaved changes');
              },
            ),
            'The preset supplies the endpoint and the key; a capability with no preset registers no tool.',
          ),
          settingsField(
            `${row.label} model`,
            mediaModelField(
              row,
              capability,
              draft.models.find((model) => model.id === row.presetId),
              cb.listModels,
              () => setNote('unsaved changes'),
            ),
            "What the provider is asked for. The dropdown is the model list the selected preset's endpoint advertises; leave it on preset default to use the preset's own model.",
          ),
        );
        if (row.warning) mediaCard.append(h('p', { class: 'sub warn', text: row.warning }));

        if (row.id === 'tts') {
          // A local voice pack knows which voices it can actually say, so those replace the
          // free text field and each one can be heard (docs/voice-mode.md).
          const pack = cb.voicePack?.();
          const packed = pack?.voices.filter((voice) => voice.trim()) ?? [];
          mediaCard.append(
            settingsField(
              'Voice',
              packed.length && pack
                ? packVoiceField({
                    voices: packed,
                    defaultVoice: pack.defaultVoice,
                    value: capability.voice ?? '',
                    onPick: (next) => {
                      if (next) capability.voice = next;
                      else delete capability.voice;
                      setNote('unsaved changes');
                    },
                    onHear: (voice) => cb.auditionVoice?.(voice),
                  })
                : settingsText(
                    capability.voice ?? '',
                    (next) => {
                      if (next) capability.voice = next;
                      else delete capability.voice;
                      setNote('unsaved changes');
                    },
                    'alloy',
                  ),
              packed.length && pack
                ? `The voices the ${pack.engine} pack installed. Press Hear to compare; leaving the default voice picked lets the pack choose (${pack.defaultVoice}).`
                : 'The voice name sent to the speech endpoint; empty lets the provider use alloy.',
            ),
          );
          // Which engine speaks is its own switch, so trying Kokoro never costs the `local`
          // preset and the preset never has to be re-picked to change voice.
          if (row.localEngine) {
            mediaCard.append(
              settingsField(
                'Local engine',
                settingsChoice(
                  LOCAL_TTS_ENGINES.map((engine) => ({
                    value: engine.id,
                    label: `${engine.label} — ${engine.note}`,
                  })),
                  row.localEngine,
                  (next) => {
                    capability.localEngine = next as LocalTtsEngine;
                    setNote('unsaved changes');
                  },
                ),
                'Which engine speaks while the preset is the local one.',
              ),
            );
          }
        } else if (row.id === 'asr' && capability.presetId === LOCAL_MEDIA_PRESET) {
          // What this machine was detected as, and which whisper model the tier table picked
          // from it, with the model dropdown that overrides the pick (docs/asr-tiering.md).
          mediaCard.append(
            asrModelField({
              capability,
              probe: cb.mediaAsr,
              onChange: () => setNote('unsaved changes'),
            }),
          );
        }
      }
      host.append(mediaCard);
      /* ----- local media toolchain (docs/media-playback.md) ----- */
      host.append(mediaToolchainCard(cb));
      // The Voice Gallery is a page of its own now (the topbar's Voices button), not a card
      // here: a catalogue of 77 voices needs the room a settings card cannot give it.
    }

    if (tab === 'workspace') {
      /* ----- workspace ----- */
      const workspace = draft.workspace;
      const pickWorkspace = async (): Promise<void> => {
        const picked = await cb.pickDirectory?.({
          title: 'Choose a workspace folder',
          defaultPath: workspace.root || workspace.recent[0],
        });
        if (!picked) return;
        setNote('applying the workspace…');
        try {
          await cb.setWorkspace?.(picked);
          setNote('workspace saved ✓');
        } catch (error) {
          setNote(`workspace failed: ${(error as Error).message}`);
        }
      };

      host.append(
        h(
          'div',
          { class: 'card' },
          h('h4', { text: 'Workspace' }),
          h('p', {
            class: 'sub',
            text: 'The folder the agent reads, writes and runs commands in. beeCode never falls back to its installation directory: with no workspace the file and shell tools are refused. Existing sessions keep the folder they were created with.',
          }),
          h(
            'div',
            { class: 'settings-row' },
            h('span', {
              class: 'settings-path',
              text: workspace.root || 'no workspace folder selected',
              title: workspace.root,
            }),
            h('button', {
              class: 'btn small',
              type: 'button',
              text: workspace.root ? 'Change…' : 'Choose…',
              on: { click: () => void pickWorkspace() },
            }),
            workspace.root
              ? h('button', {
                  class: 'btn small danger',
                  type: 'button',
                  text: 'Forget',
                  on: {
                    click: async () => {
                      await cb.forgetWorkspace?.(workspace.root);
                      setNote('workspace forgotten');
                    },
                  },
                })
              : null,
          ),
          workspace.recent.length
            ? h(
                'div',
                { class: 'settings-recent' },
                h('span', { class: 'sub', text: 'Recent' }),
                ...workspace.recent.map((path) =>
                  h('button', {
                    class: 'settings-recent-item',
                    type: 'button',
                    text: path,
                    title: `Use ${path}`,
                    on: {
                      click: async () => {
                        await cb.setWorkspace?.(path);
                        setNote('workspace saved ✓');
                      },
                    },
                  }),
                ),
              )
            : null,
        ),
      );

      // The folder is the one setting whose consequences outlive the dialog, so the page says
      // what switching it does and does not do — the same words the setup wizard shows.
      host.append(
        h(
          'div',
          { class: 'card' },
          h('h4', { text: 'Managing workspaces' }),
          h('p', {
            class: 'sub',
            text: 'Where the folder is switched, and what each switch leaves alone.',
          }),
          workspaceGuideList(),
        ),
      );
    }

    if (tab === 'general') {
      /* ----- feature switches ----- */
      host.append(
        h(
          'div',
          { class: 'card' },
          h('h4', { text: 'Goal & to-do' }),
          h('p', {
            class: 'sub',
            text: 'Adds the goal_write / todo_write tools and the plan panel above the composer. Turning it off removes the tools from the model schema, so the agent cannot plan into a panel that is hidden.',
          }),
          toggle('Show the goal and the plan', draft.features.goalTodo, (checked) => {
            draft.features.goalTodo = checked;
            setNote('unsaved changes');
          }),
        ),
      );

      /* ----- slates ----- */
      host.append(
        h(
          'div',
          { class: 'card' },
          h('h4', { text: 'Slates and live pages' }),
          h('p', {
            class: 'sub',
            text: 'A slate version is HTML built by its own scripts, so it opens live: the scripts run in the slate sandbox and the page reaches only the origins the slate declares. The live bar is gone with this on \u2014 the page fills its whole tab.',
          }),
          toggle('Open live pages automatically', draft.features.slateLiveByDefault, (checked) => {
            draft.features.slateLiveByDefault = checked;
            setNote('unsaved changes \u2014 press Save');
          }),
        ),
      );
    }

    /* ----- everything else in config.json ----- */
    host.append(...renderConfigCards(draft, setNote, cb, tab));

    if (tab === 'agents') {
      /* ----- external CLI agents ----- */
      host.append(renderAgentsCard(agents, cb, setNote));
    }

    /* The header scrolls away, so the save status is repeated under the cards. */
    const footNote = h('span', { class: 'settings-note' });
    notes.push(footNote);
    host.append(
      h(
        'div',
        { class: 'card settings-actions' },
        footNote,
      ),
    );
  };

  paint();
  // A draft carried over from another Settings page is still ahead of the config: say so,
  // but a repaint is not an edit. This line is what made every save repaint the Models page
  // (and re-probe its models) and the repaint arm the next save.
  if (held.dirty) writeNote('unsaved changes');
}
/* ---------------------------------------------------------------- scheduler */

/** The four modes a scheduled run can start in — the same set the composer offers. */
const SCHEDULE_MODES: AgentMode[] = ['ask', 'plan', 'act', 'autonomous'];

/** What the form starts with — a rule anyone can read at a glance. */
const DEFAULT_WHEN = 'daily:09:00';

/** How far ahead the hint's one-off example sits, so it is never already in the past. */
const EXAMPLE_AHEAD_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * What the schedule form holds, kept outside the render on purpose: the page is repainted
 * whenever a schedule fires, and a draft living in the render closure went with the DOM. The
 * half-typed rule was lost — and, worse, so was `editing`, so the next Save quietly created a
 * duplicate instead of updating the schedule that was open.
 */
interface ScheduleDraft {
  editing?: string;
  name: string;
  prompt: string;
  when: string;
  cwd: string;
  mode: AgentMode;
  /** What the form last said, kept so a repaint does not wipe the message either. */
  note: string;
  failed: boolean;
}

let scheduleDraft: ScheduleDraft | undefined;

/** The last outcome of a row action, kept by schedule id so a repaint does not eat it. */
const scheduleNotes = new Map<string, { text: string; failed: boolean; sessionId?: string }>();

/** The schedule whose Delete was clicked once: the second click is the confirmation. */
let scheduleDeletePending: string | undefined;

function scheduleError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The hint's one-off example, always in the future — a past date is exactly the trap. */
function whenHint(): string {
  const soon = formatMoment(new Date(Date.now() + EXAMPLE_AHEAD_MS).toISOString());
  return `once:${soon} · every:30m · daily:09:00 · weekly:mon,thu@17:30`;
}

/**
 * The Scheduled runs page: the same list the `schedule` tool edits, so a schedule created in
 * chat shows up here and one created here is visible to the model.
 *
 * One form below the list instead of a modal: a schedule is a prompt plus a rule, so editing
 * in place keeps the whole set readable while one of them is open.
 */
export function renderScheduler(host: HTMLElement, schedules: Schedule[], cb: PanelCallbacks): void {
  clear(host);

  if (!scheduleDraft) {
    scheduleDraft = {
      name: '',
      prompt: '',
      when: DEFAULT_WHEN,
      cwd: '',
      mode: 'act',
      note: '',
      failed: false,
    };
  }
  const draft = scheduleDraft;
  // An edit whose schedule is gone — deleted in chat, or on another surface — cannot be saved.
  if (draft.editing && !schedules.some((entry) => entry.id === draft.editing)) draft.editing = undefined;
  // Notes die with the row they belong to.
  for (const id of [...scheduleNotes.keys()]) {
    if (!schedules.some((entry) => entry.id === id)) scheduleNotes.delete(id);
  }
  if (scheduleDeletePending && !schedules.some((entry) => entry.id === scheduleDeletePending)) {
    scheduleDeletePending = undefined;
  }

  const title = h('h4', { text: 'New schedule' });
  const nameInput = h('input', {
    class: 'settings-input',
    id: 'schedule-name',
    type: 'text',
    placeholder: 'Morning triage',
  }) as HTMLInputElement;
  const whenInput = h('input', {
    class: 'settings-input',
    id: 'schedule-when',
    type: 'text',
    placeholder: DEFAULT_WHEN,
  }) as HTMLInputElement;
  // The rule is text because it is a rule, but nobody should have to type a date by hand to
  // schedule one run: the picker writes the same `once:` rule into the field beside it.
  const onceInput = h('input', {
    class: 'settings-input',
    id: 'schedule-once',
    type: 'datetime-local',
  }) as HTMLInputElement;
  const promptInput = h('textarea', {
    class: 'settings-input',
    id: 'schedule-prompt',
    placeholder: 'Summarise my inbox and list what needs a reply',
  }) as HTMLTextAreaElement;
  promptInput.rows = 3;
  const modeInput = h(
    'select',
    { class: 'settings-input', id: 'schedule-mode' },
    ...SCHEDULE_MODES.map((mode) => h('option', { value: mode, text: MODE_LABELS[mode].label })),
  ) as HTMLSelectElement;
  // The working folder is chosen, never typed: the workspaces the app already knows are one
  // click away, and anything else — a folder the user still has to create included — comes
  // from the native picker the rest of the app uses.
  const cwdInput = h('select', { class: 'settings-input', id: 'schedule-cwd' }) as HTMLSelectElement;
  const cwdBrowse = h('button', {
    class: 'btn ghost small',
    type: 'button',
    text: 'Choose…',
    title: 'Start this run in another folder — pick an existing one or create a new one',
  });

  /** Two paths name the same folder when they differ only in case or in a trailing separator. */
  function sameFolder(a: string, b: string): boolean {
    const norm = (value: string) => value.replace(/[\\/]+$/, '').toLowerCase();
    return norm(a) === norm(b);
  }

  /** Fill the picker: the default, every workspace the app knows, and the current choice. */
  function paintCwd(selected: string): void {
    const known = (cb.workspaceChoices?.() ?? []).filter((entry) => Boolean(entry));
    clear(cwdInput);
    cwdInput.append(h('option', { value: '', text: 'Workspace folder (default)' }));
    for (const entry of [...known, ...(selected ? [selected] : [])]) {
      const seen = Array.from(cwdInput.options).some((option) => sameFolder(option.value, entry));
      if (seen) continue;
      cwdInput.append(
        h('option', {
          value: entry,
          text: entry,
          title: entry,
        }),
      );
    }
    cwdInput.value = selected;
    if (cwdInput.selectedIndex < 0) cwdInput.value = '';
  }
  const feedback = h('div', { class: 'hint', text: '' });

  cwdBrowse.addEventListener('click', () => {
    void (async () => {
      try {
        const picked = await cb.pickDirectory?.({
          title: 'Working folder for this run — pick an existing folder or create one',
          defaultPath: cwdInput.value || undefined,
        });
        if (picked) {
          paintCwd(picked);
          draft.cwd = picked;
        }
      } catch (error) {
        say(scheduleError(error), true);
      }
    })();
  });

  const submit = h('button', { class: 'btn primary small', type: 'button', text: 'Add schedule' });
  const cancel = h('button', { class: 'btn ghost small', type: 'button', text: 'Cancel edit' });
  cancel.hidden = true;

  /** Push the draft into the fields. Everything the form shows comes from here. */
  function paintForm(): void {
    const editing = draft.editing ? schedules.find((entry) => entry.id === draft.editing) : undefined;
    title.textContent = editing ? `Edit “${editing.name}”` : 'New schedule';
    submit.textContent = editing ? 'Save changes' : 'Add schedule';
    cancel.hidden = !editing;
    nameInput.value = draft.name;
    promptInput.value = draft.prompt;
    whenInput.value = draft.when;
    modeInput.value = draft.mode;
    paintCwd(draft.cwd);
    paintOnce();
    feedback.textContent = draft.note;
    feedback.className = draft.failed ? 'hint error' : 'hint';
  }

  /** Read the fields back into the draft, so a repaint mid-typing restores what was typed. */
  function keep(): void {
    draft.name = nameInput.value;
    draft.prompt = promptInput.value;
    draft.when = whenInput.value;
    draft.cwd = cwdInput.value;
    draft.mode = modeInput.value as AgentMode;
  }

  /** A `once:` rule is the only one the date picker speaks for. */
  function paintOnce(): void {
    const rule = draft.when.trim();
    onceInput.value = rule.startsWith('once:') ? rule.slice('once:'.length).replace(' ', 'T') : '';
  }

  /** Say something in the form's own line — the place a Save error belongs. */
  function say(text: string, failed = false): void {
    draft.note = text;
    draft.failed = failed;
    feedback.textContent = text;
    feedback.className = failed ? 'hint error' : 'hint';
  }

  for (const input of [nameInput, promptInput, whenInput, modeInput, cwdInput]) {
    input.addEventListener('input', keep);
    input.addEventListener('change', keep);
  }
  whenInput.addEventListener('change', () => paintOnce());
  onceInput.addEventListener('change', () => {
    if (!onceInput.value) return;
    draft.when = `once:${onceInput.value.replace('T', ' ')}`;
    whenInput.value = draft.when;
  });

  function reset(): void {
    draft.editing = undefined;
    draft.name = '';
    draft.prompt = '';
    draft.when = DEFAULT_WHEN;
    draft.cwd = '';
    draft.mode = 'act';
    draft.note = '';
    draft.failed = false;
    paintForm();
  }

  function beginEdit(schedule: Schedule): void {
    draft.editing = schedule.id;
    draft.name = schedule.name;
    draft.prompt = schedule.prompt;
    draft.when = formatWhen(schedule);
    draft.cwd = schedule.cwd ?? '';
    draft.mode = schedule.mode;
    draft.note = '';
    draft.failed = false;
    paintForm();
    nameInput.focus();
  }

  async function save(): Promise<void> {
    keep();
    const input: ScheduleInput = {
      ...(draft.editing ? { id: draft.editing } : {}),
      name: draft.name.trim(),
      prompt: draft.prompt.trim(),
      when: draft.when.trim(),
      mode: draft.mode,
      // Sent even when empty: emptying the picker has to clear the folder the schedule used
      // before, and the service clears on an empty string rather than on a missing field.
      cwd: draft.cwd.trim(),
    };
    try {
      await cb.saveSchedule?.(input);
      reset();
      // The save repainted the page while the form still held the submitted values, so the
      // cleared form has to be pushed out once the draft is already reset.
      cb.repaint?.();
    } catch (error) {
      say(scheduleError(error), true);
    }
  }

  submit.addEventListener('click', () => void save());
  cancel.addEventListener('click', () => reset());

  /** Record what a row action did, next to that row instead of in the form's feedback line. */
  const rowNote = (id: string, text?: string, failed = false, sessionId?: string): void => {
    if (text) scheduleNotes.set(id, { text, failed, sessionId });
    else scheduleNotes.delete(id);
    cb.repaint?.();
  };

  const actionButton = (
    label: string,
    cls: string,
    onClick: () => void | Promise<void>,
  ): HTMLButtonElement => {
    const button = h('button', { class: cls, type: 'button', text: label });
    button.addEventListener('click', () => void onClick());
    return button;
  };

  const row = (schedule: Schedule): HTMLElement => {
    /** A one-off that fired, or whose time has passed: nothing is left to run. */
    const spent = schedule.kind === 'once' && !schedule.nextRunAt;
    const status = !schedule.enabled
      ? spent
        ? 'finished — nothing left to run'
        : 'paused'
      : schedule.nextRunAt
        ? `next ${formatMoment(schedule.nextRunAt)}`
        : 'no future run';
    const last = schedule.lastResult
      ? `${schedule.runCount} run${schedule.runCount === 1 ? '' : 's'} · last ${schedule.lastResult}`
      : 'never run';

    const buttons: HTMLButtonElement[] = [
      actionButton('Run now', 'btn small', async () => {
        try {
          const sessionId = await cb.runSchedule?.(schedule.id);
          rowNote(schedule.id, sessionId ? 'Started a session' : 'Started', false, sessionId);
        } catch (error) {
          rowNote(schedule.id, scheduleError(error), true);
        }
      }),
    ];
    // A spent one-off has nothing to pause or resume; only its prompt and timing can change.
    if (!spent) {
      buttons.push(
        actionButton(schedule.enabled ? 'Pause' : 'Resume', 'btn ghost small', async () => {
          try {
            await cb.saveSchedule?.({ id: schedule.id, enabled: !schedule.enabled });
            rowNote(schedule.id);
          } catch (error) {
            rowNote(schedule.id, scheduleError(error), true);
          }
        }),
      );
    }
    buttons.push(actionButton('Edit', 'btn ghost small', () => beginEdit(schedule)));
    if (scheduleDeletePending === schedule.id) {
      buttons.push(
        actionButton('Really delete', 'btn danger small', async () => {
          scheduleDeletePending = undefined;
          try {
            await cb.removeSchedule?.(schedule.id);
          } catch (error) {
            rowNote(schedule.id, scheduleError(error), true);
          }
          cb.repaint?.();
        }),
        actionButton('Keep', 'btn ghost small', () => {
          scheduleDeletePending = undefined;
          cb.repaint?.();
        }),
      );
    } else {
      buttons.push(
        actionButton('Delete', 'btn ghost small', () => {
          scheduleDeletePending = schedule.id;
          cb.repaint?.();
        }),
      );
    }

    const note = scheduleNotes.get(schedule.id);
    const sessionId = note?.sessionId;
    return h(
      'div',
      { class: 'sched-rule' },
      h(
        'div',
        { class: 'head' },
        h('strong', { class: 'name', text: schedule.name }),
        h('span', { class: spent ? 'badge spent' : 'badge', text: describeKind(schedule.kind) }),
      ),
      h('div', { class: 'sub', text: describeSchedule(schedule) }),
      h('div', { class: 'sub', text: `${status} · ${last}` }),
      schedule.prompt
        ? h('div', { class: 'sub prompt', text: schedule.prompt, title: schedule.prompt })
        : null,
      note
        ? h(
            'div',
            { class: note.failed ? 'hint error' : 'hint' },
            note.text,
            sessionId
              ? h('button', {
                  class: 'btn ghost small',
                  type: 'button',
                  text: 'Open session',
                  on: { click: () => void cb.openSession?.(sessionId) },
                })
              : null,
          )
        : null,
      h('div', { class: 'actions' }, ...buttons),
    );
  };

  paintForm();
  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Scheduled runs' }),
      h('p', {
        class: 'hint',
        text: 'Timed agent runs. Each fire opens its own session, so a background run never interrupts your chat.',
      }),
      h('p', {
        class: 'hint',
        text: 'A schedule only fires while beeCode is running: a slot missed while it was closed is skipped, not replayed when it starts again.',
      }),
      schedules.length === 0
        ? h('p', { class: 'hint', text: 'No schedules yet — add one below, or just ask in chat: “every weekday at 8, summarise my inbox”.' })
        : h('div', { class: 'sched-list' }, ...schedules.map(row)),
    ),
    h(
      'div',
      { class: 'card' },
      title,
      h(
        'div',
        { class: 'settings-field' },
        h('label', { for: 'schedule-name', text: 'Name' }),
        nameInput,
      ),
      h(
        'div',
        { class: 'settings-field' },
        h('label', { for: 'schedule-prompt', text: 'Prompt' }),
        promptInput,
      ),
      h(
        'div',
        { class: 'settings-field' },
        h('label', { for: 'schedule-when', text: 'When' }),
        whenInput,
        h('p', { class: 'hint', text: whenHint() }),
        h(
          'div',
          { class: 'settings-row' },
          h('label', { class: 'hint', for: 'schedule-once', text: 'One-off date and time' }),
          onceInput,
        ),
      ),
      h(
        'div',
        { class: 'settings-field' },
        h('label', { for: 'schedule-mode', text: 'Mode' }),
        modeInput,
      ),
      h(
        'div',
        { class: 'settings-field' },
        h('label', { for: 'schedule-cwd', text: 'Working folder' }),
        h('div', { class: 'settings-row' }, cwdInput, cwdBrowse),
        h('p', {
          class: 'hint',
          text: 'The workspace this run starts in. A folder outside them becomes a workspace of its own.',
        }),
      ),
      h('div', { class: 'actions' }, submit, cancel),
      feedback,
    ),
  );
}

/* ------------------------------------------------------------------- slates */

/**
 * The Slates panel: every slate of the current session, with its full version history as a
 * picker. The SLATE_TAB gallery lists the same slates one click away; this panel keeps them
 * beside the chat while the user works.
 */
export function renderSlates(
  host: HTMLElement,
  slates: SlateSummary[],
  error: string | undefined,
  callbacks: PanelCallbacks,
): void {
  clear(host);
  const section = h('section', { class: 'panel-section slates' });
  section.append(h('h2', { class: 'panel-title', text: 'Slates' }));
  section.append(
    h('p', {
      class: 'hint',
      text: 'Documents the agent wrote in this conversation. A draft lives in .beecode/slates with its session; promote it and it becomes an app of the workspace, in .beecode/apps, that every session can open.',
    }),
  );
  if (error) section.append(h('p', { class: 'hint error', text: error }));
  else if (slates.length === 0) {
    section.append(h('p', { class: 'hint', text: 'No slates yet: the agent creates one with create_slate.' }));
  } else {
    const list = h('div', { class: 'slate-rows' });
    for (const slate of slates) {
      const row = h('div', { class: 'slate-row', dataset: { slateId: slate.id } });
      row.append(h('span', { class: 'slate-row-title', text: slate.title, title: slate.id }));
      const picker = document.createElement('select');
      picker.className = 'slate-row-version';
      picker.title = 'Version to open';
      picker.setAttribute('aria-label', `Version of ${slate.title}`);
      for (const version of [...slate.versions].reverse()) {
        const option = document.createElement('option');
        option.value = String(version.n);
        option.textContent =
          version.n === slate.current ? `v${version.n} (current)` : `v${version.n}`;
        option.selected = version.n === slate.current;
        picker.append(option);
      }
      picker.addEventListener('change', () =>
        callbacks.openSlate?.(slate.id, Number(picker.value)),
      );
      row.append(picker);
      const open = h('button', { type: 'button', class: 'btn ghost small', text: 'Open' });
      open.addEventListener('click', () => callbacks.openSlate?.(slate.id, Number(picker.value)));
      row.append(open);
      if (callbacks.removeSlate) {
        const remove = h('button', {
          type: 'button',
          class: 'btn ghost small',
          text: 'Remove',
          title: 'Delete this slate and all of its versions',
        });
        remove.addEventListener('click', () => void callbacks.removeSlate?.(slate.id));
        row.append(remove);
      }
      // A promoted slate is already an app of the workspace, so only a draft offers the move.
      let promoteForm: HTMLElement | undefined;
      if (callbacks.promoteSlate && slate.scope !== 'workspace') {
        const promote = h('button', {
          type: 'button',
          class: 'btn ghost small',
          text: 'Promote…',
          title: 'Turn this slate into an app of the workspace, where every session can open it',
        });
        promoteForm = h('div', { class: 'slate-row-promote hidden' });
        const write = h('button', {
          type: 'button',
          class: 'btn small',
          text: 'Promote to workspace',
        });
        write.addEventListener('click', () => {
          promoteForm?.classList.add('hidden');
          void callbacks.promoteSlate?.(slate.id, Number(picker.value));
        });
        promote.addEventListener('click', () => promoteForm?.classList.toggle('hidden'));
        promoteForm.append(
          h('p', {
            class: 'hint',
            text: 'Moves every version into .beecode/apps: the slate outlives this session.',
          }),
          write,
        );
        row.append(promote);
      }
      if (callbacks.packageSlate) {
        const pack = h('button', {
          type: 'button',
          class: 'btn ghost small',
          text: 'Package .zip',
          title: 'Write the selected version into a deployable archive in .beecode/exports',
        });
        pack.addEventListener('click', () => void callbacks.packageSlate?.(slate.id, Number(picker.value)));
        row.append(pack);
      }
      list.append(row);
      if (promoteForm) list.append(promoteForm);
    }
    section.append(list);
  }
  host.append(section);
}


/**
 * Undo for the pages that save without a Settings draft (tools, MCP, housekeeping). The list
 * is read when it is opened, so it includes changes made since the page was painted.
 */
export function appendRecentChanges(
  host: HTMLElement,
  undo: (ids: number[]) => Promise<void>,
  restores: (ids: number[]) => string[],
  source: { title: string; entries: typeof historyEntries } = {
    title: 'Recent changes',
    entries: historyEntries,
  },
): void {
  const body = h('div', {});
  const status = h('p', { class: 'sub', text: '' });
  const card = h('details', { class: 'card' }, h('summary', { text: source.title }), body, status);
  card.addEventListener('toggle', () => {
    const selected = new Set<number>();
    const rows = source.entries().map((entry) => {
      const box = h('input', { type: 'checkbox' }) as HTMLInputElement;
      box.addEventListener('change', () => {
        if (box.checked) selected.add(entry.id);
        else selected.delete(entry.id);
      });
      const time = new Date(entry.time).toLocaleTimeString();
      return h('label', { class: 'undo-row' }, box, h('span', { text: `${time} — ${entry.label}` }));
    });
    clear(body);
    body.append(
      h('p', {
        class: 'sub',
        text: rows.length
          ? 'Tick the changes to revert. This session only, last 20.'
          : 'No changes in this session yet.',
      }),
      ...rows,
      undoButton(
        () => [...selected],
        restores,
        (ids) =>
          void undo(ids).catch((error: Error) => {
            status.textContent = `undo failed: ${error.message}`;
          }),
      ),
    );
  });
  host.append(card);
}

/** Undo for the Permissions page's own document. */
export function appendPermissionChanges(
  host: HTMLElement,
  undo: (ids: number[]) => Promise<void>,
  restores: (ids: number[]) => string[],
): void {
  appendRecentChanges(host, undo, restores, { title: 'Recent permission changes', entries: policyEntries });
}

/** What undoing these entries would let beeCode do again without asking. */
export function configRestores(config: BeeCodeConfig, ids: number[]): string[] {
  return restoredAccess(
    { autoApproveTools: config.agent.autoApproveTools },
    { autoApproveTools: revertChanges(config, ids).agent.autoApproveTools },
  );
}

/** "Undo selected", which lists what would be restored and asks before granting access. */
function undoButton(
  selected: () => number[],
  restores: (ids: number[]) => string[],
  run: (ids: number[]) => void,
): HTMLElement {
  const box = h('div', {});
  const button = (text: string, kind: string, click: () => void): HTMLElement =>
    h('button', { class: `btn small ${kind}`, type: 'button', text, on: { click } });
  const ask = (): void => {
    clear(box);
    box.append(
      h(
        'div',
        { class: 'settings-actions' },
        button('Undo selected', 'primary', () => {
          const ids = selected();
          if (!ids.length) return;
          const lines = restores(ids);
          if (!lines.length) return run(ids);
          clear(box);
          box.append(
            h('p', { class: 'hint error', text: `This restores access: ${lines.join('; ')}` }),
            h(
              'div',
              { class: 'settings-actions' },
              button('Restore access', 'danger', () => {
                ask();
                run(ids);
              }),
              button('Cancel', 'ghost', ask),
            ),
          );
        }),
      ),
    );
  };
  ask();
  return box;
}
