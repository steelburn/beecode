import type { ToolDefinition } from '../../shared/tools';
import { NoteStore } from '../notestore/store';
import type { NoteOptions } from '../notestore/store';
import { proposeNote } from '../notestore/proposals';
import { CATEGORIES, normalizeKey } from '../notestore/validate';
import type { NoteCategory, NoteScope } from '../notestore/validate';
import { applyGoal } from '../stores';
import type { GoalStore, MemoryStore, TodoStore, TodoStatus } from '../stores';
import type { AuditLog } from '../audit';
import { errorResult, jsonResult, num, str } from './registry';

interface ControlToolDeps {
  goals: GoalStore;
  todos: TodoStore;
  memory: MemoryStore;
  /** Markdown notes — the substrate memory writes onto (docs/notestore.md §7). */
  notes: NoteStore;
  /** `memory.inRepo` and friends — where workspace notes live. */
  noteOptions: () => NoteOptions;
  /** True while `memory.legacy` keeps the old JSON map as the substrate. */
  memoryLegacy: () => boolean;
  /** The durable "what did the agent do" trail — a note write or delete lands here. */
  audit: AuditLog;
  /**
   * Whether the goal/to-do surface is on. When the user disables the feature the
   * tools disappear from the schema entirely, so the model cannot plan into a UI
   * that is not there.
   */
  goalTodoEnabled: boolean;
}

