import assert from 'node:assert/strict';
import test from 'node:test';
import { NoteParseError, parseNote, readList, readScalar, serializeNote } from './parse';
import { normalizeKey, KEY_RE, quarantineReason } from './validate';
import { ageLabel, normalizeRemote, noteLine, repoKey } from './store';
import type { NoteMeta } from './store';

/**
 * The note format is the user's interface to the agent's memory, so the parser is strict:
 * a file it cannot read back exactly is rejected rather than silently half-understood.
 */
test('parse: front matter and body round-trip', () => {
  const text = [
    '---',
    'key: build-commands',
    'category: context',
    'trust: user',
    'title: Build commands',
    'tags: [build, ci]',
    'refs:',
    '  - "[[release-steps]]"',
    '---',
    '',
    'npm run check = typecheck + tests + build + smoke',
    '',
  ].join('\n');

  const note = parseNote(text);
  assert.equal(readScalar(note.data, 'key'), 'build-commands');
  assert.deepEqual(readList(note.data, 'tags'), ['build', 'ci']);
  assert.deepEqual(readList(note.data, 'refs'), ['[[release-steps]]']);
  assert.equal(note.body, 'npm run check = typecheck + tests + build + smoke');
});

test('parse: CRLF files read the same as LF', () => {
  const lf = '---\nkey: a\ncategory: context\n---\n\nbody\n';
  assert.deepEqual(parseNote(lf.replace(/\n/g, '\r\n')), parseNote(lf));
});

test('parse: a file without front matter is rejected, not guessed at', () => {
  assert.throws(() => parseNote('just some text\n'), (error: unknown) => {
    return error instanceof NoteParseError && error.reason === 'no-front-matter';
  });
});

test('parse: a byte-order mark is rejected', () => {
  assert.throws(() => parseNote('\ufeff---\nkey: a\n---\n'), (error: unknown) => {
    return error instanceof NoteParseError && error.reason === 'bom';
  });
});

test('parse: an unterminated front matter block is rejected', () => {
  assert.throws(() => parseNote('---\nkey: a\ncategory: context\n'), (error: unknown) => {
    return error instanceof NoteParseError && error.reason === 'unterminated-front-matter';
  });
});

test('parse: comments are stripped, but not inside quotes', () => {
  const note = parseNote('---\nkey: a # the key\ntitle: "keep # this"\n---\n\nbody');
  assert.equal(readScalar(note.data, 'key'), 'a');
  assert.equal(readScalar(note.data, 'title'), 'keep # this');
});

test('parse: unknown fields survive and are readable', () => {
  const note = parseNote('---\nkey: a\nfuture-field: 42\n---\n\nbody');
  assert.equal(readScalar(note.data, 'future-field'), '42');
});

test('serialize: writes what parse reads back', () => {
  const data = {
    key: 'a',
    category: 'context',
    title: 'A note: with punctuation',
    tags: ['x', 'y'],
    refs: [] as string[],
  };
  const text = serializeNote(data, 'the body');
  const back = parseNote(text);
  assert.equal(readScalar(back.data, 'title'), 'A note: with punctuation');
  assert.deepEqual(readList(back.data, 'tags'), ['x', 'y']);
  assert.deepEqual(readList(back.data, 'refs'), []);
  assert.equal(back.body, 'the body');
});

test('keys: normalizeKey emits only what KEY_RE accepts', () => {
  assert.equal(normalizeKey('  Build Commands! '), 'build-commands');
  assert.equal(normalizeKey('___'), '');
  assert.ok(KEY_RE.test(normalizeKey('Release_Steps-2')));
  assert.equal(normalizeKey('x'.repeat(100)).length, 64);
});

test('quarantine: a key that disagrees with its file name is refused', () => {
  const data = { key: 'other', category: 'context', updated: new Date().toISOString() };
  assert.equal(quarantineReason(data, 'body', 'file-name'), 'key-mismatch');
});

test('quarantine: an instruction may not be written by the agent', () => {
  const data = {
    key: 'a',
    category: 'instruction',
    trust: 'agent',
    updated: new Date().toISOString(),
  };
  assert.equal(quarantineReason(data, 'body', 'a'), 'instruction-not-agent-writable');
});

test('quarantine: an oversized body is refused rather than truncated', () => {
  const data = { key: 'a', category: 'context', trust: 'user', updated: new Date().toISOString() };
  assert.equal(quarantineReason(data, 'x'.repeat(9 * 1024), 'a'), 'body-too-long');
});

test('quarantine: a well-formed note passes', () => {
  const data = {
    key: 'a',
    category: 'context',
    trust: 'agent',
    updated: new Date().toISOString(),
  };
  assert.equal(quarantineReason(data, 'body', 'a'), undefined);
});

test('age: the prompt block reads today, hours then days', () => {
  const now = Date.UTC(2025, 0, 10, 12, 0, 0);
  assert.equal(ageLabel(new Date(now - 60_000).toISOString(), now), 'today');
  assert.equal(ageLabel(new Date(now - 5 * 3_600_000).toISOString(), now), '5h');
  assert.equal(ageLabel(new Date(now - 50 * 3_600_000).toISOString(), now), '2d');
});

test('render: one prompt line, key and category padded, capped at 120 chars', () => {
  const meta: NoteMeta = {
    key: 'ua-preset',
    category: 'preference',
    scope: 'workspace',
    trust: 'user',
    title: 'UA preset',
    summary: 'Dock UA via browserUserAgent',
    updated: new Date().toISOString(),
    tags: [],
    refs: [],
    supersedes: [],
    path: 'ua-preset.md',
  };
  const line = noteLine(meta);
  assert.ok(line.startsWith('  ua-preset      · preference · '));
  const long = noteLine({ ...meta, summary: 'x'.repeat(400) });
  assert.equal(long.length, 120);
  assert.ok(long.endsWith('…'));
});

test('repoKey: the same repo cloned over ssh and https shares a notes folder', () => {
  assert.equal(
    normalizeRemote('git@github.com:steelburn/beecode.git'),
    normalizeRemote('https://github.com/steelburn/beecode'),
  );
  assert.equal(
    normalizeRemote('https://user:token@github.com/steelburn/beecode.git'),
    'github.com/steelburn/beecode',
  );
});

test('repoKey: a workspace without a git remote still gets a stable key', async () => {
  const cwd = process.cwd();
  const first = await repoKey(cwd);
  const second = await repoKey(cwd);
  assert.equal(first, second);
  assert.equal(first.length, 12);
});
