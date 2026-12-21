import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { importAttachments } from './workspaceFiles';

/** Real files: the whole point of the module is which path the prompt ends up carrying. */

const root = mkdtempSync(join(tmpdir(), 'beecode-attach-'));
const shelf = mkdtempSync(join(tmpdir(), 'beecode-attach-shelf-'));
const elsewhere = mkdtempSync(join(tmpdir(), 'beecode-attach-src-'));
mkdirSync(join(root, 'src'));

test.after(() => {
  for (const dir of [root, shelf, elsewhere]) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('a file from outside the workspace is attached as its copy inside it', async () => {
  const source = join(elsewhere, 'handout.pdf');
  writeFileSync(source, 'pdf');

  const result = await importAttachments([source], root);

  const copy = join(root, 'handout.pdf');
  assert.deepEqual(result.attachments, [copy]);
  assert.deepEqual(result.copied, [{ from: source, to: copy, reused: false }]);
  assert.deepEqual(result.problems, []);
  assert.equal(readFileSync(copy, 'utf8'), 'pdf');
});

test('a file already inside the workspace is left exactly where it is', async () => {
  const source = join(root, 'src', 'app.ts');
  writeFileSync(source, 'code');

  const result = await importAttachments([source], root);

  assert.deepEqual(result.attachments, [source]);
  assert.deepEqual(result.copied, []);
  assert.deepEqual(result.problems, []);
});

test('a file on a knowledge shelf is readable as it stands', async () => {
  const source = join(shelf, 'reference.md');
  writeFileSync(source, '# ref');

  const result = await importAttachments([source], root, [shelf]);

  assert.deepEqual(result.attachments, [source]);
  assert.deepEqual(result.copied, []);
  assert.equal(existsSync(join(root, 'reference.md')), false, 'nothing was copied for it');
});

test('the same outside file attached twice reuses one copy', async () => {
  const source = join(elsewhere, 'spec.txt');
  writeFileSync(source, 'v1');

  const first = await importAttachments([source], root);
  const second = await importAttachments([source], root);

  assert.deepEqual(second.attachments, first.attachments);
  assert.deepEqual(second.copied, [{ from: source, to: join(root, 'spec.txt'), reused: true }]);
  assert.equal(existsSync(join(root, 'spec (2).txt')), false);
});

test('a changed outside file gets its own copy instead of overwriting the old one', async () => {
  const source = join(elsewhere, 'changing.txt');
  writeFileSync(source, 'first');
  await importAttachments([source], root);

  writeFileSync(source, 'second');
  const result = await importAttachments([source], root);

  assert.deepEqual(result.attachments, [join(root, 'changing (2).txt')]);
  assert.equal(readFileSync(join(root, 'changing (2).txt'), 'utf8'), 'second');
  assert.equal(readFileSync(join(root, 'changing.txt'), 'utf8'), 'first', 'the earlier copy is untouched');
});

test('order is kept and mixed batches only move what has to move', async () => {
  const inside = join(root, 'src', 'kept.ts');
  writeFileSync(inside, 'code');
  const away = join(elsewhere, 'mixed.md');
  writeFileSync(away, 'doc');

  const result = await importAttachments([inside, away], root);

  assert.deepEqual(result.attachments, [inside, join(root, 'mixed.md')]);
  assert.equal(result.copied.length, 1);
});

test('without a workspace folder the path is attached as it came, with the reason', async () => {
  const source = join(elsewhere, 'orphan.txt');
  writeFileSync(source, 'x');

  const result = await importAttachments([source], '   ');

  assert.deepEqual(result.attachments, [source]);
  assert.deepEqual(result.copied, []);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0]?.error ?? '', /no workspace folder is set/);
});

test('a path that cannot be copied is still attached, with the reason', async () => {
  const gone = join(elsewhere, 'never-written.txt');

  const result = await importAttachments([gone], root);

  assert.deepEqual(result.attachments, [gone]);
  assert.deepEqual(result.copied, []);
  assert.match(result.problems[0]?.error ?? '', /no such file or folder/);
});
