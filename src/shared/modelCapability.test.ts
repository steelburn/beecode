import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isChatModel } from './modelCapability';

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
