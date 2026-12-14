import assert from 'node:assert/strict';
import test from 'node:test';
import type { McpServerConfig, McpVerifyResult } from '../shared/protocol';
import { mcpAddTool } from './tools/mcpAdd';

interface Recorded {
  add: Array<{ name: string; server: McpServerConfig }>;
  verify: string[];
}

function verifyResult(over: Partial<McpVerifyResult> = {}): McpVerifyResult {
  return {
    name: 'github',
    ok: true,
    state: 'connected',
    tools: [
      {
        server: 'github',
        name: 'create_issue',
        tool: 'mcp__github__create_issue',
        description: 'Open an issue',
        mutating: true,
      },
      {
        server: 'github',
        name: 'list_prs',
        tool: 'mcp__github__list_prs',
        description: 'List pull requests',
        mutating: false,
      },
    ],
    stderr: [],
    durationMs: 12,
    ...over,
  };
}

function build(options: {
  parse?: (snippet: string) => Promise<unknown>;
  taken?: string[];
  verify?: (name: string) => Promise<McpVerifyResult>;
} = {}) {
  const recorded: Recorded = { add: [], verify: [] };
  const tool = mcpAddTool({
    parse: (snippet) =>
      options.parse
        ? (options.parse(snippet) as Promise<never>)
        : Promise.resolve({
            name: 'github',
            server: {
              enabled: true,
              transport: 'stdio',
              command: 'npx',
              timeoutMs: 30000,
              args: ['-y', '@modelcontextprotocol/server-github'],
            },
            unresolvedEnv: [],
          }),
    add: async (name, server) => {
      recorded.add.push({ name, server });
      return { name, overwritten: recorded.add.length > 1 };
    },
    verify: async (name) => {
      recorded.verify.push(name);
      return options.verify ? options.verify(name) : verifyResult({ name });
    },
    taken: () => options.taken ?? [],
  });
  return { tool, recorded };
}

const ctx = {
  sessionId: 'session-1',
  cwd: process.cwd(),
  mode: 'ask' as const,
  workspaceRoots: [process.cwd()],
  signal: new AbortController().signal,
  depth: 0,
};

test('mcp_add installs a pasted snippet and reports the tools the server answered with', async () => {
  const { tool, recorded } = build();
  const result = await tool.handler(
    { snippet: '{"mcpServers":{"github":{"command":"npx","args":["-y","@modelcontextprotocol/server-github"]}}}' },
    ctx,
  );

  assert.equal(result.failed, undefined);
  const payload = JSON.parse(result.content) as {
    server: string;
    verified: boolean;
    tools: string[];
    transport: string;
  };
  assert.equal(payload.server, 'github');
  assert.equal(payload.transport, 'stdio');
  assert.equal(payload.verified, true);
  assert.equal(payload.tools.length, 2);
  assert.match(payload.tools[0], /create_issue — Open an issue/);

  assert.equal(recorded.add.length, 1);
  assert.equal(recorded.add[0].name, 'github');
  assert.equal(recorded.add[0].server.command, 'npx');
  assert.deepEqual(recorded.verify, ['github']);
});

test('mcp_add builds a stdio server from a command line and names it after the package', async () => {
  const { tool, recorded } = build();
  const result = await tool.handler(
    {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', 'D:\\data'],
      env: { ROOT: 'D:\\data' },
    },
    ctx,
  );

  assert.equal(result.failed, undefined);
  const payload = JSON.parse(result.content) as { server: string };
  assert.equal(payload.server, 'server-filesystem');
  const saved = recorded.add[0].server;
  assert.equal(saved.transport, 'stdio');
  assert.equal(saved.command, 'npx');
  assert.deepEqual(saved.args, ['-y', '@modelcontextprotocol/server-filesystem', 'D:\\data']);
  assert.equal(saved.enabled, true);
});

test('mcp_add derives an http server from a url and picks a free name on collision', async () => {
  const { tool, recorded } = build({
    taken: ['mcp.linear.app'],
    verify: async () => verifyResult({ name: 'mcp.linear.app-2' }),
  });
  const result = await tool.handler({ url: 'https://mcp.linear.app/sse' }, ctx);

  assert.equal(result.failed, undefined);
  const payload = JSON.parse(result.content) as { server: string };
  assert.equal(payload.server, 'mcp.linear.app-2');
  assert.equal(recorded.add[0].server.transport, 'http');
  assert.equal(recorded.add[0].server.url, 'https://mcp.linear.app/sse');
});

test('mcp_add refuses a taken name it was given explicitly unless overwrite is set', async () => {
  const { tool, recorded } = build({ taken: ['github'] });
  const refused = await tool.handler({ name: 'github', url: 'https://example.test/mcp' }, ctx);
  assert.equal(refused.failed, true);
  assert.match(refused.content, /already configured/);
  assert.equal(recorded.add.length, 0);

  const replaced = await tool.handler(
    { name: 'github', url: 'https://example.test/mcp', overwrite: true },
    ctx,
  );
  assert.equal(replaced.failed, undefined);
  assert.equal(recorded.add.length, 1);
});

test('mcp_add reports the failure advice and the stderr tail instead of claiming success', async () => {
  const { tool } = build({
    verify: async () =>
      verifyResult({
        ok: false,
        state: 'error',
        tools: [],
        error: 'spawn npx ENOENT',
        stderr: ['node: bad option', 'line two', 'line three'],
      }),
  });
  const result = await tool.handler({ command: 'npx', args: ['-y', 'some-mcp'] }, ctx);

  // The definition was saved — but the reply must not look like a working install.
  const payload = JSON.parse(result.content) as {
    verified: boolean;
    error: string;
    next?: string;
    stderr?: string[];
  };
  assert.equal(payload.verified, false);
  assert.match(payload.error, /ENOENT/);
  assert.ok(payload.next, 'a failed verify must carry the advice to act on');
  assert.deepEqual(payload.stderr, ['node: bad option', 'line two', 'line three']);
});

test('mcp_add flags env placeholders only the user can fill', async () => {
  const { tool } = build({
    parse: async () => ({
      name: 'github',
      server: {
        enabled: true,
        transport: 'stdio',
        command: 'npx',
        timeoutMs: 30000,
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: { GITHUB_TOKEN: '<your-token>' },
      },
      unresolvedEnv: ['GITHUB_TOKEN'],
    }),
  });
  const result = await tool.handler({ snippet: 'whatever' }, ctx);
  const payload = JSON.parse(result.content) as {
    unresolvedEnv?: string[];
    envHint?: string;
  };
  assert.deepEqual(payload.unresolvedEnv, ['GITHUB_TOKEN']);
  assert.match(payload.envHint ?? '', /placeholder/);
});

test('mcp_add saves nothing when neither a snippet nor a command/url was given', async () => {
  const { tool, recorded } = build();
  const result = await tool.handler({}, ctx);
  assert.equal(result.failed, true);
  assert.match(result.content, /nothing was saved/);
  assert.equal(recorded.add.length, 0);
});

test('mcp_add surfaces a parse error and writes nothing', async () => {
  const { tool, recorded } = build({
    parse: async () => {
      throw new Error('that snippet is not JSON');
    },
  });
  const result = await tool.handler({ snippet: 'not json' }, ctx);
  assert.equal(result.failed, true);
  assert.match(result.content, /not JSON/);
  assert.equal(recorded.add.length, 0);
});
