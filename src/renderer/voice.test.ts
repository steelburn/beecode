import assert from 'node:assert/strict';
import test from 'node:test';
import {
  VOICE_MAX_AUDIO_BASE64,
  VOICE_MAX_CLIP_SECONDS,
  VOICE_MAX_SPEAK_CHARS,
} from '../shared/protocol';
import {
  createVoice,
  type VoiceInvoke,
  CONVERSE_PROMPT_SUFFIX,
  CONVERSE_SPEECH_MAX_CHARS,
  SPEECH_MAX_CHARS,
  SPEECH_STREAM_MAX_CHARS,
  WAV_SAMPLE_RATE,
  createSilenceDetector,
  downmixToMono,
  encodeWav,
  audioConstraints,
  readConverseMode,
  readMicSensitivity,
  recordMicTest,
  readNoiseCancellation,
  readSpeakReplies,
  readVoiceName,
  speechRmsFor,
  voiceChoices,
  writeMicSensitivity,
  writeNoiseCancellation,
  writeVoiceName,
  VAD_SPEECH_RMS,
  type MicSensitivity,
  VOICE_CHOICES,
  VOICE_SAMPLE,
  resampleLinear,
  speechText,
  takeSpeakableSentences,
  writeConverseMode,
  writeSpeakReplies,
} from './voice';

/** A stand-in for the renderer's localStorage: the module only gets and sets keys. */
function withStorage<T>(run: (store: Map<string, string>) => T): T {
  const store = new Map<string, string>();
  const scope = globalThis as unknown as { localStorage?: unknown };
  const previous = scope.localStorage;
  scope.localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  };
  try {
    return run(store);
  } finally {
    scope.localStorage = previous;
  }
}

test('speechText: markup is dropped and the words a listener needs survive', () => {
  const reply = [
    '# Release notes',
    '',
    'Two **approvals** are waiting, see [the audit log](https://example.test/audit).',
    '',
    '```ts',
    'const notSpoken = 1;',
    '```',
    '',
    '- the first bullet',
    '1. the second bullet',
    '',
    '| step | owner |',
    '| --- | --- |',
    '| review | Ada |',
    '',
    '> quoted *emphasis* and `inline_code`.',
  ].join('\n');

  const said = speechText(reply);
  assert.match(said, /^Release notes/);
  assert.ok(said.includes('Two approvals are waiting'));
  assert.ok(said.includes('see the audit log'));
  assert.ok(said.includes('the first bullet'));
  assert.ok(said.includes('the second bullet'));
  assert.ok(said.includes('review, Ada'), 'a table row reads as its cells');
  assert.ok(said.includes('quoted emphasis and inline_code'));

  assert.ok(!said.includes('notSpoken'), 'a code block is not read aloud');
  assert.ok(!said.includes('https://'), 'a URL is not read aloud');
  assert.ok(!said.includes('**'), 'emphasis markers are gone');
  assert.ok(!said.includes('#'), 'heading hashes are gone');
  assert.ok(!said.includes('|'), 'table pipes are gone');
  assert.ok(!/\s{2,}/.test(said), 'the text is one flow of single spaces');
});

test('speechText: an image is dropped, a link keeps its label, snake_case survives', () => {
  const said = speechText('![a chart](chart.png) Check `run_speech_check` and [docs](x.md) now.');
  assert.ok(!said.includes('chart.png'));
  assert.ok(said.includes('run_speech_check'), 'an identifier is not emphasis');
  assert.ok(said.includes('docs'));
});

test('speechText: a long reply is cut at a sentence, never mid-word', () => {
  const sentence = 'This is one complete sentence about the build. ';
  const long = speechText(sentence.repeat(60), 120);
  assert.ok(long.length <= 121, 'the cap holds');
  assert.ok(long.endsWith('.'), 'the cut lands on a sentence end');
  assert.ok(!long.includes('This is one complete build'), 'words are not spliced');

  const unbroken = speechText('word '.repeat(400), 60);
  assert.ok(unbroken.endsWith('…'), 'a reply with no sentence end is elided, not chopped');
});

