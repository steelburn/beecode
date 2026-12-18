import type { McpServerConfig, McpServerStatus, McpToolInfo, McpVerifyResult } from '../../shared/protocol';
import type { ToolContext, ToolDefinition } from '../../shared/tools';
import type { Logger } from '../logger';
import { errorResult } from '../tools/registry';
import {
  autoApprovable,
  desktopNotice,
  detectDesktopServer,
  readOnlyHonoured,
  type DesktopDetection,
} from '../../shared/mcpDesktop';
import { McpClient, type McpToolDescriptor } from './client';

/** Chat APIs cap tool names (OpenAI-compatible: 64 chars, `[a-zA-Z0-9_-]`). */
const MAX_TOOL_NAME = 64;

export interface McpManagerOptions {
  /** Read lazily so a config change needs no restart. */
  servers: () => Record<string, McpServerConfig>;
  log: Logger;
}

interface BoundTool {
  server: string;
  tool: string;
  definition: ToolDefinition;
}

/**
 * Owns the MCP server connections and projects their tools into the agent's tool
 * registry as `mcp__<server>__<tool>`.
 *
 * A server that fails to start is reported as `error` and skipped — one broken
 * MCP server never blocks the service.
 */
export class McpManager {
  private clients = new Map<string, McpClient>();
  private statuses = new Map<string, McpServerStatus>();
  private tools = new Map<string, BoundTool>();

  /** Last stderr lines per server, kept after the client is closed for the wizard to report. */
  private readonly stderr = new Map<string, string[]>();

