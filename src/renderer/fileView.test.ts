import assert from 'node:assert/strict';
import test from 'node:test';
import type { FsFile } from '../shared/protocol';
import { canShowFile, formatDuration, hasSourceView, kindLabel, viewerKind } from './fileView';

function file(name: string, overrides: Partial<FsFile> = {}): FsFile {
  return { path: `/tmp/${name}`, name, size: 4, truncated: false, binary: true, text: '', ...overrides };
}

test('audio and video files get their own viewer kind', () => {
  assert.equal(viewerKind('take.mp3'), 'audio');
  assert.equal(viewerKind('TAKE.WAV'), 'audio');
  assert.equal(viewerKind('clip.mp4'), 'video');
  assert.equal(viewerKind('clip.webm'), 'video');
  assert.equal(viewerKind('notes.txt'), 'text');
  assert.equal(viewerKind('noextension'), 'text');
});

test('a player kind has no source toggle, so the file is shown one way', () => {
  assert.equal(hasSourceView('audio'), false);
  assert.equal(hasSourceView('video'), false);
  assert.equal(hasSourceView('markdown'), true);
});

test('a player kind is labelled as such', () => {
  assert.notEqual(kindLabel('audio'), kindLabel('video'));
});

test('a binary media file is still worth showing, a binary blob is not', () => {
  // Playback needs no conversion, so `binary: true` is fine for media.
  assert.equal(canShowFile(file('take.mp3')), true);
  assert.equal(canShowFile(file('clip.mp4')), true);
  // An unknown binary type has no viewer to open it.
  assert.equal(canShowFile(file('archive.bin')), false);
});

test('durations read as a clock, not a float', () => {
  assert.equal(formatDuration(0), '0:00');
  assert.equal(formatDuration(9.4), '0:09');
  assert.equal(formatDuration(65), '1:05');
  assert.equal(formatDuration(3599), '59:59');
  assert.equal(formatDuration(3600), '1:00:00');
  assert.equal(formatDuration(-5), '0:00');
});
