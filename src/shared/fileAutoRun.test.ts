import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_FILESYSTEM_AUTORUN } from './defaults';
import { autoRunPatternRefusal, autoRunRefusal } from './fileAutoRun';

test('the shipped filesystem.autoRun globs are accepted, all of them', () => {
  assert.deepEqual(DEFAULT_FILESYSTEM_AUTORUN, ['.beecode/tmp/**', '.beecode/slates/**', 'docs/**']);
  for (const pattern of DEFAULT_FILESYSTEM_AUTORUN) {
    assert.equal(autoRunPatternRefusal(pattern), undefined, pattern);
  }
  assert.equal(autoRunRefusal(DEFAULT_FILESYSTEM_AUTORUN), undefined);
  assert.equal(autoRunRefusal([]), undefined);
});

test('a glob that could leave the workspace is refused however it is written', () => {
  for (const pattern of ['/etc/**', 'C:\\Users\\me\\**', '\\\\server\\share\\**']) {
    assert.match(autoRunPatternRefusal(pattern) ?? '', /absolute path/, pattern);
  }
  for (const pattern of ['../outside/**', '.beecode/../../x/**', 'a\\..\\b', '..']) {
    assert.match(autoRunPatternRefusal(pattern) ?? '', /\.\./, pattern);
  }
});

test('a glob that would match every path is refused', () => {
  for (const pattern of ['**', '**/*', '*', '**/**', '*/*', '']) {
    assert.ok(autoRunPatternRefusal(pattern), pattern);
  }
});

test('a glob that names one folder and what is under it stays usable', () => {
  for (const pattern of ['.beecode/tmp/**', '.beecode/tmp/*.py', 'notes.md', 'build/out']) {
    assert.equal(autoRunPatternRefusal(pattern), undefined, pattern);
  }
});

test('a list is refused for its first offending pattern', () => {
  const refused = autoRunRefusal(['.beecode/tmp/**', '../escape/**', '**']);
  assert.match(refused ?? '', /\.\./);
});
