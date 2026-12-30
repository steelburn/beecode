import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { downloadNotice, type UpdateDownloadState, type UpdateRelease } from '../shared/update';
import { UpdateDownloader } from './updateDownload';

const BODY = Buffer.from('MZ installer bytes');
/** The same length, different bytes: what the byte-count check used to wave through. */
const TAMPERED = Buffer.from('MZ installer bytez');
const DIGEST = createHash('sha256').update(BODY).digest('hex');
const TAMPERED_DIGEST = createHash('sha256').update(TAMPERED).digest('hex');

const release = (overrides: Partial<UpdateRelease> = {}): UpdateRelease => ({
  version: '0.1.9',
  tag: 'v0.1.9',
  name: 'beeCode 0.1.9',
  notes: 'notes',
  url: 'https://github.com/steelburn/beecode/releases/tag/v0.1.9',
  publishedAt: '2024-05-01T00:00:00Z',
  asset: {
    name: 'beeCode Setup 0.1.9.exe',
    size: BODY.length,
    url: 'https://example.test/setup.exe',
    sha256: DIGEST,
  },
  ...overrides,
});

/** A stream that hands the body over in three chunks, so progress is driven more than once. */
function body(chunks: Buffer[] = [BODY.subarray(0, 4), BODY.subarray(4, 9), BODY.subarray(9)]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(new Uint8Array(chunks[index++]));
    },
  });
}

function setup(overrides: {
  open?: (url: string) => Promise<ReadableStream<Uint8Array> | null>;
  quitDelayMs?: number;
  /** Set on Linux: the AppImage that is running, and so the file an update must replace. */
  appImage?: () => string | undefined;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'beecode-update-'));
  const states: UpdateDownloadState[] = [];
  const launched: string[] = [];
  const external: string[] = [];
  let quits = 0;
  const downloader = new UpdateDownloader({
    dir: () => dir,
    open: overrides.open ?? (async () => body()),
    launch: (file) => launched.push(file),
    appImage: overrides.appImage,
    quit: () => {
      quits += 1;
    },
    openExternal: (url) => external.push(url),
    onChange: (state) => states.push(state),
    stepBytes: 1,
    quitDelayMs: overrides.quitDelayMs ?? 0,
  });
  return { dir, states, launched, external, downloader, quits: () => quits };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
};

test('the installer is downloaded into the user-data folder and launched from there', async () => {
  const { dir, states, launched, downloader } = setup();

  const started = downloader.start(release());
  assert.equal(started.state, 'downloading');

  await settle();

  const file = join(dir, 'beeCode Setup 0.1.9.exe');
  assert.equal(readFileSync(file).toString(), BODY.toString());
  assert.deepEqual(launched, [file]);
  assert.equal(downloader.status().state, 'installing');
  // Progress was reported on the way: nothing jumped from 0% to done in one step.
  assert.ok(states.some((state) => state.state === 'downloading' && state.received > 0));

  rmSync(dir, { recursive: true, force: true });
});

test('a second click joins the download already running instead of starting another', async () => {
  let opens = 0;
  const { dir, downloader } = setup({
    open: async () => {
      opens += 1;
      return body();
    },
  });

  downloader.start(release());
  downloader.start(release());
  await settle();

  assert.equal(opens, 1);

  rmSync(dir, { recursive: true, force: true });
});

test('an installer left by an earlier run is not fetched again', async () => {
  const { dir, launched, downloader } = setup({
    open: async () => {
      throw new Error('the network must not be touched');
    },
  });
  writeFileSync(join(dir, 'beeCode Setup 0.1.9.exe'), BODY);

  downloader.start(release());
  await settle();

  assert.deepEqual(launched, [join(dir, 'beeCode Setup 0.1.9.exe')]);
  assert.equal(downloader.status().state, 'installing');

  rmSync(dir, { recursive: true, force: true });
});

test('a download that stops short fails, removes the part file and starts nothing', async () => {
  const { dir, launched, downloader } = setup({
    open: async () => body([BODY.subarray(0, 5)]),
  });

  downloader.start(release());
  await settle();

  const state = downloader.status();
  assert.equal(state.state, 'error');
  assert.deepEqual(launched, []);
  assert.equal(existsSync(join(dir, 'beeCode Setup 0.1.9.exe')), false);

  rmSync(dir, { recursive: true, force: true });
});

test('a release without an installer is opened in the browser and reported as an error', () => {
  const { downloader, external, launched } = setup();

  downloader.start(release({ asset: null }));

  assert.equal(downloader.status().state, 'error');
  assert.deepEqual(external, ['https://github.com/steelburn/beecode/releases/tag/v0.1.9']);
  assert.deepEqual(launched, []);
});

test('a failed fetch is reported, and a retry after it is allowed', async () => {
  let attempt = 0;
  const { dir, launched, downloader } = setup({
    open: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('socket closed');
      return body();
    },
  });

  downloader.start(release());
  await settle();
  const failed = downloader.status();
  assert.equal(failed.state, 'error');
  assert.match(failed.state === 'error' ? failed.message : '', /socket closed/);

  // A failure is not busy, so the same release can be asked for again.
  downloader.start(release());
  await settle();
  assert.equal(downloader.status().state, 'installing');
  assert.equal(launched.length, 1);

  rmSync(dir, { recursive: true, force: true });
});

test('an installer whose bytes do not match the published digest is deleted, never launched', async () => {
  // Right length, wrong bytes: the download would have passed the old size check.
  const { dir, launched, downloader } = setup({ open: async () => body([TAMPERED]) });

  downloader.start(release());
  await settle();

  const failed = downloader.status();
  assert.equal(failed.state, 'error');
  assert.match(failed.state === 'error' ? failed.message : '', /does not match the published digest/);
  assert.deepEqual(launched, []);
  assert.equal(existsSync(join(dir, 'beeCode Setup 0.1.9.exe')), false);

  rmSync(dir, { recursive: true, force: true });
});

