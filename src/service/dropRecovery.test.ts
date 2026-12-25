import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ServiceEvent } from '../shared/protocol';

/** The first reply is cut off after some text; the second completes. */
function reply(res: ServerResponse, n: number): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const data = (content: string, finish: string | null = null) =>
    'data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: finish }] }) + '\n\n';
  if (n === 1) res.write(data('Next up: combat.'), () => setTimeout(() => res.destroy(), 20));
  else res.end(data('Done.', 'stop') + 'data: [DONE]\n\n');
}

type Wire = { role: string; content: unknown };

test('a reply cut off mid-stream is recovered automatically', async () => {
  const sent: Wire[][] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (part) => {
      body += part;
    });
    req.on('end', () => {
      sent.push((JSON.parse(body) as { messages?: Wire[] }).messages ?? []);
      reply(res, sent.length);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  const home = await mkdtemp(join(tmpdir(), 'beecode-drop-'));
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
      agent: { defaultMode: 'ask', maxSteps: 4, autoApproveTools: [], workingDir: workspace },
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
    const session = (await rpc('session.create', { title: 'ask' })) as unknown as { id: string };
    await rpc('session.prompt', { sessionId: session.id, text: 'Open the app and type the number.' });

    const deadline = Date.now() + 15_000;
    let snapshot = (await rpc('session.get', { sessionId: session.id })) as unknown as { status: string };
    while (snapshot.status !== 'idle' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      snapshot = (await rpc('session.get', { sessionId: session.id })) as unknown as { status: string };
    }
    assert.equal(snapshot.status, 'idle', 'the turn did not finish');

    assert.equal(sent.length, 2, 'the loop did not ask the model again');
    assert.match(JSON.stringify(sent[1]), /Next up: combat\./, 'the partial reply was not kept');
    assert.match(JSON.stringify(sent[1]), /cut off because the connection dropped/);
    assert.ok(!events.some((event) => event.type === 'error'), 'an error reached the UI');
  } finally {
    await transport.close();
    await service.shutdown();
    await server.close();
    await rm(home, { recursive: true, force: true });
  }
});
