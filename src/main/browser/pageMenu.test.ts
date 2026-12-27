import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pageMenuItems, type PageMenuInput, type PageMenuRow } from './pageMenu';

const input = (patch: Partial<PageMenuInput> = {}): PageMenuInput => ({
  linkURL: '',
  mediaType: '',
  hasSelection: false,
  isEditable: false,
  canGoBack: false,
  canGoForward: false,
  ...patch,
});

const slots = (rows: PageMenuRow[]) => rows.map((row) => (row.kind === 'separator' ? '---' : row.label));

test('a bare right-click on a page offers navigation only, and Back/Forward grey out', () => {
  const rows = pageMenuItems(input());
  assert.deepEqual(slots(rows), ['Back', 'Forward', 'Reload']);
  assert.deepEqual(
    rows.map((row) => (row.kind === 'item' ? row.enabled : null)),
    [false, false, true],
  );
});

test('a link adds the two link rows above navigation, with no separator left dangling', () => {
  assert.deepEqual(slots(pageMenuItems(input({ linkURL: 'https://example.test/a' }))), [
    'Open link in new tab',
    'Copy link address',
    '---',
    'Back',
    'Forward',
    'Reload',
  ]);
});

test('an image adds Copy image, and a link on that image keeps both groups', () => {
  assert.deepEqual(slots(pageMenuItems(input({ mediaType: 'image' }))), [
    'Copy image',
    '---',
    'Back',
    'Forward',
    'Reload',
  ]);
  assert.deepEqual(slots(pageMenuItems(input({ mediaType: 'image', linkURL: 'https://example.test/a' }))), [
    'Open link in new tab',
    'Copy link address',
    '---',
    'Copy image',
    '---',
    'Back',
    'Forward',
    'Reload',
  ]);
});

test('a selection offers Copy alone; Cut needs an editable field', () => {
  assert.deepEqual(slots(pageMenuItems(input({ hasSelection: true }))), [
    'Copy',
    '---',
    'Back',
    'Forward',
    'Reload',
  ]);
  assert.deepEqual(slots(pageMenuItems(input({ hasSelection: true, isEditable: true }))), [
    'Cut',
    'Copy',
    'Paste',
    'Select all',
    '---',
    'Back',
    'Forward',
    'Reload',
  ]);
});

test('an empty field offers Paste and Select all but neither Cut nor Copy', () => {
  assert.deepEqual(slots(pageMenuItems(input({ isEditable: true }))), [
    'Paste',
    'Select all',
    '---',
    'Back',
    'Forward',
    'Reload',
  ]);
});

test('no row is ever disabled except the two history steps', () => {
  const rows = pageMenuItems(input({ isEditable: true, hasSelection: true, linkURL: 'https://x.test', mediaType: 'image' }));
  const off = rows.flatMap((row) => (row.kind === 'item' && !row.enabled ? [row.label] : []));
  assert.deepEqual(off, ['Back', 'Forward']);
});
