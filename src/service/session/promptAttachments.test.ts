import assert from 'node:assert/strict';
import test from 'node:test';
import { promptWithAttachments } from './AgentLoop';

test('promptWithAttachments: no attachments leaves the prompt alone', () => {
  assert.equal(promptWithAttachments('hello', []), 'hello');
  assert.equal(promptWithAttachments('hello', [], ['C:\\x\\a.txt']), 'hello');
});

test('promptWithAttachments: readable attachments are listed without a warning', () => {
  const prompt = promptWithAttachments('read this', ['C:\\work\\demo\\notes.txt']);

  assert.match(prompt, /^- C:\\work\\demo\\notes\.txt$/m);
  assert.doesNotMatch(prompt, /outside the workspace/);
});

test('promptWithAttachments: an attachment the policy will refuse says so, and how to get it', () => {
  const blocked = 'C:\\Users\\me\\Downloads\\report.pdf';
  const prompt = promptWithAttachments('summarise', ['C:\\work\\demo\\notes.txt', blocked], [blocked]);

  const line = prompt.split('\n').find((entry) => entry.includes('report.pdf'));
  assert.match(line ?? '', /outside the workspace/);
  assert.match(line ?? '', /copy it into the workspace first/);
  // The readable one in the same prompt is not tarred with the same brush.
  const other = prompt.split('\n').find((entry) => entry.includes('notes.txt'));
  assert.doesNotMatch(other ?? '', /outside the workspace/);
});
