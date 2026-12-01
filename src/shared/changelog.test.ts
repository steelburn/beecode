import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { changesSince, describeChanges, parseChangelog } from './changelog';

const LOG = [
  '# Changelog',
  '',
  'All notable changes to beeCode will be documented in this file.',
  '',
  '## [Unreleased]',
  '',
  '- **Still cooking.** Not in any installer yet.',
  '',
  '## [0.1.6] - 2026-12-01',
  '',
  '### Added',
  '',
  '- **The Files tab follows the disk.** One bullet.',
  '- **Second bullet.** Kept.',
  '',
  '## [0.1.5] - 2026-11-30',
  '',
  '- **Older.** Only here to prove the range.',
  '',
  '## [0.1.0]',
  '',
  '- **First.** No date on the heading.',
  '',
].join('\n');

test('parseChangelog reads released sections and skips Unreleased', () => {
  const entries = parseChangelog(LOG);
  assert.deepEqual(
    entries.map((entry) => entry.version),
    ['0.1.6', '0.1.5', '0.1.0'],
  );
  assert.equal(entries[0].date, '2026-12-01');
  assert.equal(entries[2].date, '');
});

test('parseChangelog keeps deeper headings and the preamble out of the wrong section', () => {
  const [first] = parseChangelog(LOG);
  assert.match(first.body, /^### Added/);
  assert.match(first.body, /Second bullet/);
  assert.doesNotMatch(first.body, /Still cooking/);
  assert.doesNotMatch(first.body, /All notable changes/);
});

test('parseChangelog accepts a bare version heading and a v prefix', () => {
  const entries = parseChangelog('## 0.2.0\n\n- x\n\n## [v0.1.9] - 2026-01-01\n\n- y');
  assert.deepEqual(
    entries.map((entry) => entry.version),
    ['0.2.0', '0.1.9'],
  );
});

test('changesSince returns what a jump from the last seen version missed', () => {
  const entries = parseChangelog(LOG);
  assert.deepEqual(
    changesSince(entries, '0.1.0', '0.1.6').map((entry) => entry.version),
    ['0.1.6', '0.1.5'],
  );
  assert.deepEqual(
    changesSince(entries, '0.1.5', '0.1.6').map((entry) => entry.version),
    ['0.1.6'],
  );
  assert.deepEqual(changesSince(entries, '0.1.6', '0.1.6'), []);
});

test('changesSince shows the running release alone on a first install', () => {
  const entries = parseChangelog(LOG);
  assert.deepEqual(
    changesSince(entries, null, '0.1.6').map((entry) => entry.version),
    ['0.1.6'],
  );
  // An unlogged version (a dev build) still says something instead of nothing.
  assert.deepEqual(
    changesSince(entries, null, '0.9.9').map((entry) => entry.version),
    ['0.1.6'],
  );
});

test('changesSince never answers with nothing while the log has sections', () => {
  const entries = parseChangelog(LOG);
  assert.deepEqual(
    changesSince(entries, '0.1.6', '0.1.7').map((entry) => entry.version),
    ['0.1.6'],
  );
  assert.deepEqual(changesSince([], '0.1.6', '0.1.7'), []);
});

test('describeChanges names the versions it covers', () => {
  const entries = parseChangelog(LOG);
  assert.equal(
    describeChanges({
      currentVersion: '0.1.6',
      previousVersion: '0.1.5',
      entries: changesSince(entries, '0.1.5', '0.1.6'),
      all: entries,
    }),
    'changelog since 0.1.5: 0.1.6',
  );
  assert.equal(
    describeChanges({
      currentVersion: '0.1.6',
      previousVersion: null,
      entries: changesSince(entries, null, '0.1.6'),
      all: entries,
    }),
    'changelog for 0.1.6',
  );
  assert.equal(
    describeChanges({ currentVersion: '0.1.6', previousVersion: '0.1.6', entries: [], all: entries }),
    'no changelog entries for 0.1.6',
  );
});

test('the shipped CHANGELOG.md parses into the releases it names', () => {
  if (!existsSync('CHANGELOG.md')) return;
  const entries = parseChangelog(readFileSync('CHANGELOG.md', 'utf8'));
  assert.ok(entries.length >= 5, `expected several releases, got ${entries.length}`);
  assert.ok(entries.every((entry) => /^[0-9]+\.[0-9]+\.[0-9]+/.test(entry.version)));
  assert.ok(entries.every((entry) => entry.body.length > 0), 'every section has a body');
  assert.ok(entries.some((entry) => entry.version === '0.1.6'));
});
