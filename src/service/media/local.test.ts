import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import {
  LOCAL_KOKORO_MEDIA_PRESET,
  LOCAL_MEDIA_PRESET,
  toolchainComponent,
  type ToolchainComponent,
} from '../../shared/mediaToolchain';
import { resetExecutableCache } from '../executables';
import { pythonRuntime } from '../python';
import { LocalMedia, type RunResult } from './local';
import { distInfoName, pythonHome } from './toolchain';

/** A throw-away machine: bundled executables in `media`, weight files in `home`. */
async function withMachine(
  options: { binaries?: boolean; weights?: boolean; python?: boolean },
  run: (home: string, media: string) => Promise<void>,
): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'beecode-local-home-'));
  const media = mkdtempSync(join(tmpdir(), 'beecode-local-media-'));
  const previousHome = process.env.BEECODE_HOME;
  const previousMedia = process.env.BEECODE_MEDIA_HOME;
  process.env.BEECODE_HOME = home;
  process.env.BEECODE_MEDIA_HOME = media;
  resetExecutableCache();
  try {
    for (const id of ['whisper', 'piper', 'kokoro']) {
      const component = toolchainComponent(id);
      assert.ok(component, `the manifest must declare ${id}`);
      if (options.binaries && component.binaries.length > 0) {
        const dir = join(media, component.folder);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, component.binaries[0] as string), 'MZ');
      }
      if (options.python && component.python) fakeWheels(component);
      if (options.weights) {
        const models = join(home, 'toolchain', 'models');
        mkdirSync(models, { recursive: true });
        for (const model of component.models ?? []) {
          const file = join(models, model.file);
          writeFileSync(file, '');
          truncateSync(file, model.bytes);
        }
      }
    }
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
 * The wheels `pythonReady` looks for: a dist-info folder with its RECORD per requirement.
 * Nothing is imported — the interpreter is only ever run through the fake runner below.
 */
function fakeWheels(component: ToolchainComponent): void {
  const dir = pythonHome(component);
  mkdirSync(dir, { recursive: true });
  for (const requirement of component.python?.packages ?? []) {
    const distInfo = distInfoName(requirement);
    assert.ok(distInfo, `${requirement} is not pinned to an exact version`);
    mkdirSync(join(dir, distInfo), { recursive: true });
    writeFileSync(join(dir, distInfo, 'RECORD'), '');
  }
}

/** A runner that stands in for whisper and piper: it writes what they would have. */
function fakeRunner(calls: Array<{ executable: string; args: string[]; stdin?: string }>) {
  return async (executable: string, args: string[], stdin?: string): Promise<RunResult> => {
    calls.push({ executable, args, stdin });
    const prefix = args.includes('-of') ? args[args.indexOf('-of') + 1] : undefined;
    if (prefix) writeFileSync(`${prefix}.txt`, 'hello from whisper\n');
    else writeFileSync(args[args.indexOf('-f') + 1] as string, Buffer.from('RIFF....WAVE'));
    return { code: 0, stdout: '', stderr: '' };
  };
}

test('local: with nothing installed the provider says what to press, not a spawn error', async () => {
  await withMachine({}, async () => {
    const local = new LocalMedia({ run: fakeRunner([]) });
    const state = local.state('asr');
    assert.equal(state.available, false);
    assert.match(state.missing ?? '', /not installed yet/);
    assert.match(state.missing ?? '', /Media toolchain/);
    assert.equal(local.available('tts'), false);
  });
});

test('local: an installed binary without its weights is still not usable', async () => {
  await withMachine({ binaries: true }, async () => {
    const local = new LocalMedia({ run: fakeRunner([]) });
    const state = local.state('asr');
    assert.equal(state.available, false);
    assert.match(state.missing ?? '', /model weights/);
  });
});

test('local: available once the executable and the weights are both on disk', async () => {
  await withMachine({ binaries: true, weights: true }, async () => {
    const local = new LocalMedia({ run: fakeRunner([]) });
    assert.equal(local.available('asr'), true);
    assert.equal(local.available('tts'), true);
    assert.match(local.state('asr').model ?? '', /ggml-.*\.bin$/);
    assert.match(local.state('tts').model ?? '', /\.onnx$/);
  });
});

test('local: transcribe runs whisper-cli on the model and reads back the transcript', async () => {
  await withMachine({ binaries: true, weights: true }, async () => {
    const calls: Array<{ executable: string; args: string[]; stdin?: string }> = [];
    const local = new LocalMedia({ run: fakeRunner(calls) });

    const result = await local.transcribe({
      data: new Uint8Array([1, 2, 3]),
      filename: 'clip.wav',
      mime: 'audio/wav',
      language: 'en',
    });

    assert.equal(result.text, 'hello from whisper', 'the whisper output file is the transcript');
    assert.match(result.model, /ggml-.*\.bin$/, 'the result names the model that ran');
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.match(call.executable, /whisper-cli(\.exe)?$/);
    assert.deepEqual(call.args.slice(0, 2), ['-m', local.state('asr').model as string]);
    assert.ok(call.args.includes('-otxt'), 'whisper is asked for the text output');
    assert.deepEqual(call.args.slice(-2), ['-l', 'en'], 'the language reaches whisper');
  });
});

