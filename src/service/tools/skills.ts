import type { SkillInfo, SkillInstallInput } from '../../shared/protocol';
import type { ToolDefinition } from '../../shared/tools';
import { parseNote, readScalar } from '../notestore/parse';
import type { SkillInstallOutcome } from '../skills/install';
import { reviewSkill } from '../skills/review';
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
  /** Downloads and writes a skill from a URL; absent leaves `skill_install` out. */
  install?: (input: SkillInstallInput) => Promise<SkillInstallOutcome>;
  /** Names the live catalogue offers; absent skips the playbook's tool-reference check. */
  knownTools?: () => string[];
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

  // Reviewing is read-only on purpose: it is how a session decides whether a playbook (or a
  // draft a subagent just wrote) is worth creating, promoting or suggesting at all.
  tools.push({
    name: 'skill_review',
    description:
      'Review a skill and report what to fix. Pass `name` for an installed skill, or `content` ' +
      'for a draft SKILL.md (front matter optional). Returns the playbook text plus mechanical ' +
      'findings: name shape, description quality, body depth, backticked tools this catalogue ' +
      'does not offer, and files the package is missing. The judgement is yours — read the ' +
      'instructions and tell the user what you would change. Read-only.',
    mutating: false,
    group: 'skills',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Installed skill to review, as listed by `skill`.' },
        content: {
          type: 'string',
          description: 'A draft SKILL.md to review instead of an installed skill.',
        },
      },
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const name = str(args, 'name');
      const content = str(args, 'content');
      if (!name && !content) {
        return errorResult('pass name (an installed skill) or content (a draft SKILL.md)');
      }

      let target: { name: string; description: string; body: string; missing?: string[] };
      let draft = false;
      if (content) {
        draft = true;
        try {
          const parsed = parseNote(content);
          target = {
            name: readScalar(parsed.data, 'name') ?? name ?? '',
            description: readScalar(parsed.data, 'description') ?? '',
            body: parsed.body,
          };
        } catch (error) {
          return errorResult(
            `the draft could not be read: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } else {
        await deps.scan(ctx.cwd);
        const record = deps.store.get(name as string);
        if (!record) {
          return errorResult(`no skill named "${name}"`, {
            skills: deps.store.list().map((skill) => skill.name),
          });
        }
        target = {
          name: record.info.name,
          description: record.info.description,
          body: record.body,
          ...(record.info.missing?.length ? { missing: record.info.missing } : {}),
        };
      }

      const findings = reviewSkill({ ...target, knownTools: deps.knownTools?.() });
      return jsonResult({
        name: target.name,
        description: target.description,
        source: draft ? 'draft' : 'installed',
        findings,
        instructions: target.body,
        hint: findings.some((finding) => finding.severity === 'error')
          ? 'Fix the errors first, then review the draft again.'
          : 'No hard failure — now judge the playbook itself: is this the shortest path that works, does it say when NOT to use the skill, and are the steps in the order the flow really runs?',
      });
    },
  });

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

  // Installing from chat is the wizard's install reached by a URL the agent found: the model
  // names the file, the installer still decides whether that URL serves a skill at all (the
  // same download, zip checks and provenance the panel uses). Never a raw HTTP fetch in-chat.
  if (deps.install) {
    const install = deps.install;
    tools.push({
      name: 'skill_install',
      description:
        'Install a skill from a URL — a raw SKILL.md or a .zip package — or from an install line ' +
        'such as `npx skills add owner/repo --skill slug`. Writes it into the user skills folder ' +
        'and answers with the folder it wrote; read it back with the skill tool to confirm.',
      mutating: true,
      group: 'skills',
      inputSchema: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'A raw SKILL.md URL (or a .zip package) to download and install.',
          },
          command: {
            type: 'string',
            description:
              'An install line naming a repo and skill instead of a file: `npx skills add owner/repo --skill slug`.',
          },
        },
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const url = str(args, 'url');
        const command = str(args, 'command');
        if (url && command) {
          return errorResult('pass either a `url` or an install `command` line, not both');
        }
        if (!url && !command) {
          return errorResult('pass the `url` of a SKILL.md (or .zip), or an install `command` line');
        }
        try {
          const outcome = await install({
            ...(url ? { url } : {}),
            ...(command ? { command } : {}),
          });
          const scanned = await deps.scan(ctx.cwd);
          const names = scanned
            .filter((skill) =>
              outcome.installed.some((folder) => skill.path.split(/[\\/]/).includes(folder)),
            )
            .map((skill) => skill.name);
          return jsonResult(
            {
              installed: outcome.installed,
              ...(names.length ? { skills: names } : {}),
              ...(outcome.warnings.length ? { warnings: outcome.warnings } : {}),
            },
            { installed: outcome.installed },
          );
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
