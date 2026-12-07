import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

/**
 * A marked area has to reach the model as *pixels*, not as a path: the point of the feature
 * is that a vision model can answer about the crop without spending a file-read round trip
 * first. This drives the real service over real HTTP/JSON-RPC to prove that end of the wire.
 */

type Wire = { role: string; content: unknown };
type Part = { type?: string; text?: string; image_url?: { url?: string } };

const chunk = (delta: Record<string, unknown>, finishReason?: string) => ({
  id: 'chatcmpl-mark',
  object: 'chat.completion.chunk',
  choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
});

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (piece: Buffer) => {
      raw += piece.toString('utf8');
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch (error) {
        reject(error as Error);
      }
    });
    req.on('error', reject);
  });
}

/** A model that answers plain text and remembers every request it was asked to serve. */
function modelServer(requests: Array<{ messages: Wire[] }>): Server {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const body = await readJson(req);
      requests.push(body as unknown as { messages: Wire[] });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify(chunk({ content: 'I can see it.' }))}\n\n`);
      res.write(`data: ${JSON.stringify(chunk({}, 'stop'))}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    })();
  });
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : 0);
    });
  });
}

interface Harness {
  rpc: (method: string, params?: unknown) => Promise<unknown>;
  open: () => Promise<string>;
  close: () => Promise<void>;
}

/** Boot the real service against `port` with a throw-away BEECODE_HOME and the mock desktop. */
async function bootService(port: number): Promise<Harness> {
  const home = await mkdtemp(join(tmpdir(), 'beecode-mark-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  await writeFile(
    join(home, 'config.json'),
    JSON.stringify({
      version: 1,
      models: [
        {
          id: 'mark',
          label: 'Mark',
          provider: 'openai-compatible',
          model: 'mark-model',
          baseUrl: `http://127.0.0.1:${port}/v1`,
          apiKeyEnv: 'BEE_TEST_KEY',
        },
      ],
      defaultModelId: 'mark',
      desktop: { enabled: true, driver: 'mock', allowInput: true },
      agent: { defaultMode: 'ask', maxSteps: 2, autoApproveTools: [], workingDir: workspace },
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

  return {
    rpc,
    async open() {
      const session = (await rpc('session.create', { title: 'mark' })) as { id: string };
      return session.id;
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

/** Wait until the model was asked at least `count` times. */
async function requestsReceived(
  requests: Array<{ messages: Wire[] }>,
  count = 1,
  timeoutMs = 20_000,
): Promise<void> {
  const started = Date.now();
  while (requests.length < count) {
    if (Date.now() - started > timeoutMs) throw new Error('the model was never called');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('a marked area reaches the model as an image part beside the comment', async () => {
  const requests: Array<{ messages: Wire[] }> = [];
  const server = modelServer(requests);
  const harness = await bootService(await listen(server));
  try {
    const sessionId = await harness.open();
    await harness.rpc('session.prompt', {
      sessionId,
      text: 'Feedback on a marked area (320×180 px) of “Pricing”:\n\nthis button overlaps the label',
      images: [{ mime: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUg==' }],
    });
    await requestsReceived(requests);

    const user = requests[0]!.messages.filter((message) => message.role === 'user').pop();
    assert.ok(user, 'the prompt never reached the model');
    assert.ok(Array.isArray(user.content), 'an image prompt stays a part list');
    const parts = user.content as Part[];
    const image = parts.find((part) => part.type === 'image_url');
    assert.ok(image, 'the crop did not arrive as an image part');
    assert.equal(image.image_url?.url, 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==');
    const text = parts.find((part) => part.type === 'text');
    assert.match(String(text?.text), /this button overlaps the label/);
  } finally {
    await harness.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('an unusable image is dropped, the words still go through', async () => {
  const requests: Array<{ messages: Wire[] }> = [];
  const server = modelServer(requests);
  const harness = await bootService(await listen(server));
  try {
    const sessionId = await harness.open();
    await harness.rpc('session.prompt', {
      sessionId,
      text: 'this header is misaligned',
      images: [{ mime: 'image/svg+xml', data: 'not-an-image' }],
    });
    await requestsReceived(requests);

    const user = requests[0]!.messages.filter((message) => message.role === 'user').pop();
    assert.ok(user);
    // Dropped images leave a plain string message: the text is never held hostage by one.
    assert.equal(typeof user.content, 'string');
    assert.match(String(user.content), /this header is misaligned/);
  } finally {
    await harness.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