test('local: speak feeds the text to piper on stdin and returns the wav it wrote', async () => {
  await withMachine({ binaries: true, weights: true }, async () => {
    const calls: Array<{ executable: string; args: string[]; stdin?: string }> = [];
    const local = new LocalMedia({ run: fakeRunner(calls) });

    const result = await local.speak({ text: 'Two approvals are waiting.' });

    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.match(call.executable, /piper(\.exe)?$/);
    assert.equal(call.stdin, 'Two approvals are waiting.');
    assert.match(call.args[call.args.indexOf('-m') + 1] as string, /\.onnx$/);
    assert.equal(result.mime, 'audio/wav');
    assert.equal(result.extension, 'wav');
    assert.equal(result.voice, 'en_US-lessac-medium');
    assert.ok(result.data.length > 0);
  });
});

test('local: a requested voice that is not installed falls back to the one that is', async () => {
  await withMachine({ binaries: true, weights: true }, async (home) => {
    const calls: Array<{ executable: string; args: string[]; stdin?: string }> = [];
    const local = new LocalMedia({ run: fakeRunner(calls) });

    const unknown = await local.speak({ text: 'hi', voice: 'alloy' });
    assert.equal(unknown.voice, 'en_US-lessac-medium', 'an OpenAI voice name is not a piper voice');

    // A voice that *is* on disk wins, so a second downloaded voice is usable by name.
    const second = 'en_US-amy-medium.onnx';
    writeFileSync(join(home, 'toolchain', 'models', second), 'onnx');
    const chosen = await local.speak({ text: 'hi', voice: 'en_US-amy-medium' });
    assert.equal(chosen.voice, 'en_US-amy-medium');
    assert.match(calls[1].args[calls[1].args.indexOf('-m') + 1] as string, /en_US-amy-medium\.onnx$/);
  });
});

test('local: a failing executable surfaces its own stderr, not a bare exit code', async () => {
  await withMachine({ binaries: true, weights: true }, async () => {
    const local = new LocalMedia({
      run: async (): Promise<RunResult> => ({ code: 1, stdout: '', stderr: 'bad model file' }),
    });
    await assert.rejects(() => local.transcribe({ data: new Uint8Array([1]), filename: 'a.wav', mime: 'audio/wav' }), /whisper failed: bad model file/);
    await assert.rejects(() => local.speak({ text: 'hi' }), /piper failed: bad model file/);
  });
});

test('local: the model file is the pinned one, so a truncated download is not used', async () => {
  await withMachine({ binaries: true, weights: true }, async (home) => {
    const model = join(home, 'toolchain', 'models', 'ggml-base.en.bin');
    truncateSync(model, readFileSync(model).length + 1);
    const local = new LocalMedia({ run: fakeRunner([]) });
    assert.equal(local.available('asr'), false, 'the wrong size is not the promised file');
  });
});

/**
 * A Kokoro call runs the interpreter instead of a binary, so the WAV it would have written
 * lands at the last argument: the script, the wheels folder, the model, the voice pack, the
 * voice and the output file, in that order.
 */
function fakeKokoro(calls: Array<{ executable: string; args: string[]; stdin?: string }>) {
  return async (executable: string, args: string[], stdin?: string): Promise<RunResult> => {
    calls.push({ executable, args, stdin });
    writeFileSync(args[args.length - 1] as string, Buffer.from('RIFF....WAVE'));
    return { code: 0, stdout: '', stderr: '' };
  };
}

test('local: kokoro waits for its weights, and piper keeps its own answer', async (t) => {
  if (!pythonRuntime()) {
    t.skip('no vendored runtime in this checkout (npm run python:fetch)');
    return;
  }
  await withMachine({ python: true }, async () => {
    const local = new LocalMedia({ run: fakeRunner([]) });
    const kokoro = local.state('tts', { presetId: LOCAL_MEDIA_PRESET, localEngine: 'kokoro' });
    assert.equal(kokoro.available, false, 'wheels without weights cannot speak');
    assert.match(kokoro.missing ?? '', /model weights not fetched yet \(0 of 2\)/);
    const piper = local.state('tts', { presetId: LOCAL_MEDIA_PRESET });
    assert.equal(piper.available, false);
    assert.match(piper.missing ?? '', /executable/, 'the other engine is still the piper one');
  });
});

