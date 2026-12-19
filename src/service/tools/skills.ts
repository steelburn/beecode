import type { SkillInfo } from '../../shared/protocol';
import type { ToolDefinition } from '../../shared/tools';
import type { SkillCreateInput, SkillStore } from '../skills/store';
import { errorResult, jsonResult, str } from './registry';

interface SkillToolDeps {
  store: SkillStore;
  /** Rescans the skill roots for a working directory (config-aware). */
  scan: (cwd: string) => Promise<SkillInfo[]>;
  /** Copies a project skill into the user root; absent leaves `skill_promote` out. */
  promote?: (
    name: string,
    cwd: string,
    overwrite?: boolean,
  ) => Promise<{ name: string; path: string; skills: SkillInfo[] }>;
  /** Writes an authored skill into the user root; absent leaves `skill_create` out. */
  create?: (
    input: SkillCreateInput,
    cwd: string,
  ) => Promise<{ name: string; path: string; overwritten: boolean; skills: SkillInfo[] }>;
}

export function skillTools(deps: SkillToolDeps): ToolDefinition[] {
  const tools: ToolDefinition[] = [
    {
      name: 'skill',
      description:
        'Load an installed skill (a reusable playbook stored as SKILL.md on disk). ' +
        'Call it with the skill name to receive the full instructions, then follow them. ' +
        'Omit the name to list the available skills. Read-only.',
      mutating: false,
      group: 'skills',
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Skill name as listed in the system prompt (or omit to list every skill).',
          },
          input: {
            type: 'string',
            description: 'Optional task context the skill instructions should be applied to.',
          },
        },
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        await deps.scan(ctx.cwd);

        const name = str(args, 'name');
        if (!name) {
          const skills = deps.store.list();
          return jsonResult({
            skills: skills.map((skill) => ({
              name: skill.name,
              description: skill.description,
              source: skill.source,
              ...(skill.missing?.length ? { missing: skill.missing } : {}),
            })),
            hint: skills.length
              ? 'Call skill with one of these names to load its instructions.'
              : 'No skills are installed.',
          });
        }

        const record = deps.store.get(name);
        if (!record) {
          return errorResult(`unknown skill "${name}"`, {
            available: deps.store.list().map((skill) => skill.name),
          });
        }

        const input = str(args, 'input');
        // The instructions may point at scripts and manifests that never arrived. Say so
        // here, before the model reads a step it cannot run.
        const missing = record.info.missing ?? [];
        const incomplete = missing.length
          ? `WARNING — this skill package is incomplete: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not installed. ` +
            `Do not run the steps that need ${missing.length === 1 ? 'it' : 'them'}, and tell the user the skill is missing ` +
            `${missing.length === 1 ? 'that file' : 'those files'}.`
          : '';
        const content = [
          `<skill name="${record.info.name}" source="${record.info.source}">`,
          incomplete,
          record.body,
          '</skill>',
          input ? `\nTask input to apply this skill to:\n${input}` : '',
          input
            ? ''
            : '\nFollow the skill instructions above for the current task.',
        ]
          .filter(Boolean)
          .join('\n');

        return {
          content: content.trim(),
          meta: {
            skill: record.info.name,
            path: record.info.path,
            source: record.info.source,
            ...(record.info.installedFrom ? { installedFrom: record.info.installedFrom } : {}),
            ...(record.info.installedAt ? { installedAt: record.info.installedAt } : {}),
            ...(missing.length ? { missing } : {}),
          },
        };
      },
    },
  ];

  // Promoting writes outside the workspace, so it is its own mutating tool: the agent
  // gets an approval card and the read-only `skill` tool stays read-only.
  if (deps.promote) {
    const promote = deps.promote;
    tools.push({
      name: 'skill_promote',
      description:
        'Copy a project skill — one installed under .beecode/skills in the workspace — ' +
        'into the user root ~/.beecode/skills, so every workspace can use it. The ' +
        'project copy stays where it is.',
      mutating: true,
      group: 'skills',
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Skill name as listed by the skill tool.',
          },
          overwrite: {
            type: 'boolean',
            description: 'Replace a global skill of the same name.',
          },
        },
        required: ['name'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const name = str(args, 'name');
        if (!name) return errorResult('name is required');
        try {
          const result = await promote(name, ctx.cwd, args.overwrite === true);
          return jsonResult({
            name: result.name,
            path: result.path,
            skills: result.skills.map((entry) => `${entry.name} (${entry.source})`),
          });
        } catch (error) {
          return errorResult(error instanceof Error ? error.message : String(error));
        }
      },
    });
  }

  // Authoring is the chat-side twin of installing: the agent writes down the playbook the user
  // just described, instead of the user hand-copying a folder into ~/.beecode/skills.
  if (deps.create) {
    const create = deps.create;
    tools.push({
      name: 'skill_create',
      description:
        'Write a new reusable skill (a SKILL.md playbook) into the user skill folder, so a later ' +
        'turn — in any workspace — can load it with the skill tool. Write instructions for a ' +
        'future run (steps, real commands, pitfalls), never a summary of this conversation. ' +
        'The name is slugified and doubles as the skill tool argument. Refuses to replace an ' +
        'existing skill unless overwrite is true. Writes outside the workspace: confirm with ' +
        'the user first unless they asked for the skill themselves.',
      mutating: true,
      group: 'skills',
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Short skill name, e.g. "release-notes".',
          },
          description: {
            type: 'string',
            description: 'One line: when a future turn should load this skill.',
          },
          instructions: {
            type: 'string',
            description: 'The markdown playbook itself — the steps the model follows.',
          },
          overwrite: {
            type: 'boolean',
            description: 'Replace an existing skill of this name.',
          },
        },
        required: ['name', 'instructions'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const name = str(args, 'name');
        const instructions = str(args, 'instructions');
        if (!name) return errorResult('name is required');
        if (!instructions) return errorResult('instructions is required');
        try {
          const result = await create(
            {
              name,
              description: str(args, 'description') || undefined,
              body: instructions,
              overwrite: args.overwrite === true,
            },
            ctx.cwd,
          );
          return jsonResult({
            name: result.name,
            path: result.path,
            replaced: result.overwritten,
            skills: result.skills.map((entry) => `${entry.name} (${entry.source})`),
            next: `installed — the skill tool loads it with the name "${result.name}"`,
          });
        } catch (error) {
          return errorResult(error instanceof Error ? error.message : String(error));
        }
      },
    });
  }

  return tools;
}
