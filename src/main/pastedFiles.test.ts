import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import test from 'node:test';
import { coercePastedFiles, PASTED_FILE_MAX_BYTES, savePastedFiles } from './pastedFiles';

/** Real bytes on disk: what matters is that the picture lands somewhere attachable. */

const written: string[] = [];

test.after(() => {
  for (const file of written) rmSync(dirname(file), { recursive: true, force: true });
});

function save(files: Parameters<typeof savePastedFiles>[0], stamp: number): string[] {
  const paths = savePastedFiles(files, stamp);
  written.push(...paths);
  return paths;
}

test('a pasted screenshot is written under a name the workspace can keep', () => {
  const png = Buffer.from('fake png bytes').toString('base64');

  const [path] = save([{ name: '', mime: 'image/png', base64: png }], 1700000000000);

  assert.equal(basename(path ?? ''), 'pasted-image.png');
  assert.equal(readFileSync(path ?? '', 'utf8'), 'fake png bytes');
});

test('the clipboard name is kept, without its directories', () => {
  const [path] = save([{ name: '..\\..\\shot.png', mime: 'image/png', base64: 'YQ==' }], 1700000000001);

  assert.equal(basename(path ?? ''), 'shot.png');
});

test('an unknown mime falls back to the name, then to .bin', () => {
  const [named, unnamed] = save(
    [
      { name: 'notes.txt', mime: '', base64: 'YQ==' },
      { name: '', mime: '', base64: 'YQ==' },
    ],
    1700000000002,
  );

  assert.equal(basename(named ?? ''), 'notes.txt');
  assert.equal(basename(unnamed ?? ''), 'pasted-image.bin');
});

test('two unnamed pastes in one call do not overwrite each other', () => {
  const paths = save(
    [
      { name: '', mime: 'image/png', base64: 'YQ==' },
      { name: '', mime: 'image/png', base64: 'Yg==' },
    ],
    1700000000003,
  );

  assert.deepEqual(paths.map((entry) => basename(entry)), ['pasted-image.png', 'pasted-image (2).png']);
  assert.equal(readFileSync(paths[0] ?? '', 'utf8'), 'a');
  assert.equal(readFileSync(paths[1] ?? '', 'utf8'), 'b');
});

test('two pastes of the same picture get separate scratch folders, same name', () => {
  const file = { name: '', mime: 'image/png', base64: 'YQ==' };

  const first = save([file], 1700000000004);
  const second = save([file], 1700000000005);

  assert.equal(basename(first[0] ?? ''), basename(second[0] ?? ''));
  assert.notEqual(dirname(first[0] ?? ''), dirname(second[0] ?? ''));
});

test('nothing pasted writes nothing', () => {
  assert.deepEqual(save([], 1700000000006), []);
});

test('empty bytes are skipped, an oversized paste is refused', () => {
  assert.deepEqual(save([{ name: 'empty.png', mime: 'image/png', base64: '' }], 1700000000007), []);

  const huge = Buffer.alloc(PASTED_FILE_MAX_BYTES + 1).toString('base64');
  assert.throws(
    () => save([{ name: 'huge.png', mime: 'image/png', base64: huge }], 1700000000008),
    /too large/,
  );
});

test('only real pasted files reach the disk', () => {
  assert.deepEqual(coercePastedFiles('nope'), []);
  assert.deepEqual(coercePastedFiles([{ base64: '' }, null, 3, { name: 'a', mime: 'image/png', base64: 'YQ==' }]), [
    { name: 'a', mime: 'image/png', base64: 'YQ==' },
  ]);
  assert.deepEqual(coercePastedFiles([{ name: 5, mime: null, base64: 'YQ==' }]), [
    { name: '', mime: '', base64: 'YQ==' },
  ]);
});

test('a set path stays inside the scratch folder', () => {
  const [path] = save([{ name: 'a/b/c.png', mime: 'image/png', base64: 'YQ==' }], 1700000000009);

  assert.match(path ?? '', /beecode-paste/);
  assert.equal(basename(path ?? ''), 'c.png');
});
