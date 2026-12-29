import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import test from 'node:test';
import { listModels } from './models';
import { setLoginRefresher, setSecretResolver } from './types';

interface Probe {
  server: Server;
  /** Base URL to hand to listModels, with the OpenAI-style /v1 suffix. */
  url: string;
}

/** Serve a canned response per path so the probe's request shape can be asserted too. */
async function probe(routes: Record<string, { status?: number; body: unknown }>): Promise<Probe> {
  const seen: IncomingMessage[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    seen.push(request);
    const route = routes[request.url ?? ''];
    if (!route) {
      response.writeHead(404, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    response.writeHead(route.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(route.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  (server as Server & { seen?: IncomingMessage[] }).seen = seen;
  return { server, url: `http://127.0.0.1:${port}/v1` };
}

const close = (target: Probe): Promise<void> => new Promise((resolve) => target.server.close(() => resolve()));

test('models.list: reads an OpenAI-style model list, deduped and sorted', async () => {
  const target = await probe({ '/v1/models': { body: { data: [{ id: 'gpt-4.1' }, { id: 'gpt-4.1-mini' }, { id: 'gpt-4.1' }] } } });
  try {
    const result = await listModels({ provider: 'openai', baseUrl: target.url, apiKey: 'sk-draft' });
    assert.deepEqual(result.models, ['gpt-4.1', 'gpt-4.1-mini']);
    assert.equal(result.warning, undefined);
    const seen = (target.server as Server & { seen: IncomingMessage[] }).seen;
    assert.equal(seen[0]?.headers.authorization, 'Bearer sk-draft', 'the unsaved draft key is used');
    assert.match(String(seen[0]?.headers['user-agent']), /^beecode\/\d+\.\d+\.\d+/, 'the probe names beeCode and its version');
  } finally {
    await close(target);
  }
});

test('models.list: falls back to the env var when no key was typed', async () => {
  const target = await probe({ '/v1/models': { body: { data: [{ id: 'm1' }] } } });
  process.env.BEECODE_TEST_API_KEY = 'sk-env';
  try {
    const result = await listModels({ provider: 'openai-compatible', baseUrl: target.url, apiKeyEnv: 'BEECODE_TEST_API_KEY' });
    assert.deepEqual(result.models, ['m1']);
    const seen = (target.server as Server & { seen: IncomingMessage[] }).seen;
    assert.equal(seen[0]?.headers.authorization, 'Bearer sk-env');
  } finally {
    delete process.env.BEECODE_TEST_API_KEY;
    await close(target);
  }
});

test('models.list: ollama falls back to the native tag list', async () => {
  const target = await probe({ '/api/tags': { body: { models: [{ name: 'llama3' }, { name: 'qwen3' }] } } });
  try {
    const result = await listModels({ provider: 'ollama', baseUrl: target.url });
    assert.deepEqual(result.models, ['llama3', 'qwen3']);
    assert.equal(result.warning, undefined);
  } finally {
    await close(target);
  }
});

test('models.list: a signed-in preset probes with its token, renewed before it is read', async () => {
  const target = await probe({ '/v1/models': { body: { data: [{ id: 'claude-sonnet-4-5' }] } } });
  let renewed = 0;
  setLoginRefresher(async () => {
    renewed += 1;
  });
  setSecretResolver((preset) => (preset.login ? 'gho_test-token' : undefined));
  try {
    const result = await listModels({
      provider: 'openai-compatible',
      baseUrl: target.url,
      login: 'github-copilot',
    });
    assert.deepEqual(result.models, ['claude-sonnet-4-5'], 'a sign-in needs no key to list models');
    assert.equal(renewed, 1, 'the token is refreshed before the request reads it');
    const seen = (target.server as Server & { seen?: IncomingMessage[] }).seen;
    assert.equal(seen?.[0]?.headers.authorization, 'Bearer gho_test-token');
    assert.equal(seen?.[0]?.headers['copilot-integration-id'], 'vscode-chat');
  } finally {
    setSecretResolver(undefined);
    setLoginRefresher(undefined);
    await close(target);
  }
});

test('models.list: a sign-in that is not there yet is a note, not a failed probe', async () => {
  const target = await probe({ '/v1/models': { body: { data: [{ id: 'anthropic/claude-sonnet-4.5' }] } } });
  setLoginRefresher(async () => {
    throw new Error('not signed in to OpenRouter — sign in from Settings → Models');
  });
  try {
    const result = await listModels({
      provider: 'openai-compatible',
      baseUrl: target.url,
      login: 'openrouter',
    });
    assert.deepEqual(result.models, []);
    assert.match(result.warning ?? '', /not signed in to OpenRouter/);
  } finally {
    setLoginRefresher(undefined);
    await close(target);
  }
});

test('models.list: an unreachable endpoint reports a warning instead of throwing', async () => {
  const target = await probe({});
  const url = target.url;
  await close(target);
  const result = await listModels({ provider: 'openai', baseUrl: url, apiKey: 'sk-draft' });
  assert.deepEqual(result.models, []);
  assert.match(result.warning ?? '', /no model list/);
});

/** The three media listings OpenRouter serves apart from the text catalogue. */
function openRouterRoutes(): Record<string, { status?: number; body: unknown }> {
  return {
    '/v1/models': {
      body: {
        data: [
          {
            id: 'openai/gpt-audio',
            architecture: { input_modalities: ['text', 'audio'], output_modalities: ['text', 'audio'] },
          },
        ],
      },
    },
    '/v1/models?output_modalities=image': {
      body: {
        data: [
          {
            id: 'black-forest-labs/flux-3',
            architecture: { input_modalities: ['text'], output_modalities: ['image'] },
          },
        ],
      },
    },
    // A listing that reports no architecture still contributes its id.
    '/v1/models?output_modalities=video': { body: { data: [{ id: 'google/veo-4' }] } },
    '/v1/models?output_modalities=audio': {
      body: {
        data: [
          { id: 'google/lyria-3-tts', architecture: { input_modalities: ['text'], output_modalities: ['audio'] } },
        ],
      },
    },
  };
}

test('models.list: OpenRouter media listings are merged into the text catalogue', async () => {
  const target = await probe(openRouterRoutes());
  try {
    const result = await listModels({
      provider: 'openai-compatible',
      baseUrl: target.url,
      login: 'openrouter',
      apiKey: 'sk-or-draft',
    });
    assert.deepEqual(result.models, [
      'black-forest-labs/flux-3',
      'google/lyria-3-tts',
      'google/veo-4',
      'openai/gpt-audio',
    ]);
    assert.deepEqual(result.modalities?.['google/lyria-3-tts'], { input: ['text'], output: ['audio'] });
    assert.deepEqual(result.modalities?.['openai/gpt-audio'], {
      input: ['text', 'audio'],
      output: ['text', 'audio'],
    });
    assert.equal(result.modalities?.['google/veo-4'], undefined, 'no architecture, no claim');
  } finally {
    await close(target);
  }
});

test('models.list: only an OpenRouter endpoint is asked for the media listings', async () => {
  const target = await probe(openRouterRoutes());
  try {
    const result = await listModels({ provider: 'openai-compatible', baseUrl: target.url, apiKey: 'sk-draft' });
    assert.deepEqual(result.models, ['openai/gpt-audio']);
    const seen = (target.server as Server & { seen: IncomingMessage[] }).seen;
    assert.deepEqual(
      seen.map((request) => request.url),
      ['/v1/models'],
      'the modality filters are OpenRouter-only, so nothing else pays for them',
    );
  } finally {
    await close(target);
  }
});
