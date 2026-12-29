import {
  SUBAGENT_CAPABILITIES,
  type SkillInfo,
  type SkillInstallInput,
  type SubagentCapability,
} from '../../shared/protocol';
import type { ToolDefinition } from '../../shared/tools';
import type { AuditLog } from '../audit';
import type { DesktopController } from '../desktop/controller';
import type { McpManager } from '../mcp/manager';
import type { PolicyEngine } from '../policy';
import type { SkillInstallOutcome } from '../skills/install';
import type { SkillCreateInput, SkillStore } from '../skills/store';
import type { NoteStore } from '../notestore/store';
import type { NoteOptions } from '../notestore/store';
import type { SlateStore } from '../slates';
import type { GoalStore, MemoryStore, TodoStore } from '../stores';
import type { SubagentRunner } from '../subagents/runner';
import type { BrowserController } from '../browser/controller';
import { agentTools } from './agents';
import { browserTools } from './browser';
import { controlTools } from './control';
import { desktopTools } from './desktop';
import { fileTools } from './files';
import { ToolRegistry } from './registry';
import { mediaTools, type MediaToolDeps } from './media';
import { schedulerTools, type SchedulerToolDeps } from './scheduler';
import { shellTools } from './shell';
import { mcpAddTool, type McpAddDeps } from './mcpAdd';
import { skillTools } from './skills';
import { slateTools } from './slates';

export interface ToolDeps {
  controller: DesktopController;
  desktopBusy?: (sessionId: string, message: string) => void;
  browser: BrowserController;
  policy: PolicyEngine;
  audit: AuditLog;
  subagents: SubagentRunner;
  goals: GoalStore;
  todos: TodoStore;
  memory: MemoryStore;
  /** Markdown notes — the substrate memory writes onto (docs/notestore.md §7). */
  notes: NoteStore;
  /** `memory.inRepo` — where workspace notes live. */
  noteOptions: () => NoteOptions;
  /** True while `memory.legacy` keeps the old JSON map as the substrate. */
  memoryLegacy: () => boolean;
  /** Goal/to-do feature switch: when false the planning tools are not registered. */
  goalTodoEnabled: boolean;
  /**
   * Tool names the user switched off (Settings → Tools). They stay registered so the
   * settings list can offer them back, but the model never sees or calls them.
   */
  disabledTools: Iterable<string>;
  skills: SkillStore;
  /** Slate store behind create_slate / update_slate and the slate tab. */
  slates: SlateStore;
  /** Rescans the skill roots for a working directory (config-aware). */
  scanSkills: (cwd: string) => Promise<SkillInfo[]>;
  /** Copy a project skill into the user root (`skill_promote`); absent = tool off. */
  promoteSkill?: (
    name: string,
    cwd: string,
    overwrite?: boolean,
  ) => Promise<{ name: string; path: string; skills: SkillInfo[] }>;
  /** Install a skill from a URL or an install line (`skill_install`); absent = tool off. */
  installSkill?: (input: SkillInstallInput) => Promise<SkillInstallOutcome>;
  /** Author a skill into the user root (`skill_create`); absent = tool off. */
  createSkill?: (
    input: SkillCreateInput,
    cwd: string,
  ) => Promise<{ name: string; path: string; overwritten: boolean; skills: SkillInfo[] }>;
  /** Chat-side MCP install (`mcp_add`); absent = tool off. */
  mcpAdd?: McpAddDeps;
  /** Scheduler store + runner behind the `schedule` tool; absent when scheduling is off. */
  scheduler?: SchedulerToolDeps;
  /**
   * Speech, image and video tools (docs/media.md). Always present in the app; which of them
   * exist is the client's call, per capability.
   */
  media?: MediaToolDeps;
  /** MCP servers; when present their tools join the catalogue. */
  mcp?: McpManager;
  /**
   * Plugins; when present their tools join the catalogue exactly like MCP tools. The
   * host is given the names already taken so a plugin can never shadow a core tool.
   */
  plugins?: { toolDefinitions(reserved: Iterable<string>): ToolDefinition[] };
}

