import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TOOLCHAIN_COMPONENTS, releaseFor, toolchainComponent } from '../../shared/mediaToolchain';
import type { ToolchainArchive, ToolchainRelease } from '../../shared/mediaToolchain';
import { zipArchive } from '../../shared/zip';
import { resetExecutableCache } from '../executables';
import { pythonRuntime } from '../python';
import {
  componentDir,
  distInfoName,
  installComponent,
  installedRoot,
  pythonInstallArgs,
  pythonReady,
  removeComponent,
  toolchainState,
  toolchainStates,
} from './toolchain';

/** A throw-away BEECODE_HOME + bundled root, cleaned up when the test finishes. */
async function withHomes(run: (home: string, media: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'beecode-toolchain-home-'));
  const media = mkdtempSync(join(tmpdir(), 'beecode-toolchain-media-'));
  const previousHome = process.env.BEECODE_HOME;
  const previousMedia = process.env.BEECODE_MEDIA_HOME;
  process.env.BEECODE_HOME = home;
  process.env.BEECODE_MEDIA_HOME = media;
  resetExecutableCache();
  try {
    await run(home, media);
  } finally {
    if (previousHome === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previousHome;
    if (previousMedia === undefined) delete process.env.BEECODE_MEDIA_HOME;
    else process.env.BEECODE_MEDIA_HOME = previousMedia;
    resetExecutableCache();
    rmSync(home, { recursive: true, force: true });
    rmSync(media, { recursive: true, force: true });
  }
}

/**
 * Put weight files of the promised size on disk, so a test never downloads 200 MB.
 * `truncateSync` makes them sparse: the size is right and no bytes are written.
 */
function fakeWeights(id: string): void {
  const component = toolchainComponent(id);
  const dir = join(process.env.BEECODE_HOME ?? '', 'toolchain', 'models');
  mkdirSync(dir, { recursive: true });
  for (const model of component?.models ?? []) {
    const file = join(dir, model.file);
    writeFileSync(file, '');
    truncateSync(file, model.bytes);
  }
}

/** Answer the next `fetch` with these bytes, and count the calls. */
function stubFetch(bytes: Buffer): { calls: () => number; restore: () => void } {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(new Uint8Array(bytes), { status: 200, statusText: 'OK' });
  }) as typeof fetch;
  return {
    calls: () => calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

/**
 * A fixture archive is never the upstream asset: the manifest pins a hash for the host's own
 * file (Linux pins piper's tarball, Windows leaves its zip unpinned) and names the host's own
 * format. An install test therefore drops the pin and, when its bytes are a zip, asks for the
 * zip branch — the returned function puts the manifest entry back.
 */
function fixtureRelease(release: ToolchainRelease, format?: ToolchainArchive): () => void {
  const before = { format: release.format, sha256: release.sha256 };
  if (format) (release as { format: string }).format = format;
  (release as { sha256: string }).sha256 = '';
  return () => {
    (release as { format: string }).format = before.format;
    (release as { sha256: string }).sha256 = before.sha256;
  };
}

test('toolchainStates reports one entry per component, in manifest order', async () => {
  await withHomes(async () => {
    const states = toolchainStates();
    assert.deepEqual(
      states.map((state) => state.id),
      TOOLCHAIN_COMPONENTS.map((component) => component.id),
    );
    for (const state of states) {
      assert.equal(typeof state.label, 'string');
      assert.equal(typeof state.delivery, 'string');
      assert.equal(typeof state.license.redistributable, 'boolean');
      assert.equal(typeof state.ready, 'boolean');
      assert.equal(typeof state.pinned, 'boolean');
    }
  });
});

test('a bundled binary is found in the media resources folder and reported as such', async () => {
  await withHomes(async (_home, media) => {
    const whisper = toolchainComponent('whisper');
    assert.ok(whisper);
    const dir = join(media, whisper.folder);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, whisper.binaries[0] as string), 'MZ');
    fakeWeights('whisper');

    const state = toolchainState(whisper);
    assert.equal(state.ready, true);
    assert.equal(state.source, 'bundled');
    assert.equal(state.executable, join(dir, whisper.binaries[0] as string));
  });
});

