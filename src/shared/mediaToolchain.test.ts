import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TOOLCHAIN_COMPONENTS,
  modelsFor,
  releaseFor,
  releaseIsPinned,
  toolchainComponent,
  type ToolchainComponent,
} from './mediaToolchain';
import { PIPER_DEFAULT_VOICE, PIPER_STARTER_VOICES, PIPER_VOICES } from './piperVoices';

test('every component declares a purpose, a licence and one folder', () => {
  assert.ok(TOOLCHAIN_COMPONENTS.length >= 3);
  const ids = new Set<string>();
  for (const component of TOOLCHAIN_COMPONENTS) {
    assert.ok(component.id, 'a component without an id cannot be resolved');
    assert.equal(ids.has(component.id), false, `duplicate component id: ${component.id}`);
    ids.add(component.id);
    assert.ok(component.label.length > 0);
    assert.ok(['asr', 'tts', 'playback'].includes(component.purpose));
    assert.ok(component.license.name.length > 0);
    // A component either ships a binary of its own or runs out of the shipped interpreter.
    assert.ok(
      component.binaries.length > 0 || component.python !== undefined,
      `${component.id} declares neither a binary nor a Python program`,
    );
    assert.equal(
      component.binaries.length > 0 && component.python !== undefined,
      false,
      `${component.id} declares both a binary and a Python program`,
    );
    assert.equal(component.folder.includes('/'), false, 'folder is one path segment');
    assert.equal(component.folder.includes('..'), false, 'folder cannot escape the toolchain root');
  }
});

test('a bundled component must be redistributable, and a first-run one must not be', () => {
  // This is the whole point of the delivery field: it encodes the licence decision, so a
  // component whose licence forbids redistribution cannot be marked bundled by accident.
  for (const component of TOOLCHAIN_COMPONENTS) {
    if (component.delivery === 'bundled') {
      assert.equal(
        component.license.redistributable,
        true,
        `${component.id} is marked bundled but its licence is not redistributable`,
      );
    } else {
      assert.equal(component.delivery, 'first-run');
    }
  }
  const firstRun = TOOLCHAIN_COMPONENTS.filter((c) => c.delivery === 'first-run');
  assert.ok(firstRun.length > 0, 'the first-run installer needs something to install');
});

test('every component offers a download for this platform', () => {
  for (const component of TOOLCHAIN_COMPONENTS) {
    // A Python component downloads wheels and weights; there is no release archive.
    if (component.python) continue;
    const release = releaseFor(component);
    assert.ok(release, `${component.id} has no release for ${process.platform}`);
    assert.match(release.url, /^https:\/\//, 'downloads must not travel in clear text');
    assert.ok(release.bytes > 0, 'the byte count is what the progress bar divides by');
  }
});

test('an unpinned release is reported as unpinned rather than trusted', () => {
  const component = toolchainComponent('whisper');
  assert.ok(component);
  const release = releaseFor(component);
  assert.ok(release);
  const pinned: ToolchainComponent['releases'][number] = { ...release, sha256: 'a'.repeat(64) };
  assert.equal(releaseIsPinned(pinned), true);
  assert.equal(releaseIsPinned({ ...release, sha256: '' }), false);
  assert.equal(releaseIsPinned({ ...release, sha256: 'not-a-hash' }), false);
});

test('a Python component pins its requirements and offers voices that exist', () => {
  const pythonComponents = TOOLCHAIN_COMPONENTS.filter((component) => component.python);
  assert.ok(pythonComponents.length > 0, 'the Python delivery needs a component');
  for (const component of pythonComponents) {
    const python = component.python;
    assert.ok(python);
    assert.ok(python.packages.length > 0, `${component.id} installs nothing`);
    for (const requirement of python.packages) {
      assert.match(
        requirement,
        /^[A-Za-z0-9._-]+==[A-Za-z0-9._+!-]+$/,
        `${requirement} is not pinned to an exact version`,
      );
    }
    assert.ok(python.voices.length > 0, `${component.id} offers no voice to pick from`);
    assert.equal(python.voices.length, new Set(python.voices).size, 'voice ids must be unique');
    assert.ok(
      python.voices.includes(python.defaultVoice),
      `${component.id} defaults to a voice it does not offer`,
    );
    assert.ok(modelsFor(component).length > 0, 'a Python component still needs its weights');
  }
});

test('an unknown id resolves to nothing instead of throwing', () => {
  assert.equal(toolchainComponent('no-such-component'), undefined);
});


test('the piper manifest lists the whole catalogue and requires only the starter voices', () => {
  const piper = toolchainComponent('piper');
  assert.ok(piper);
  const models = modelsFor(piper);
  const weights = models.filter((model) => model.file.endsWith('.onnx'));
  assert.equal(weights.length, PIPER_VOICES.length, 'one weight file per voice, and no more');
  // The picker lists the manifest in its own order, so the default has to be the first row.
  assert.equal(weights[0].file, `${PIPER_DEFAULT_VOICE}.onnx`);

  // The engine loads a voice from its weights *and* the JSON that names its sample rate and
  // phoneme set: one without the other is a voice that cannot speak.
  for (const weight of weights) {
    assert.ok(
      models.some((model) => model.file === `${weight.file}.json`),
      `${weight.file} has no config beside it`,
    );
  }

  // One Install fetches the starter voices only; the gallery adds the rest one at a time.
  const required = models
    .filter((model) => !model.optional)
    .map((model) => model.file.replace(/\.onnx(\.json)?$/, ''));
  assert.deepEqual([...new Set(required)].sort(), [...PIPER_STARTER_VOICES].sort());

  // The samples the gallery plays are fetched on demand, never installed: they are not
  // manifest models, and no file may be declared twice.
  const files = models.map((model) => model.file);
  assert.equal(new Set(files).size, files.length);
  assert.ok(!files.some((name) => name.endsWith('.mp3')));
});