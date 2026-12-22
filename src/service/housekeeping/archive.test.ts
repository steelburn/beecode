import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readZipArchive, zipArchive } from '../../shared/zip';
import type { Logger } from '../logger';
import { archiveSessions, listArchived, monthKey, purgeArchive, restoreSession } from './archive';

const silent: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

/** A throwaway `<home>` with a sessions directory. */
async function box(): Promise<{ home: string; sessionsDir: string }> {
  const home = await mkdtemp(join(tmpdir(), 'beecode-archive-'));
  const sessionsDir = join(home, 'sessions');
  await mkdir(sessionsDir, { recursive: true });
  return { home, sessionsDir };
}

test('an archive pass zips the transcripts and takes the originals away', async () => {
  const { home, sessionsDir } = await box();
  await writeFile(join(sessionsDir, 'a.json'), '{"id":"a"}');
  await writeFile(join(sessionsDir, 'b.json'), '{"id":"b"}');
  const now = new Date('2024-06-20T12:00:00.000Z');

  const result = await archiveSessions({
    sessionsDir,
    home,
    ids: ['a', 'b'],
    deleteAfterDays: 180,
    now,
    log: silent,
  });

  assert.equal(result.archived, 2);
  assert.equal(result.bytes, 20);
  assert.equal(result.kept, 0);
  assert.equal(result.deleted, 0);
  assert.equal(result.location, 'sessions/archive');

  // The live directory no longer lists them, so the rail stops showing them.
  assert.deepEqual(await readdir(sessionsDir), ['archive']);
  const zip = readZipArchive(await readFile(join(sessionsDir, 'archive', '2024-06.zip')));
  assert.deepEqual(
    zip.map((entry) => entry.name),
    ['a.json', 'b.json'],
  );
  assert.equal(zip[0]?.data.toString('utf8'), '{"id":"a"}');
});

test('a second pass in the same month merges into the existing zip', async () => {
  const { home, sessionsDir } = await box();
  const now = new Date('2024-06-20T12:00:00.000Z');
  await writeFile(join(sessionsDir, 'a.json'), '{"id":"a"}');
  await archiveSessions({ sessionsDir, home, ids: ['a'], now, log: silent });

  await writeFile(join(sessionsDir, 'b.json'), '{"id":"b"}');
  const second = await archiveSessions({ sessionsDir, home, ids: ['b'], now, log: silent });
  assert.equal(second.archived, 1);

  const zip = readZipArchive(await readFile(join(sessionsDir, 'archive', '2024-06.zip')));
  assert.deepEqual(
    zip.map((entry) => entry.name),
    ['a.json', 'b.json'],
  );
});

test('protected ids are left alone and counted as kept', async () => {
  const { home, sessionsDir } = await box();
  await writeFile(join(sessionsDir, 'pinned.json'), '{"id":"pinned"}');
  await writeFile(join(sessionsDir, 'old.json'), '{"id":"old"}');

  const result = await archiveSessions({
    sessionsDir,
    home,
    ids: ['pinned', 'old'],
    protect: ['pinned'],
    now: new Date('2024-06-20T12:00:00.000Z'),
  });

  assert.equal(result.archived, 1);
  assert.equal(result.kept, 1);
  assert.deepEqual((await readdir(sessionsDir)).sort(), ['archive', 'pinned.json']);
});

test('a transcript that is already gone is skipped, not counted', async () => {
  const { home, sessionsDir } = await box();
  const result = await archiveSessions({
    sessionsDir,
    home,
    ids: ['ghost'],
    now: new Date('2024-06-20T12:00:00.000Z'),
  });

  assert.equal(result.archived, 0);
  assert.equal(result.bytes, 0);
  assert.deepEqual(await readdir(sessionsDir), []);
});

test('a restore puts the session back byte for byte and drops the archived copy', async () => {
  const { home, sessionsDir } = await box();
  const body = '{"id":"a","entries":[{"kind":"text","text":"hi"}]}';
  await writeFile(join(sessionsDir, 'a.json'), body);
  await archiveSessions({ sessionsDir, home, ids: ['a'], now: new Date('2024-06-20T12:00:00.000Z') });

  assert.equal(await restoreSession('a', sessionsDir, new Date('2024-06-21T00:00:00.000Z')), true);
  assert.equal(await readFile(join(sessionsDir, 'a.json'), 'utf8'), body);

  // The month zip held only that entry, so it is gone — a second restore has nothing to do.
  assert.deepEqual(await readdir(join(sessionsDir, 'archive')), []);
  assert.equal(await restoreSession('a', sessionsDir), false);
});