/**
 * Tools a nested (internal) subagent is allowed to use. Nearly all read-only: `desktop_screenshot`
 * is listed because capturing only observes the window, but it carries `mutating: true` (it writes
 * the PNG to disk), so plan mode still refuses it even for a subagent.
 */
export const SUBAGENT_TOOL_ALLOWLIST = new Set([
  'desktop_list_apps',
  'desktop_list_windows',
  'desktop_ui_tree',
  'desktop_screenshot',
  'browser_snapshot',
  'browser_tabs',
  'fs_list',
  'fs_read',
  'fs_search',
  'todo_write',
  'todo_read',
  'goal_read',
  'memory_read',
  'memory_search',
  'memory_list',
  // Not a write for a subagent: its memory_write is staged as a proposal for the user.
  'memory_write',
  'skill',
  'skill_review',
]);

/**
 * A capability is a tool group (see SUBAGENT_CAPABILITIES). Naming the two together keeps a
 * capability from ever unlocking a group the protocol would have dropped on normalisation.
 */
const GRANTABLE_GROUPS: ReadonlySet<string> = new Set<string>(SUBAGENT_CAPABILITIES);

export function buildToolRegistry(
  deps: ToolDeps,
  options: {
    allowDelegation: boolean;
    /** Nested session: cut the catalogue down to SUBAGENT_TOOL_ALLOWLIST plus capabilities. */
    readOnly?: boolean;
    /** Tool groups the parent granted a nested session (see SUBAGENT_CAPABILITIES). */
    capabilities?: readonly SubagentCapability[];
  },
): ToolRegistry {
  // Read lazily from inside the handlers, long after this assignment, so `skill_review` can
  // ask the live catalogue which tool names a playbook is allowed to mention.
  let registry: ToolRegistry;
  registry = new ToolRegistry().register(
    ...desktopTools({ controller: deps.controller, policy: deps.policy, desktopBusy: deps.desktopBusy }),
    ...browserTools({ controller: deps.browser, policy: deps.policy }),
    ...fileTools({ policy: deps.policy, audit: deps.audit }),
    ...shellTools({ policy: deps.policy, audit: deps.audit }),
    ...controlTools({
      audit: deps.audit,
      goals: deps.goals,
      todos: deps.todos,
      memory: deps.memory,
      notes: deps.notes,
      noteOptions: deps.noteOptions,
      memoryLegacy: deps.memoryLegacy,
      goalTodoEnabled: deps.goalTodoEnabled,
    }),
    ...skillTools({
      store: deps.skills,
      scan: deps.scanSkills,
      promote: deps.promoteSkill,
      create: deps.createSkill,
      install: deps.installSkill,
      knownTools: () => registry.names(),
    }),
    ...(deps.mcpAdd ? [mcpAddTool(deps.mcpAdd)] : []),
    ...slateTools({ store: deps.slates, policy: deps.policy }),
    ...(deps.scheduler ? schedulerTools(deps.scheduler) : []),
    ...(deps.media ? mediaTools(deps.media) : []),
    ...agentTools({ subagents: deps.subagents, allowDelegation: options.allowDelegation }),
    ...(deps.mcp ? deps.mcp.toolDefinitions() : []),
  );

  // Plugin tools are appended after the core ones, and the names taken so far are
  // handed over as reserved: a plugin tool therefore never shadows a core tool, and
  // a rebuild triggered by `plugins.reload()` cannot make a plugin tool collide with
  // the copy of itself that the previous registry still reports.
  if (deps.plugins) registry.register(...deps.plugins.toolDefinitions(registry.names()));

  registry.setDisabled(deps.disabledTools);
  if (!options.readOnly) return registry;
  const granted = new Set<string>(options.capabilities ?? []);
  return registry.subset(
    (tool) =>
      SUBAGENT_TOOL_ALLOWLIST.has(tool.name) ||
      // A granted capability widens the read-only baseline by its whole tool group. Every
      // call still runs through the same policy engine and approval gate as the parent's.
      (GRANTABLE_GROUPS.has(tool.group) && granted.has(tool.group)),
  );
}

export { ToolRegistry } from './registry';
