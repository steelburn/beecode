/**
 * Finding a setting by name.
 *
 * Settings is fourteen sections of cards, which is more than anyone can scan for "where do I
 * change the model".So the dialog carries a search box: it filters this catalogue — one entry
 * per card heading or field label, plus the words a user is likely to type instead — and the
 * dialog opens the section the entry lives in and flashes the row it names.
 *
 * The catalogue is written out by hand rather than scraped from the DOM, because the words a
 * user searches with ("dark mode", "cron", "secret") are not the words on the card. Each
 * entry's `title` is the exact text its row is drawn with, so it doubles as the anchor the
 * dialog scrolls to; `settingsSearch.test.ts` fails when a card is renamed and its entry is
 * left pointing at the old name.
 */

/** The nav sections of the settings dialog, in the order the nav lists them. */
export type SettingsSectionId =
  | 'general'
  | 'appearance'
  | 'models'
  | 'agents'
  | 'tools'
  | 'permissions'
  | 'desktop'
  | 'workspace'
  | 'voice'
  | 'media'
  | 'integrations'
  | 'scheduled'
  | 'wallet'
  | 'about';

/**
 * What the nav calls each section. Kept here rather than read off the buttons so a hit can say
 * where it is without the DOM, and so a section the nav hides (Safe Wallet without developer
 * mode) still has a name.
 */
export const SETTINGS_SECTION_LABELS: Record<SettingsSectionId, string> = {
  general: 'General',
  appearance: 'Appearance',
  models: 'Models',
  agents: 'Agents',
  tools: 'Tools',
  permissions: 'Permissions',
  desktop: 'Desktop',
  workspace: 'Workspace',
  voice: 'Voice',
  media: 'Media',
  integrations: 'MCP & skills',
  scheduled: 'Scheduled runs',
  wallet: 'Safe Wallet',
  about: 'About',
};

/** One searchable setting: a card heading or a field label, and where it lives. */
export interface SettingsEntry {
  section: SettingsSectionId;
  /** The exact text the row is drawn with — the heading or label the dialog scrolls to. */
  title: string;
  /** One line of what it does, shown under the title in the results. */
  hint: string;
  /** Other words for the same thing: the synonyms a search has to survive. */
  keywords?: string;
}

/** One ranked result: the entry and the section it will open. */
export interface SettingsHit {
  entry: SettingsEntry;
  sectionLabel: string;
}

/**
 * Every setting the dialog offers, grouped by section in nav order. Cards come before the
 * fields inside them, and nothing here duplicates a row: the same switch reachable from two
 * sections is one entry under the section that owns it.
 */