test('speechText: nothing to say stays nothing', () => {
  assert.equal(speechText(''), '');
  assert.equal(speechText('```\nonly code\n```'), '');
  assert.equal(speechText('   \n  \n'), '');
});

test('speak replies: off until the user turns it on, and the choice is stored', () => {
  withStorage((store) => {
    assert.equal(readSpeakReplies(), false, 'voice mode never speaks unasked');
    writeSpeakReplies(true);
    assert.equal(readSpeakReplies(), true);
    assert.equal(store.get('beecode.voice.speak'), '1');
    writeSpeakReplies(false);
    assert.equal(readSpeakReplies(), false);
    assert.equal(store.size, 0, 'switching off leaves nothing behind');
  });
});

test('microphone: noise cancellation is on until the user switches it off', () => {
  withStorage((store) => {
    assert.equal(readNoiseCancellation(), true, 'the browser voice processing is the default');
    writeNoiseCancellation(false);
    assert.equal(readNoiseCancellation(), false);
    assert.equal(store.get('beecode.voice.noise'), '0');
    writeNoiseCancellation(true);
    assert.equal(readNoiseCancellation(), true);
    assert.equal(store.size, 0, 'switching it back on leaves nothing behind');
  });
});

test('microphone: sensitivity is normal until another step is stored', () => {
  withStorage((store) => {
    assert.equal(readMicSensitivity(), 'normal');
    writeMicSensitivity('high');
    assert.equal(readMicSensitivity(), 'high');
    store.set('beecode.voice.sensitivity', 'deafening');
    assert.equal(readMicSensitivity(), 'normal', 'an unusable value falls back to the default');
    writeMicSensitivity('low');
    assert.equal(readMicSensitivity(), 'low');
    writeMicSensitivity('normal');
    assert.equal(store.size, 0, 'picking the default leaves nothing behind');
  });
});

test('microphone: the switch picks the constraints and the step picks the speech bar', () => {
  assert.deepEqual(audioConstraints(true), {
    noiseSuppression: true,
    echoCancellation: true,
    autoGainControl: true,
  });
  assert.deepEqual(audioConstraints(false), {
    noiseSuppression: false,
    echoCancellation: false,
    autoGainControl: false,
  });
  assert.equal(speechRmsFor('normal'), VAD_SPEECH_RMS, 'the default hears the level it always did');
  assert.ok(speechRmsFor('low') > VAD_SPEECH_RMS, 'low waits for a louder voice');
  assert.ok(speechRmsFor('high') < VAD_SPEECH_RMS, 'high takes a quieter one');
});

test('silence detector: a soft voice is speech on the high step and silence on the normal one', () => {
  const soft = 0.015;
  const heard = (sensitivity: MicSensitivity): boolean => {
    const detector = createSilenceDetector({ speechRms: speechRmsFor(sensitivity) });
    const feed = microphone(detector);
    feed(Array(5).fill(QUIET)); // let the room floor settle before anyone speaks
    return feed([soft]).includes('speech');
  };
  assert.equal(heard('high'), true, 'the high step picks a soft voice up');
  assert.equal(heard('normal'), false, 'the normal step waits for a louder one');
});

test('voice choice: remembered on its own key and forgotten when the default is picked', () => {
  withStorage((store) => {
    assert.equal(readVoiceName(), undefined, 'nothing picked until the user picks one');
    writeVoiceName('nova');
    assert.equal(readVoiceName(), 'nova');
    assert.equal(store.get('beecode.voice.name'), 'nova');
    writeVoiceName('  ');
    assert.equal(readVoiceName(), undefined, 'clearing the pick goes back to the configured voice');
    assert.equal(store.size, 0, 'the default leaves no stray key behind');
  });
});