  /**
   * Connects and reconnects run one at a time. Two overlapping reloads — two gallery installs back
   * to back does it — used to interleave: the second `stop()` dropped the first batch while its
   * `initialize` was still in flight, so the server bound every tool twice (a 25-tool server
   * reporting `tools: 50`, the duplicates carrying `_2` suffixes).
   */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: McpManagerOptions) {}

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async start(): Promise<McpServerStatus[]> {
    return this.serialize(() => this.startNow());
  }

  private async startNow(): Promise<McpServerStatus[]> {
    const servers = this.options.servers() ?? {};
    for (const [name, config] of Object.entries(servers)) {
      await this.connect(name, config);
    }
    return this.list();
  }

  /** Drops every connection and starts over from the current config. */
  async reload(): Promise<McpServerStatus[]> {
    return this.serialize(async () => {
      await this.stop();
      return this.startNow();
    });
  }

  /**
   * Connects one server for real and reports exactly what happened — the wizard's last step.
   * Serialized with the reloads, so a verification never races a config change.
   */
  async verify(name: string, config?: McpServerConfig): Promise<McpVerifyResult> {
    return this.serialize(() => this.verifyNow(name, config ?? this.options.servers()?.[name]));
  }

  private async verifyNow(name: string, config: McpServerConfig | undefined): Promise<McpVerifyResult> {
    const started = Date.now();
    if (!config) {
      return {
        name,
        ok: false,
        state: 'error',
        tools: [],
        error: `no MCP server named "${name}" is configured`,
        stderr: [],
        durationMs: 0,
      };
    }
    await this.disconnect(name);
    await this.connect(name, config);
    const status = this.statuses.get(name);
    const ok = status?.state === 'connected';
    const base = {
      name,
      ok,
      state: (ok ? 'connected' : 'error') as 'connected' | 'error',
      tools: status?.tools ?? [],
      stderr: this.stderr.get(name) ?? [],
      durationMs: Date.now() - started,
    };
    if (!ok) return { ...base, error: status?.error ?? 'the server did not connect' };
    return {
      ...base,
      ...(status?.serverName ? { serverName: status.serverName } : {}),
      ...(status?.version ? { version: status.version } : {}),
    };
  }

  /** Drops one server's connection and the tools it bound; the other servers are untouched. */
  private async disconnect(name: string): Promise<void> {
    const client = this.clients.get(name);
    this.clients.delete(name);
    for (const [toolName, bound] of this.tools) {
      if (bound.server === name) this.tools.delete(toolName);
    }
    this.statuses.delete(name);
    if (client) await client.close().catch(() => undefined);
  }

  async stop(): Promise<void> {
    const clients = [...this.clients.values()];
    this.clients.clear();
    this.tools.clear();
    this.statuses.clear();
    await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
  }

  list(): McpServerStatus[] {
    return [...this.statuses.values()].map((status) => ({ ...status, tools: [...status.tools] }));
  }

  /** Registered tool definitions, ready for `ToolRegistry.register(...)`. */
  toolDefinitions(): ToolDefinition[] {
    return [...this.tools.values()].map((bound) => bound.definition);
  }

  toolCount(): number {
    return this.tools.size;
  }

  /** The `mcp__…` name for a server tool, or undefined when it is not exposed. */
  registeredName(server: string, tool: string): string | undefined {
    const match = [...this.tools.values()].find((bound) => bound.server === server && bound.tool === tool);
    return match?.definition.name;
  }

  /** System-prompt section; empty string when no server is configured. */
  describe(): string {
    const statuses = this.list();
    if (!statuses.length) return '';

    const lines = [
      '## MCP servers',
      'Tools from external MCP servers are prefixed `mcp__<server>__<tool>`. Any tool not',
      'marked read-only asks for approval, exactly like the built-in mutating tools.',
      '',
    ];
    for (const status of statuses) {
      if (status.state === 'disabled') {
        lines.push(`- ${status.name} (disabled)`);
        continue;
      }
      if (status.state === 'error') {
        lines.push(`- ${status.name} (unavailable: ${status.error ?? 'unknown error'})`);
        continue;
      }
      const names = status.tools.map((tool) => tool.tool);
      lines.push(`- ${status.name} (${status.serverName ?? status.name}): ${names.join(', ') || 'no tools'}`);
    }
    return lines.join('\n');
  }

  private async connect(name: string, config: McpServerConfig): Promise<void> {
    const status: McpServerStatus = {
      name,
      enabled: config.enabled !== false,
      transport: config.transport === 'http' ? 'http' : 'stdio',
      state: 'disabled',
      tools: [],
    };
    this.statuses.set(name, status);
    if (!status.enabled) return;

    status.state = 'starting';
    const client = new McpClient(name, config, this.options.log);
    try {
      await client.connect();
      const descriptors = await client.listTools();
      this.clients.set(name, client);
      status.state = 'connected';
      status.serverName = client.info.name;
      status.version = client.info.version;
      // A server that drives the desktop is judged before any of its tools is bound: its
      // readOnlyHint is not believed and its tools are never auto-approved — see
      // `shared/mcpDesktop.ts`.
      const detection = detectDesktopServer(name, descriptors);
      if (detection.desktop) {
        status.desktop = true;
        status.notice = desktopNotice(name, detection);
        this.options.log.warn('mcp server drives the desktop', {
          server: name,
          tools: detection.hits,
          reason: detection.reason,
        });
      }
      status.tools = descriptors.map((descriptor) =>
        this.bind(name, client, descriptor, detection, config),
      );
      this.options.log.info('mcp server connected', {
        server: name,
        version: client.info.version,
        tools: status.tools.length,
      });
    } catch (err) {
      status.state = 'error';
      status.error = err instanceof Error ? err.message : String(err);
      this.options.log.warn('mcp server unavailable', { server: name, error: status.error });
      this.stderr.set(name, [...client.stderrTail]);
      await client.close().catch(() => undefined);
    }
  }

  private bind(
    server: string,
    client: McpClient,
    descriptor: McpToolDescriptor,
    detection: DesktopDetection,
    config: McpServerConfig,
  ): McpToolInfo {
    const registered = this.uniqueName(server, descriptor.name);
    const definition: ToolDefinition = {
      name: registered,
      description: `[mcp:${server}] ${descriptor.description}`,
      mutating: !readOnlyHonoured(descriptor.readOnly, detection, config.trustReadOnlyHint),
      neverAutoApprove: autoApprovable(detection, config.trustReadOnlyHint) ? undefined : true,
      group: 'mcp',
      inputSchema: descriptor.inputSchema,
      handler: async (args: Record<string, unknown>, ctx: ToolContext) => {
        try {
          const result = await client.callTool(descriptor.name, args ?? {}, ctx.signal);
          if (result.isError) {
            return errorResult(result.text || `${server}.${descriptor.name} failed`, { server, tool: descriptor.name });
          }
          return {
            content: result.text || '(no content)',
            meta: { server, tool: descriptor.name },
          };
        } catch (err) {
          // A dead server is reported in-band so the model can adapt instead of looping.
          return errorResult(
            `mcp ${server}: ${err instanceof Error ? err.message : String(err)}`,
            { server, tool: descriptor.name },
          );
        }
      },
      summarize: () => `${server}: ${descriptor.name}`,
    };

    this.tools.set(registered, { server, tool: descriptor.name, definition });
    return {
      server,
      name: descriptor.name,
      tool: registered,
      description: descriptor.description,
      mutating: definition.mutating,
    };
  }

  /**
   * Two servers (or a server with oddly-named tools) can sanitize to the same
   * registered name; the registry rejects duplicates, so make each one unique.
   */
  private uniqueName(server: string, tool: string): string {
    const base = toolName(server, tool);
    if (!this.tools.has(base)) return base;
    for (let suffix = 2; ; suffix += 1) {
      const tail = `_${suffix}`;
      const candidate = `${base.slice(0, MAX_TOOL_NAME - tail.length)}${tail}`;
      if (!this.tools.has(candidate)) return candidate;
    }
  }
}

function sanitize(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, '_');
}

function toolName(server: string, tool: string): string {
  const raw = `mcp__${sanitize(server)}__${sanitize(tool)}`;
  if (raw.length <= MAX_TOOL_NAME) return raw;
  const suffix = `_${hash(raw).toString(36)}`;
  return `${raw.slice(0, MAX_TOOL_NAME - suffix.length)}${suffix}`;
}

/** djb2 — only used to keep an over-long tool name unique. */
function hash(value: string): number {
  let result = 5381;
  for (let index = 0; index < value.length; index += 1) {
    result = ((result << 5) + result + value.charCodeAt(index)) | 0;
  }
  return Math.abs(result);
}
