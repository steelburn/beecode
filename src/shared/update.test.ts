import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  NOTES_LIMIT,
  RELEASES_PAGE_URL,
  compareVersions,
  downloadBusy,
  downloadNotice,
  downloadPercent,
  evaluateRelease,
  digestOf,
  formatUpdateSize,
  isNewerVersion,
  parseVersion,
  readLatestRelease,
  releaseNotes,
  updateBadgeLabel,
  updateDownloadUrl,
  updateNotice,
} from './update';

const release = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  tag_name: 'v0.1.4',
  name: 'beeCode 0.1.4',
  body: 'Install notes.',
  html_url: 'https://github.com/steelburn/beecode/releases/tag/v0.1.4',
  published_at: '2026-11-26T10:00:00Z',
  draft: false,
  prerelease: false,
  assets: [
    { name: 'beeCode Setup 0.1.4.exe', size: 126_900_581, browser_download_url: 'https://example.test/setup.exe' },
    { name: 'beeCode Setup 0.1.4.exe.blockmap', size: 1024, browser_download_url: 'https://example.test/setup.exe.blockmap' },
  ],
  ...overrides,
});

test('the installer picked is the one this platform can install from', () => {
  const assets = [
    { name: 'beeCode Setup 0.1.4.exe', size: 126_900_581, browser_download_url: 'https://example.test/setup.exe' },
    { name: 'beeCode-0.1.4.AppImage', size: 98_000_000, browser_download_url: 'https://example.test/beeCode.AppImage' },
  ];
  assert.equal(readLatestRelease(release({ assets }), 'win32')?.asset?.name, 'beeCode Setup 0.1.4.exe');
  assert.equal(readLatestRelease(release({ assets }), 'linux')?.asset?.name, 'beeCode-0.1.4.AppImage');
  // Nothing is published for macOS yet: no asset, so Download falls back to the release page.
  assert.equal(readLatestRelease(release({ assets }), 'darwin')?.asset, null);
  // A Windows-only release leaves Linux the release page, not an `.exe` it cannot run.
  assert.equal(readLatestRelease(release(), 'linux')?.asset, null);
});

test('a version tag is read with or without the v and is normalised', () => {
  assert.deepEqual(parseVersion('v0.1.3'), { parts: [0, 1, 3], prerelease: '' });
  assert.deepEqual(parseVersion(' 0.1.3 '), { parts: [0, 1, 3], prerelease: '' });
  assert.deepEqual(parseVersion('1.10.0-rc.2'), { parts: [1, 10, 0], prerelease: 'rc.2' });
  assert.deepEqual(parseVersion('1.2.3+build.7'), { parts: [1, 2, 3], prerelease: '' });
});

test('a tag that is not a version is not silently treated as one', () => {
  // The important half: 'latest' or '' must not compare as newer than anything.
  for (const text of ['latest', '', 'v0.1', '0.1.3.4', 'release-2026', 'x.y.z']) {
    assert.equal(parseVersion(text), null, text);
  }
});

test('versions compare numerically, not as text', () => {
  assert.equal(compareVersions('0.1.10', '0.1.9'), 1);
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1);
  assert.equal(compareVersions('v0.1.3', '0.1.3'), 0);
  assert.equal(compareVersions('0.1.2', '0.1.3'), -1);
});

test('a prerelease sorts below its release and an unreadable version is never newer', () => {
  assert.equal(compareVersions('0.2.0-rc.1', '0.2.0'), -1);
  assert.equal(compareVersions('0.2.0', '0.2.0-rc.1'), 1);
  assert.equal(compareVersions('nonsense', '0.1.3'), 0);
  assert.equal(isNewerVersion('nonsense', '0.1.3'), false);
});

test('the same or an older version is not an update', () => {
  assert.equal(isNewerVersion('0.1.3', '0.1.3'), false);
  assert.equal(isNewerVersion('0.1.2', '0.1.3'), false);
  assert.equal(isNewerVersion('0.1.4', '0.1.3'), true);
});

test('a release is read into the shape the UI renders, installer picked over side files', () => {
  const read = readLatestRelease(release(), 'win32');
  assert.ok(read);
  assert.equal(read.version, '0.1.4');
  assert.equal(read.tag, 'v0.1.4');
  assert.equal(read.name, 'beeCode 0.1.4');
  // `.blockmap` is not an installer even though it ends in neither `.exe` nor anything else.
  assert.equal(read.asset?.name, 'beeCode Setup 0.1.4.exe');
  assert.equal(read.asset?.size, 126_900_581);
});

test('drafts, prereleases and unreadable payloads are refused', () => {
  assert.equal(readLatestRelease(release({ draft: true })), null);
  assert.equal(readLatestRelease(release({ prerelease: true })), null);
  assert.equal(readLatestRelease(release({ tag_name: 'nightly' })), null);
  assert.equal(readLatestRelease(null), null);
  assert.equal(readLatestRelease('{}'), null);
  assert.equal(readLatestRelease([]), null);
});

