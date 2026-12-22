import assert from 'node:assert/strict';
import test from 'node:test';
import {
  base64Of,
  clipboardFiles,
  partitionAttached,
  pastedPictures,
  splitPastedFiles,
  type ClipboardDataLike,
  type PastedImage,
} from './pasteFiles';
import type { PromptImage } from '../shared/promptImages';

const shot = (name = 'image.png', type = 'image/png', bytes = 'shot') =>
  new File([bytes], name, { type });

/** A clipboard whose files the file system knows, the way Explorer hands them over. */
const withPath = (file: File) => ({ pathsForFiles: () => ['C:\\\\tmp\\\\' + file.name] });

test('the clipboard files come from the item list first, the file list otherwise', () => {
  const item = shot('item.png');
  const listed = shot('listed.png');

  const fromItems = clipboardFiles({
    files: [listed],
    items: [{ kind: 'file', getAsFile: () => item }],
  } satisfies ClipboardDataLike);
  const fromFiles = clipboardFiles({ files: [listed], items: [{ kind: 'string', getAsFile: () => null }] });

  assert.deepEqual(
    fromItems.map((file) => file.name),
    ['item.png'],
  );
  assert.deepEqual(
    fromFiles.map((file) => file.name),
    ['listed.png'],
  );
});

test('plain text carries no file and is left to the composer', () => {
  assert.deepEqual(clipboardFiles({ files: [], items: [{ kind: 'string', getAsFile: () => null }] }), []);
  assert.deepEqual(clipboardFiles(null), []);
});

test('clipboard bytes become the base64 the bridge asks for', () => {
  assert.equal(base64Of(new TextEncoder().encode('hi').buffer as ArrayBuffer), 'aGk=');
  assert.equal(base64Of(new ArrayBuffer(0)), '');
});

test('a copied file keeps its path, a screenshot comes back as bytes', async () => {
  const copied = shot('report.png');
  const pasted = shot('shot.png', 'image/png', 'pixels');

  const split = await splitPastedFiles([copied, pasted], (files) =>
    files.includes(copied) ? ['C:\\\\tmp\\\\report.png'] : [],
  );

  assert.deepEqual(split.paths, ['C:\\\\tmp\\\\report.png']);
  assert.deepEqual(split.bytes, [{ name: 'shot.png', mime: 'image/png', base64: 'cGl4ZWxz' }]);
  assert.deepEqual(split.pictures, [{ mime: 'image/png', data: 'cGl4ZWxz' }]);
});

test('a mime the model cannot see is bytes without pixels', async () => {
  const split = await splitPastedFiles([shot('anim.gif', 'image/gif')], () => []);

  assert.equal(split.bytes.length, 1);
  assert.deepEqual(split.pictures, [undefined]);
});

test('an empty paste yields nothing to write', async () => {
  const empty = new File([''], 'empty.png', { type: 'image/png' });

  const split = await splitPastedFiles([empty], () => []);

  assert.deepEqual(split.bytes, []);
});

test('pictures are keyed by the scratch file they were written to', () => {
  const image: PromptImage = { mime: 'image/png', data: 'cGl4ZWxz' };

  const map = pastedPictures(['scratch/a.png', 'scratch/b.gif'], [image, undefined]);

  assert.deepEqual([...map.keys()], ['scratch/a.png']);
  assert.equal(map.get('scratch/a.png')?.data, 'cGl4ZWxz');
});

test('an imported picture becomes a paste, its file kept beside the pixels', () => {
  const image: PromptImage = { mime: 'image/png', data: 'cGl4ZWxz' };

  const { pastes, plain } = partitionAttached(
    ['scratch/a.png', 'C:\\\\tmp\\\\report.png'],
    ['C:\\\\ws\\\\shot.png', 'C:\\\\tmp\\\\report.png'],
    pastedPictures(['scratch/a.png'], [image]),
    (path) => path.split('\\\\').pop() ?? path,
  );

  assert.deepEqual(plain, ['C:\\\\tmp\\\\report.png']);
  assert.equal(pastes.length, 1);
  assert.deepEqual(pastes[0], { name: 'shot.png', path: 'C:\\\\ws\\\\shot.png', image } satisfies PastedImage);
});

test('nothing is called a picture when the import dropped something', () => {
  const image: PromptImage = { mime: 'image/png', data: 'cGl4ZWxz' };

  const { pastes, plain } = partitionAttached(
    ['scratch/a.png', 'scratch/b.png'],
    ['C:\\\\ws\\\\shot.png'],
    pastedPictures(['scratch/a.png'], [image]),
    (path) => path,
  );

  assert.deepEqual(pastes, []);
  assert.deepEqual(plain, ['C:\\\\ws\\\\shot.png']);
});