test('a restore leaves the other entries of the month zip in place', async () => {
  const { home, sessionsDir } = await box();
  await writeFile(join(sessionsDir, 'a.json'), '{"id":"a"}');
  await writeFile(join(sessionsDir, 'b.json'), '{"id":"b"}');
  await archiveSessions({ sessionsDir, home, ids: ['a', 'b'], now: new Date('2024-06-20T12:00:00.000Z') });

  assert.equal(await restoreSession('b', sessionsDir), true);
  const zip = readZipArchive(await readFile(join(sessionsDir, 'archive', '2024-06.zip')));
  assert.deepEqual(
    zip.map((entry) => entry.name),
    ['a.json'],
  );
});

test('archives past the retention horizon are dropped whole', async () => {
  const { home, sessionsDir } = await box();
  await writeFile(join(sessionsDir, 'a.json'), '{"id":"a"}');
  await archiveSessions({
    sessionsDir,
    home,
    ids: ['a'],
    deleteAfterDays: 180,
    now: new Date('2024-01-15T00:00:00.000Z'),
  });
  const archiveDir = join(sessionsDir, 'archive');
  assert.deepEqual(await readdir(archiveDir), ['2024-01.zip']);

  const kept = await purgeArchive({
    sessionsDir,
    deleteAfterDays: 180,
    now: new Date('2024-05-01T00:00:00.000Z'),
    log: silent,
  });
  assert.equal(kept.deleted, 0);
  assert.deepEqual(await readdir(archiveDir), ['2024-01.zip']);

  const purged = await purgeArchive({
    sessionsDir,
    deleteAfterDays: 180,
    now: new Date('2024-09-01T00:00:00.000Z'),
    log: silent,
  });
  assert.equal(purged.deleted, 1);
  assert.deepEqual(purged.files, ['2024-01.zip']);
  assert.deepEqual(await readdir(archiveDir), []);
});

test('an archive pass also purges, and a zero horizon keeps everything', async () => {
  const { home, sessionsDir } = await box();
  await writeFile(join(sessionsDir, 'a.json'), '{"id":"a"}');
  await archiveSessions({
    sessionsDir,
    home,
    ids: ['a'],
    deleteAfterDays: 30,
    now: new Date('2024-01-15T00:00:00.000Z'),
  });

  await writeFile(join(sessionsDir, 'b.json'), '{"id":"b"}');
  const result = await archiveSessions({
    sessionsDir,
    home,
    ids: ['b'],
    deleteAfterDays: 30,
    now: new Date('2024-06-20T00:00:00.000Z'),
    log: silent,
  });
  assert.equal(result.deleted, 1);
  assert.deepEqual(await readdir(join(sessionsDir, 'archive')), ['2024-06.zip']);

  // deleteAfterDays 0 (or absent) means "keep the archive" — the purge does nothing.
  const none = await archiveSessions({
    sessionsDir,
    home,
    ids: [],
    now: new Date('2030-01-01T00:00:00.000Z'),
    log: silent,
  });
  assert.equal(none.deleted, 0);
  assert.deepEqual(await readdir(join(sessionsDir, 'archive')), ['2024-06.zip']);
});

test('a corrupt month zip is replaced instead of wedging every later pass', async () => {
  const { home, sessionsDir } = await box();
  await mkdir(join(sessionsDir, 'archive'), { recursive: true });
  await writeFile(join(sessionsDir, 'archive', '2024-06.zip'), 'not a zip at all');
  await writeFile(join(sessionsDir, 'a.json'), '{"id":"a"}');

  const result = await archiveSessions({
    sessionsDir,
    home,
    ids: ['a'],
    now: new Date('2024-06-20T12:00:00.000Z'),
  });
  assert.equal(result.archived, 1);
  const zip = readZipArchive(await readFile(join(sessionsDir, 'archive', '2024-06.zip')));
  assert.deepEqual(
    zip.map((entry) => entry.name),
    ['a.json'],
  );
});