test('voice choice: the picker lists the default once and every name once', () => {
  const plain = voiceChoices();
  assert.deepEqual(plain[0], { value: '', label: 'Default voice' });
  assert.equal(new Set(plain.map((option) => option.value)).size, plain.length, 'no name twice');

  const configured = voiceChoices('shimmer');
  assert.deepEqual(configured[0], { value: '', label: 'Default (shimmer)' }, 'Settings names the default');
  assert.equal(configured.filter((option) => option.value === 'shimmer').length, 1);

  const custom = voiceChoices('provider-voice-7', 'provider-voice-7');
  assert.equal(
    custom.filter((option) => option.value === 'provider-voice-7').length,
    1,
    'a name Settings configured and the user also picked appears once',
  );
  assert.ok(VOICE_CHOICES.includes('nova'), 'the OpenAI-compatible names are on offer');
});

test('voice choice: a local voice pack offers its own voices instead of the OpenAI list', () => {
  const pack = { engine: 'kokoro', voices: ['af_heart', 'am_echo', 'bf_emma'], defaultVoice: 'af_heart' };

  const offered = voiceChoices(undefined, undefined, pack);
  assert.deepEqual(
    offered.map((option) => option.value),
    ['', 'af_heart', 'am_echo', 'bf_emma'],
    'the pack voices are the list — nothing the engine cannot say is offered',
  );
  assert.deepEqual(
    offered[0],
    { value: '', label: 'Default (af_heart)' },
    'with no name configured the pack says which voice its default is',
  );

  const picked = voiceChoices('am_echo', 'bf_emma', pack);
  assert.deepEqual(
    picked.map((option) => option.value),
    ['', 'af_heart', 'am_echo', 'bf_emma'],
    'a configured and a picked name are already in the pack, so neither is listed twice',
  );
  assert.deepEqual(picked[0], { value: '', label: 'Default (am_echo)' });

  const outside = voiceChoices('voice-not-in-pack', undefined, pack);
  assert.equal(
    outside.filter((option) => option.value === 'voice-not-in-pack').length,
    1,
    'a name Settings names still shows, so the picker can show what is set',
  );

  const empty = voiceChoices('nova', undefined, { engine: 'kokoro', voices: [], defaultVoice: '' });
  assert.ok(
    empty.some((option) => option.value === 'nova'),
    'a pack that names no voices keeps the OpenAI-compatible list',
  );
});

test('speech text: what the reducer produces is always a payload the service accepts', () => {
  // The renderer cuts replies at SPEECH_MAX_CHARS; the service refuses anything longer than
  // VOICE_MAX_SPEAK_CHARS. If the first ever overtook the second, every long reply would be
  // sent and then refused, so the ordering is the invariant worth pinning.
  assert.ok(SPEECH_MAX_CHARS < VOICE_MAX_SPEAK_CHARS);
  const said = speechText('A very long answer. '.repeat(400), SPEECH_MAX_CHARS);
  assert.ok(said.length <= SPEECH_MAX_CHARS + 1, 'the sentence cut holds its own limit');
  assert.ok(said.length <= VOICE_MAX_SPEAK_CHARS, 'so the service would accept it');
});

test('speak replies: a window without storage reads as off instead of throwing', () => {
  const scope = globalThis as unknown as { localStorage?: unknown };
  const previous = scope.localStorage;
  scope.localStorage = undefined;
  try {
    assert.equal(readSpeakReplies(), false);
    writeSpeakReplies(true);
    assert.equal(readSpeakReplies(), false);
  } finally {
    scope.localStorage = previous;
  }
});

/**
 * Feeds the detector the way the microphone loop does: one frame every 60 ms, in order, on
 * one clock that keeps running across calls — the timestamps are what it reasons about.
 */
function microphone(
  detector: ReturnType<typeof createSilenceDetector>,
): (frames: number[]) => Array<'speech' | 'end' | undefined> {
  let at = 0;
  return (frames) =>
    frames.map((rms) => {
      at += 60;
      return detector.push(rms, at);
    });
}

const QUIET = 0.002;
const LOUD = 0.2;