test('a component nobody installed reports itself ready:false, not an error', async () => {
  await withHomes(async () => {
    const piper = toolchainComponent('piper');
    assert.ok(piper);
    const state = toolchainState(piper);
    // It may still be on PATH on a developer machine; what matters is the shape of the answer.
    assert.equal(state.id, 'piper');
    assert.equal(state.ready, state.executable !== undefined);
  });
});

test('installing a component writes its files and reports the executable', async () => {
  await withHomes(async () => {
    const piper = toolchainComponent('piper');
    assert.ok(piper);
    const release = releaseFor(piper);
    assert.ok(release);
    const restore = fixtureRelease(release, 'zip');
    const archive = zipArchive([{ name: 'piper', data: Buffer.from('#!/bin/sh\n') }]);

    // The manifest ships unpinned hashes for the upstream assets, so an install of a real
    // release reports itself unverified — that is the honest answer, not a pass.
    const stub = stubFetch(archive.buffer);
    const progress: string[] = [];
    try {
      fakeWeights('piper');
      const result = await installComponent('piper', (event) => progress.push(event.stage));
      assert.equal(result.ok, true, result.error);
      assert.equal(result.files, 1);
      const installed = join(componentDir(piper), 'piper');
      assert.equal(existsSync(installed), true);
      assert.equal(readFileSync(installed, 'utf8'), '#!/bin/sh\n');
      assert.ok(progress.includes('download'));
      assert.ok(progress.includes('extract'));
      assert.ok(progress.includes('done'));
    } finally {
      stub.restore();
      restore();
    }
  });
});

test('a named voice is fetched even when the binary and the required weights are in place', async () => {
  await withHomes(async (home) => {
    const piper = toolchainComponent('piper');
    assert.ok(piper);
    // The state the Voice Gallery installs from: piper.exe and its starter voices are already
    // there, so an ordinary install has nothing left to fetch.
    mkdirSync(componentDir(piper), { recursive: true });
    for (const name of piper.binaries) writeFileSync(join(componentDir(piper), name), '');
    const models = join(home, 'toolchain', 'models');
    mkdirSync(models, { recursive: true });
    for (const model of (piper.models ?? []).filter((entry) => !entry.optional)) {
      const file = join(models, model.file);
      writeFileSync(file, '');
      truncateSync(file, model.bytes);
    }
    const asked: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      asked.push(String(url).split('/').pop() ?? '');
      return new Response(Buffer.from('not the pinned bytes'), { status: 200 });
    }) as typeof fetch;
    try {
      const outcome = await installComponent('piper', () => {}, [
        'en_GB-cori-high.onnx',
        'en_GB-cori-high.onnx.json',
      ]);
      // The stub serves bytes that do not match the pins, so the copy is refused — what this
      // holds is that the named voice was requested at all, instead of nothing.
      assert.equal(outcome.ok, false);
      assert.equal(asked[0], 'en_GB-cori-high.onnx', `asked for ${asked.join(', ')}`);
      assert.equal(
        asked.every((file) => file.startsWith('en_GB-cori-high.')),
        true,
        `only the named voice: ${asked.join(', ')}`,
      );
    } finally {
      globalThis.fetch = original;
    }
  });
});

test('an archive wrapped in a folder of its own is unwrapped into the component folder', async () => {
  await withHomes(async () => {
    const piper = toolchainComponent('piper');
    assert.ok(piper);
    // piper's upstream release ships as `piper/piper.exe` with `piper/espeak-ng-data/…`
    // beside it, so the wrapper folder must not survive the extraction.
    const release = releaseFor(piper);
    assert.ok(release);
    const restore = fixtureRelease(release, 'zip');
    const archive = zipArchive([
      { name: 'piper/piper', data: Buffer.from('#!/bin/sh\n') },
      { name: 'piper/espeak-ng-data/af_dict', data: Buffer.from('dict') },
    ]);

    const stub = stubFetch(archive.buffer);
    try {
      fakeWeights('piper');
      const result = await installComponent('piper');
      assert.equal(result.ok, true, result.error);
      assert.equal(existsSync(join(componentDir(piper), 'piper')), true);
      assert.equal(existsSync(join(componentDir(piper), 'piper', 'piper')), false);
      assert.equal(existsSync(join(componentDir(piper), 'espeak-ng-data', 'af_dict')), true);
      assert.equal(toolchainState(piper).executable, join(componentDir(piper), 'piper'));
    } finally {
      stub.restore();
      restore();
    }
  });
});