test('a release without an installer falls back to the release page', () => {
  const read = readLatestRelease(release({ assets: [] }));
  assert.ok(read);
  assert.equal(read.asset, null);
  assert.equal(updateDownloadUrl({ state: 'available', checkedAt: 1, version: '0.1.3', release: read }), read.url);
  const noUrl = readLatestRelease(release({ assets: [], html_url: 'javascript:alert(1)' }));
  assert.equal(noUrl?.url, RELEASES_PAGE_URL);
});

test('a newer release is reported as available, the same one as current', () => {
  const available = evaluateRelease(release(), '0.1.3', 1000);
  assert.equal(available.state, 'available');
  assert.equal(available.checkedAt, 1000);
  if (available.state === 'available') assert.equal(available.release.version, '0.1.4');

  const current = evaluateRelease(release(), '0.1.4', 1000);
  assert.equal(current.state, 'current');
  if (current.state === 'current') assert.equal(current.latest, '0.1.4');

  // A dev tree ahead of the published release is not behind it.
  assert.equal(evaluateRelease(release(), '0.1.5', 1000).state, 'current');
});

test('an unreadable payload becomes an error status, never a fake update', () => {
  const status = evaluateRelease({ message: 'Not Found' }, '0.1.3', 1000);
  assert.equal(status.state, 'error');
  if (status.state === 'error') assert.match(status.message, /could not be read/);
});

test('the notice names the version and the installer size, and stays silent otherwise', () => {
  const available = evaluateRelease(release(), '0.1.3', 1000, 'win32');
  assert.equal(updateNotice(available), 'beeCode 0.1.4 is available — download the 121.0 MB installer');
  assert.equal(updateBadgeLabel(available), '↑ 0.1.4');
  assert.equal(updateNotice({ state: 'idle' }), undefined);
  assert.equal(updateBadgeLabel({ state: 'current', checkedAt: 1, version: '0.1.3', latest: '0.1.3' }), undefined);
  assert.match(updateNotice({ state: 'error', checkedAt: 1, version: '0.1.3', message: 'offline' }) ?? '', /offline/);
});

test('a size is shown in the unit a person reads', () => {
  assert.equal(formatUpdateSize(126_900_581), '121.0 MB');
  assert.equal(formatUpdateSize(2048), '2 KB');
  assert.equal(formatUpdateSize(0), '');
});

test('a body that fits the budget is returned unchanged and unmarked', () => {
  const body = '### Added\n\n- One thing.\n- Another thing.';
  assert.equal(releaseNotes(body), body);
  assert.equal(releaseNotes('   \n\t '), '');
});

test('a long body is cut on a line boundary, never mid-word', () => {
  const lines = Array.from({ length: 200 }, (_, i) => `- item ${i} of the release notes.`);
  const notes = releaseNotes(lines.join('\n'));
  assert.ok(notes.length <= NOTES_LIMIT, `notes ran to ${notes.length}`);
  assert.ok(notes.endsWith('…'), 'a cut body must say it was cut');
  const kept = notes.slice(0, -1).split('\n');
  for (const line of kept) assert.ok(lines.includes(line), `half a line survived: ${line}`);
  // Snapping must not throw the budget away: the cut lands near the limit, not at its start.
  assert.ok(notes.length > NOTES_LIMIT * 0.9, `snapped far too early: ${notes.length}`);
});

test('wrapped prose is cut after the last finished line, not mid-sentence', () => {
  const prose = '  a wrapped prose line that runs on without a full stop';
  const done = '  the last finished sentence of this paragraph.';
  const lines = Array.from({ length: 30 }, () => prose);
  const body = lines.join('\n') + '\n' + done + '\n' + Array.from({ length: 80 }, () => prose).join('\n');
  const notes = releaseNotes(body);
  assert.ok(notes.endsWith(done + '…'), `cut mid-sentence: ${notes.slice(-90)}`);
  assert.ok(notes.length <= NOTES_LIMIT);
});

test('a finished line far too early does not throw the budget away', () => {
  const prose = '  a wrapped line with no full stop in it at all';
  const body = 'Done.\n' + Array.from({ length: 120 }, () => prose).join('\n');
  const notes = releaseNotes(body);
  assert.ok(notes.length > 1500, `fell back too far: ${notes.length}`);
  assert.ok(!notes.startsWith('Done.…'), 'a finished line near the start was preferred');
  assert.ok(notes.endsWith('all…'), `cut mid-word: ${notes.slice(-40)}`);
});

test('a body with no line break in range is cut on a word boundary', () => {
  const body = Array.from({ length: 600 }, (_, i) => `word${i}`).join(' ');
  const notes = releaseNotes(body);
  assert.ok(notes.length <= NOTES_LIMIT);
  assert.ok(notes.endsWith('…'));
  const last = notes.slice(0, -1).split(' ').pop() ?? '';
  assert.match(last, /^word\d+$/, `left a partial word: ${last}`);
});

