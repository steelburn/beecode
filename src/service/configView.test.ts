import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

/**
 * The config the service answers a save with is the one the renderer keeps in `state.config`,
 * and the setup wizard's "Continue" is gated on `hasKey` of the default preset. Answering
 * `config.set` with the raw config therefore pinned the wizard on "No model is configured yet."
 * even though the model had just been saved — on a sign-in just as much as on a pasted key.
 */
test('config.set answers with the same hasKey view config.get gives', async () => {
  const home = await mkdtemp(join(tmpdir(), 'beecode-configview-'));
  const workspace = join(home, 'work');
  await mkdir(workspace, { recursive: true });
  // What "Sign in using OpenRouter" leaves behind: a token in the login store, and later a
  // preset that names the sign-in instead of carrying a key of its own.
  await writeFile(
    join(home, 'llm-logins.json'),
    JSON.stringify({ providers: { openrouter: { accessToken: 'sk-or-test', expiresAt: 0 } } }),
    'utf8',
  );
  await writeFile(
    join(home, 'config.json'),
    JSON.stringify({
      version: 1,
      defaultModelId: 'claude-sonnet',
      desktop: { enabled: false, driver: 'mock' },
      workspace: { root: workspace, recent: [] },
      agent: { defaultMode: 'ask', maxSteps: 4, autoApproveTools: [], workingDir: workspace },
    }),
    'utf8',
  );

  const previousHome = process.env.BEECODE_HOME;
  process.env.BEECODE_HOME = home;
  const { BeeCodeService } = await import('./service');
  const service = await BeeCodeService.create({ transport: 'http', version: 'test', workspace });
  try {
    const before = (await service.handle('config.get', {})) as Record<string, unknown>;

    const saved = (await service.handle('config.set', {
      config: {
        ...before,
        defaultModelId: 'openrouter',
        models: [
          {
            id: 'openrouter',
            provider: 'openai-compatible',
            baseUrl: 'https://openrouter.ai/api/v1',
            model: 'deepseek/deepseek-v4.1-flash',
            login: 'openrouter',
          },
        ],
      },
    })) as { defaultModelId: string; models: Array<Record<string, unknown>> };

    assert.equal(saved.defaultModelId, 'openrouter');
    assert.equal(saved.models[0].hasKey, true, 'a preset on a sign-in counts as configured');

    // A pasted key takes the same route: the flag comes back, the key itself never does.
    const keyed = (await service.handle('config.set', {
      config: {
        ...before,
        defaultModelId: 'manual',
        models: [
          {
            id: 'manual',
            provider: 'openai-compatible',
            baseUrl: 'https://openrouter.ai/api/v1',
            model: 'deepseek/deepseek-v4.1-flash',
            apiKey: 'sk-typed',
          },
        ],
      },
    })) as { models: Array<Record<string, unknown>> };

    assert.equal(keyed.models[0].hasKey, true, 'a pasted key counts as configured');
    assert.equal(keyed.models[0].apiKey, undefined, 'the key itself stays in the service');
  } finally {
    await service.shutdown();
    if (previousHome === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});
