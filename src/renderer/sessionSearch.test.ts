import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ArchivedSession, SessionSummary } from '../shared/protocol';
import {
  archivedRowMeta,
  normalizeQuery,
  searchArchived,
  searchSessions,
} from './sessionSearch';

function session(id: string, title: string, workspace: string, updatedAt: string): SessionSummary {
  return {
    id,
    title,
    cwd: workspace,
    mode: 'act',
    model: 'test-model',
    status: 'idle',
    createdAt: updatedAt,
    updatedAt,
    messageCount: 1,
    workspace,
  };
}

function archived(id: string, title: string, updatedAt: string, extra: Partial<ArchivedSession> = {}): ArchivedSession {
  return { id, title, archivedAt: '2026-06', updatedAt, bytes: 1024, ...extra };
}

test('a query is trimmed, lower-cased and collapsed', () => {
  assert.equal(normalizeQuery('  Add   Housekeeping '), 'add housekeeping');
  assert.equal(normalizeQuery('   '), '');
});

test('an empty query leaves the rail list alone', () => {
  const rows = [session('a', 'Alpha', 'd:\\work', '2026-01-01T00:00:00.000Z')];
  assert.equal(searchSessions(rows, '  '), rows);
});

test('archived sessions stay out of the way until something is searched for', () => {
  const rows = [archived('a', 'Alpha', '2026-01-01T00:00:00.000Z')];
  assert.deepEqual(searchArchived(rows, ''), []);
});

test('a title prefix beats a title match, which beats a workspace match', () => {
  const rows = [
    session('ws', 'Unrelated', 'd:\\work\\housekeeping', '2026-03-01T00:00:00.000Z'),
    session('mid', 'Old housekeeping pass', 'd:\\work', '2026-02-01T00:00:00.000Z'),
    session('pre', 'Housekeeping report', 'd:\\work', '2026-01-01T00:00:00.000Z'),
  ];
  assert.deepEqual(
    searchSessions(rows, 'housekeeping').map((row) => row.id),
    ['pre', 'mid', 'ws'],
  );
});

test('of equal weight the newest session comes first', () => {
  const rows = [
    session('old', 'Node upgrade', 'd:\\work', '2026-01-01T00:00:00.000Z'),
    session('new', 'Node notes', 'd:\\work', '2026-05-01T00:00:00.000Z'),
  ];
  assert.deepEqual(
    searchSessions(rows, 'node').map((row) => row.id),
    ['new', 'old'],
  );
});

test('an archived session is matched by its title or its workspace', () => {
  const rows = [
    archived('title', 'Refusal trends', '2026-04-01T00:00:00.000Z'),
    archived('place', 'Scratch', '2026-05-01T00:00:00.000Z', { workspace: 'd:\\work\\trends' }),
  ];
  assert.deepEqual(
    searchArchived(rows, 'trend').map((row) => row.id),
    ['title', 'place'],
  );
});

test('an archived row says which month zip it went into and how much is in it', () => {
  const row = archived('a', 'Alpha', '2026-05-02T00:00:00.000Z', { archivedAt: '2026-06', messageCount: 24 });
  assert.equal(archivedRowMeta(row), 'archived 2026-06 · 24 message(s)');
  assert.equal(archivedRowMeta(archived('b', 'Beta', '2026-05-02T00:00:00.000Z')), 'archived 2026-06');
});