test('the month bucket is UTC so a pass near midnight lands in one zip', () => {
  assert.equal(monthKey(new Date('2024-06-30T23:59:59.000Z')), '2024-06');
  assert.equal(monthKey(new Date('2024-01-01T00:00:00.000Z')), '2024-01');
});

test('cleanup: the temp boxes do not pile up', async () => {
  const { home } = await box();
  await rm(home, { recursive: true, force: true });
});

test('the archive lists what the month-zips hold, newest first', async () => {
  const { home, sessionsDir } = await box();
  await writeFile(
    join(sessionsDir, 'a.json'),
    JSON.stringify({
      id: 'a',
      title: 'Alpha',
      updatedAt: '2024-05-02T00:00:00.000Z',
      workspace: 'D:\\work',
      messageCount: 12,
    }),
  );
  await writeFile(
    join(sessionsDir, 'b.json'),
    JSON.stringify({
      id: 'b',
      title: 'Beta',
      updatedAt: '2024-06-02T00:00:00.000Z',
      workspace: 'D:\\work',
      messageCount: 34,
    }),
  );
  await archiveSessions({
    sessionsDir,
    home,
    ids: ['a'],
    now: new Date('2024-05-20T00:00:00.000Z'),
    log: silent,
  });
  await archiveSessions({
    sessionsDir,
    home,
    ids: ['b'],
    now: new Date('2024-06-20T00:00:00.000Z'),
    log: silent,
  });

  const rows = await listArchived({ sessionsDir, log: silent });
  assert.deepEqual(
    rows.map((row) => row.id),
    ['b', 'a'],
  );
  assert.equal(rows[0]?.title, 'Beta');
  assert.equal(rows[0]?.archivedAt, '2024-06');
  assert.equal(rows[0]?.workspace, 'D:\\work');
  assert.equal(rows[0]?.messageCount, 34);
  assert.ok((rows[0]?.bytes ?? 0) > 0);
});

test('an unreadable or foreign archive file is skipped, not fatal', async () => {
  const { sessionsDir } = await box();
  await mkdir(join(sessionsDir, 'archive'), { recursive: true });
  await writeFile(join(sessionsDir, 'archive', '2024-06.zip'), 'not a zip at all');
  await writeFile(join(sessionsDir, 'archive', 'notes.txt'), 'not an archive');
  assert.deepEqual(await listArchived({ sessionsDir, log: silent }), []);
});

test('a restored session leaves the archive listing', async () => {
  const { home, sessionsDir } = await box();
  await writeFile(
    join(sessionsDir, 'a.json'),
    JSON.stringify({ id: 'a', title: 'Alpha', updatedAt: '2024-05-02T00:00:00.000Z' }),
  );
  await archiveSessions({
    sessionsDir,
    home,
    ids: ['a'],
    now: new Date('2024-05-20T00:00:00.000Z'),
    log: silent,
  });
  assert.equal((await listArchived({ sessionsDir, log: silent })).length, 1);

  assert.equal(await restoreSession('a', sessionsDir), true);
  assert.deepEqual(await listArchived({ sessionsDir, log: silent }), []);
});

test('an archive entry wrapped under session still yields a row', async () => {
  const { sessionsDir } = await box();
  await mkdir(join(sessionsDir, 'archive'), { recursive: true });
  // The older on-disk shape: a wrapper object with the snapshot under `session`.
  const wrapped = JSON.stringify({
    version: 1,
    savedAt: '2024-03-02T00:00:00.000Z',
    folderKey: 'D:\\work',
    session: { id: 'old', title: 'Old one', createdAt: '2024-03-01T00:00:00.000Z' },
  });
  await writeFile(
    join(sessionsDir, 'archive', '2024-03.zip'),
    zipArchive([{ name: 'old.json', data: Buffer.from(wrapped, 'utf8') }], new Date()).buffer,
  );
  const rows = await listArchived({ sessionsDir, log: silent });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.id, 'old');
  assert.equal(rows[0]?.title, 'Old one');
  assert.equal(rows[0]?.workspace, 'D:\\work');
  assert.equal(rows[0]?.updatedAt, '2024-03-02T00:00:00.000Z');
});