test('silence detector: talking starts an utterance, a pause ends it', () => {
  const detector = createSilenceDetector({ speechRms: 0.05, silenceMs: 600, minSpeechMs: 200 });
  const feedLevels = microphone(detector);
  // Quiet first: the room settles the noise floor before anyone speaks.
  const quiet = feedLevels(Array(5).fill(QUIET));
  assert.deepEqual(quiet, [undefined, undefined, undefined, undefined, undefined]);

  // Four loud frames is 240 ms of speech — past minSpeechMs, so it counts as a sentence.
  const talking = feedLevels([LOUD, LOUD, LOUD, LOUD]);
  assert.equal(talking[0], 'speech', 'the first loud frame starts the utterance');
  assert.deepEqual(talking.slice(1), [undefined, undefined, undefined], 'the middle says nothing');

  // 600 ms of quiet after the last loud frame is the pause that ends it.
  const pausing = feedLevels(Array(10).fill(QUIET));
  assert.equal(pausing.indexOf('end'), 9, 'the utterance ends exactly when the pause is long enough');
  assert.equal(pausing.filter((v) => v === 'end').length, 1, 'and it ends once, not every frame');
});

test('silence detector: a blip is not a sentence, and the floor follows the room', () => {
  const detector = createSilenceDetector({ speechRms: 0.05, silenceMs: 600, minSpeechMs: 200 });
  const feedLevels = microphone(detector);
  // One loud frame (60 ms) then quiet: too short to be words, so no 'end' is ever reported.
  const blip = feedLevels([LOUD, ...Array(12).fill(QUIET)]);
  assert.equal(blip[0], 'speech');
  assert.ok(!blip.includes('end'), 'a door closing is not a sentence');

  // A fan at 0.03 stops being a voice once the floor has caught up with it.
  const noisy = createSilenceDetector({ speechRms: 0.05, silenceMs: 600, minSpeechMs: 200 });
  const feedNoise = microphone(noisy);
  feedNoise(Array(80).fill(0.03));
  assert.ok(!feedNoise([0.06]).includes('speech'), 'the floor lifted the bar over the fan');
});

test('silence detector: reset forgets the utterance in progress', () => {
  const detector = createSilenceDetector({ speechRms: 0.05, silenceMs: 600, minSpeechMs: 200 });
  const feedLevels = microphone(detector);
  feedLevels([LOUD, LOUD, LOUD, LOUD]);
  detector.reset();
  // After a reset the pause of the abandoned utterance cannot end a new one.
  const after = feedLevels(Array(12).fill(QUIET));
  assert.ok(!after.includes('end'));
});

test('conversation mode: a spoken answer is cut shorter than a typed one, and still fits', () => {
  // Conversation mode answers are heard on the spot, so the reducer the composer uses for
  // spoken replies is given this smaller budget. It must stay under both larger ceilings,
  // or the cut it produces would be refused by the service.
  assert.ok(CONVERSE_SPEECH_MAX_CHARS < SPEECH_MAX_CHARS);
  assert.ok(CONVERSE_SPEECH_MAX_CHARS < VOICE_MAX_SPEAK_CHARS);
  const said = speechText('A very long answer. '.repeat(80), CONVERSE_SPEECH_MAX_CHARS);
  assert.ok(said.length <= CONVERSE_SPEECH_MAX_CHARS + 1, 'the sentence cut holds its budget');
  assert.ok(said.endsWith('.'), 'and it still stops at a sentence end');
  assert.ok(CONVERSE_PROMPT_SUFFIX.startsWith('\n'), 'the request rides below the words spoken');
});

test('conversation mode: the switch is stored, and clear of the speak-replies switch', () => {
  withStorage((store) => {
    assert.equal(readConverseMode(), false, 'conversation mode never starts by itself');
    writeConverseMode(true);
    assert.equal(readConverseMode(), true);
    assert.equal(readSpeakReplies(), false, 'it does not flip the other switch on its own');
    writeConverseMode(false);
    assert.equal(store.size, 0, 'switching off leaves nothing behind');
  });
});