test('a tarball release is unpacked the same way a zip is', async () => {
  await withHomes(async () => {
    const piper = toolchainComponent('piper');
    assert.ok(piper);
    const release = releaseFor(piper);
    assert.ok(release);
    // Linux ships tarballs where Windows ships zips, and the reader follows the manifest — so
    // this exercises the tar branch on a machine whose own asset is a zip.
    const source = mkdtempSync(join(tmpdir(), 'beecode-tar-src-'));
    mkdirSync(join(source, 'piper', 'espeak-ng-data'), { recursive: true });
    writeFileSync(join(source, 'piper', 'piper'), '#!/bin/sh\n');
    writeFileSync(join(source, 'piper', 'espeak-ng-data', 'af_dict'), 'dict');
    const packed = join(source, 'release.tar.gz');
    const tar = spawnSync('tar', ['-czf', packed, '-C', source, 'piper'], { encoding: 'utf8' });
    assert.equal(tar.status, 0, tar.stderr);
    const archive = readFileSync(packed);
    rmSync(source, { recursive: true, force: true });

    const restore = fixtureRelease(release, 'tar.gz');
    const stub = stubFetch(archive);
    try {
      fakeWeights('piper');
      const result = await installComponent('piper');
      assert.equal(result.ok, true, result.error);
      const installed = join(componentDir(piper), 'piper');
      assert.equal(existsSync(installed), true);
      assert.equal(existsSync(join(installed, 'piper')), false);
      assert.equal(existsSync(join(componentDir(piper), 'espeak-ng-data', 'af_dict')), true);
      assert.equal(readFileSync(installed, 'utf8'), '#!/bin/sh\n');
      // Unix will not launch a binary with no execute bit, and neither archive format keeps
      // one on the way in — the installer has to set it.
      if (process.platform !== 'win32') assert.equal(statSync(installed).mode & 0o111, 0o111);
    } finally {
      stub.restore();
      restore();
    }
  });
});

test('a binary one folder down, where an older install left it, is still found', async () => {
  await withHomes(async () => {
    const piper = toolchainComponent('piper');
    assert.ok(piper);
    const nested = join(componentDir(piper), 'piper');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'piper'), '#!/bin/sh\n');
    fakeWeights('piper');

    const state = toolchainState(piper);
    assert.equal(state.ready, true);
    assert.equal(state.executable, join(nested, 'piper'));
  });
});

test('an archive that escapes its folder fails and writes nothing outside it', async () => {
  await withHomes(async (home) => {
    const piper = toolchainComponent('piper');
    assert.ok(piper);
    const release = releaseFor(piper);
    assert.ok(release);
    const restore = fixtureRelease(release, 'zip');
    const archive = zipArchive([
      { name: 'piper', data: Buffer.from('ok') },
      { name: '../../escaped.txt', data: Buffer.from('should never land') },
    ]);

    const stub = stubFetch(archive.buffer);
    try {
      const result = await installComponent('piper');
      assert.equal(result.ok, false, 'a path-escaping entry must fail the install');
      assert.match(result.error ?? '', /escape|outside|path/i);
    } finally {
      stub.restore();
      restore();
    }

    assert.equal(existsSync(join(home, 'escaped.txt')), false);
    assert.equal(existsSync(join(installedRoot(), 'escaped.txt')), false);
    // The folder is only replaced after the whole archive validates, so nothing was kept.
    assert.equal(existsSync(join(componentDir(piper), 'piper')), false);
  });
});

test('an unknown component is refused without a download', async () => {
  await withHomes(async () => {
    const stub = stubFetch(Buffer.alloc(0));
    try {
      const result = await installComponent('nope');
      assert.equal(result.ok, false);
      assert.match(result.error ?? '', /unknown component/);
      assert.equal(stub.calls(), 0);
    } finally {
      stub.restore();
    }
  });
});

