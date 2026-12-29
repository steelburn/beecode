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

/** The shape CHANGELOG.md describes in its own preamble, so the file cannot drift from it. */
test('the shipped CHANGELOG.md keeps the documented shape', () => {
  if (!existsSync('CHANGELOG.md')) return;
  const lines = readFileSync('CHANGELOG.md', 'utf8').split(/\r?\n/);

  interface Release {
    heading: string;
    subsections: string[];
    entries: string[];
  }
  const releases: Release[] = [];
  let release: Release | null = null;
  let open = false;
  for (const line of lines) {
    assert.ok(line.length <= 100, `line is wider than 100 columns: ${line.slice(0, 60)}`);
    if (line.startsWith('## ')) {
      release = { heading: line.slice(3), subsections: [], entries: [] };
      releases.push(release);
      open = false;
    } else if (line.startsWith('### ')) {
      assert.ok(release, `a subsection sits outside a release: ${line}`);
      release.subsections.push(line.slice(4));
      open = true;
    } else if (line.startsWith('- ')) {
      assert.ok(open, `an entry sits outside Added/Changed/Fixed: ${line.slice(0, 60)}`);
      release!.entries.push(line.slice(2));
    } else if (/^ {2}\S/.test(line)) {
      const entries = release?.entries;
      assert.ok(entries?.length, `a wrapped line has no entry above it: ${line.slice(0, 60)}`);
      entries[entries.length - 1] += ' ' + line.trim();
    }
  }

  assert.equal(releases.filter((r) => r.heading === '[Unreleased]').length, 1, 'one [Unreleased] block');
  assert.equal(releases[0].heading, '[Unreleased]', '[Unreleased] comes first');
  const versions = releases.slice(1).map((r) => r.heading);
  for (const heading of versions) {
    assert.match(heading, /^\[[0-9]+\.[0-9]+\.[0-9]+\] - [0-9]{4}-[0-9]{2}-[0-9]{2}$/, `release heading "${heading}"`);
  }
  const order = versions.map((heading) => heading.match(/\[([0-9.]+)\]/)![1].split('.').map(Number));
  for (let i = 1; i < order.length; i++) {
    const [major, minor, patch] = order[i - 1];
    const [nextMajor, nextMinor, nextPatch] = order[i];
    const newer = major !== nextMajor ? major > nextMajor : minor !== nextMinor ? minor > nextMinor : patch > nextPatch;
    assert.ok(newer, `releases are newest first: ${versions[i - 1]} then ${versions[i]}`);
  }

  for (const r of releases) {
    assert.deepEqual(r.subsections, [...new Set(r.subsections)], `${r.heading} repeats a subsection`);
    // A fresh cut leaves [Unreleased] empty until the next entry lands; a released
    // version always has at least one subsection.
    const sectionOk = r.heading === '[Unreleased]' || r.subsections.length > 0;
    assert.ok(sectionOk, `${r.heading} has no Added/Changed/Fixed subsection`);
    const ranks = r.subsections.map((name) => ['Added', 'Changed', 'Fixed'].indexOf(name));
    assert.ok(ranks.every((n) => n >= 0), `${r.heading} has a subsection that is not Added/Changed/Fixed`);
    assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b), `${r.heading} lists its subsections out of order`);
    for (const entry of r.entries) {
      assert.ok(entry.startsWith('**'), `${r.heading} has an entry that does not open bold: ${entry.slice(0, 60)}`);
      const close = entry.indexOf('**', 2);
      assert.ok(close > 2, `${r.heading} has a bold sentence that never closes: ${entry.slice(0, 60)}`);
      assert.match(entry.slice(0, close), /[.!?]$/, `${r.heading} has a bold sentence with no full stop: ${entry.slice(0, 60)}`);
    }
  }
});
