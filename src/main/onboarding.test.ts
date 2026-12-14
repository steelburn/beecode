import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Onboarding } from './onboarding';

async function harness(options: { state?: string; quiet?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'beecode-onboarding-'));
  const statePath = join(dir, 'home', 'onboarding.json');
  if (options.state !== undefined) {
    await mkdir(join(dir, 'home'), { recursive: true });
    await writeFile(statePath, options.state, 'utf8');
  }
  const onboarding = new Onboarding({ statePath, currentVersion: '0.2.2', quiet: options.quiet });
  return { onboarding, statePath, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('a fresh profile has not been set up', async () => {
  const h = await harness();
  try {
    assert.deepEqual(await h.onboarding.state(), { complete: false });
  } finally {
    await h.cleanup();
  }
});

test('finishing setup is recorded with the version that ran it', async () => {
  const h = await harness();
  try {
    const state = await h.onboarding.complete();
    assert.equal(state.complete, true);
    assert.equal(state.version, '0.2.2');
    assert.equal(state.skipped, undefined);
    assert.ok(state.completedAt, 'a timestamp is stamped');
    // Written to disk, so the next launch reads it back instead of asking again.
    const stored = JSON.parse(await readFile(h.statePath, 'utf8'));
    assert.equal(stored.complete, true);
    assert.deepEqual(await h.onboarding.state(), state);
  } finally {
    await h.cleanup();
  }
});

test('skipping also stops the wizard from asking again, but says it was skipped', async () => {
  const h = await harness();
  try {
    const state = await h.onboarding.skip();
    assert.equal(state.complete, true);
    assert.equal(state.skipped, true);
    assert.equal((await h.onboarding.state()).skipped, true);
  } finally {
    await h.cleanup();
  }
});

test('reset puts a completed profile back to first run', async () => {
  const h = await harness();
  try {
    await h.onboarding.complete();
    assert.deepEqual(await h.onboarding.reset(), { complete: false });
    assert.deepEqual(await h.onboarding.state(), { complete: false });
  } finally {
    await h.cleanup();
  }
});

test('a corrupt or hand-edited state file reads as not set up instead of throwing', async () => {
  const h = await harness({ state: '{"complete": tr' });
  try {
    assert.deepEqual(await h.onboarding.state(), { complete: false });
  } finally {
    await h.cleanup();
  }
});

test('the smoke gate is told setup is done and its profile is left untouched', async () => {
  const h = await harness({ quiet: true });
  try {
    assert.equal((await h.onboarding.state()).complete, true);
    await h.onboarding.complete();
    await assert.rejects(readFile(h.statePath, 'utf8'), 'nothing is written for a throwaway profile');
  } finally {
    await h.cleanup();
  }
});