test('a body with no whitespace at all is still bounded', () => {
  const notes = releaseNotes('x'.repeat(NOTES_LIMIT * 2));
  assert.equal(notes.length, NOTES_LIMIT);
  assert.equal(notes, 'x'.repeat(NOTES_LIMIT - 1) + '…');
});

test('a heading that lost its body to the cut is dropped with it', () => {
  const filler = '- a line of the release notes that takes up a whole line.\n'.repeat(30);
  const body = filler + '### Fixed\n' + 'a long paragraph that runs past the budget. '.repeat(20);
  const notes = releaseNotes(body);
  assert.ok(notes.length <= NOTES_LIMIT);
  assert.ok(!notes.includes('### Fixed'), 'a heading with nothing under it must not survive');
  assert.ok(notes.endsWith('whole line.…'));
});

test('the notes read from a release payload are bounded, not sliced mid-word', () => {
  const body = Array.from({ length: 400 }, (_, i) => `- note ${i}`).join('\n');
  const read = readLatestRelease(release({ body }));
  assert.ok(read);
  assert.ok(read.notes.length <= NOTES_LIMIT, `notes ran to ${read.notes.length}`);
  assert.ok(read.notes.endsWith('…'));
  assert.ok(read.notes.startsWith('- note 0\n'));
});

test('download progress is a percentage only while the total is known', () => {
  assert.equal(downloadPercent({ state: 'downloading', version: '0.1.4', received: 0, total: 0 }), 0);
  // A response without a content-length must not read as "complete".
  assert.equal(downloadPercent({ state: 'downloading', version: '0.1.4', received: 1, total: 0 }), 0);
  assert.equal(downloadPercent({ state: 'downloading', version: '0.1.4', received: 50, total: 200 }), 25);
  assert.equal(downloadPercent({ state: 'downloading', version: '0.1.4', received: 300, total: 200 }), 100);
  assert.equal(downloadPercent({ state: 'idle' }), 0);
});

test('the download says what it is doing and falls silent when idle', () => {
  assert.equal(
    downloadNotice({ state: 'downloading', version: '0.1.4', received: 60, total: 240 }),
    'Downloading 25%',
  );
  assert.equal(
    downloadNotice({ state: 'downloading', version: '0.1.4', received: 2048, total: 0 }),
    'Downloading 2 KB',
  );
  assert.equal(downloadNotice({ state: 'ready', version: '0.1.4', file: 'a.exe' }), 'Starting the installer…');
  assert.equal(downloadNotice({ state: 'installing', version: '0.1.4', file: 'a.exe' }), 'Installing…');
  assert.match(downloadNotice({ state: 'error', version: '0.1.4', message: 'socket closed' }) ?? '', /socket closed/);
  assert.equal(downloadNotice({ state: 'idle' }), undefined);
});

test('a download in flight is busy and a second click must not start another', () => {
  assert.equal(downloadBusy({ state: 'downloading', version: '0.1.4', received: 1, total: 2 }), true);
  assert.equal(downloadBusy({ state: 'ready', version: '0.1.4', file: 'a.exe' }), true);
  assert.equal(downloadBusy({ state: 'installing', version: '0.1.4', file: 'a.exe' }), true);
  // A failure is not busy: the person is meant to be able to try again.
  assert.equal(downloadBusy({ state: 'error', version: '0.1.4', message: 'x' }), false);
  assert.equal(downloadBusy({ state: 'idle' }), false);
});

test('the installer digest is read from the API digest and from the manifest', () => {
  const assets = [
    {
      name: 'beeCode Setup 0.1.4.exe',
      size: 100,
      browser_download_url: 'https://example.test/setup.exe',
      digest: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    },
  ];
  assert.equal(readLatestRelease(release({ assets }), 'win32')?.asset?.sha256, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  // The API's prefix and the case of the hex do not matter.
  assert.equal(digestOf('SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'), 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');

  // The manifest written by publish-release.mjs carries the same value under `sha256`.
  const manifest = [
    { name: 'beeCode Setup 0.1.4.exe', size: 100, browser_download_url: 'https://example.test/setup.exe', sha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
  ];
  assert.equal(readLatestRelease(release({ assets: manifest }), 'win32')?.asset?.sha256, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');

  // Anything that is not 64 hex characters is not a digest: no digest beats a wrong one.
  for (const digest of ['', 'sha256:', 'not-a-digest', 'a'.repeat(63), 'z'.repeat(64), undefined]) {
    const broken = [
      { name: 'beeCode Setup 0.1.4.exe', size: 100, browser_download_url: 'https://example.test/setup.exe', digest },
    ];
    assert.equal(readLatestRelease(release({ assets: broken }), 'win32')?.asset?.sha256, undefined, String(digest));
  }
});

test('an updater with no digest says it cannot be installed automatically', () => {
  assert.equal(downloadBusy({ state: 'manual', version: '0.1.4', message: 'no digest' }), false);
  assert.match(
    downloadNotice({ state: 'manual', version: '0.1.4', message: 'no digest' }) ?? '',
    /cannot be installed automatically/,
  );
});
