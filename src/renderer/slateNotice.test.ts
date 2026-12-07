import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SlateSummary } from '../shared/protocol';
import {
  createdSlates,
  SLATE_NOTICE_MS,
  SLATE_PULSE_MS,
  slateCreatedNotice,
} from './slateNotice';

const slate = (id: string, overrides: Partial<SlateSummary> = {}): SlateSummary => ({
  id,
  title: `Slate ${id}`,
  kind: 'markdown',
  current: 1,
  versions: [],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...overrides,
});

test('a refresh only reports the slates the previous listing did not have', () => {
  const created = createdSlates([slate('a')], [slate('a'), slate('b')]);
  assert.deepEqual(
    created.map((entry) => entry.id),
    ['b'],
  );
});

test('a new version of a slate that already exists is not a new slate', () => {
  const before = slate('a');
  const after = { ...before, current: 3, updatedAt: '2026-01-02T00:00:00Z' };
  assert.deepEqual(createdSlates([before], [after]), []);
});

test('an unchanged or emptied gallery creates nothing', () => {
  assert.deepEqual(createdSlates([slate('a'), slate('b')], [slate('a'), slate('b')]), []);
  assert.deepEqual(createdSlates([slate('a')], []), []);
  assert.deepEqual(createdSlates([], []), []);
});

test('the notice of one creation names its kind and the slate', () => {
  assert.deepEqual(slateCreatedNotice([slate('a', { title: 'Quarterly report', kind: 'html' })]), {
    title: 'App created',
    body: 'Quarterly report',
  });
  assert.equal(
    slateCreatedNotice([slate('a', { kind: 'markdown' })])?.title,
    'Document created',
  );
  assert.equal(slateCreatedNotice([slate('a', { kind: 'csv' })])?.title, 'Table created');
});

test('a batch of creations is counted and named, never one card each', () => {
  const notice = slateCreatedNotice([
    slate('a', { title: 'One' }),
    slate('b', { title: 'Two' }),
  ]);
  assert.deepEqual(notice, { title: '2 slates created', body: 'One · Two' });
});

test('nothing created means no notice at all', () => {
  assert.equal(slateCreatedNotice([]), undefined);
});

test('both cues last a few seconds, not a flash', () => {
  for (const ms of [SLATE_PULSE_MS, SLATE_NOTICE_MS]) {
    assert.ok(ms >= 3000 && ms <= 10000, `${ms}ms is not "a few seconds"`);
  }
});