test('a cached file of exactly the right size with different content is fetched again', async () => {
  let opens = 0;
  const { dir, launched, downloader } = setup({
    open: async () => {
      opens += 1;
      return body();
    },
  });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'beeCode Setup 0.1.9.exe'), TAMPERED);

  downloader.start(release());
  await settle();

  assert.equal(opens, 1, 'the file on disk was not the installer the digest describes');
  assert.equal(readFileSync(join(dir, 'beeCode Setup 0.1.9.exe')).toString(), BODY.toString());
  assert.equal(launched.length, 1);

  rmSync(dir, { recursive: true, force: true });
});

test('a cached file that still matches its digest is used without asking the network again', async () => {
  let opens = 0;
  const { dir, launched, downloader } = setup({
    open: async () => {
      opens += 1;
      return body();
    },
  });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'beeCode Setup 0.1.9.exe'), BODY);

  downloader.start(release());
  await settle();

  assert.equal(opens, 0);
  assert.equal(launched.length, 1);

  rmSync(dir, { recursive: true, force: true });
});

test('a release with no published digest is not fetched and the release page opens instead', async () => {
  let opens = 0;
  const { launched, external, downloader } = setup({
    open: async () => {
      opens += 1;
      return body();
    },
  });
  const noDigest = release({
    asset: { name: 'beeCode Setup 0.1.9.exe', size: BODY.length, url: 'https://example.test/setup.exe' },
  });

  const state = downloader.start(noDigest);

  assert.equal(state.state, 'manual');
  assert.match(downloadNotice(state) ?? '', /cannot be installed automatically/);
  assert.equal(opens, 0);
  assert.deepEqual(launched, []);
  assert.deepEqual(external, [noDigest.url]);
});

test('a manifest digest is the only thing trusted: a wrong one is refused', async () => {
  const { dir, launched, downloader } = setup({ open: async () => body() });
  const wrong = release({
    asset: {
      name: 'beeCode Setup 0.1.9.exe',
      size: BODY.length,
      url: 'https://example.test/setup.exe',
      sha256: TAMPERED_DIGEST,
    },
  });

  downloader.start(wrong);
  await settle();

  assert.equal(downloader.status().state, 'error');
  assert.deepEqual(launched, []);
  assert.equal(existsSync(join(dir, 'beeCode Setup 0.1.9.exe')), false);

  rmSync(dir, { recursive: true, force: true });
});

test('on Linux the AppImage is checked before the running build is replaced', async () => {
  const { app, running } = appImage();
  const { dir, launched, downloader, quits } = setup({
    appImage: () => running,
    // The bytes that arrive are not the ones the release published.
    open: async () => body([TAMPERED]),
  });

  downloader.start(linuxRelease());
  await settle();

  assert.equal(downloader.status().state, 'error');
  // The running AppImage is untouched and nothing was started in its place.
  assert.equal(readFileSync(running).toString(), 'the build that is running');
  assert.deepEqual(launched, []);
  assert.equal(quits(), 0);

  rmSync(dir, { recursive: true, force: true });
  rmSync(app, { recursive: true, force: true });
});

const appImage = (): { app: string; running: string } => {
  const app = mkdtempSync(join(tmpdir(), 'beecode-appimage-'));
  const running = join(app, 'beeCode-0.1.8.AppImage');
  writeFileSync(running, 'the build that is running');
  return { app, running };
};

const linuxRelease = (): UpdateRelease =>
  release({
    asset: {
      name: 'beeCode-0.1.9.AppImage',
      size: BODY.length,
      url: 'https://example.test/beeCode.AppImage',
      sha256: DIGEST,
    },
  });

test('on Linux the download takes the running AppImage’s place and is started instead', async () => {
  const { app, running } = appImage();
  const { dir, launched, downloader, quits } = setup({ appImage: () => running });

  downloader.start(linuxRelease());
  assert.equal(downloader.status().state, 'downloading');
  await settle();

  // The path the desktop starts now holds the new build, and that is what was launched.
  assert.equal(readFileSync(running).toString(), BODY.toString());
  assert.deepEqual(launched, [running]);
  assert.equal(downloader.status().state, 'installing');
  assert.equal(quits(), 1);
  // The staging copy is gone: only the AppImage is left beside it.
  assert.deepEqual(readdirSync(app), ['beeCode-0.1.8.AppImage']);

  rmSync(dir, { recursive: true, force: true });
  rmSync(app, { recursive: true, force: true });
});

test('an AppImage that cannot be replaced is reported, and nothing is started', async () => {
  const { app, running } = appImage();
  // A directory in the AppImage's place: the rename cannot land on it.
  rmSync(running);
  mkdirSync(running);
  const { dir, launched, downloader, quits } = setup({ appImage: () => running });

  downloader.start(linuxRelease());
  await settle();

  const state = downloader.status();
  assert.equal(state.state, 'error');
  assert.match(state.state === 'error' ? state.message : '', /could not replace/);
  assert.deepEqual(launched, []);
  assert.equal(quits(), 0);
  // The download is still on disk, named in the message, for installing by hand.
  assert.ok(existsSync(join(dir, 'beeCode-0.1.9.AppImage')));

  rmSync(dir, { recursive: true, force: true });
  rmSync(app, { recursive: true, force: true });
});

test('the app quits itself so the installer can replace it', async () => {
  const { dir, downloader, quits } = setup();

  downloader.start(release());
  await settle();

  assert.equal(quits(), 1);

  rmSync(dir, { recursive: true, force: true });
});
