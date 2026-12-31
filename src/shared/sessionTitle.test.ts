import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LEGACY_SESSION_TITLE_CHARS,
  SESSION_TITLE_MAX_CHARS,
  SUBAGENT_TITLE_MAX_CHARS,
  flattenPrompt,
  legacyTitleFromPrompt,
  subagentTitle,
  titleFromPrompt,
} from './sessionTitle';

test('a prompt shorter than the cap becomes the title, on one line', () => {
  assert.equal(titleFromPrompt('  fix the build\n\nplease  '), 'fix the build please');
  assert.equal(flattenPrompt('a\n\n b\t c '), 'a b c');
});

test('a long prompt is clipped at the cap, not at 60', () => {
  const prompt = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');
  const title = titleFromPrompt(prompt);
  assert.ok(title.length <= SESSION_TITLE_MAX_CHARS);
  assert.ok(title.length > LEGACY_SESSION_TITLE_CHARS, 'the old cap still applied');
  assert.ok(prompt.startsWith(title), 'the title is a prefix of the prompt');
});

test('the clip backs up to a word boundary when one is near the limit', () => {
  const prompt = `${'a'.repeat(SESSION_TITLE_MAX_CHARS - 10)} ${'b'.repeat(30)}`;
  const title = titleFromPrompt(prompt);
  assert.equal(title, 'a'.repeat(SESSION_TITLE_MAX_CHARS - 10));
  assert.ok(!title.endsWith(' '));
});

test('a single token longer than the cap is cut where it stands', () => {
  const url = `https://example.test/${'x'.repeat(SESSION_TITLE_MAX_CHARS * 2)}`;
  assert.equal(titleFromPrompt(url).length, SESSION_TITLE_MAX_CHARS);
  assert.equal(titleFromPrompt(`see ${url}`), `see ${url.slice(0, SESSION_TITLE_MAX_CHARS - 4)}`);
});

test('an empty prompt titles nothing rather than throwing', () => {
  assert.equal(titleFromPrompt('   \n '), '');
});

test('the legacy clip is reproduced exactly, so a clipped title is recognisable', () => {
  // Sliced first, whitespace flattened afterwards — the old order of operations.
  assert.equal(legacyTitleFromPrompt('x'.repeat(58) + '   rest'), `${'x'.repeat(58)} `);
  assert.equal(legacyTitleFromPrompt('short prompt'), 'short prompt');
  assert.equal(legacyTitleFromPrompt('y'.repeat(80)).length, LEGACY_SESSION_TITLE_CHARS);
});

test('a title the legacy clip produced always differs once the prompt is longer than 60', () => {
  const prompt = `${'b'.repeat(59)} and then some more text that the old clip threw away`;
  assert.notEqual(titleFromPrompt(prompt), legacyTitleFromPrompt(prompt));
  assert.ok(legacyTitleFromPrompt(prompt).startsWith('b'.repeat(59)));
});

test('a subagent title is its task, stored bare — the rail draws the branch', () => {
  const title = subagentTitle('  Audit the retry loop  ');
  assert.equal(title, 'Audit the retry loop');
  // The hierarchy marker is the rail's elbow glyph; a typed arrow here would draw it twice.
  assert.equal(title.includes('\u21b3'), false);
  assert.equal(subagentTitle('t'.repeat(200)).length, SUBAGENT_TITLE_MAX_CHARS);
});
