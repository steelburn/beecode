import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { McpVerifyResult } from './protocol';
import {
  commandHint,
  applyArgEdits,
  describeServer,
  isPlaceholderEnvValue,
  missingCommand,
  placeholderArgs,
  serverNameFrom,
  serverNameFromCommand,
  startFailure,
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
    /npx could not be found/,
  );
  assert.match(
    verifyAdvice(verified({ error: 'server exited (code 1)', stderr: ['Error: GITHUB_TOKEN is not set'] })),
    /credential/,
  );
  assert.match(verifyAdvice(verified({ error: 'server exited (code 1)', stderr: ['SyntaxError: unexpected token'] })), /exited before the handshake/);
  assert.match(verifyAdvice(verified({ error: 'initialize timed out after 30000ms' })), /never answered the handshake/);
  // mcp-server-git starts, prints the page's literal stand-in and exits: that is an argument, not a
  // broken server, so the advice has to point at the review step rather than at the command.
  assert.match(
    verifyAdvice(
      verified({
        error: 'server exited (code 1)',
        stderr: ['ERROR:mcp_server_git.server:path/to/git/repo does not exist'],
      }),
    ),
    /names a path that does not exist/,
  );
  assert.match(verifyAdvice(verified({ error: 'something else entirely' })), /did not complete the MCP handshake/);
});

test('placeholderArgs finds the arguments a page left as stand-ins', () => {
  const git = placeholderArgs(['mcp-server-git', '--repository', 'path/to/git/repo']);
  assert.deepEqual(
    git.map((arg) => [arg.index, arg.strong]),
    [[2, true]],
    'the server name and the flag are real values, the repository is not',
  );
  assert.deepEqual(placeholderArgs(['--repository', 'D:\\Development\\vscode\\beecode-desktop']), []);
  assert.deepEqual(placeholderArgs(['-y', '@playwright/mcp@latest']), []);
  assert.deepEqual(placeholderArgs(['--root', '<YOUR_DIR>']).map((arg) => arg.index), [1]);
  // A folder that really is called "repo" only prompts: it may be exactly what the user means.
  assert.deepEqual(placeholderArgs(['--repository', 'D:\\work\\repo']).map((arg) => [arg.index, arg.strong]), [
    [1, false],
  ]);
});

test('applyArgEdits replaces only the positions the user filled in', () => {
  assert.deepEqual(applyArgEdits(['a', 'path/to/repo', 'c'], { 1: 'D:\\work' }), ['a', 'D:\\work', 'c']);
  assert.deepEqual(applyArgEdits(undefined, { 0: 'x' }), []);
});
test('a spawn ENOENT names the missing runner and what installs it', () => {
  const result: McpVerifyResult = {
    name: 'git',
    ok: false,
    state: 'error',
    tools: [],
    stderr: [],
    durationMs: 90,
    error: 'failed to start "uvx": spawn uvx ENOENT',
  };
  assert.equal(missingCommand(result), 'uvx');
  assert.match(commandHint('uvx') ?? '', /astral\.sh\/uv/);
  const advice = verifyAdvice(result);
  assert.match(advice, /^uvx could not be found\./);
  assert.match(advice, /astral\.sh\/uv/);
  assert.match(advice, /missing from the app PATH/);
});

test('a start failure keeps the raw message but says ENOENT means no such program', () => {
  const wrapped = startFailure('uvx', 'spawn uvx ENOENT');
  assert.match(wrapped, /^failed to start "uvx": spawn uvx ENOENT/);
  assert.match(wrapped, /no executable named "uvx"/);
  // Any other spawn error is left to speak for itself.
  assert.equal(startFailure('uvx', 'EACCES'), 'failed to start "uvx": EACCES');
});

test('an unknown runner still gets actionable advice', () => {
  const advice = verifyAdvice({
    name: 'x',
    ok: false,
    state: 'error',
    tools: [],
    stderr: [],
    durationMs: 5,
    error: 'failed to start "hermes-thing": spawn hermes-thing ENOENT',
  });
  assert.match(advice, /^hermes-thing could not be found\./);
  assert.equal(commandHint('uvx.cmd'), commandHint('uvx'));
});
