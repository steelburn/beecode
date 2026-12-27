import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import type { Logger } from '../logger';
import { SessionStore, type PersistedSession } from './persistence';
import { sessionWorkspace } from './sessionWorkspace';

const silent: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const work = resolve('work', 'beecode');
const scratch = resolve('smoke-workspace');

test('sessionWorkspace keeps the workspace a session works inside', () => {
  assert.equal(sessionWorkspace(work, work), work);
  assert.equal(sessionWorkspace(work, join(work, 'src', 'main')), work);
});

test('sessionWorkspace files a session under the folder it moved out to', () => {
  assert.equal(sessionWorkspace(work, scratch), scratch);
  // A sibling that merely shares the prefix is not inside the workspace.
  assert.equal(sessionWorkspace(work, `${work}2`), `${work}2`);
});

test('sessionWorkspace falls back to whichever side is known', () => {
  assert.equal(sessionWorkspace(undefined, work), work);
  assert.equal(sessionWorkspace(work, undefined), work);
  assert.equal(sessionWorkspace(undefined, undefined), undefined);
  assert.equal(sessionWorkspace('  ', ' '), undefined);
});

/**
 * A transcript an older build wrote: the working directory had moved out of the workspace
 * the session was still filed under — the state that put a session in the wrong rail group.
 */
function staleRecord(): PersistedSession {
  return {
    schemaVersion: 1,
    id: 'stale',
    title: 'Stale',
    cwd: work,
    workspace: scratch,
    mode: 'ask',
    model: 'preset',
    status: 'idle',
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T10:00:00.000Z',
    messageCount: 1,
    entries: [],
    messages: [],
  } as unknown as PersistedSession;
}

test('the store reads such a transcript under the folder it works in', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'beecode-session-workspace-'));
  const store = new SessionStore(silent, dir);
  await store.save(staleRecord());

  const [summary] = await store.summaries();
  assert.equal(summary.workspace, work);
  assert.deepEqual(
    (await store.summaries(work)).map((entry) => entry.id),
    ['stale'],
  );
  assert.deepEqual(await store.summaries(scratch), []);
});

test('a summary cached by an older build is re-filed when the index answers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'beecode-session-workspace-'));
  await new SessionStore(silent, dir).save(staleRecord());
  const file = join(dir, 'stale.json');
  const info = await stat(file);
  const stale = JSON.parse(await readFile(file, 'utf8')) as PersistedSession;
  await writeFile(
    join(dir, '_index.json'),
    JSON.stringify({
      version: 1,
      entries: {
        stale: {
          mtimeMs: info.mtimeMs,
          size: info.size,
          summary: { ...stale, workspace: scratch },
        },
      },
    }),
  );

  // The index matches the untouched transcript, so the store answers from it.
  const [summary] = await new SessionStore(silent, dir).summaries();
  assert.equal(summary.workspace, work);
});