test('encodeWav: a 16-bit PCM WAV the endpoints accept', () => {
  const samples = new Float32Array([0, 0.5, -0.5, 2, -2]);
  const bytes = encodeWav(samples, WAV_SAMPLE_RATE);
  const view = new DataView(bytes.buffer);
  const tag = (at: number): string => String.fromCharCode(...bytes.subarray(at, at + 4));
  assert.equal(tag(0), 'RIFF');
  assert.equal(tag(8), 'WAVE');
  assert.equal(tag(12), 'fmt ');
  assert.equal(tag(36), 'data');
  assert.equal(view.getUint32(4, true), bytes.length - 8, 'RIFF size covers the rest');
  assert.equal(view.getUint16(20, true), 1, 'PCM');
  assert.equal(view.getUint16(22, true), 1, 'mono');
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint32(28, true), 32000, 'byte rate = rate x 2 bytes');
  assert.equal(view.getUint16(32, true), 2, 'block align');
  assert.equal(view.getUint16(34, true), 16, 'bits per sample');
  assert.equal(view.getUint32(40, true), samples.length * 2);
  assert.equal(bytes.length, 44 + samples.length * 2);
  assert.equal(view.getInt16(44, true), 0);
  assert.equal(view.getInt16(46, true), 16384);
  assert.equal(view.getInt16(50, true), 32767, 'over-range samples clip, they do not wrap');
  assert.equal(view.getInt16(52, true), -32767);
});

test('downmixToMono averages the channels and leaves a single one alone', () => {
  const mono = downmixToMono([new Float32Array([1, 0]), new Float32Array([0, 1])]);
  assert.deepEqual([...mono], [0.5, 0.5]);
  const single = new Float32Array([0.25]);
  assert.equal(downmixToMono([single]), single);
  assert.equal(downmixToMono([]).length, 0);
});

test('resampleLinear: 48 kHz to 16 kHz keeps a third of the samples', () => {
  const samples = new Float32Array(48000);
  assert.equal(resampleLinear(samples, 48000, WAV_SAMPLE_RATE).length, 16000);
  assert.equal(resampleLinear(samples, 16000, 16000), samples, 'an equal rate is not copied');
  assert.equal(resampleLinear(new Float32Array(0), 48000, WAV_SAMPLE_RATE).length, 0);
});

test('a clip at the ceiling still fits under the service refusal line', () => {
  // The renderer sends 16 kHz mono 16-bit PCM WAV, so this is the arithmetic that ties
  // VOICE_MAX_CLIP_SECONDS to VOICE_MAX_AUDIO_BASE64: the self-stop must land under it.
  const bytes = encodeWav(new Float32Array(WAV_SAMPLE_RATE * VOICE_MAX_CLIP_SECONDS), WAV_SAMPLE_RATE);
  const encoded = Math.ceil(bytes.length / 3) * 4;
  assert.ok(
    encoded < VOICE_MAX_AUDIO_BASE64,
    `${encoded} base64 chars must stay under ${VOICE_MAX_AUDIO_BASE64}`,
  );
});

/** A stand-in for the Audio element: enough of it to watch playback and to end it. */
class FakeAudio {
  static created: FakeAudio[] = [];
  src: string;
  private listeners = new Map<string, Array<() => void>>();

  constructor(src: string) {
    this.src = src;
    FakeAudio.created.push(this);
  }

  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  play(): Promise<void> {
    return Promise.resolve();
  }

  pause(): void {
    /* a stub element has nothing to stop */
  }

  fire(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }
}

