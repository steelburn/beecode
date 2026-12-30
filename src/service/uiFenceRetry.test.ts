import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { uiFenceErrors } from '../shared/slateFence';
import { MAX_UI_RETRIES, uiFenceRetryNote, uiFenceRetryPrompt } from './session/AgentLoop';

/**
 * A ```ui fence that does not compile is painted as its own source, and the model is never told:
 * the reply simply lands in the transcript broken. The loop hands the compiler's own error back
 * as a user message and lets the reply be sent again, budgeted by MAX_UI_RETRIES so a model that
 * keeps the mistake ships source instead of looping.
 */

interface Wire {
  role: string;
  content: unknown;
}

const chunk = (delta: Record<string, unknown>, finishReason?: string) => ({
  id: 'chatcmpl-ui',
  object: 'chat.completion.chunk',
  choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
});

function write(res: ServerResponse, payloads: unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const payload of payloads) res.write(`data: ${JSON.stringify(payload)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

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
      sent.push((JSON.parse(body) as { messages: Wire[] }).messages);
      waiting.push(res);
      pump();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as { port: number }).port,
    sent,
    async received(count: number) {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && sent.length < count) await new Promise((r) => setTimeout(r, 10));
      assert.ok(sent.length >= count, `expected ${count} request(s), saw ${sent.length}`);
    },
    answerNext(handler) {
      handlers.push(handler);
      pump();
    },
    close: () => server.close(),
  };
}

type Snapshot = { status: string; entries: Array<{ role: string; text: string }> };

interface Harness {
  rpc: (method: string, params?: unknown) => Promise<unknown>;
  open: () => Promise<string>;
  snapshot: (sessionId: string) => Promise<Snapshot>;
  /** Read the session until the loop is idle and the transcript lines up with `entries`. */
  settled: (sessionId: string, entries: number) => Promise<Snapshot>;
  close: () => Promise<void>;
}

/** Boot the real service against `port` with a throw-away BEECODE_HOME. */
async function bootService(port: number, maxSteps = 4): Promise<Harness> {
  const home = await mkdtemp(join(tmpdir(), 'beecode-ui-retry-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  await writeFile(
    join(home, 'config.json'),
    JSON.stringify({
      version: 1,
      models: [
        {
          id: 'ui',
          label: 'UI',
          provider: 'openai-compatible',
          model: 'ui-model',
          baseUrl: `http://127.0.0.1:${port}/v1`,
          apiKeyEnv: 'BEE_TEST_KEY',
        },
      ],
      defaultModelId: 'ui',
      agent: { defaultMode: 'ask', maxSteps, autoApproveTools: [], workingDir: workspace },
      subagents: { enabled: false, maxConcurrent: 1, cliAgents: [] },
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
      const session = (await rpc('session.create', { title: 'ui retry' })) as { id: string };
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

/** Two components and no entry: the compiler cannot pick one, so the fence cannot be painted. */
const BROKEN = ['```ui', 'first = Callout("one")', 'second = Callout("two")', '```'].join('\n');
const BROKEN_ERROR = 'no root: assign the widget to `root = …` (components: first, second)';
const FIXED = ['```ui', 'root = Callout("Both, in one widget")', '```'].join('\n');

test('the retry prompt and note carry the compiler error for the offending widget', () => {
  const errors = uiFenceErrors(`Here you go.\n\n${BROKEN}`);
  assert.deepEqual(errors, [{ index: 1, error: BROKEN_ERROR }]);
  assert.match(uiFenceRetryPrompt(errors), /widget 1: no root: assign the widget to `root = …`/);
  assert.match(uiFenceRetryNote(errors, 1, MAX_UI_RETRIES), /widget 1: no root: .*correction \(1\/2\)/);
});

test('a broken ui fence goes back to the model, and the retry is what the transcript keeps', async () => {
  const fake = await startFake();
  const harness = await bootService(fake.port);
  try {
    const sessionId = await harness.open();
    await harness.rpc('session.prompt', { sessionId, text: 'draw me a widget' });
    await fake.received(1);
    fake.answerNext((res) => textReply(res, BROKEN));
    await fake.received(2);
    fake.answerNext((res) => textReply(res, FIXED));

    const final = await harness.settled(sessionId, 3);
    const correction = fake.sent[1][fake.sent[1].length - 1];
    assert.equal(correction.role, 'user', 'the compile error is handed back as a user message');
    assert.match(String(correction.content), /did not compile/);
    assert.ok(String(correction.content).includes(BROKEN_ERROR), 'the model gets its own error text');

    const replies = final.entries.filter((entry) => entry.role === 'assistant');
    assert.equal(replies.length, 2);
    assert.match(replies[0].text, /did not render \(widget 1: no root/);
    assert.ok(replies[1].text.includes('root = Callout("Both, in one widget")'));
    assert.equal(fake.sent.length, 2, 'the repaired reply needs no further request');
  } finally {
    await harness.close();
    fake.close();
  }
});

test('a model that keeps the fence broken gets no more than MAX_UI_RETRIES', async () => {
  const fake = await startFake();
  // One step only: a correction is not a step of work, so every retry still fits the budget.
  const harness = await bootService(fake.port, 1);
  try {
    const sessionId = await harness.open();
    await harness.rpc('session.prompt', { sessionId, text: 'draw me a widget' });
    for (let attempt = 0; attempt <= MAX_UI_RETRIES; attempt += 1) {
      await fake.received(attempt + 1);
      fake.answerNext((res) => textReply(res, BROKEN));
    }

    const final = await harness.settled(sessionId, 1 + MAX_UI_RETRIES + 1);
    assert.equal(fake.sent.length, 1 + MAX_UI_RETRIES);
    const replies = final.entries.filter((entry) => entry.role === 'assistant');
    assert.equal(replies.length, 1 + MAX_UI_RETRIES);
    assert.match(replies.at(-2)?.text ?? '', new RegExp(`correction \\(${MAX_UI_RETRIES}/${MAX_UI_RETRIES}\\)`));
    const last = replies.at(-1);
    assert.ok(last, 'the turn ended with a reply');
    assert.ok(!last.text.includes('did not render'), 'the spent budget adds no further note');
  } finally {
    await harness.close();
    fake.close();
  }
});
