import { test } from 'node:test';
import assert from 'node:assert/strict';
import { streamChat } from './client';
import { clientIdentifier } from './identity';
import { setSecretResolver, type LlmChunk, type LlmRequest } from './types';

setSecretResolver(() => 'test-key');

const request = {
  preset: { provider: 'anthropic', model: 'm', baseUrl: 'http://llm.test/v1', apiKey: 'k' },
  messages: [
    { role: 'system', content: 'be brief' },
    { role: 'user', content: 'hi' },
  ],
  tools: [{ name: 'write', description: 'd', parameters: { type: 'object' } }],
} as unknown as LlmRequest;

function sse(json: string, stop: string): Response {
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 5, cache_read_input_tokens: 100 } } },
    { type: 'content_block_start', content_block: { type: 'tool_use', id: 't', name: 'write' } },
    { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: json } },
    { type: 'content_block_stop' },
    { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 7 } },
  ];
  return new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
}

async function run(replies: Array<() => Response>) {
  const original = globalThis.fetch;
  const bodies: any[] = [];
  const headers: Array<Record<string, string>> = [];
  globalThis.fetch = (async (_url: unknown, init: any) => {
    bodies.push(JSON.parse(init.body));
    headers.push(Object.fromEntries(new Headers(init.headers)));
    return replies[bodies.length - 1]();
  }) as typeof fetch;
  try {
    const chunks: LlmChunk[] = [];
    for await (const chunk of streamChat(request)) chunks.push(chunk);
    return { bodies, headers, chunks };
  } finally {
    globalThis.fetch = original;
  }
}

test('names the client as beecode beside its own headers', async () => {
  const { headers } = await run([() => sse('{}', 'end_turn')]);
  assert.equal(headers[0]['user-agent'], clientIdentifier());
  assert.match(headers[0]['user-agent'], /^beecode\/\d+\.\d+\.\d+/);
  assert.equal(headers[0]['x-api-key'], 'test-key');
  assert.equal(headers[0]['anthropic-version'], '2023-06-01');
});

test('asks for eager input streaming, caching and a large reply', async () => {
  const { bodies, chunks } = await run([() => sse('{"a":1}', 'tool_use')]);
  assert.equal(bodies[0].max_tokens, 32000);
  assert.equal(bodies[0].tools[0].eager_input_streaming, true);
  assert.deepEqual(bodies[0].system.at(-1).cache_control, { type: 'ephemeral' });
  assert.deepEqual(bodies[0].messages.at(-1).content.at(-1).cache_control, { type: 'ephemeral' });
  assert.deepEqual(chunks.find((c) => c.type === 'usage'), { type: 'usage', inputTokens: 105, outputTokens: 7 });
});

test('does not yield a tool call cut off at the output limit', async () => {
  const { chunks } = await run([() => sse('{"a":"half', 'max_tokens')]);
  assert.equal(chunks.some((c) => c.type === 'tool-call'), false);
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: 'max_tokens' });
});

test('retries without an extra the endpoint refuses', async () => {
  const refuse = () => new Response('tools.0.eager_input_streaming: Extra inputs are not permitted', { status: 400 });
  const { bodies } = await run([refuse, () => sse('{}', 'tool_use')]);
  assert.equal(bodies.length, 2);
  assert.equal('eager_input_streaming' in bodies[1].tools[0], false);
});
