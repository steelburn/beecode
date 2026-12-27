import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { legacyTitleFromPrompt, titleFromPrompt } from '../../shared/sessionTitle';
import type { Logger } from '../logger';
import { SessionStore, type PersistedSession } from './persistence';

const silent: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

/** A transcript with the bits the store cares about; the shapes are cast, this is about files. */
function record(
  id: string,
  title: string,
  updatedAt: string,
  workspace?: string,
  prompt = 'hello',
): PersistedSession {
  return {
    schemaVersion: 1,
    id,
    title,
    cwd: workspace ?? 'C:/work',
    workspace,
    mode: 'ask',
    model: 'preset',
    status: 'idle',
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt,
    messageCount: 2,
    entries: [{ kind: 'text', text: 'hello' }],
    messages: [{ role: 'user', content: prompt }],
  } as unknown as PersistedSession;
}

async function box(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'beecode-sessions-'));
}

test('summaries answers newest first and leaves the conversation behind', async () => {
  const dir = await box();
  const store = new SessionStore(silent, dir);
  await store.save(record('older', 'Older one', '2024-01-01T10:00:00.000Z'));
  await store.save(record('newer', 'Newer one', '2024-02-01T10:00:00.000Z'));

  const summaries = await store.summaries();
  assert.deepEqual(
    summaries.map((summary) => summary.id),
    ['newer', 'older'],
  );
  assert.equal(summaries[0].title, 'Newer one');
  assert.ok(!('messages' in summaries[0]), 'the transcript body must not reach the rail');
  assert.ok(!('entries' in summaries[0]));
});

test('summaries scopes to a workspace when one is given', async () => {
  const dir = await box();
  const store = new SessionStore(silent, dir);
  await store.save(record('here', 'Here', '2024-01-01T10:00:00.000Z', 'C:/work'));
  await store.save(record('there', 'There', '2024-02-01T10:00:00.000Z', 'C:/other'));

  const scoped = await store.summaries('C:/work');
  assert.deepEqual(
    scoped.map((summary) => summary.id),
    ['here'],
  );
  assert.equal((await store.summaries()).length, 2);
});

test('the index answers a later run without parsing the transcripts', async () => {
  const dir = await box();
  const path = join(dir, 'session-a.json');
  const stamp = 1_700_000_000;

  const seeded = new SessionStore(silent, dir);
  await seeded.save(record('session-a', 'first-title', '2024-01-01T10:00:00.000Z'));
  await utimes(path, stamp, stamp);
  assert.equal((await seeded.summaries())[0].title, 'first-title');
  await seeded.flush();

  // Same length, same clock: only the text inside the transcript moved.
  await writeFile(
    path,
    JSON.stringify(record('session-a', 'other-title', '2024-01-01T10:00:00.000Z')),
    'utf8',
  );
  await utimes(path, stamp, stamp);

  const reopened = new SessionStore(silent, dir);
  const summaries = await reopened.summaries();
  assert.equal(summaries[0].title, 'first-title', 'the index answered, the file was not read');
  assert.ok(!summaries.some((summary) => summary.id === '_index'), 'the index is not a session');

  // Let the clock move and the same store reads the file again instead of trusting the index.
  await utimes(path, stamp + 5, stamp + 5);
  const touched = new SessionStore(silent, dir);
  assert.equal((await touched.summaries())[0].title, 'other-title');
});

test('a transcript added or removed by another run is picked up', async () => {
  const dir = await box();
  const store = new SessionStore(silent, dir);
  await store.save(record('a', 'Alpha', '2024-01-01T10:00:00.000Z'));
  await store.save(record('b', 'Beta', '2024-02-01T10:00:00.000Z'));
  assert.equal((await store.summaries()).length, 2);
  await store.flush();

  await writeFile(
    join(dir, 'c.json'),
    JSON.stringify(record('c', 'Gamma', '2024-03-01T10:00:00.000Z')),
    'utf8',
  );
  await rm(join(dir, 'a.json'));

  const reopened = new SessionStore(silent, dir);
  assert.deepEqual(
    (await reopened.summaries()).map((summary) => summary.id),
    ['c', 'b'],
  );
});

