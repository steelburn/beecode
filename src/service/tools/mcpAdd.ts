/**
 * `mcp_add` — install an MCP server from the chat.
 *
 * The gallery wizard walks the user through review → install → verify in the renderer. Inside a
 * conversation the same three steps happen here: the tool takes whatever the user actually has
 * (a pasted `{"mcpServers": {...}}` block, a command line, or a URL), saves exactly that
 * definition, and then proves it by connecting. The reply carries the tool names the server
 * answered with, or the failure advice — never just "added".
 */
import { normalizeMcpServers } from '../../shared/defaults';
import {
  serverNameFrom,
  serverNameFromCommand,
  uniqueServerName,
  unresolvedEnvKeys,
  verifyAdvice,
} from '../../shared/mcpSetup';
import type { McpServerConfig, McpSnippetResult, McpVerifyResult } from '../../shared/protocol';
import type { ToolDefinition } from '../../shared/tools';
import { errorResult, jsonResult, str } from './registry';

export interface McpAddDeps {
  /** Parses a pasted block into a definition. Touches no config and reserves no name. */
  parse: (snippet: string) => Promise<McpSnippetResult>;
  /** `mcp.add`: persist one definition, reload the manager and rescan the tool registry. */
  add: (name: string, server: McpServerConfig) => Promise<{ name: string; overwritten: boolean }>;
  /** `mcp.verify`: connect and list the tools. */
  verify: (name: string) => Promise<McpVerifyResult>;
  /** Names the config already holds, so a collision can be refused instead of hidden. */
  taken: () => string[];
}

/** The explicit form: a stdio command line or an http endpoint, assembled the way the config stores it. */
function draftFromArgs(args: Record<string, unknown>): Record<string, unknown> {
  const url = (str(args, 'url') ?? '').trim();
  const command = (str(args, 'command') ?? '').trim();
  const list = (value: unknown): string[] | undefined =>
    Array.isArray(value) ? value.map((item) => String(item)) : undefined;
  const bag = (value: unknown): Record<string, string> | undefined =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, string>)
      : undefined;
  return {
    enabled: true,
    transport: url && !command ? 'http' : 'stdio',
    command: command || undefined,
    args: list(args.args),
    env: bag(args.env),
    url: url || undefined,
    headers: bag(args.headers),
  };
}

/** The most useful name a definition offers: the url host, else the command. */
function suggestName(draft: Record<string, unknown>): string {
  if (draft.transport === 'http') {
    const host = String(draft.url ?? '').replace(/^[a-z]+:\/\//i, '').split(/[/:?#]/)[0];
    return serverNameFrom(host);
  }
  return serverNameFromCommand(String(draft.command ?? ''), draft.args as string[] | undefined);
}

export function mcpAddTool(deps: McpAddDeps): ToolDefinition {
  return {
    name: 'mcp_add',
    description:
      'Install an MCP server: write it into the user config (~/.beecode/config.json), start it ' +
      'and connect, so its tools join this and every later session. Pass whatever the user has ' +
      '— `snippet` for a pasted {"mcpServers": {...}} block, `command`/`args`/`env` for a stdio ' +
      'server (usually npx -y <package>), or `url`/`headers` for a remote one. Returns the tools ' +
      'the server answered with, or why it never started. It runs a program, so confirm the ' +
      'command with the user unless they asked for this server themselves.',
    mutating: true,
    group: 'mcp',
    inputSchema: {
      type: 'object',
      properties: {
        snippet: {
          type: 'string',
          description: 'A pasted {"mcpServers": {...}} block, or the single server object.',
        },
        name: {
          type: 'string',
          description:
            'Config key for the server, e.g. "github". Refused when taken unless overwrite is set; derived from the command or url when omitted.',
        },
        command: { type: 'string', description: 'stdio servers: the executable to spawn.' },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'stdio servers: arguments for the command.',
        },
        env: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'stdio servers: extra environment variables (tokens, allowed roots).',
        },
        url: { type: 'string', description: 'http servers: the streamable-HTTP endpoint.' },
        headers: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'http servers: extra request headers.',
        },
        overwrite: {
          type: 'boolean',
          description: 'Replace an existing server of the same name.',
        },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      try {
        const rawName = (str(args, 'name') ?? '').trim();
        const named = rawName.length > 0;
        const wanted = serverNameFrom(rawName);
        const snippet = (str(args, 'snippet') ?? '').trim();
        const overwrite = args.overwrite === true;

        let server: McpServerConfig;
        let suggested: string;
        let openEnv: string[];

        if (snippet) {
          const parsed = await deps.parse(snippet);
          server = parsed.server;
          suggested = parsed.name;
          openEnv = parsed.unresolvedEnv;
        } else {
          const draft = draftFromArgs(args);
          suggested = suggestName(draft);
          const normalized = normalizeMcpServers({ [suggested]: draft })[suggested];
          if (!normalized) {
            return errorResult(
              'a stdio server needs a command and an http server needs a url — nothing was saved',
            );
          }
          server = normalized;
          openEnv = unresolvedEnvKeys(server.env);
        }

        // An unnamed install always gets a free key; a named one replaces only when told to.
        const taken = deps.taken();
        const name = named ? wanted : uniqueServerName(suggested, taken);
        if (named && taken.includes(name) && !overwrite) {
          return errorResult(
            `a server named "${name}" is already configured — pass overwrite: true to replace it`,
          );
        }

        const saved = await deps.add(name, server);
        const verify = await deps.verify(saved.name);
        return jsonResult({
          server: saved.name,
          replaced: saved.overwritten,
          transport: server.transport,
          verified: verify.ok,
          tools: verify.tools.map((tool) => `${tool.tool} — ${tool.description}`).slice(0, 40),
          ...(verify.ok
            ? {}
            : {
                error: verify.error ?? 'the server did not answer',
                next: verifyAdvice(verify),
                stderr: verify.stderr.slice(-8),
              }),
          ...(openEnv.length
            ? { unresolvedEnv: openEnv, envHint: 'these env values are still page placeholders' }
            : {}),
        });
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };
}
