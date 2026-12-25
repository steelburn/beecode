import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  declaresMediaCapability,
  isChatModel,
  refutesMediaCapability,
  type ModelModalities,
} from './modelCapability';

test('isChatModel keeps chat models', () => {
  for (const id of ['gpt-4o', 'claude-sonnet-4', 'llama3.1:8b', 'qwen2.5-coder', 'mistral-large', 'deepseek-chat']) {
    assert.equal(isChatModel(id), true, id);
  }
});

test('isChatModel drops ASR, TTS, image, video and embedding models', () => {
  for (const id of [
    'whisper-1',
    'distil-whisper-large',
    'parakeet-tdt',
    'tts-1',
    'kokoro-82m',
    'orpheus-3b',
    'dall-e-3',
    'flux-schnell',
    'gpt-image-1',
    'sora-2',
    'veo-3',
    'text-embedding-3-small',
    'nomic-embed-text',
    'bge-reranker',
  ]) {
    assert.equal(isChatModel(id), false, id);
  }
});

test('isChatModel rejects blank ids', () => {
  assert.equal(isChatModel(''), false);
  assert.equal(isChatModel('   '), false);
});

test('declaresMediaCapability reads the side of the call the modality is on', () => {
  const audioIn: ModelModalities = { input: ['text', 'audio'], output: ['text'] };
  const audioOut: ModelModalities = { input: ['text'], output: ['text', 'audio'] };
  const both: ModelModalities = { input: ['text', 'audio'], output: ['text', 'audio'] };
  const imageOut: ModelModalities = { input: ['text'], output: ['text', 'image'] };

  assert.equal(declaresMediaCapability('asr', audioIn), true, 'audio in transcribes');
  assert.equal(declaresMediaCapability('tts', audioIn), false, 'audio in alone cannot speak');
  assert.equal(declaresMediaCapability('asr', audioOut), false, 'audio out alone cannot transcribe');
  assert.equal(declaresMediaCapability('tts', audioOut), true, 'audio out is what speaks');
  assert.equal(declaresMediaCapability('asr', both), true, 'a speech-to-speech model does both');
  assert.equal(declaresMediaCapability('tts', both), true);
  assert.equal(declaresMediaCapability('image', imageOut), true, 'image out generates images');
  assert.equal(declaresMediaCapability('image', audioIn), false);
  assert.equal(
    declaresMediaCapability('asr', undefined),
    false,
    'a catalogue that declares nothing matches nothing',
  );
});

test('refutesMediaCapability lets a declaration overrule a name that looks like a family', () => {
  const imageOut: ModelModalities = { input: ['text'], output: ['image'] };
  const videoOut: ModelModalities = { input: ['text'], output: ['video'] };
  const audioIn: ModelModalities = { input: ['text', 'audio'], output: ['text'] };
  const textOnly: ModelModalities = { input: ['text'], output: ['text'] };

  assert.equal(refutesMediaCapability('image', videoOut), true, 'flux-video is not an image model');
  assert.equal(refutesMediaCapability('video', audioIn), true, 'audio in does not make a video model');
  assert.equal(refutesMediaCapability('image', imageOut), false, 'it is the image model it looks like');
  assert.equal(
    refutesMediaCapability('asr', textOnly),
    false,
    'a text-only gateway listing contradicts nothing, so the name stays in charge',
  );
  assert.equal(refutesMediaCapability('asr', undefined), false, 'no declaration, no veto');
});
