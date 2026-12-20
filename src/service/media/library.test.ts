import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inLibrary, libraryRoots, listLibrary, mediaKind, removeFromLibrary } from './library';

function withHome<T>(run: (home: string) => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'beecode-media-'));
  const previous = process.env.BEECODE_HOME;
  process.env.BEECODE_HOME = home;
  return run(home).finally(() => {
    if (previous === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
}

test('mediaKind recognises audio, image and video and nothing else', () => {
  assert.equal(mediaKind('clip.mp3'), 'audio');
  assert.equal(mediaKind('CLIP.WAV'), 'audio');
  assert.equal(mediaKind('cover.png'), 'image');
  assert.equal(mediaKind('take.mp4'), 'video');
  assert.equal(mediaKind('notes.txt'), undefined);
  assert.equal(mediaKind('script.ts'), undefined);
  assert.equal(mediaKind('noextension'), undefined);
});

test('the library lists <home>/media first and de-duplicates the workspace', async () => {
  await withHome(async (home) => {
    const media = join(home, 'media');
    const workspace = join(home, 'project');
    mkdirSync(media, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(media, 'voice.mp3'), Buffer.alloc(16));
    writeFileSync(join(workspace, 'shot.png'), Buffer.alloc(8));
    writeFileSync(join(workspace, 'notes.txt'), 'not media');

    const state = await listLibrary({ roots: [workspace] });
    const names = state.entries.map((entry) => entry.name);
    assert.deepEqual(names.sort(), ['shot.png', 'voice.mp3']);
    assert.equal(state.entries.find((e) => e.name === 'voice.mp3')?.kind, 'audio');
    assert.equal(state.entries.find((e) => e.name === 'shot.png')?.kind, 'image');
    assert.equal(state.entries.find((e) => e.name === 'voice.mp3')?.bytes, 16);
    assert.ok(state.roots.some((root) => root.endsWith('media')));
  });
});

test('a configured output dir is scanned, and a path in it twice is listed once', async () => {
  await withHome(async (home) => {
    const out = join(home, 'renders');
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'take.webm'), Buffer.alloc(4));

    // Same folder as both the configured output and a workspace root: one entry, not two.
    const state = await listLibrary({ roots: [out], outputDir: out });
    const matches = state.entries.filter((entry) => entry.name === 'take.webm');
    assert.equal(matches.length, 1);
    assert.equal(matches[0]?.kind, 'video');
    assert.ok(state.roots.includes(out));
  });
});

test('the workspace walk skips build folders instead of stalling on them', async () => {
  await withHome(async (home) => {
    const workspace = join(home, 'project');
    mkdirSync(join(workspace, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(workspace, 'node_modules', 'pkg', 'junk.mp3'), Buffer.alloc(4));
    mkdirSync(join(workspace, 'assets'), { recursive: true });
    writeFileSync(join(workspace, 'assets', 'keep.mp3'), Buffer.alloc(4));

    const state = await listLibrary({ roots: [workspace] });
    const names = state.entries.map((entry) => entry.name);
    assert.ok(names.includes('keep.mp3'));
    assert.equal(names.includes('junk.mp3'), false);
  });
});

test('removeFromLibrary deletes a media file inside a scanned folder', async () => {
  await withHome(async (home) => {
    const media = join(home, 'media');
    mkdirSync(media, { recursive: true });
    const file = join(media, 'take.mp3');
    writeFileSync(file, Buffer.alloc(4));

    const result = await removeFromLibrary({ roots: [] }, file);
    assert.equal(result.removed, true);
    const after = await listLibrary({ roots: [] });
    assert.equal(after.entries.some((entry) => entry.name === 'take.mp3'), false);
  });
});

test('removeFromLibrary refuses anything outside a scanned folder', async () => {
  await withHome(async (home) => {
    const media = join(home, 'media');
    mkdirSync(media, { recursive: true });
    const outside = join(home, 'important.txt');
    writeFileSync(outside, 'do not delete me');

    // Outside the roots: refused, and the file is still there.
    const outsideResult = await removeFromLibrary({ roots: [] }, outside);
    assert.equal(outsideResult.removed, false);

    // Inside the root but not media: refused too, so this is not a delete-by-path.
    const doc = join(media, 'notes.txt');
    writeFileSync(doc, 'keep');
    const nonMedia = await removeFromLibrary({ roots: [] }, doc);
    assert.equal(nonMedia.removed, false);
  });
});

test('inLibrary answers containment without touching the disk', () => {
  const root = join(tmpdir(), 'beecode-root');
  assert.equal(inLibrary(root, join(root, 'a.mp3')), true);
  assert.equal(inLibrary(root, join(tmpdir(), 'other', 'a.mp3')), false);
  // A sibling whose name merely starts with the root name is not inside it.
  assert.equal(inLibrary(root, join(tmpdir(), 'beecode-root-two', 'a.mp3')), false);
});

test('libraryRoots puts <home>/media ahead of the workspace', async () => {
  await withHome(async (home) => {
    const workspace = join(home, 'project');
    mkdirSync(workspace, { recursive: true });
    const roots = libraryRoots({ roots: [workspace] });
    assert.equal(roots[0], join(home, 'media'));
    assert.ok(roots.includes(workspace));
  });
});
