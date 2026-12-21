import assert from 'node:assert/strict';
import test from 'node:test';
import { absoluteInRoot, attachmentLabel, isPathInside, splitReadable } from './attachmentPaths';

test('isPathInside: a folder contains itself and its children, not its siblings', () => {
  assert.equal(isPathInside('/work/demo', '/work/demo'), true);
  assert.equal(isPathInside('/work/demo', '/work/demo/notes/a.txt'), true);
  assert.equal(isPathInside('/work/demo/', '/work/demo/a.txt'), true, 'a trailing separator is noise');
  assert.equal(isPathInside('/work/demo', '/work/demo-two/a.txt'), false, 'a prefix is not a parent');
  assert.equal(isPathInside('/work/demo', '/work'), false);
  assert.equal(isPathInside('', '/work/demo/a.txt'), false, 'an unset root holds nothing');
});

test('isPathInside: Windows paths compare without case, POSIX ones with', () => {
  assert.equal(isPathInside('C:\\work\\demo', 'c:/Work/DEMO/notes.txt'), true);
  assert.equal(isPathInside('c:\\work\\demo', 'C:\\work\\other\\notes.txt'), false);
  assert.equal(isPathInside('/work/demo', '/Work/demo/a.txt'), false);
});

test('splitReadable: a file outside every root is the one that has to be copied in', () => {
  const { readable, outside } = splitReadable(
    ['/work/demo/src/a.ts', '/shared/knowledge/b.md', '/home/me/Downloads/report.pdf'],
    ['/work/demo', '/shared/knowledge'],
  );

  assert.deepEqual(readable, ['/work/demo/src/a.ts', '/shared/knowledge/b.md']);
  assert.deepEqual(outside, ['/home/me/Downloads/report.pdf']);
});

test('splitReadable: no roots at all means nothing is readable', () => {
  const { readable, outside } = splitReadable(['/home/me/a.txt'], ['  ']);

  assert.deepEqual(readable, []);
  assert.deepEqual(outside, ['/home/me/a.txt']);
});

test('splitReadable: a bare file name is left alone — there is nothing to copy', () => {
  const { readable, outside } = splitReadable(['notes.txt'], ['/work/demo']);

  assert.deepEqual(readable, ['notes.txt']);
  assert.deepEqual(outside, []);
});

test('absoluteInRoot: keeps the separator the copy reported', () => {
  assert.equal(absoluteInRoot('/work/demo', 'docs/report.txt'), '/work/demo/docs/report.txt');
  assert.equal(absoluteInRoot('/work/demo/', 'docs/report.txt'), '/work/demo/docs/report.txt');
  assert.equal(absoluteInRoot('C:\\work\\demo', 'docs\\report.txt'), 'C:\\work\\demo\\docs\\report.txt');
  assert.equal(absoluteInRoot('C:\\work\\demo', 'report (2).txt'), 'C:\\work\\demo\\report (2).txt');
  assert.equal(absoluteInRoot('C:\\work\\demo', ''), 'C:\\work\\demo');
});

test('attachmentLabel: the last segment, separators of either kind', () => {
  assert.equal(attachmentLabel('/work/demo/notes.txt'), 'notes.txt');
  assert.equal(attachmentLabel('C:\\work\\demo\\notes.txt'), 'notes.txt');
  assert.equal(attachmentLabel('notes.txt'), 'notes.txt');
});
