import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WhatsNew } from './whatsNew';

const LOG = [
  '## [Unreleased]',
  '',
  '- still cooking',
  '',
  '## [0.1.6] - 2026-12-01',
  '',
  '- six',
  '',
  '## [0.1.5] - 2026-11-30',
  '',
  '- five',
  '',
].join('\n');

async function harness(options: { log?: string; state?: Record<string, unknown>; quiet?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'beecode-whatsnew-'));
  const changelogPath = join(dir, 'dist', 'CHANGELOG.md');
  const statePath = join(dir, 'home', 'ui-state.json');
  if (options.log !== '') {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, 'dist'), { recursive: true });
    await writeFile(changelogPath, options.log ?? LOG, 'utf8');
  }
  if (options.state) {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, 'home'), { recursive: true });
    await writeFile(statePath, JSON.stringify(options.state), 'utf8');
  }
  const whatsNew = new WhatsNew({ changelogPath, statePath, currentVersion: '0.1.6', quiet: options.quiet });
  return { whatsNew, statePath, dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('a first install announces the running version alone', async () => {
  const h = await harness();
  try {
    const view = await h.whatsNew.view();
    assert.equal(view.show, true);
    assert.equal(view.previousVersion, null);
    assert.deepEqual(
      view.entries.map((entry) => entry.version),
      ['0.1.6'],
    );
    // The complete log is still available behind the dialog.
    assert.deepEqual(
      view.all.map((entry) => entry.version),
      ['0.1.6', '0.1.5'],
    );
  } finally {
    await h.cleanup();
  }
});

test('an update announces every release since the last seen version, once', async () => {
  const h = await harness({ state: { changelogSeenVersion: '0.1.5', theme: 'dark' } });
  try {
    const view = await h.whatsNew.view();
    assert.equal(view.show, true);
    assert.equal(view.previousVersion, '0.1.5');
    assert.deepEqual(
      view.entries.map((entry) => entry.version),
      ['0.1.6'],
    );

    assert.deepEqual(await h.whatsNew.acknowledge('0.1.6'), { ok: true });
    const after = await h.whatsNew.view();
    assert.equal(after.show, false, 'the same version is not announced twice');
    // The acknowledged version is written next to the keys it found, not over them.
    const raw = JSON.parse(await (await import('node:fs/promises')).readFile(h.statePath, 'utf8'));
    assert.deepEqual(raw, { changelogSeenVersion: '0.1.6', theme: 'dark' });
  } finally {
    await h.cleanup();
  }
});

test('a skipped version shows everything in between', async () => {
  const h = await harness({ state: { changelogSeenVersion: '0.1.4' } });
  try {
    const view = await h.whatsNew.view();
    assert.deepEqual(
      view.entries.map((entry) => entry.version),
      ['0.1.6', '0.1.5'],
    );
  } finally {
    await h.cleanup();
  }
});

test('a quiet run never announces, and does not advance the stored version', async () => {
  const h = await harness({ state: { changelogSeenVersion: '0.1.5' }, quiet: true });
  try {
    assert.equal((await h.whatsNew.view()).show, false);
    assert.deepEqual(await h.whatsNew.acknowledge('0.1.6'), { ok: true });
    const raw = JSON.parse(await (await import('node:fs/promises')).readFile(h.statePath, 'utf8'));
    assert.equal(raw.changelogSeenVersion, '0.1.6');
  } finally {
    await h.cleanup();
  }
});

test('a missing changelog is not an error, it is simply nothing to show', async () => {
  const h = await harness({ log: '' });
  try {
    const view = await h.whatsNew.view();
    assert.deepEqual(view.all, []);
    assert.equal(view.show, false);
  } finally {
    await h.cleanup();
  }
});

test('acknowledging another version is refused', async () => {
  const h = await harness();
  try {
    assert.deepEqual(await h.whatsNew.acknowledge('0.1.5'), { ok: false });
    assert.equal((await h.whatsNew.view()).previousVersion, null);
  } finally {
    await h.cleanup();
  }
});

test('an unreadable state file counts as nothing seen yet', async () => {
  const h = await harness();
  try {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(h.dir, 'home'), { recursive: true });
    await writeFile(h.statePath, 'not json at all', 'utf8');
    const view = await h.whatsNew.view();
    assert.equal(view.previousVersion, null);
    assert.equal(view.show, true);
  } finally {
    await h.cleanup();
  }
});