test('an index row filed under the workspace the session left is corrected on disk', async () => {
  const dir = await box();
  // What an older build wrote: the session moved to another folder but kept its old group.
  const moved = { ...record('a', 'Alpha', '2024-01-01T10:00:00.000Z', 'C:/old'), cwd: 'C:/new' };
  const file = join(dir, 'a.json');
  await writeFile(file, JSON.stringify(moved), 'utf8');
  const info = await stat(file);
  const { messages, entries, todos, archivedGoals, ...cached } = moved;
  void messages;
  void entries;
  void todos;
  void archivedGoals;
  await writeFile(
    join(dir, '_index.json'),
    JSON.stringify({ version: 1, entries: { a: { mtimeMs: info.mtimeMs, size: info.size, summary: cached } } }),
    'utf8',
  );

  const store = new SessionStore(silent, dir);
  const [summary] = await store.summaries();
  assert.equal(summary?.workspace, 'C:/new');
  await store.flush();

  const written = JSON.parse(await readFile(join(dir, '_index.json'), 'utf8')) as {
    entries: Record<string, { summary: { workspace?: string } }>;
  };
  assert.equal(
    written.entries.a?.summary.workspace,
    'C:/new',
    'the stale row is rewritten, not just healed for this one read',
  );
});

test('a corrupt index is ignored and rebuilt from the transcripts', async () => {
  const dir = await box();
  const store = new SessionStore(silent, dir);
  await store.save(record('a', 'Alpha', '2024-01-01T10:00:00.000Z'));
  await writeFile(join(dir, '_index.json'), '{ not an index', 'utf8');

  const reopened = new SessionStore(silent, dir);
  const summaries = await reopened.summaries();
  assert.deepEqual(
    summaries.map((summary) => summary.id),
    ['a'],
  );
  await reopened.flush();

  const written = JSON.parse(await readFile(join(dir, '_index.json'), 'utf8')) as {
    version?: number;
    entries?: Record<string, { summary?: { title?: string } }>;
  };
  assert.equal(written.version, 1);
  assert.equal(written.entries?.a?.summary?.title, 'Alpha');
});

test('touch stamps openedAt on the transcript and on its summary', async () => {
  const dir = await box();
  const store = new SessionStore(silent, dir);
  await store.save(record('a', 'Alpha', '2024-01-01T10:00:00.000Z'));
  assert.equal((await store.summaries())[0]?.openedAt, undefined);

  const at = '2024-03-03T08:00:00.000Z';
  assert.equal(await store.touch('a', at), at);

  assert.equal((await store.summaries())[0]?.openedAt, at);
  const onDisk = JSON.parse(await readFile(join(dir, 'a.json'), 'utf8')) as {
    openedAt?: string;
    entries?: unknown[];
  };
  assert.equal(onDisk.openedAt, at);
  // The conversation it carries is still there: touch rewrites, it does not truncate.
  assert.equal(onDisk.entries?.length, 1);

  assert.equal(await store.touch('nope', at), undefined);
});

test('retitle extends the titles the old clip cut and leaves a renamed one alone', async () => {
  const dir = await box();
  const store = new SessionStore(silent, dir);
  const prompt =
    'research the top ten counters on Bursa Malaysia by volume, compare their dividends, write the table to a file and summarise it in three bullets';
  assert.ok(prompt.length > 120, 'the fixture has to be longer than the cap');

  await store.save(
    record('clipped', legacyTitleFromPrompt(prompt), '2024-01-01T10:00:00.000Z', undefined, prompt),
  );
  await store.save(
    record('renamed', 'My own name', '2024-02-01T10:00:00.000Z', undefined, prompt),
  );
  await store.save(
    record('tiny', 'hello', '2024-03-01T10:00:00.000Z'),
  );

  assert.equal(await store.retitle(), 1, 'only the clipped title is re-derived');
  const titles = Object.fromEntries(
    (await store.summaries()).map((summary) => [summary.id, summary.title]),
  );
  assert.equal(titles.clipped, titleFromPrompt(prompt));
  assert.ok(titles.clipped.length > 60, 'the new title is longer than the old cap');
  assert.ok(prompt.startsWith(titles.clipped), 'it is still a prefix of the prompt');
  assert.equal(titles.renamed, 'My own name');
  assert.equal(titles.tiny, 'hello');

  // The marker makes the next start cheap: nothing is read, nothing changes.
  assert.equal(await store.retitle(), 0);
});
