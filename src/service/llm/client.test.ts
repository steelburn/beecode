import { test } from 'node:test';
import assert from 'node:assert/strict';
import { streamChat } from './client';
import { clientIdentifier } from './identity';
import { setSecretResolver, type LlmRequest } from './types';

setSecretResolver(() => 'test-key');

const request = {
  preset: { provider: 'openai', model: 'm', baseUrl: 'http://llm.test/v1', apiKey: 'k' },
  messages: [{ role: 'user', content: 'hi' }],
  tools: [],
} as unknown as LlmRequest;

const delta = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n';

/** A response that sends `data`, then fails the way undici does on a dropped socket. */
function dropped(data = ''): Response {
  let sent = false;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (data && !sent) {
          sent = true;
          controller.enqueue(new TextEncoder().encode(data));
        } else {
          controller.error(new TypeError('terminated'));
        }
      },
    }),
  );
}

async function run(responses: Array<() => Response>) {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => responses[Math.min(calls++, responses.length - 1)]();
  let text = '';
  let error = '';
  try {
    for await (const chunk of streamChat(request)) if (chunk.type === 'text') text += chunk.text;
  } catch (err) {
    error = (err as Error).message;
  } finally {
    globalThis.fetch = original;
  }
  return { calls, text, error };
}

test('streamChat retries a stream that drops before any output', async () => {
  const result = await run([() => dropped(), () => new Response(delta + 'data: [DONE]\n\n')]);
  assert.deepEqual(result, { calls: 2, text: 'hello', error: '' });
});

test('streamChat does not retry once output has arrived', async () => {
  const result = await run([() => dropped(delta)]);
  assert.deepEqual(result, { calls: 1, text: 'hello', error: 'terminated' });
});

test('streamChat identifies the client as beecode with its version', async () => {
  const original = globalThis.fetch;
  let agent: string | null = null;
  globalThis.fetch = async (_url, init) => {
    agent = new Headers(init?.headers).get('user-agent');
    return new Response(delta + 'data: [DONE]\n\n');
  };
  try {
    for await (const chunk of streamChat(request)) void chunk;
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(agent, clientIdentifier());
  assert.match(agent ?? '', /^beecode\/\d+\.\d+\.\d+/);
});

test('streamChat gives up after three dropped streams', async () => {
  const result = await run([() => dropped()]);
  assert.deepEqual(result, { calls: 3, text: '', error: 'terminated' });
});