test('local: the kokoro engine speaks through the interpreter the app ships', async (t) => {
  if (!pythonRuntime()) {
    t.skip('no vendored runtime in this checkout (npm run python:fetch)');
    return;
  }
  await withMachine({ python: true, weights: true }, async (home) => {
    const calls: Array<{ executable: string; args: string[]; stdin?: string }> = [];
    const local = new LocalMedia({ run: fakeKokoro(calls) });
    const result = await local.speak(
      { text: ' hello there ' },
      { presetId: LOCAL_MEDIA_PRESET, localEngine: 'kokoro' },
    );

    assert.equal(result.mime, 'audio/wav');
    assert.deepEqual([...result.data], [...Buffer.from('RIFF....WAVE')], 'the WAV it wrote');
    assert.equal(result.model, 'kokoro-v1.0.int8');
    assert.equal(result.voice, 'af_heart', 'no voice asked for is the default voice');

    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call, 'the interpreter was never spawned');
    assert.match(call.executable, /python(\.exe)?$/, 'the shipped interpreter, not piper');
    assert.equal(call.stdin, 'hello there', 'the text goes on stdin, so nothing is quoted');
    assert.equal(call.args.length, 6);
    assert.equal(basename(call.args[0] as string), 'kokoro_speak.py');
    assert.equal(call.args[1], join(home, 'toolchain', 'kokoro'), 'the pip target it loads from');
    assert.equal(basename(call.args[2] as string), 'kokoro-v1.0.int8.onnx');
    assert.equal(basename(call.args[3] as string), 'voices-v1.0.bin');
    assert.equal(call.args[4], 'af_heart');
    assert.equal(basename(call.args[5] as string), 'speech.wav');
  });
});

test('local: a kokoro voice is used only when the voice pack has it', async (t) => {
  if (!pythonRuntime()) {
    t.skip('no vendored runtime in this checkout (npm run python:fetch)');
    return;
  }
  await withMachine({ python: true, weights: true }, async () => {
    const calls: Array<{ executable: string; args: string[]; stdin?: string }> = [];
    const local = new LocalMedia({ run: fakeKokoro(calls) });
    const known = await local.speak(
      { text: 'hi', voice: 'af_bella' },
      { presetId: LOCAL_MEDIA_PRESET, localEngine: 'kokoro' },
    );
    assert.equal(known.voice, 'af_bella');
    assert.equal(calls[0]?.args[4], 'af_bella');

    const unknown = await local.speak(
      { text: 'hi', voice: 'not-a-kokoro-voice' },
      { presetId: LOCAL_MEDIA_PRESET, localEngine: 'kokoro' },
    );
    assert.equal(unknown.voice, 'af_heart', 'an unknown name falls back to the default');
  });
});

test('local: the engine switch picks the speaker, and a legacy preset id still speaks Kokoro', async (t) => {
  if (!pythonRuntime()) {
    t.skip('no vendored runtime in this checkout (npm run python:fetch)');
    return;
  }
  await withMachine({ python: true, weights: true }, async () => {
    const calls: Array<{ executable: string; args: string[]; stdin?: string }> = [];
    const local = new LocalMedia({ run: fakeKokoro(calls) });

    // The switch is what Settings writes: one `local` preset, engine beside it.
    const switched = await local.speak(
      { text: 'hi' },
      { presetId: LOCAL_MEDIA_PRESET, localEngine: 'kokoro' },
    );
    assert.equal(switched.voice, 'af_heart');
    assert.equal(basename(calls[0]?.args[0] as string), 'kokoro_speak.py');

    // A config written before the switch named the speaker in the preset id.
    const legacy = await local.speak({ text: 'hi' }, { presetId: LOCAL_KOKORO_MEDIA_PRESET });
    assert.equal(legacy.voice, 'af_heart', 'the old id still reaches Kokoro');
    assert.equal(basename(calls[1]?.args[0] as string), 'kokoro_speak.py');

    // And the switch wins over the old id, so turning Kokoro off really gives piper back.
    const off = local.state('tts', { presetId: LOCAL_KOKORO_MEDIA_PRESET, localEngine: 'piper' });
    assert.equal(off.available, false);
    assert.match(off.missing ?? '', /executable/, 'piper is the engine left to install');
  });
});

test('local: a kokoro call with the voice pack missing never spawns anything', async (t) => {
  if (!pythonRuntime()) {
    t.skip('no vendored runtime in this checkout (npm run python:fetch)');
    return;
  }
  await withMachine({ python: true, weights: true }, async (home) => {
    rmSync(join(home, 'toolchain', 'models', 'voices-v1.0.bin'));
    const calls: Array<{ executable: string; args: string[]; stdin?: string }> = [];
    const local = new LocalMedia({ run: fakeKokoro(calls) });
    await assert.rejects(
      () =>
        local.speak({ text: 'hi' }, { presetId: LOCAL_MEDIA_PRESET, localEngine: 'kokoro' }),
      /model weights not fetched yet \(1 of 2\)/,
    );
    assert.equal(calls.length, 0, 'it said so before running python');
  });
});