/** Let the pending invoke, blob URL and play steps finish. */
async function settlePlayback(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** A voice controller whose provider answers at once and records what it was asked to say. */
async function voiceWithFakeAudio(run: (voice: ReturnType<typeof createVoice>, spoken: string[]) => Promise<void>): Promise<void> {
  const scope = globalThis as unknown as { Audio?: unknown };
  const previous = scope.Audio;
  FakeAudio.created = [];
  scope.Audio = FakeAudio;
  const spoken: string[] = [];
  const invoke = (async (_method: string, params: unknown) => {
    spoken.push(String((params as { text?: string }).text ?? ''));
    return { audioBase64: btoa('RIFF'), mime: 'audio/wav' };
  }) as unknown as VoiceInvoke;
  try {
    await run(createVoice({ invoke }), spoken);
  } finally {
    scope.Audio = previous;
  }
}

test('streaming speech: a finished sentence is spoken while the answer is still coming', () => {
  const first = takeSpeakableSentences('Let me look at the composer and');
  assert.deepEqual(first.ready, [], 'a half-written sentence is never read out');
  assert.equal(first.rest, 'Let me look at the composer and');

  const second = takeSpeakableSentences(
    first.rest + ' then check how the panel is laid out. It will take a few steps',
  );
  assert.deepEqual(second.ready, [
    'Let me look at the composer and then check how the panel is laid out.',
  ]);
  assert.equal(second.rest, 'It will take a few steps', 'the tail waits for the next chunk');
});

test('streaming speech: short fragments are grouped until they are worth a request', () => {
  const out = takeSpeakableSentences(
    'Hi. Checking. Looking at the composer styles now, one moment. Then I will reply.',
  );
  assert.deepEqual(out.ready, ['Hi. Checking. Looking at the composer styles now, one moment.']);
  // A full stop with nothing behind it yet proves nothing ("3." may still become "3.14"), so
  // the last sentence waits for the next chunk or for the entry to be announced.
  assert.equal(out.rest, 'Then I will reply.');
});

test('streaming speech: a code block is not read out, closed or still open', () => {
  const open = takeSpeakableSentences('Here is the change. ```ts\nconst a = 1;\n');
  assert.deepEqual(open.ready, [], 'nothing past an open fence is spoken');
  assert.ok(open.rest.includes('```ts'), 'the open fence is held back, not cut in two');

  const closed = takeSpeakableSentences(
    open.rest + 'const b = 2;\n```\nThat is all it needed. Nothing else changed.',
  );
  assert.deepEqual(closed.ready, ['Here is the change. That is all it needed.']);
  assert.equal(closed.rest, 'Nothing else changed.');
  assert.ok(!closed.ready.join(' ').includes('const'), 'the code itself is dropped');
});

test('streaming speech: a run with no full stop is cut at a word boundary', () => {
  const words = Array.from({ length: 80 }, (_, i) => `word${i}`).join(' ');
  const out = takeSpeakableSentences(words);
  assert.equal(out.ready.length, 1);
  assert.ok(out.ready[0].length <= SPEECH_STREAM_MAX_CHARS, 'never past the cap');
  assert.equal(out.ready[0] + out.rest, words, 'every word is kept, none repeated');
  assert.ok(out.rest.startsWith(' '), 'the cut lands on a space, not inside a word');
});

test('speaking: a line that arrives mid-answer queues behind the one playing', async () => {
  await voiceWithFakeAudio(async (voice, spoken) => {
    const first = voice.speak('First, this will take a few steps.');
    void voice.speak('Done — here is the answer.');
    await settlePlayback();
    assert.equal(FakeAudio.created.length, 1, 'the second line must wait, not cut in');
    assert.equal(spoken.length, 1, 'and must not reach the provider before its turn');

    FakeAudio.created[0]?.fire('ended');
    await settlePlayback();
    assert.equal(FakeAudio.created.length, 2, 'the queued line plays once the first has ended');
    assert.equal(spoken[1], 'Done — here is the answer.');

    FakeAudio.created[1]?.fire('ended');
    await first;
  });
});

test('speaking: a hush empties the queue, so nothing is said after it', async () => {
  await voiceWithFakeAudio(async (voice) => {
    const first = voice.speak('One moment.');
    void voice.speak('And the answer.');
    await settlePlayback();
    assert.equal(FakeAudio.created.length, 1);

    voice.hush();
    FakeAudio.created[0]?.fire('ended');
    await settlePlayback();
    assert.equal(FakeAudio.created.length, 1, 'the queued line is dropped with the one playing');
    await first;
  });
});

test('speaking: the picked voice rides along with the line, and clearing it hands the choice back', async () => {
  const scope = globalThis as unknown as { Audio?: unknown };
  const previous = scope.Audio;
  FakeAudio.created = [];
  scope.Audio = FakeAudio;
  const sent: Record<string, unknown>[] = [];
  const invoke = (async (_method: string, params: Record<string, unknown>) => {
    sent.push(params);
    return { audioBase64: btoa('RIFF'), mime: 'audio/wav', voice: 'alloy', model: 'tts-1' };
  }) as unknown as VoiceInvoke;
  try {
    const voice = createVoice({ invoke });
    const speakOne = async (text: string): Promise<void> => {
      const said = voice.speak(text);
      await settlePlayback();
      FakeAudio.created.at(-1)?.fire('ended');
      await said;
    };
    await speakOne('First line.');
    voice.setVoice('nova');
    await speakOne('Second line.');
    voice.setVoice(undefined);
    await speakOne('Third line.');

    assert.equal(sent.length, 3);
    assert.equal(sent[0].voice, undefined, 'no pick: the service uses the configured voice');
    assert.equal(sent[1].voice, 'nova', 'the picked voice is sent with the line');
    assert.equal(sent[2].voice, undefined, 'clearing the pick hands the choice back');
  } finally {
    scope.Audio = previous;
  }
});

test('hearing a voice: the audition says the sample in that voice and leaves the pick alone', async () => {
  const scope = globalThis as unknown as { Audio?: unknown };
  const previous = scope.Audio;
  FakeAudio.created = [];
  scope.Audio = FakeAudio;
  const sent: Record<string, unknown>[] = [];
  const invoke = (async (_method: string, params: Record<string, unknown>) => {
    sent.push(params);
    return { audioBase64: btoa('RIFF'), mime: 'audio/wav', voice: 'af_heart', model: 'kokoro' };
  }) as unknown as VoiceInvoke;
  try {
    const voice = createVoice({ invoke });
    const hear = async (name: string | undefined): Promise<void> => {
      const said = voice.audition(name);
      await settlePlayback();
      FakeAudio.created[FakeAudio.created.length - 1]?.fire('ended');
      await said;
    };

    voice.setVoice('af_heart');
    await hear('am_echo');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].text, VOICE_SAMPLE, 'the sample sentence is what a Hear button says');
    assert.equal(sent[0].voice, 'am_echo', 'and it says it in the voice that was auditioned');

    await hear(undefined);
    assert.equal(
      sent[1].voice,
      'af_heart',
      'hearing nothing in particular falls back to the picked voice, not the provider default',
    );

    // A reply being read out gives way: an audition must not queue behind it.
    const replyText = 'Something long that is still being read out.';
    const reply = voice.speak(replyText);
    await settlePlayback();
    const before = FakeAudio.created.length;
    await hear('bf_emma');
    assert.equal(sent[2].text, replyText, 'the reply was sent first, as any spoken line is');
    assert.equal(sent[3].text, VOICE_SAMPLE, 'the second Hear is heard at once');
    assert.equal(sent[3].voice, 'bf_emma', 'and in the voice it asked for');
    assert.ok(FakeAudio.created.length > before, 'a new clip was played for it');
    FakeAudio.created[FakeAudio.created.length - 1]?.fire('ended');
    await reply;
  } finally {
    scope.Audio = previous;
  }
});

