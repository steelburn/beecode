import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDLE_MS, FIRST_TOKEN_MS, StreamSilenceError, streamChat } from './client';
import { setSecretResolver, type LlmRequest } from './types';

setSecretResolver(() => 'test-key');

const delta = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n';

function ask(extra: Partial<LlmRequest> = {}): LlmRequest {
  return {
    preset: { provider: 'openai', model: 'm', baseUrl: 'http://llm.test/v1', apiKey: 'k' },
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    firstTokenMs: 40,
    idleMs: 40,
    ...extra,
  } as unknown as LlmRequest;
}

/**
 * A response that sends `data` and then holds the connection open without ever ending it —
 * a wedged proxy, a half-open socket, a load balancer that keeps the request.
 */
function silent(data = ''): Response {
  let sent = false;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (data && !sent) {
          sent = true;
          controller.enqueue(new TextEncoder().encode(data));
          return;
        }
        return new Promise(() => {});
      },
    }),
  );
}

/** Drives streamChat to its end, collecting text and the error (if any). */
async function drive(req: LlmRequest): Promise<{ text: string; error: unknown; ms: number }> {
  let text = '';
  let error: unknown;
  const started = Date.now();
  try {
    for await (const chunk of streamChat(req)) if (chunk.type === 'text') text += chunk.text;
  } catch (err) {
    error = err;
  }
  return { text, error, ms: Date.now() - started };
}

/** Replaces global fetch for the duration of one test. */
async function withFetch<T>(stub: () => Promise<Response>, body: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = stub as unknown as typeof fetch;
  try {
    return await body();
  } finally {
    globalThis.fetch = real;
  }
}

test('the silence budgets are the documented defaults', () => {
  assert.equal(FIRST_TOKEN_MS, 60_000, 'a minute for the first token');
  assert.equal(IDLE_MS, 30_000, 'half a minute between chunks');
});

test('a provider that answers headers and then says nothing fails inside firstTokenMs', async () => {
  let calls = 0;
  const { error, ms } = await withFetch(
    async () => {
      calls += 1;
      return silent();
    },
    () => drive(ask()),
  );

  assert.ok(error instanceof StreamSilenceError, 'our own timeout, not a transport error');
  assert.equal((error as StreamSilenceError).silence, 'first-token');
  assert.equal((error as StreamSilenceError).budgetMs, 40);
  assert.match((error as Error).message, /sent nothing for 40 ms/);
  assert.match((error as Error).message, /not a cancellation/, 'and it says so in the message');
  assert.equal(calls, 3, 'the retry loop ran up to STREAM_ATTEMPTS');
  // three 40 ms budgets plus the existing 500 ms + 1000 ms backoff
  assert.ok(ms < 3000, `the call ended instead of hanging (${ms} ms)`);
});

test('a stream that goes quiet after a chunk fails inside idleMs, keeps the text, no retry', async () => {
  let calls = 0;
  const { text, error, ms } = await withFetch(
    async () => {
      calls += 1;
      return silent(delta);
    },
    () => drive(ask({ firstTokenMs: 5000 })),
  );

  assert.equal(text, 'hello', 'the partial answer is kept');
  assert.ok(error instanceof StreamSilenceError);
  assert.equal((error as StreamSilenceError).silence, 'idle');
  assert.equal((error as StreamSilenceError).budgetMs, 40);
  assert.match((error as Error).message, /stalled/);
  assert.match((error as Error).message, /40 ms/);
  assert.equal(calls, 1, 'a retry would duplicate the text that is already out');
  assert.ok(ms < 1000, `the idle budget, not the first-token one, is what ended it (${ms} ms)`);
});

test('a caller cancel during the first-token wait rejects at once, as a cancel', async () => {
  const ctl = new AbortController();
  let calls = 0;
  const timer = setTimeout(() => ctl.abort(), 30);
  const { error, ms } = await withFetch(
    async () => {
      calls += 1;
      return silent();
    },
    () => drive(ask({ signal: ctl.signal, firstTokenMs: 10_000, idleMs: 10_000 })),
  );
  clearTimeout(timer);

  assert.ok(ms < 1000, `the cancel wins over the 10 s budget (${ms} ms)`);
  assert.ok(!(error instanceof StreamSilenceError), 'not reported as a stalled provider');
  assert.equal((error as Error).name, 'AbortError', 'the caller can tell it apart by name');
  assert.equal(calls, 1, 'nothing is retried after a cancel');
});

test('a stream that keeps talking is never cut off by the watchdog', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(delta));
          controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":" there"}}]}\n\n'));
          controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
          controller.close();
        },
      }),
    )) as unknown as typeof fetch;
  try {
    const { text, error } = await drive(ask({ firstTokenMs: 5000, idleMs: 5000 }));
    assert.equal(error, undefined);
    assert.equal(text, 'hello there');
  } finally {
    globalThis.fetch = real;
  }
});
