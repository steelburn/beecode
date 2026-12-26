import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { toolchainComponent, type ToolchainComponent } from '../../shared/mediaToolchain';
import { resetExecutableCache } from '../executables';
import { installModels, missingModels, modelsReady, removeModels } from './models';
import { removeComponent, toolchainState } from './toolchain';

/** A throw-away BEECODE_HOME, cleaned up when the test finishes. */
async function withHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'beecode-models-home-'));
  const previous = process.env.BEECODE_HOME;
  process.env.BEECODE_HOME = home;
  resetExecutableCache();
  try {
    await run(home);
  } finally {
    if (previous === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previous;
    resetExecutableCache();
    rmSync(home, { recursive: true, force: true });
  }
}

/** Answer `fetch` with these bytes, counting the calls. */
function stubFetch(bytes: Buffer, status = 200): { calls: () => number; restore: () => void } {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(new Uint8Array(bytes), { status, statusText: status === 200 ? 'OK' : 'ERR' });
  }) as typeof fetch;
  return {
    calls: () => calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

/** A component whose only weight file is four bytes long, so a test can hash it. */
function tinyComponent(payload: Buffer, pinned: boolean): ToolchainComponent {
  return {
    id: 'tiny',
    label: 'Tiny',
    purpose: 'asr',
    summary: 'test only',
    license: { name: 'MIT', redistributable: true, note: 'test' },
    delivery: 'first-run',
    binaries: ['tiny.exe'],
    folder: 'tiny',
    releases: [],
    models: [
      {
        label: 'four bytes',
        file: 'tiny.bin',
        url: 'https://example.test/tiny.bin',
        bytes: payload.length,
        sha256: pinned ? createHash('sha256').update(payload).digest('hex') : '',
      },
    ],
  };
}

test('the manifest declares weight files for whisper and piper, and none for ffmpeg', () => {
  const whisper = toolchainComponent('whisper');
  const piper = toolchainComponent('piper');
  const ffmpeg = toolchainComponent('ffmpeg');
  assert.ok(whisper?.models?.[0]?.file.endsWith('.bin'), 'whisper loads a ggml model');
  const voices = (piper?.models ?? [])
    .map((model) => model.file)
    .filter((file) => file.endsWith('.onnx'))
    .map((file) => file.replace(/\.onnx$/, ''));
  assert.ok(voices.length > 1, `piper pins more than one voice to speak with (${voices.join(', ')})`);
  assert.equal(voices[0], 'en_US-lessac-medium', 'the first voice is the one piper uses by default');
  assert.equal(ffmpeg?.models, undefined, 'ffmpeg is an executable with nothing to load');
  for (const model of [...(whisper?.models ?? []), ...(piper?.models ?? [])]) {
    assert.match(model.sha256, /^[0-9a-f]{64}$/, `${model.file} is pinned to a hash`);
    assert.ok(model.bytes > 0 && model.url.startsWith('https://'), `${model.file} is downloadable`);
  }
});

test('every voice piper pins is weights plus the settings that go with them', () => {
  const files = (toolchainComponent('piper')?.models ?? []).map((model) => model.file);
  assert.equal(new Set(files).size, files.length, 'no voice file is declared twice');
  for (const file of files.filter((name) => name.endsWith('.onnx'))) {
    assert.ok(files.includes(`${file}.json`), `${file} ships its own settings beside it`);
  }
});

test('installModels downloads a pinned weight file into the models folder', async () => {
  await withHome(async (home) => {
    const payload = Buffer.from('abcd');
    const component = tinyComponent(payload, true);
    const stub = stubFetch(payload);
    try {
      const result = await installModels(component);
      assert.equal(result.ok, true);
      assert.equal(result.files, 1);
      assert.equal(result.verified, true, 'a pinned file that matches is reported verified');
      assert.equal(stub.calls(), 1);
      assert.equal(existsSync(join(home, 'toolchain', 'models', 'tiny.bin')), true);
      assert.equal(modelsReady(component), true, 'the file is now present, so nothing is missing');
    } finally {
      stub.restore();
    }
  });
});

test('installModels refuses a file that does not match its pinned hash, and writes nothing', async () => {
  await withHome(async (home) => {
    const component = tinyComponent(Buffer.from('abcd'), true);
    const stub = stubFetch(Buffer.from('wxyz'));
    try {
      const result = await installModels(component);
      assert.equal(result.ok, false);
      assert.equal(result.files, 0);
      assert.match(result.error ?? '', /does not match its pinned SHA-256/);
      assert.equal(
        existsSync(join(home, 'toolchain', 'models', 'tiny.bin')),
        false,
        'a substituted download never lands in the models folder',
      );
    } finally {
      stub.restore();
    }
  });
});

test('installModels refuses a download larger than the manifest promised', async () => {
  await withHome(async () => {
    const component = tinyComponent(Buffer.from('ab'), false);
    const stub = stubFetch(Buffer.from('a much longer body'));
    try {
      const result = await installModels(component);
      assert.equal(result.ok, false);
      assert.match(result.error ?? '', /larger than the 2 bytes/);
    } finally {
      stub.restore();
    }
  });
});

test('naming one weight file still fetches what the engine needs to run', async () => {
  await withHome(async (home) => {
    const payload = Buffer.from('abcd');
    const tiny = tinyComponent(payload, true);
    const shared = tiny.models?.[0];
    assert.ok(shared);
    const component: ToolchainComponent = {
      ...tiny,
      models: [
        shared,
        { ...shared, label: 'other', file: 'other.bin', url: 'https://example.test/other.bin', optional: true },
        { ...shared, label: 'asked for', file: 'voice.bin', url: 'https://example.test/voice.bin', optional: true },
      ],
    };
    const dir = join(home, 'toolchain', 'models');
    const stub = stubFetch(payload);
    try {
      // One voice is named: the required weight comes along because the engine cannot run
      // without it, and the other optional weight is left alone.
      const result = await installModels(component, () => {}, ['voice.bin']);
      assert.deepEqual(result, { ok: true, files: 2, verified: true });
      assert.ok(existsSync(join(dir, 'tiny.bin')), 'the weight the engine needs');
      assert.ok(existsSync(join(dir, 'voice.bin')), 'the voice that was asked for');
      assert.equal(existsSync(join(dir, 'other.bin')), false, 'nothing else is dragged in');
    } finally {
      stub.restore();
    }
  });
});

test('installModels downloads nothing when the weights are already on disk', async () => {
  await withHome(async (home) => {
    const component = tinyComponent(Buffer.from('abcd'), true);
    const dir = join(home, 'toolchain', 'models');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'tiny.bin'), 'abcd');
    const stub = stubFetch(Buffer.from('abcd'));
    try {
      const result = await installModels(component);
      assert.deepEqual(result, { ok: true, files: 0, verified: true });
      assert.equal(stub.calls(), 0, 'nothing is fetched twice');
    } finally {
      stub.restore();
    }
  });
});