test('a failed download reports its error and leaves the previous install alone', async () => {
  await withHomes(async () => {
    const piper = toolchainComponent('piper');
    assert.ok(piper);
    const dir = componentDir(piper);
    mkdirSync(dir, { recursive: true });
    const kept = join(dir, 'piper');
    writeFileSync(kept, 'previous');

    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response('gone', { status: 404, statusText: 'Not Found' })) as typeof fetch;
    try {
      const result = await installComponent('piper');
      assert.equal(result.ok, false);
      assert.match(result.error ?? '', /404/);
    } finally {
      globalThis.fetch = original;
    }
    assert.equal(readFileSync(kept, 'utf8'), 'previous');
  });
});

test('removeComponent drops an installed folder and reports whether it existed', async () => {
  await withHomes(async () => {
    const piper = toolchainComponent('piper');
    assert.ok(piper);
    const dir = componentDir(piper);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'piper'), 'x');

    assert.equal(await removeComponent('piper'), true);
    assert.equal(existsSync(dir), false);
    assert.equal(await removeComponent('piper'), false);
    assert.equal(await removeComponent('nope'), false);
  });
});

test('a requirement becomes the dist-info folder pip writes', () => {
  assert.equal(distInfoName('kokoro-onnx==0.6.1'), 'kokoro_onnx-0.6.1.dist-info');
  assert.equal(distInfoName('numpy==2.2.6'), 'numpy-2.2.6.dist-info');
  assert.equal(distInfoName(' kokoro-onnx == 0.6.1 '), 'kokoro_onnx-0.6.1.dist-info');
  // Unpinned requirements have no dist-info name, which is what `pinned` reports on.
  assert.equal(distInfoName('kokoro-onnx'), undefined);
  assert.equal(distInfoName('kokoro-onnx>=0.6'), undefined);
});

test('a pip install targets the component folder and nothing else', () => {
  const args = pythonInstallArgs(['kokoro-onnx==0.6.1'], 'C:\\toolchain\\kokoro');
  assert.deepEqual(args.slice(0, 3), ['-m', 'pip', 'install']);
  const target = args.indexOf('--target');
  assert.equal(args[target + 1], 'C:\\toolchain\\kokoro');
  assert.equal(args[args.length - 1], 'kokoro-onnx==0.6.1');
  assert.ok(args.includes('--upgrade'), 'a half-installed target is replaced, not refused');
});

test('a Python component is ready only once pip wrote its metadata and the weights are there', async () => {
  await withHomes(async () => {
    const kokoro = toolchainComponent('kokoro');
    assert.ok(kokoro?.python, 'the manifest holds a Python component to test');

    // Nothing on disk yet: what is missing is the dependencies, not a binary.
    const before = toolchainState(kokoro);
    assert.equal(before.ready, false);
    assert.match(before.missing ?? '', /dependencies|interpreter/i);
    // The interpreter it names is the app's own, not a system Python.
    if (pythonRuntime()?.bundled) assert.equal(before.source, 'bundled');
    assert.equal(existsSync(componentDir(kokoro)), false);

    // pip's footprint: one dist-info folder per requirement, each with its RECORD.
    const dir = componentDir(kokoro);
    for (const requirement of kokoro.python.packages) {
      const name = distInfoName(requirement);
      assert.ok(name, `${requirement} has no dist-info name`);
      mkdirSync(join(dir, name), { recursive: true });
      writeFileSync(join(dir, name, 'RECORD'), '');
    }
    assert.equal(pythonReady(kokoro), true);

    // The metadata alone is not enough — the weights still have to be downloaded.
    const partial = toolchainState(kokoro);
    assert.equal(partial.ready, false);
    assert.match(partial.missing ?? '', /weights/);

    fakeWeights('kokoro');
    const ready = toolchainState(kokoro);
    assert.equal(ready.ready, true);
    assert.equal(ready.source, 'installed');
    assert.ok(ready.executable, 'a Python component reports the interpreter it runs on');
  });
});

test('an interrupted pip install does not read as installed', async () => {
  await withHomes(async () => {
    const kokoro = toolchainComponent('kokoro');
    assert.ok(kokoro?.python);
    const name = distInfoName(kokoro.python.packages[0]);
    assert.ok(name);
    // The folder exists but pip never wrote its RECORD, so it was cut off mid-unpack.
    mkdirSync(join(componentDir(kokoro), name), { recursive: true });
    assert.equal(pythonReady(kokoro), false);
  });
});
