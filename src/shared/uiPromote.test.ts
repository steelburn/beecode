import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fenceTitle,
  fenceToDocument,
  openPromotableFence,
  promotableFences,
  stripFences,
} from './slateFence';

function widget(rows: number): string {
  const pairs = Array.from({ length: rows }, (_, i) => `  ["file-${i}.ts", "+${i}"],`);
  return ['```ui', 'root = Table(["File", "Change"], [', ...pairs, '])', '```'].join('\n');
}

test('a long ui fence is promotable; a short one is not', () => {
  const long = widget(40);
  const blocks = promotableFences(`prose\n\n${long}\n`);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]?.info, 'ui');
  assert.equal(promotableFences('```ui\nroot = Callout("short")\n```\n').length, 0);
});

test('a ui block that is still streaming is not promotable yet', () => {
  const open = ['```ui', 'root = Table(["a"], ["x"], ['].join('\n') + '\n' + '["x"],\n'.repeat(40);
  assert.equal(promotableFences(open).length, 0);
  assert.equal(openPromotableFence(open)?.info, 'ui');
});

test('fenceToDocument compiles a ui block into a plain html slate', () => {
  const block = promotableFences(widget(40))[0];
  assert.ok(block);
  const document = fenceToDocument(block, 'UI widget');
  assert.equal(document.kind, 'html');
  assert.match(document.content, /^<!doctype html>/);
  assert.match(document.content, /<figure class="ui-block" data-ui="1">/);
  assert.match(document.content, /<td>file-0\.ts<\/td>/);
  assert.ok(!document.content.includes('```'));
  assert.ok(!document.content.includes('<script'));
});

test('fenceTitle names a ui block instead of guessing from markup it does not have', () => {
  const block = promotableFences(widget(40))[0];
  assert.ok(block);
  assert.equal(fenceTitle(block), 'UI widget');
});

test('a widget that does not compile never becomes a slate', () => {
  const block = { info: 'ui' as const, content: 'root = Nope()', lines: 1, start: 0, end: 10, closed: true };
  assert.throws(() => fenceToDocument(block, 'UI widget'), /unknown component "Nope"/);
});

test('html and svg keep their own document shapes', () => {
  const html = { info: 'html' as const, content: '<p>hi</p>', lines: 1, start: 0, end: 10, closed: true };
  assert.deepEqual(fenceToDocument(html, 'Page'), { kind: 'html', content: '<p>hi</p>\n' });
  // An SVG fragment is wrapped in an HTML page too — the slate renderer is an HTML viewer.
  const svg = { info: 'svg' as const, content: '<svg></svg>', lines: 1, start: 0, end: 10, closed: true };
  assert.equal(fenceToDocument(svg, 'Image').kind, 'html');
});

test('stripFences removes a promoted widget block and keeps the prose', () => {
  const long = widget(40);
  const text = `Here is the grid:\n\n${long}\n\nThat is all.`;
  const blocks = promotableFences(text);
  const stripped = stripFences(text, blocks);
  assert.ok(!stripped.includes('root = Table'));
  assert.match(stripped, /Here is the grid:/);
  assert.match(stripped, /That is all\./);
});

const CHOICE = ['```ui', 'root = Choice("Ship it?", ["Yes", "No"])', '```'].join('\n');

test('a short ui fence that asks the reader is promotable anyway', () => {
  const blocks = promotableFences(CHOICE);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].info, 'ui');
  // Far below the length that lifts a display block: the form is the reason it moves.
  assert.ok(blocks[0].lines < 5);
});

test('a promoted form widget is a live page that carries its form', () => {
  const [block] = promotableFences(CHOICE);
  const document = fenceToDocument(block, 'Ship it?');
  assert.equal(document.kind, 'html');
  assert.equal(document.live, true);
  assert.deepEqual(document.submit, {
    fields: [
      { name: 'choice', type: 'select', label: 'Ship it?', options: ['Yes', 'No'], required: true },
    ],
  });
  // The runtime travels with the page; nothing else would post the answer back.
  assert.ok(document.content.includes('<script'));
});

test('a promoted display widget stays an inert page', () => {
  const [block] = promotableFences(widget(40));
  const document = fenceToDocument(block, 'Changes');
  assert.equal(document.submit, undefined);
  assert.equal(document.live, undefined);
  assert.ok(!document.content.includes('<script'));
});
