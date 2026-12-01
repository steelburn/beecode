import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WhatsNewView } from '../shared/changelog';
import type { UpdateRelease } from '../shared/update';
import {
  hasFullLog,
  whatsNewForInstall,
  whatsNewForLog,
  whatsNewForRelease,
} from './whatsNew';

const view = (overrides: Partial<WhatsNewView> = {}): WhatsNewView => ({
  currentVersion: '0.1.6',
  previousVersion: '0.1.5',
  entries: [{ version: '0.1.6', date: '2026-12-01', body: '- **Six.** New.' }],
  all: [
    { version: '0.1.6', date: '2026-12-01', body: '- **Six.** New.' },
    { version: '0.1.5', date: '2026-11-30', body: '- **Five.** Old.' },
  ],
  show: true,
  ...overrides,
});

const release = (overrides: Partial<UpdateRelease> = {}): UpdateRelease => ({
  version: '0.1.7',
  tag: 'v0.1.7',
  name: 'beeCode 0.1.7',
  notes: '### Added\n\n- **Seven.** Not installed yet.',
  url: 'https://example.test/releases/v0.1.7',
  publishedAt: '2026-12-02T10:00:00Z',
  asset: { name: 'beeCode Setup 0.1.7.exe', size: 1024, url: 'https://example.test/setup.exe' },
  ...overrides,
});

test('an update announces the sections since the last seen version', () => {
  const model = whatsNewForInstall(view());
  assert.equal(model.title, "What's new since 0.1.5");
  assert.equal(model.lead, 'You are running beeCode 0.1.6, updated from 0.1.5 — 1 release since then.');
  assert.deepEqual(model.sections.map((section) => section.version), ['0.1.6']);
  assert.deepEqual(model.full?.map((section) => section.version), ['0.1.6', '0.1.5']);
  assert.equal(model.download, undefined);
  assert.equal(hasFullLog(model), true);
});

test('a first install announces the release it came with', () => {
  const model = whatsNewForInstall(
    view({
      previousVersion: null,
      entries: [{ version: '0.1.6', date: '2026-12-01', body: '- six' }],
    }),
  );
  assert.equal(model.title, "What's new in beeCode 0.1.6");
  assert.match(model.lead, /is installed/);
  assert.equal(hasFullLog(model), true);
});

test('a skipped version is pluralised', () => {
  const model = whatsNewForInstall(
    view({
      previousVersion: '0.1.4',
      entries: [
        { version: '0.1.6', date: '2026-12-01', body: '- six' },
        { version: '0.1.5', date: '2026-11-30', body: '- five' },
      ],
    }),
  );
  assert.equal(model.lead, 'You are running beeCode 0.1.6, updated from 0.1.4 — 2 releases since then.');
});

test('the complete log is not offered when it holds nothing beyond the slice', () => {
  const model = whatsNewForInstall(view({ previousVersion: null, entries: view().all }));
  assert.equal(hasFullLog(model), false);
});

test('an available release shows its own notes and the download button', () => {
  const model = whatsNewForRelease(release(), '0.1.6', view().all);
  assert.equal(model.title, 'beeCode 0.1.7 is available');
  assert.equal(model.lead, 'You are running 0.1.6; this release was published 2026-12-02.');
  assert.deepEqual(model.sections, [
    { version: '0.1.7', date: '2026-12-02', body: '### Added\n\n- **Seven.** Not installed yet.' },
  ]);
  assert.equal(model.download, 'Download 0.1.7');
  assert.equal(hasFullLog(model), true);
});

test('a release without notes still says something', () => {
  const model = whatsNewForRelease(release({ notes: '   ', publishedAt: '' }), '0.1.6', []);
  assert.equal(model.lead, 'You are running 0.1.6.');
  assert.match(model.sections[0].body, /without notes/);
  assert.equal(model.sections[0].date, '');
  assert.equal(hasFullLog(model), false);
});

test('the changelog view lists everything, newest first, with no download button', () => {
  const model = whatsNewForLog(view());
  assert.equal(model.title, 'Changelog');
  assert.equal(model.lead, '2 releases, newest first — you are running beeCode 0.1.6.');
  assert.deepEqual(model.sections.map((section) => section.version), ['0.1.6', '0.1.5']);
  assert.equal(model.download, undefined);
  assert.equal(hasFullLog(model), false);
});

test('a single-release log is not pluralised', () => {
  const model = whatsNewForLog(view({ all: [view().all[0]] }));
  assert.equal(model.lead, '1 release, newest first — you are running beeCode 0.1.6.');
});