/** A stand-in for the browser's MediaRecorder: one chunk on stop, and nothing before it. */
class FakeRecorder extends EventTarget {
  static isTypeSupported(): boolean {
    return true;
  }
  /** Set by the test that wants a recorder handing back no audio at all. */
  static silent = false;
  state: 'inactive' | 'recording' = 'inactive';
  mimeType = 'audio/webm;codecs=opus';
  constructor(
    readonly stream: unknown,
    readonly options?: unknown,
  ) {
    super();
  }
  start(): void {
    this.state = 'recording';
  }
  stop(): void {
    this.state = 'inactive';
    if (!FakeRecorder.silent) {
      this.dispatchEvent(Object.assign(new Event('dataavailable'), { data: new Blob(['clip']) }));
    }
    this.dispatchEvent(new Event('stop'));
  }
}

/**
 * Run one microphone test against a stubbed capture, and put the window back afterwards.
 * `navigator` is a getter-only global in Node, so the stubs go in with `defineProperty` and come
 * back out from the descriptor each one had before.
 */
async function withFakeMicrophone(
  microphone: { mediaDevices?: unknown; localStorage?: unknown } | undefined,
  run: (asked: MediaStreamConstraints[], released: string[]) => Promise<void>,
): Promise<void> {
  const install: Record<string, unknown> = { MediaRecorder: FakeRecorder };
  if (microphone) {
    install.navigator = { mediaDevices: microphone.mediaDevices };
    if (microphone.localStorage !== undefined) install.localStorage = microphone.localStorage;
  }
  const saved = Object.keys(install).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  for (const [key, value] of Object.entries(install)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const asked: MediaStreamConstraints[] = [];
  const released: string[] = [];
  try {
    await run(asked, released);
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

/** A microphone that records the constraints it was opened with and reports every stop. */
function fakeMicrophone(asked: MediaStreamConstraints[], released: string[]): unknown {
  return {
    getUserMedia: async (constraints: MediaStreamConstraints) => {
      asked.push(constraints);
      return {
        getTracks: () => [
          { stop: () => released.push('track-1') },
          { stop: () => released.push('track-2') },
        ],
      };
    },
  };
}

test('recordMicTest: records with the stored settings and always closes the capture', async () => {
  const asked: MediaStreamConstraints[] = [];
  const released: string[] = [];
  await withFakeMicrophone({ mediaDevices: fakeMicrophone(asked, released) }, async () => {
    const clip = await recordMicTest(0.001);
    assert.deepEqual(asked, [{ audio: audioConstraints(true) }], 'the switch decides the capture');
    assert.deepEqual(
      released,
      ['track-1', 'track-2'],
      'every track is stopped, not just the first',
    );
    assert.equal(clip.size, 4, 'the clip is the audio the recorder handed back');
    assert.equal(clip.type, 'audio/webm;codecs=opus', 'and carries the type it recorded in');
    return;
  });
});

test('recordMicTest: noise cancellation off asks for the raw microphone', async () => {
  const asked: MediaStreamConstraints[] = [];
  const released: string[] = [];
  const ls = { getItem: () => '0', setItem: () => undefined, removeItem: () => undefined };
  await withFakeMicrophone(
    { mediaDevices: fakeMicrophone(asked, released), localStorage: ls },
    async () => {
      await recordMicTest(0.001);
      assert.deepEqual(asked, [{ audio: audioConstraints(false) }]);
      return;
    },
  );
});

test('recordMicTest: Stop ends the capture early and still hands back the clip', async () => {
  const asked: MediaStreamConstraints[] = [];
  const released: string[] = [];
  await withFakeMicrophone({ mediaDevices: fakeMicrophone(asked, released) }, async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = recordMicTest(30, controller.signal);
    controller.abort();
    const clip = await pending;
    assert.ok(
      Date.now() - started < 2000,
      'the thirty-second window is cut short instead of being waited out',
    );
    assert.equal(clip.size, 4, 'what was picked up so far is still the clip');
    assert.deepEqual(released, ['track-1', 'track-2'], 'and the capture is closed');
    return;
  });
});

test('recordMicTest: a window without a microphone says so', async () => {
  await withFakeMicrophone(undefined, async () => {
    await assert.rejects(recordMicTest(0.001), /cannot reach a microphone/);
    return;
  });
});

test('recordMicTest: an empty clip fails loudly and still closes the capture', async () => {
  const asked: MediaStreamConstraints[] = [];
  const released: string[] = [];
  FakeRecorder.silent = true;
  try {
    await withFakeMicrophone({ mediaDevices: fakeMicrophone(asked, released) }, async () => {
      await assert.rejects(recordMicTest(0.001), /Nothing was recorded/);
      assert.deepEqual(released, ['track-1', 'track-2'], 'a failed test is no open microphone');
      return;
    });
  } finally {
    FakeRecorder.silent = false;
  }
});
