import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { McpVerifyResult } from './protocol';
import {
  describeServer,
  isPlaceholderEnvValue,
  serverNameFrom,
  serverNameFromCommand,
  uniqueServerName,
  unresolvedEnvKeys,
  verifyAdvice,
} from './mcpSetup';

const verified = (overrides: Partial<McpVerifyResult> = {}): McpVerifyResult => ({
  name: 'filesystem',
  ok: false,
  state: 'error',
  tools: [],
  stderr: [],
  durationMs: 12,
  ...overrides,
});

test('placeholder env values are the ones a page left empty', () => {
  for (const value of [undefined, '', '  ', '<YOUR_TOKEN>', '${GITHUB_TOKEN}', 'your_api_key', 'xxx', '...', 'changeme']) {
    assert.equal(isPlaceholderEnvValue(value), true, `${String(value)} should count as a placeholder`);
  }
  for (const value of ['ghp_abc123', 'D:\\data', 'a b']) {
    assert.equal(isPlaceholderEnvValue(value), false, `${value} is a real value`);
  }
});

test('unresolvedEnvKeys lists only the keys the user still has to fill', () => {
  assert.deepEqual(unresolvedEnvKeys(undefined), []);
  assert.deepEqual(
    unresolvedEnvKeys({ GITHUB_TOKEN: '<YOUR_TOKEN>', ROOT: 'D:\\data', EMPTY: '' }),
    ['GITHUB_TOKEN', 'EMPTY'],
  );
});

test('server names are slugged and never collide', () => {
  assert.equal(serverNameFrom('Filesystem Server'), 'filesystem-server');
  assert.equal(serverNameFrom('  @playwright/mcp  '), 'playwright-mcp');
  assert.equal(serverNameFrom('***'), 'mcp-server');
  assert.equal(uniqueServerName('filesystem', ['filesystem']), 'filesystem-2');
  assert.equal(uniqueServerName('filesystem', ['filesystem', 'filesystem-2']), 'filesystem-3');
  assert.equal(uniqueServerName('filesystem', []), 'filesystem');
});

test('describeServer shows the command line or the url', () => {
  assert.equal(
    describeServer({
      enabled: true,
      timeoutMs: 30000,
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@playwright/mcp@latest'],
    }),
    'npx -y @playwright/mcp@latest',
  );
  assert.equal(
    describeServer({ enabled: true, timeoutMs: 30000, transport: 'http', url: 'https://example.test/mcp' }),
    'https://example.test/mcp',
  );
});

test('serverNameFromCommand prefers the script or package over the interpreter', () => {
  assert.equal(
    serverNameFromCommand('npx', ['-y', '@modelcontextprotocol/server-filesystem', 'D:\\data']),
    'server-filesystem',
  );
  assert.equal(serverNameFromCommand('npx', ['-y', '@playwright/mcp@latest']), 'mcp');
  assert.equal(serverNameFromCommand('node', ['C:\\tools\\fake-server.cjs']), 'fake-server');
  assert.equal(serverNameFromCommand('uvx', ['mcp-server-git']), 'mcp-server-git');
  assert.equal(serverNameFromCommand('some-binary', []), 'some-binary');
});

test('verifyAdvice turns a failure into the next thing to try', () => {
  assert.match(
    verifyAdvice(
      verified({
        ok: true,
        state: 'connected',
        tools: [{ server: 'filesystem', tool: 'read_file', mutating: false, name: 'read_file', description: '' }],
      }),
    ),
    /filesystem connected — 1 tool$/,
  );
  assert.match(
    verifyAdvice(
      verified({
        error: 'failed to start "npx": spawn npx ENOENT',
        stderr: ['spawn npx ENOENT'],
      }),
    ),
    /could not be started/,
  );
  assert.match(
    verifyAdvice(verified({ error: 'server exited (code 1)', stderr: ['Error: GITHUB_TOKEN is not set'] })),
    /credential/,
  );
  assert.match(verifyAdvice(verified({ error: 'server exited (code 1)', stderr: ['SyntaxError: unexpected token'] })), /exited before the handshake/);
  assert.match(verifyAdvice(verified({ error: 'initialize timed out after 30000ms' })), /never answered the handshake/);
  assert.match(verifyAdvice(verified({ error: 'something else entirely' })), /did not complete the MCP handshake/);
});