export const SETTINGS_ENTRIES: readonly SettingsEntry[] = [

  /* ----- general ----- */
  {
    section: 'general',
    title: 'Setup',
    hint: 'Run the setup wizard again',
    keywords: 'wizard onboarding first run welcome install',
  },

  {
    section: 'general',
    title: 'Service',
    hint: 'The background service: how the app reaches it and whether it is healthy',
    keywords: 'supervisor restart transport port health status',
  },

  {
    section: 'general',
    title: 'Developer',
    hint: 'Developer mode: the Safe Wallet section and the extra diagnostics',
    keywords: 'developer mode debug logs diagnostics hidden features',
  },

  {
    section: 'general',
    title: 'Recent changes',
    hint: 'Undo a settings change a card saved',
    keywords: 'undo revert history reset back out',
  },

  /* ----- appearance ----- */
  {
    section: 'appearance',
    title: 'Colour scheme',
    hint: 'Light, dark or a theme of your own',
    keywords: 'theme dark mode light colour color palette contrast look',
  },

  {
    section: 'appearance',
    title: 'Chat verbosity',
    hint: 'How much of its work the agent narrates in the chat',
    keywords: 'verbose terse narration replies chatty quiet',
  },

  {
    section: 'appearance',
    title: 'Text size',
    hint: 'Scale the whole interface up or down',
    keywords: 'font zoom scale size bigger smaller ui',
  },

  /* ----- models ----- */
  {
    section: 'models',
    title: 'Model',
    hint: 'Which model the agent asks, and the presets it can be switched to',
    keywords: 'llm preset model name choose pick',
  },

  {
    section: 'models',
    title: 'Provider',
    hint: 'Where the model is served from',
    keywords: 'endpoint ollama openrouter openai anthropic local provider',
  },

  {
    section: 'models',
    title: 'Base URL',
    hint: 'The endpoint a self-hosted or proxied provider answers on',
    keywords: 'url endpoint host address api server',
  },

  {
    section: 'models',
    title: 'API key',
    hint: 'The credential the provider is called with',
    keywords: 'token secret credential key password',
  },

  {
    section: 'models',
    title: 'API key env var',
    hint: 'Read the key from the environment instead of the config file',
    keywords: 'environment variable env secret token key',
  },

  {
    section: 'models',
    title: 'Context window',
    hint: 'How much of the conversation is sent to the model',
    keywords: 'tokens context limit truncate window',
  },

  {
    section: 'models',
    title: 'LLM portal',
    hint: 'Sign in to the managed portal instead of pasting a key',
    keywords: 'portal login sign in origin account e-mail password subscription',
  },

  /* ----- agents ----- */
  {
    section: 'agents',
    title: 'Agent',
    hint: 'Default mode, max steps and reply verbosity',
    keywords: 'loop autonomy ask plan act autonomous steps behaviour',
  },

  {
    section: 'agents',
    title: 'Default mode',
    hint: 'What the agent may do without asking',
    keywords: 'ask plan act autonomous approval mode default',
  },

  {
    section: 'agents',
    title: 'Max steps',
    hint: 'How many tool calls one turn may take',
    keywords: 'limit iterations stopped after steps cap long tasks',
  },

  {
    section: 'agents',
    title: 'Reply verbosity',
    hint: 'How much the agent says about the work',
    keywords: 'terse verbose detail narration',
  },

  {
    section: 'agents',
    title: 'Agent working directory',
    hint: 'Where relative paths resolve inside the workspace',
    keywords: 'cwd folder directory path relative',
  },

  {
    section: 'agents',
    title: 'Available agents',
    hint: 'The subagents this profile can delegate work to',
    keywords: 'subagent delegate catalogue list agents',
  },

  {
    section: 'agents',
    title: 'External agents (CLI)',
    hint: 'Coding agents on the PATH that beeCode can hand a task to',
    keywords: 'claude codex opencode gemini cli delegate external agents',
  },

  {
    section: 'agents',
    title: 'Subagents',
    hint: 'How many subagents may run at the same time',
    keywords: 'parallel concurrency max concurrent runs delegate subagent',
  },

  /* ----- tools ----- */
  {
    section: 'tools',
    title: 'Tools',
    hint: 'Turn individual tools on or off',
    keywords: 'switch enable disable capability catalogue tools',
  },

  {
    section: 'tools',
    title: 'Memory',
    hint: 'The notes the agent keeps between sessions',
    keywords: 'notes recall remember store memory',
  },

  /* ----- permissions ----- */
  {
    section: 'permissions',
    title: 'What beeCode may do',
    hint: 'The permission mode and what it may do unasked',
    keywords: 'policy approval allow ask auto-approved mode permission',
  },

  {
    section: 'permissions',
    title: 'Apps beeCode may use',
    hint: 'Applications the agent may drive on this desktop',
    keywords: 'allowlist desktop apps applications allow list',
  },

  {
    section: 'permissions',
    title: 'Programs that are never touched',
    hint: 'Programs the agent may never launch',
    keywords: 'denylist block forbidden programs never',
  },

  {
    section: 'permissions',
    title: 'Terminal commands',
    hint: 'Which commands may run without asking',
    keywords: 'shell allowlist blocklist commands terminal exec',
  },

  {
    section: 'permissions',
    title: 'Programs trusted to run on their own',
    hint: 'The deliberate exception for interpreters and tools outside reach',
    keywords: 'trusted exception interpreter node npm unattended auto-run opt in',
  },

  {
    section: 'permissions',
    title: 'Files and folders',
    hint: 'Where the agent may read and write',
    keywords: 'paths read write outside workspace allowlist files unattended glob grant docs src',
  },

  {
    section: 'permissions',
    title: 'Desktop control',
    hint: 'Whether the agent may look at and drive this desktop',
    keywords: 'desktop screen click screenshot permission computer use',
  },

  /* ----- desktop ----- */
  {
    section: 'desktop',
    title: 'Desktop control',
    hint: 'Let the agent look at and drive applications on this desktop',
    keywords: 'driver cua screenshot click type windows screen computer use',
  },

  {
    section: 'desktop',
    title: 'Cua driver',
    hint: 'The external cua-driver the cua desktop driver talks to',
    keywords: 'cua driver external install path status desktop',
  },

  {
    section: 'desktop',
    title: 'Internal browser',
    hint: 'The browser dock: how it opens and what it presents',
    keywords: 'browser dock tabs webview built in',
  },

  {
    section: 'desktop',
    title: 'Max open tabs',
    hint: 'How many tabs the browser dock keeps at once',
    keywords: 'browser tabs limit dock cap',
  },

  {
    section: 'desktop',
    title: 'Home page',
    hint: 'The page a new browser tab opens on',
    keywords: 'browser start page home dock',
  },

  {
    section: 'desktop',
    title: 'User agent',
    hint: 'The user agent the browser dock presents',
    keywords: 'browser ua header webview identify',
  },

  /* ----- workspace ----- */
  {
    section: 'workspace',
    title: 'Workspace',
    hint: 'The folder the agent reads, writes and runs commands in',
    keywords: 'root folder directory project path pick change',
  },

  {
    section: 'workspace',
    title: 'Managing workspaces',
    hint: 'Where the folder is remembered and how to switch between them',
    keywords: 'recent folders switch projects workspaces',
  },

  {
    section: 'workspace',
    title: 'Goal & to-do',
    hint: 'The goal the agent works towards and the to-do list it keeps',
    keywords: 'todo goal plan checklist tasks list',
  },

  {
    section: 'workspace',
    title: 'Slates and live pages',
    hint: 'Live pages the agent publishes beside the chat',
    keywords: 'slate page live publish html dashboard',
  },

  /* ----- voice ----- */
  {
    section: 'voice',
    title: 'Microphone',
    hint: 'Conversation mode, and how loud a voice has to be to count',
    keywords: 'mic speech to text dictation sensitivity talk hands free',
  },

  /* ----- media: speech, images and video ----- */
  {
    section: 'media',
    title: 'Media',
    hint: 'The model the image and speech features use',
    keywords: 'image video speech model media override transcribe speak generate',
  },

  {
    section: 'media',
    title: 'Media toolchain (local speech and sound)',
    hint: 'Whether the local speech and sound toolchain is installed',
    keywords: 'python ffmpeg whisper local toolchain speech sound install',
  },

  {
    section: 'media',
    title: 'Local engine',
    hint: 'Which local speech engine transcribes the microphone',
    keywords: 'whisper local speech engine transcription',
  },

  /* ----- MCP & skills ----- */
  {
    section: 'integrations',
    title: 'MCP servers',
    hint: 'The MCP servers whose tools the agent can call',
    keywords: 'mcp server stdio connect tools integrations',
  },

  {
    section: 'integrations',
    title: 'Add a server',
    hint: 'Connect another MCP server',
    keywords: 'mcp new server add connect command integrations',
  },

  {
    section: 'integrations',
    title: 'Skills & MCP gallery',
    hint: 'Install a skill or an MCP server from the gallery',
    keywords: 'gallery install skill mcp browse store integrations',
  },

  {
    section: 'integrations',
    title: 'Skills',
    hint: 'Installed skills the agent can load',
    keywords: 'skill prompt install enable skills',
  },

  {
    section: 'integrations',
    title: 'Plugins',
    hint: 'Plugins that extend the app',
    keywords: 'plugin extension add-on plugins',
  },

  /* ----- scheduled runs ----- */
  {
    section: 'scheduled',
    title: 'Scheduled runs',
    hint: 'Runs that start on their own',
    keywords: 'schedule cron timer recurring jobs runs',
  },

  {
    section: 'scheduled',
    title: 'New schedule',
    hint: 'Add a run that starts on its own',
    keywords: 'schedule add cron recurring timer new',
  },

  /* ----- safe wallet (developer mode) ----- */
  {
    section: 'wallet',
    title: 'Safe Wallet',
    hint: 'Stored credentials the agent may use, one at a time',
    keywords: 'wallet credential login password secret safe vault',
  },

  /* ----- about ----- */
  {
    section: 'about',
    title: 'Runtime',
    hint: 'The version of beeCode, Electron, Chromium and Node this window runs',
    keywords: 'about version electron chromium node platform build release notes github',
  },

  {
    section: 'about',
    title: 'Folders',
    hint: 'Where the config folder and the workspace live on disk',
    keywords: 'about folders config home path workspace open reveal logs',
  },
  ];

