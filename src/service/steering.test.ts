import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

/**
 * Entering a prompt while a turn is already running must not be swallowed: `steer` folds the
 * message into that turn at its next step, `queue` makes it a turn of its own afterwards, and a
 * steer that arrives too late still becomes the next turn instead of being dropped.
 */

type Wire = { role: string; content: unknown };

const chunk = (delta: Record<string, unknown>, finishReason?: string) => ({
  id: 'chatcmpl-steer',
  object: 'chat.completion.chunk',
  choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
});

function write(res: ServerResponse, payloads: unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const payload of payloads) res.write(`data: ${JSON.stringify(payload)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

/** One tool call, so the turn has a second step for a steering message to land in. */
const toolCall = (res: ServerResponse): void =>
  write(res, [
    chunk({ tool_calls: [{ index: 0, id: 'call_tree', function: { name: 'desktop_ui_tree', arguments: '{"app":"notepad"}' } }] }),
    chunk({}, 'tool_calls'),
  ]);

const textReply = (res: ServerResponse, text: string): void => write(res, [chunk({ content: text }), chunk({}, 'stop')]);

interface Fake {
  port: number;
  /** Every request body the endpoint received, in order. */
  sent: Wire[][];
  /** Resolves once the endpoint has seen `count` requests. */
  received: (count: number) => Promise<void>;
  /** Answers the next (already pending) request; safe to register after it arrived. */
  answerNext: (handler: (res: ServerResponse) => void) => void;
  close: () => void;
}

async function startFake(): Promise<Fake> {
  const sent: Wire[][] = [];
  const handlers: Array<(res: ServerResponse) => void> = [];
  const waiting: ServerResponse[] = [];
  const pump = (): void => {
    while (handlers.length && waiting.length) handlers.shift()!(waiting.shift()!);
  };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (data) => (body += data));
    req.on('end', () => {
      sent.push((JSON.parse(body || '{}') as { messages?: Wire[] }).messages ?? []);
      waiting.push(res);
      pump();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as { port: number }).port,
    sent,
    async received(count) {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && sent.length < count) await new Promise((r) => setTimeout(r, 10));
      assert.ok(sent.length >= count, `the endpoint never saw request ${count}`);
    },
    answerNext(handler) {
      handlers.push(handler);
      pump();
    },
    close: () => server.close(),
  };
}

type Snapshot = { status: string; entries: Array<{ role: string; text: string; steering?: boolean }> };

interface Harness {
  rpc: (method: string, params?: unknown) => Promise<unknown>;
  open: () => Promise<string>;
  snapshot: (sessionId: string) => Promise<Snapshot>;
  /** Read the session until the loop is idle and the transcript lines up with `entries`. */
  settled: (sessionId: string, entries: number) => Promise<Snapshot>;
  close: () => Promise<void>;
}

/** Boot the real service against `port` with a throw-away BEECODE_HOME and the mock desktop. */
async function bootService(port: number): Promise<Harness> {
  const home = await mkdtemp(join(tmpdir(), 'beecode-steer-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  await writeFile(
    join(home, 'config.json'),
    JSON.stringify({
      version: 1,
      models: [
        {
          id: 'steer',
          label: 'Steer',
          provider: 'openai-compatible',
          model: 'steer-model',
          baseUrl: `http://127.0.0.1:${port}/v1`,
          apiKeyEnv: 'BEE_TEST_KEY',
        },
      ],
      defaultModelId: 'steer',
      desktop: { enabled: true, driver: 'mock', allowInput: true },
      agent: { defaultMode: 'ask', maxSteps: 4, autoApproveTools: [], workingDir: workspace },
      subagents: { enabled: true, maxConcurrent: 2, cliAgents: [] },
    }),
    'utf8',
  );

  process.env.BEECODE_HOME = home;
  process.env.BEE_TEST_KEY = 'test-key';
  // Never let a developer's real .env.llm (and its live endpoint) leak into the test.
  const previousEnvFile = process.env.BEECODE_LLM_ENV_FILE;
  process.env.BEECODE_LLM_ENV_FILE = join(home, 'absent.env.llm');

  const { BeeCodeService } = await import('./service');
  const { startHttpTransport } = await import('./transports/http');
  const service = await BeeCodeService.create({ transport: 'http', version: 'test', workspace });
  const transport = await startHttpTransport(service, { port: 0, token: 'test-token' });

  const rpc = async (method: string, params: unknown = {}): Promise<unknown> => {
    const res = await fetch(`http://127.0.0.1:${transport.port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const payload = (await res.json()) as { result?: unknown; error?: { message: string } };
    if (payload.error) throw new Error(`${method}: ${payload.error.message}`);
    return payload.result;
  };

  const snapshot = async (sessionId: string): Promise<Snapshot> =>
    (await rpc('session.get', { sessionId })) as Snapshot;

  return {
    rpc,
    async open() {
      const session = (await rpc('session.create', { title: 'steer' })) as { id: string };
      return session.id;
    },
    snapshot,
    async settled(sessionId, entries) {
      const deadline = Date.now() + 15_000;
      let current = await snapshot(sessionId);
      while (Date.now() < deadline && !(current.status === 'idle' && current.entries.length >= entries)) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        current = await snapshot(sessionId);
      }
      assert.equal(current.status, 'idle', 'the turn did not finish within 15s');
      return current;
    },
    async close() {
      await transport.close();
      await service.shutdown();
      if (previousEnvFile === undefined) delete process.env.BEECODE_LLM_ENV_FILE;
      else process.env.BEECODE_LLM_ENV_FILE = previousEnvFile;
      await rm(home, { recursive: true, force: true });
    },
  };
}

test('a prompt sent while the turn runs steers it instead of waiting', async () => {
  const fake = await startFake();
  const harness = await bootService(fake.port);
  try {
    const sessionId = await harness.open();
    await harness.rpc('session.prompt', { sessionId, text: 'open notepad' });
    // The turn is now blocked on the endpoint, which is exactly the window a user types in.
    await fake.received(1);
    const steered = (await harness.rpc('session.prompt', {
      sessionId,
      text: 'and read the title bar',
      delivery: 'steer',
    })) as { accepted: boolean; steered: boolean };
    assert.equal(steered.steered, true, 'the message was folded into the running turn');

    fake.answerNext(toolCall);
    await fake.received(2);
    // The steered text is part of the step-2 completion, so the agent can act on it mid-turn.
    assert.ok(
      fake.sent[1]!.some((message) => message.role === 'user' && JSON.stringify(message.content).includes('and read the title bar')),
      'the steered message reached the model inside the same turn',
    );

    fake.answerNext((res) => textReply(res, 'notepad is open'));
    const finished = await harness.settled(sessionId, 5);
    const users = finished.entries.filter((entry) => entry.role === 'user');
    assert.equal(users.length, 2, 'steering did not start a second turn');
    assert.equal(users[1]!.steering, true, 'the transcript marks the steered prompt');
    assert.equal(
      finished.entries.filter((entry) => entry.role === 'assistant' && entry.text === 'notepad is open').length,
      1,
    );
  } finally {
    await harness.close();
    fake.close();
  }
});

test('a queued prompt waits for the running turn', async () => {
  const fake = await startFake();
  const harness = await bootService(fake.port);
  try {
    const sessionId = await harness.open();
    await harness.rpc('session.prompt', { sessionId, text: 'open notepad' });
    await fake.received(1);
    const queued = (await harness.rpc('session.prompt', {
      sessionId,
      text: 'then close it',
      delivery: 'queue',
    })) as { accepted: boolean; steered: boolean };
    assert.equal(queued.steered, false, 'a queued prompt is not folded into the running turn');

    fake.answerNext((res) => textReply(res, 'notepad is open'));
    await fake.received(2);
    const second = fake.sent[1]!;
    assert.ok(
      second.some((message) => message.role === 'user' && JSON.stringify(message.content).includes('then close it')),
      'the queued prompt opened the next turn',
    );
    fake.answerNext((res) => textReply(res, 'notepad is closed'));

    const finished = await harness.settled(sessionId, 4);
    const users = finished.entries.filter((entry) => entry.role === 'user');
    assert.equal(users.length, 2);
    assert.equal(users[1]!.steering, undefined, 'a queued prompt is an ordinary turn, not a steer');
  } finally {
    await harness.close();
    fake.close();
  }
});

test('a steer that arrives after the last step becomes the next turn', async () => {
  const fake = await startFake();
  const harness = await bootService(fake.port);
  try {
    const sessionId = await harness.open();
    await harness.rpc('session.prompt', { sessionId, text: 'open notepad' });
    await fake.received(1);
    // The turn is blocked on the endpoint, so the steer is accepted - but answering with plain
    // text ends the turn before the loop reaches another step boundary to fold it in.
    const late = (await harness.rpc('session.prompt', {
      sessionId,
      text: 'now close it',
      delivery: 'auto',
    })) as { accepted: boolean; steered: boolean };
    assert.equal(late.steered, true, 'the running turn still looked busy');
    fake.answerNext((res) => textReply(res, 'notepad is open'));

    await fake.received(2);
    assert.ok(
      fake.sent[1]!.some((message) => message.role === 'user' && JSON.stringify(message.content).includes('now close it')),
      'the late steer was re-queued as the next turn instead of being dropped',
    );
    fake.answerNext((res) => textReply(res, 'notepad is closed'));

    const finished = await harness.settled(sessionId, 4);
    const users = finished.entries.filter((entry) => entry.role === 'user');
    assert.equal(users.length, 2, 'the late steer ran exactly once');
  } finally {
    await harness.close();
    fake.close();
  }
});
