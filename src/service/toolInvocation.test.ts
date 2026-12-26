import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ServiceEvent, SessionSnapshot } from '../shared/protocol';

/**
 * Regression: a denied `shell_run` reached the transcript as `{ error, denied }` with no
 * trace of the command it refused, so the error card said the command was not allowed and
 * nothing about which one. The invocation has to travel with the result: `args` on the
 * `tool.result` event, `toolArgs` on the transcript entry the card is built from.
 */

const chunk = (delta: unknown, finish: string | null = null) => ({ choices: [{ delta, finish_reason: finish }] });

/** First request: one `shell_run` call the default policy refuses. Later: a plain answer. */
function streamTurn(res: ServerResponse, first: boolean): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const payloads = first
    ? [
        chunk({
          tool_calls: [
            { index: 0, id: 'call_shell', function: { name: 'shell_run', arguments: JSON.stringify({ command: 'whoami' }) } },
          ],
        }),
        chunk({}, 'tool_calls'),
      ]
    : [chunk({ content: 'That command is not allowed here.' }), chunk({}, 'stop')];
  for (const payload of payloads) res.write(`data: ${JSON.stringify(payload)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

/** Waits for the debounced session store to write and returns the stored tool entry. */
async function waitForPersistedToolEntry(
  home: string,
  toolName: string,
): Promise<{ toolArgs?: Record<string, unknown> }> {
  const dir = join(home, 'sessions');
  // 30s, not 10s: the suite bundles dozens of files in parallel and this poll waits on a debounced
  // store write behind a stubbed round trip — 10s starved under that load and failed the gate on a
  // tree that is green in isolation and on a re-run.
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      if (!name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(await readFile(join(dir, name), 'utf8')) as {
          entries?: { role?: string; toolName?: string; toolArgs?: Record<string, unknown> }[];
        };
        const found = parsed.entries?.find(
          (entry) => entry.role === 'tool' && entry.toolName === toolName,
        );
        if (found) return found;
      } catch {
        // A half-written file retries on the next pass.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`no persisted tool entry for ${toolName} under ${dir}`);
}

test('a denied shell_run reaches the UI with the command it refused', async () => {
  let requests = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (part) => {
      body += part;
    });
    req.on('end', () => {
      requests += 1;
      streamTurn(res, requests === 1);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  const home = await mkdtemp(join(tmpdir(), 'beecode-invocation-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  await writeFile(
    join(home, 'config.json'),
    JSON.stringify({
      version: 1,
      models: [
        {
          id: 'strict',
          label: 'Strict',
          provider: 'openai-compatible',
          model: 'strict-model',
          baseUrl: `http://127.0.0.1:${port}/v1`,
          apiKeyEnv: 'BEE_TEST_KEY',
        },
      ],
      defaultModelId: 'strict',
      desktop: { enabled: true, driver: 'mock', allowInput: true },
      // Autonomous skips the approval gate, so the policy refusal is what the user meets.
      agent: { defaultMode: 'autonomous', maxSteps: 4, autoApproveTools: [], workingDir: workspace },
      subagents: { enabled: true, maxConcurrent: 2, cliAgents: [] },
    }),
    'utf8',
  );

  process.env.BEECODE_HOME = home;
  process.env.BEE_TEST_KEY = 'test-key';
  process.env.BEECODE_LLM_ENV_FILE = join(home, 'absent.env.llm');

  const { BeeCodeService } = await import('./service');
  const { startHttpTransport } = await import('./transports/http');
  const service = await BeeCodeService.create({ transport: 'http', version: 'test', workspace });
  const events: ServiceEvent[] = [];
  service.onEvent((event) => events.push(event));
  const transport = await startHttpTransport(service, { port: 0, token: 'test-token' });

  const rpc = async (method: string, params: unknown = {}) => {
    const res = await fetch(`http://127.0.0.1:${transport.port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const payload = (await res.json()) as { result?: unknown; error?: { message: string } };
    if (payload.error) throw new Error(`${method}: ${payload.error.message}`);
    return payload.result as never;
  };

  try {
    const session = (await rpc('session.create', { title: 'denied' })) as unknown as { id: string };
    await rpc('session.prompt', { sessionId: session.id, text: 'Who am I on this machine?' });

    const deadline = Date.now() + 15_000;
    let snapshot = (await rpc('session.get', { sessionId: session.id })) as unknown as SessionSnapshot;
    while (snapshot.status !== 'idle' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      snapshot = (await rpc('session.get', { sessionId: session.id })) as unknown as SessionSnapshot;
    }
    assert.equal(snapshot.status, 'idle', 'the turn never finished');

    const result = events.find(
      (event): event is Extract<ServiceEvent, { type: 'tool.result' }> =>
        event.type === 'tool.result' && event.payload.name === 'shell_run',
    );
    assert.ok(result, 'no tool.result event for shell_run');
    assert.equal(result.payload.failed, true);
    assert.deepEqual(result.payload.args, { command: 'whoami' }, 'the event does not say what was refused');
    // The payload names the command too, so the model learns which call it was refused.
    assert.equal(JSON.parse(result.payload.result).command, 'whoami');

    const card = snapshot.entries.find((entry) => entry.role === 'tool' && entry.toolName === 'shell_run');
    assert.ok(card, 'no tool entry in the transcript');
    assert.equal(card.failed, true);
    assert.deepEqual(card.toolArgs, { command: 'whoami' }, 'the transcript card cannot name its invocation');

    // A resumed session rebuilds its cards from disk, so the invocation has to survive the
    // round-trip: an entry written without `toolArgs` would show the error again with no
    // trace of the command once the session is reopened.
    const persisted = await waitForPersistedToolEntry(home, 'shell_run');
    assert.deepEqual(persisted.toolArgs, { command: 'whoami' }, 'the stored entry dropped its invocation');
  } finally {
    await transport.close();
    await service.shutdown();
    await server.close();
    await rm(home, { recursive: true, force: true });
  }
});