/** Case- and space-insensitive form of a title, hint or query. */
function normalise(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * The entries a query names, best first.
 *
 * Every word of the query has to appear somewhere in the entry — the title, the section's
 * name, the hint or the keywords — so a second word narrows rather than widens, the way the
 * help search behaves. A title that starts with the query outranks one that merely contains a
 * word of it, which is what keeps "model" on the Model card instead of the media override.
 */
export function searchSettings(
  query: string,
  entries: readonly SettingsEntry[] = SETTINGS_ENTRIES,
  limit = 30,
): SettingsHit[] {
  const wanted = normalise(query);
  const tokens = wanted.split(' ').filter(Boolean);
  if (tokens.length === 0) return [];

  const scored: { hit: SettingsHit; score: number; order: number }[] = [];
  entries.forEach((entry, order) => {
    const title = normalise(entry.title);
    const sectionLabel = SETTINGS_SECTION_LABELS[entry.section];
    const section = normalise(sectionLabel);
    const rest = normalise(`${entry.hint} ${entry.keywords ?? ''}`);
    const haystack = `${title} ${section} ${rest}`;
    if (!tokens.every((token) => haystack.includes(token))) return;

    let score = title === wanted ? 200 : 0;
    for (const token of tokens) {
      if (title === token) score += 100;
      else if (title.startsWith(token)) score += 60;
      else if (title.includes(token)) score += 40;
      else if (section.includes(token)) score += 20;
      else score += 8;
    }
    scored.push({ hit: { entry, sectionLabel }, score, order });
  });

  return scored
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, limit)
    .map((row) => row.hit);
}