export function controlTools(deps: ControlToolDeps): ToolDefinition[] {
  const { goals, todos, memory, notes, noteOptions, memoryLegacy, audit } = deps;

  const planningTools: ToolDefinition[] = deps.goalTodoEnabled
    ? [
        {
          name: 'todo_write',
          description:
            'Replace the task list for this session. Use it for multi-step desktop work so progress is visible to the user: exactly one item in_progress at a time. Omit an item you have finished dropping from the list. Items that can be worked on at the same time share a group; an item that has to wait names the others in dependsOn (an item id like t2, or its 1-based position in this list). Never put a dependency between two items of the same group.',
          mutating: false,
          group: 'control',
          inputSchema: {
            type: 'object',
            properties: {
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    content: { type: 'string', description: 'Imperative one-line step.' },
                    status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
                    activeForm: {
                      type: 'string',
                      description: 'Present-participle label shown while the item is in progress.',
                    },
                    group: {
                      type: 'string',
                      description: 'Items sharing a group may be worked on at the same time.',
                    },
                    dependsOn: {
                      type: 'array',
                      items: { type: ['string', 'number'] },
                      description: 'Item ids (t2) or 1-based positions (2) that must finish first.',
                    },
                  },
                  required: ['content'],
                },
              },
            },
            required: ['items'],
            additionalProperties: false,
          },
          async handler(args, ctx) {
            const raw = Array.isArray(args.items) ? (args.items as Array<Record<string, unknown>>) : [];
            const items = todos.write(
              ctx.sessionId,
              raw.map((i) => ({
                content: String(i.content ?? ''),
                status: (i.status as TodoStatus) ?? 'pending',
                activeForm: typeof i.activeForm === 'string' ? i.activeForm : undefined,
                group: i.group,
                dependsOn: i.dependsOn,
              })),
            );
            return jsonResult({ items });
          },
        },
        {
          name: 'todo_read',
          description: 'Read the current task list for this session.',
          mutating: false,
          group: 'control',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          async handler(_args, ctx) {
            return jsonResult({ items: todos.read(ctx.sessionId) });
          },
        },
        {
          name: 'goal_write',
          description:
            'Set (or with an empty text, clear) the objective of this session — one short outcome line. Keep it stable: rewrite it only when the objective itself changes, not to restate progress. Rewording the same objective keeps the to-do list; naming a DIFFERENT one archives the old goal with its steps and starts a clean list.',
          mutating: false,
          group: 'control',
          inputSchema: {
            type: 'object',
            properties: {
              text: { type: 'string', description: 'The objective, e.g. "Ship the 0.2.0 installer".' },
            },
            required: ['text'],
            additionalProperties: false,
          },
          async handler(args, ctx) {
            const write = applyGoal(goals, todos, ctx.sessionId, str(args, 'text') ?? '');
            return jsonResult({
              goal: write.goal ?? null,
              // The goal this write replaced, when the objective really changed: the agent has
              // to know its plan was archived rather than carried into the new objective.
              archived: write.archived ?? null,
            });
          },
        },
        {
          name: 'goal_read',
          description: 'Read the objective of this session, if one is set.',
          mutating: false,
          group: 'control',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          async handler(_args, ctx) {
            return jsonResult({ goal: goals.read(ctx.sessionId) ?? null });
          },
        },
      ]
    : [];

  const categoryArg = (
    args: Record<string, unknown>,
    fallback: NoteCategory | undefined = 'context',
  ): NoteCategory => {
    const raw = str(args, 'category');
    if (!raw) {
      if (fallback) return fallback;
      throw new Error('category is required');
    }
    if (!(CATEGORIES as readonly string[]).includes(raw)) {
      throw new Error(`invalid category "${raw}" — one of ${CATEGORIES.join(', ')}`);
    }
    return raw as NoteCategory;
  };
  const scopeArg = (args: Record<string, unknown>): NoteScope | undefined => {
    const raw = str(args, 'scope');
    if (!raw) return undefined;
    if (raw !== 'workspace' && raw !== 'user') {
      throw new Error(`invalid scope "${raw}" — workspace or user`);
    }
    return raw;
  };
  const listArg = (args: Record<string, unknown>, name: string): string[] | undefined => {
    const raw = args[name];
    if (!Array.isArray(raw)) return undefined;
    const items = raw.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
    return items.length ? items : undefined;
  };

  return [
    ...planningTools,
    {
      name: 'memory_write',
      description:
        'Save a durable note (app quirks, selectors that worked, user preferences). The note is a markdown file the user can read in the Memory panel and survives across sessions.',
      // A write is a mutation, so plan mode must refuse it (§14.1). It still runs without
      // an approval card in act mode: a note is bounded, reviewable in the Memory panel
      // and reversible with memory_delete — except a user-scope note, which every
      // workspace will read.
      mutating: true,
      preview(args) {
        const key = str(args, 'key') ?? '';
        if (scopeArg(args) === 'user') {
          return {
            requiresApproval: true,
            summary: `Write the user-scope note "${key}"`,
            reason: 'a user note applies to every workspace, not just this one',
          };
        }
        return {
          requiresApproval: false,
          summary: `Write the workspace note "${key}"`,
          reason: 'a workspace note, readable and removable in the Memory panel',
        };
      },
      group: 'control',
      inputSchema: {
        type: 'object',
        properties: {
          key: {
            type: 'string',
            description: 'Stable identifier, e.g. "notepad-save-shortcut" (a-z, 0-9, - and _).',
          },
          value: { type: 'string', description: 'The note body, markdown (max 8 KB).' },
          category: {
            type: 'string',
            enum: [...CATEGORIES],
            description: 'Defaults to "context". Use "correction" for a mistake not to repeat.',
          },
          title: { type: 'string', description: 'One-line title.' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Search tags.' },
          refs: {
            type: 'array',
            items: { type: 'string' },
            description: 'File paths or URLs the note is about.',
          },
          scope: {
            type: 'string',
            enum: ['workspace', 'user'],
            description:
              '"workspace" (default) applies here only; "user" applies to every workspace.',
          },
          supersedes: {
            type: 'array',
            items: { type: 'string' },
            description: 'Keys this note replaces.',
          },
        },
        required: ['key', 'value'],
        additionalProperties: false,
      },
      async handler(args, ctx) {
        const key = str(args, 'key') ?? '';
        const value = str(args, 'value') ?? '';
        if (!key.trim()) return errorResult('key is required');
        if (!value.trim()) return errorResult('value is required');
        // §8: a nested agent may recall memory but may not change what every future session
        // is told. Its write is staged for the user to keep or discard, never written.
        if (ctx.parentSessionId) {
          if (memoryLegacy()) {
            return errorResult('a subagent may not write memory — only the user writes notes');
          }
          try {
            const staged = await proposeNote(
              notes,
              ctx.cwd,
              {
                key,
                value,
                category: str(args, 'category') as NoteCategory | undefined,
                title: str(args, 'title'),
                scope: str(args, 'scope') as NoteScope | undefined,
                tags: listArg(args, 'tags'),
                refs: listArg(args, 'refs'),
                supersedes: listArg(args, 'supersedes'),
              },
              { ...noteOptions(), session: ctx.sessionId },
            );
            return jsonResult({
              ok: true,
              staged: true,
              key: staged.key,
              path: `proposals/${staged.session}/${staged.key}.md`,
              note: 'staged for user review — a subagent may read memory but not write it',
            });
          } catch (error) {
            return errorResult((error as Error).message);
          }
        }
        if (memoryLegacy()) {
          await memory.set(ctx.cwd, key, value);
          return jsonResult({ ok: true, key, path: null, warnings: [] });
        }
        try {
          const record = await notes.write(
            ctx.cwd,
            {
              key,
              category: categoryArg(args),
              scope: scopeArg(args) ?? 'workspace',
              title: str(args, 'title'),
              body: value,
              tags: listArg(args, 'tags'),
              refs: listArg(args, 'refs'),
              supersedes: listArg(args, 'supersedes'),
            },
            noteOptions(),
          );
          const listing = await notes.list(ctx.cwd, noteOptions());
          const warnings = (listArg(args, 'supersedes') ?? [])
            .filter((other) => !listing.notes.some((note) => note.key === other))
            .map((other) => `supersedes unknown key "${other}"`);
          audit.record({
            sessionId: ctx.sessionId,
            tool: 'memory_write',
            action: 'memory-write',
            target: record.meta.path,
            outcome: 'allowed',
          });
          return jsonResult({ ok: true, key: record.meta.key, path: record.meta.path, warnings });
        } catch (err) {
          return errorResult(err instanceof Error ? err.message : String(err));
        }
      },
    },
    {
      name: 'memory_read',
      description: 'Read one memory note by key.',
      mutating: false,
      group: 'control',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'The note key.' },
          scope: { type: 'string', enum: ['workspace', 'user'], description: 'Optional scope.' },
        },
        required: ['key'],
        additionalProperties: false,
      },
      async handler(args, ctx) {
        const key = str(args, 'key') ?? '';
        if (!key.trim()) return errorResult('key is required');
        if (memoryLegacy()) {
          const all = await memory.read(ctx.cwd);
          return jsonResult({ key, body: all[key] ?? null });
        }
        const record = await notes.read(ctx.cwd, key, {
          ...noteOptions(),
          scope: scopeArg(args),
        });
        if (!record) {
          return jsonResult({ key, note: null }, { hint: 'memory_list shows what exists' });
        }
        return jsonResult({ key, meta: record.meta, body: record.body });
      },
    },
    {
      name: 'memory_search',
      description:
        'Search memory notes by keywords. Returns metadata plus a short snippet — call memory_read for the full note.',
      mutating: false,
      group: 'control',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keywords, e.g. "notepad shortcut".' },
          scope: { type: 'string', enum: ['workspace', 'user'], description: 'Optional scope.' },
          category: { type: 'string', enum: [...CATEGORIES], description: 'Optional category.' },
          limit: { type: 'number', description: 'Max results (default 10, max 50).' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      async handler(args, ctx) {
        const query = str(args, 'query') ?? '';
        if (!query.trim()) return errorResult('query is required');
        if (memoryLegacy()) {
          const all = await memory.read(ctx.cwd);
          const needle = query.toLowerCase();
          const results = Object.entries(all)
            .filter(([key, text]) => key.toLowerCase().includes(needle) || text.toLowerCase().includes(needle))
            .slice(0, 10)
            .map(([key, text]) => ({ key, snippet: text.slice(0, 120) }));
          return jsonResult({ results });
        }
        const results = await notes.search(ctx.cwd, query, {
          ...noteOptions(),
          scope: scopeArg(args),
          category: categoryArg(args, undefined),
          limit: num(args, 'limit', 10),
        });
        return jsonResult({ results });
      },
    },
    {
      name: 'memory_list',
      description:
        'List what memory holds: notes with their key, category, scope and summary. Set invalid to see the files that were skipped and why.',
      mutating: false,
      group: 'control',
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['workspace', 'user'], description: 'Optional scope.' },
          category: { type: 'string', enum: [...CATEGORIES], description: 'Optional category.' },
          invalid: { type: 'boolean', description: 'List skipped files instead of notes.' },
          limit: { type: 'number', description: 'Max notes (default 50, max 200).' },
          cursor: { type: 'number', description: 'Offset from a previous call.' },
        },
        additionalProperties: false,
      },
      async handler(args, ctx) {
        if (memoryLegacy()) {
          const all = await memory.read(ctx.cwd);
          return jsonResult({
            notes: Object.entries(all).map(([key, value]) => ({ key, summary: value.slice(0, 80) })),
          });
        }
        const listing = await notes.list(ctx.cwd, noteOptions());
        if (args.invalid === true) {
          return jsonResult({ invalid: listing.skipped, dangling: listing.dangling });
        }
        const scope = scopeArg(args);
        const category = categoryArg(args, undefined);
        const limit = Math.min(Math.max(Math.trunc(num(args, 'limit', 50)), 1), 200);
        const cursor = Math.max(Math.trunc(num(args, 'cursor', 0)), 0);
        const filtered = listing.notes.filter(
          (note) => (!scope || note.scope === scope) && (!category || note.category === category),
        );
        const page = filtered.slice(cursor, cursor + limit);
        const next = cursor + page.length < filtered.length ? cursor + page.length : undefined;
        return jsonResult({
          notes: page,
          total: filtered.length,
          next,
          shadowed: listing.shadowed,
          dangling: listing.dangling,
        });
      },
    },
    {
      name: 'memory_delete',
      description:
        'Delete a memory note by key, so a stale or wrong note stops being recalled. The file is removed from the notes folder; tell the user which key you deleted.',
      // Destructive and with no undo, and there is nothing to show in a preview: the
      // default approval card is the whole safety net (§14.1).
      mutating: true,
      group: 'control',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'The note key to delete.' },
          scope: {
            type: 'string',
            enum: ['workspace', 'user'],
            description: 'Optional scope; both scopes are searched when omitted.',
          },
        },
        required: ['key'],
        additionalProperties: false,
      },
      async handler(args, ctx) {
        const key = normalizeKey(str(args, 'key') ?? '');
        if (!key) return errorResult('key is required');
        if (memoryLegacy()) {
          return errorResult('memory_delete needs the notes store; memory.legacy leaves the old map read-only');
        }
        const scope = scopeArg(args);
        const removed = await notes.remove(ctx.cwd, key, {
          ...noteOptions(),
          ...(scope ? { scope } : {}),
        });
        if (!removed) {
          return jsonResult({
            removed: false,
            key,
            hint: 'no note had that key — memory_list shows what exists',
          });
        }
        audit.record({
          sessionId: ctx.sessionId,
          tool: 'memory_delete',
          action: 'memory-delete',
          target: key,
          outcome: 'allowed',
        });
        return jsonResult({ removed: true, key });
      },
    },
    {
      name: 'memory_link',
      description:
        'Link one memory note to another by appending [[to]] to the "from" note\'s refs. Backlinks are computed, so one direction is enough.',
      // A mutation like the other note tools, but it edits a single ref list that the user
      // can see and undo in the Memory panel, so it runs without an approval card.
      mutating: true,
      preview(args) {
        const from = str(args, 'from') ?? '';
        const to = str(args, 'to') ?? '';
        return {
          requiresApproval: false,
          summary: `Link note "${from}" to "${to}"`,
          reason: 'appends one [[key]] ref to a note the Memory panel already shows',
        };
      },
      group: 'control',
      inputSchema: {
        type: 'object',
        properties: {
          from: { type: 'string', description: 'The note that gains the ref.' },
          to: { type: 'string', description: 'The note it points at.' },
          scope: {
            type: 'string',
            enum: ['workspace', 'user'],
            description: 'Where "from" lives; omit to try the workspace first, then user.',
          },
        },
        required: ['from', 'to'],
        additionalProperties: false,
      },
      async handler(args, ctx) {
        const from = str(args, 'from') ?? '';
        const to = str(args, 'to') ?? '';
        if (!from.trim()) return errorResult('from is required');
        if (!to.trim()) return errorResult('to is required');
        if (memoryLegacy()) {
          return errorResult('memory_link needs the note store (memory.legacy is on)');
        }
        try {
          const scope = scopeArg(args);
          const result = await notes.link(ctx.cwd, from, to, {
            ...noteOptions(),
            ...(scope ? { scope } : {}),
          });
          if (!result.linked) {
            return jsonResult({
              linked: false,
              from,
              to,
              hint: `no note has the key "${from}" — memory_list shows what exists`,
            });
          }
          audit.record({
            sessionId: ctx.sessionId,
            tool: 'memory_link',
            action: 'memory-link',
            target: `${normalizeKey(from)} -> ${normalizeKey(to)}`,
            outcome: 'allowed',
          });
          return jsonResult({ linked: true, added: result.added, from, to, refs: result.refs });
        } catch (err) {
          return errorResult(err instanceof Error ? err.message : String(err));
        }
      },
    },
    {
      name: 'ask_user',
      description:
        'Ask the user a question and end this turn. Use it when the task is ambiguous or a needed capability is denied by policy.',
      mutating: false,
      group: 'control',
      inputSchema: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'The question to ask.' },
          options: { type: 'array', items: { type: 'string' }, description: 'Optional suggested answers.' },
        },
        required: ['question'],
        additionalProperties: false,
      },
      async handler(args) {
        const question = str(args, 'question') ?? '';
        const options = Array.isArray(args.options) ? (args.options as unknown[]).map(String) : [];
        return {
          content: JSON.stringify({ asked: question, options }),
          meta: { awaitingUser: true, question, options },
        };
      },
    },
  ];
}