test('a component whose binary is present but whose weights are not is not ready', async () => {
  const home = mkdtempSync(join(tmpdir(), 'beecode-models-home-'));
  const media = mkdtempSync(join(tmpdir(), 'beecode-models-media-'));
  const previousHome = process.env.BEECODE_HOME;
  const previousMedia = process.env.BEECODE_MEDIA_HOME;
  process.env.BEECODE_HOME = home;
  process.env.BEECODE_MEDIA_HOME = media;
  resetExecutableCache();
  try {
    const whisper = toolchainComponent('whisper');
    assert.ok(whisper);
    const dir = join(media, whisper.folder);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, whisper.binaries[0] as string), 'MZ');

    const before = toolchainState(whisper);
    assert.equal(before.ready, false, 'whisper without a model can transcribe nothing');
    assert.equal(before.models.total, 1);
    assert.equal(before.models.present, 0);
    assert.match(before.missing ?? '', /model weights not fetched yet \(0 of 1\)/);
    assert.ok(before.downloadBytes > before.models.bytes, 'the archive is still part of the estimate');
    assert.equal(missingModels(whisper).length, 1);

    // A weight file of the right size turns it ready without any download.
    const models = join(home, 'toolchain', 'models');
    mkdirSync(models, { recursive: true });
    const model = whisper.models?.[0];
    assert.ok(model);
    const file = join(models, model.file);
    writeFileSync(file, '');
    truncateSync(file, model.bytes);

    const after = toolchainState(whisper);
    assert.equal(after.ready, true);
    assert.equal(after.models.present, 1);
    assert.equal(after.missing, undefined);

    assert.equal(await removeComponent('whisper'), true);
    assert.equal(existsSync(file), false, 'removing the component takes its weights with it');
    assert.equal(await removeModels(whisper), false, 'and there is nothing left to remove');
  } finally {
    if (previousHome === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previousHome;
    if (previousMedia === undefined) delete process.env.BEECODE_MEDIA_HOME;
    else process.env.BEECODE_MEDIA_HOME = previousMedia;
    resetExecutableCache();
    rmSync(home, { recursive: true, force: true });
    rmSync(media, { recursive: true, force: true });
  }
});
