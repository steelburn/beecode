import assert from 'node:assert/strict';
import test from 'node:test';
import { decorateCopyables, tableToTsv } from './copyables';
import { el, installFakeDocument } from './testDom';
import type { FakeElement } from './testDom';

/**
 * Copy controls on a rendered message: a code block gets a bar naming it and a Copy button, a
 * table gets its tab-separated form, a figure gets a picture control, and the whole message
 * gets one control of its own — and running the pass again adds nothing.
 *
 * `decorateCopyables` walks markup with `querySelectorAll` / `closest` / `classList`, so the
 * fake document below implements that slice of the DOM. Copying itself (canvas, SVG
 * rasterization, the clipboard) is not reachable without a browser and is not exercised here.
 */

installFakeDocument();

/** A rendered message: `.body` inside the message wrapper, as `buildEntry` builds it. */
function messageWith(...blocks: FakeElement[]): { root: FakeElement; body: FakeElement } {
  const root = el('div', { class: 'entry' });
  const body = el('div', { class: 'body' });
  body.append(...blocks);
  root.append(body);
  return { root, body };
}

test('a table becomes tab-separated rows a spreadsheet takes without a dialog', () => {
  assert.equal(tableToTsv([['Name', 'Bytes'], ['cat.png', '102400']]), 'Name\tBytes\ncat.png\t102400');
  assert.equal(
    tableToTsv([['a\nb', '  spaced  ']]),
    'a b\tspaced',
    'a newline inside a cell is flattened, so the row count stays honest',
  );
});

test('a code block gains a bar naming it and a Copy button, and the text stays intact', () => {
  const code = 'const a = 1;\nconst b = 2;';
  const { root, body } = messageWith(el('pre', { class: 'md-pre', dataset: { lang: 'text' }, text: code }));

  decorateCopyables(root as unknown as HTMLElement);

  const block = body.querySelector('.copy-block');
  assert.ok(block, 'the block is wrapped so the bar scrolls with it');
  assert.equal(block.querySelector('.copy-kind')?.textContent, 'text', 'the bar names the language');
  const button = block.querySelector('.copy-btn');
  assert.ok(button, 'a Copy button sits in the bar');
  assert.equal(button.title, 'Copy 2 lines to the clipboard');
  assert.ok(button.listeners.includes('click'), 'the button is wired to copy');
  assert.equal(block.querySelector('pre')?.textContent, code, 'the code itself is untouched');
});

test('a fence with no language is labelled output rather than left blank', () => {
  const { root, body } = messageWith(el('pre', { class: 'md-pre', text: 'done in 3.2s' }));

  decorateCopyables(root as unknown as HTMLElement);

  assert.equal(body.querySelector('.copy-kind')?.textContent, 'output');
});

test('a ui fence that did not render says so on its bar', () => {
  const { root, body } = messageWith(
    el('pre', { class: 'md-pre', dataset: { lang: 'ui', uiFailed: '1' }, text: 'root = True' }),
  );

  decorateCopyables(root as unknown as HTMLElement);

  const kind = body.querySelector('.copy-kind');
  assert.equal(kind?.querySelector('.copy-kind-note')?.textContent, 'not rendered');
  assert.ok(kind?.textContent?.startsWith('ui'), 'the bar still names the fence');

  // A fence that is merely still streaming is not a failure and carries no note.
  const streaming = messageWith(
    el('pre', { class: 'md-pre', dataset: { lang: 'ui' }, text: 'root = True' }),
  );
  decorateCopyables(streaming.root as unknown as HTMLElement);
  assert.equal(streaming.body.querySelector('.copy-kind-note'), null);
});

test('an empty block gets no control — there is nothing to copy', () => {
  const { root, body } = messageWith(el('pre', { class: 'md-pre', text: '   ' }));

  decorateCopyables(root as unknown as HTMLElement);

  assert.equal(body.querySelector('.copy-block'), null);
});

test('a table gets its own Copy table control', () => {
  const table = el('table');
  const tbody = el('tbody');
  const row = el('tr');
  row.append(el('td', { text: 'cat.png' }), el('td', { text: '102400' }));
  tbody.append(row);
  table.append(tbody);
  const { root, body } = messageWith(table);

  decorateCopyables(root as unknown as HTMLElement);

  const block = body.querySelector('.copy-block');
  assert.ok(block, 'the table is wrapped');
  assert.equal(block.querySelector('.copy-kind')?.textContent, 'table');
  assert.equal(block.querySelector('.copy-btn')?.textContent?.trim(), 'Copy table');
});

test('a figure holding a picture is copyable as a PNG, and its caption is not dressed twice', () => {
  const figure = el('figure', { class: 'media-block' });
  figure.append(el('img', { class: 'media-img' }), el('figcaption', { text: 'a cat as a chicken' }));
  const { root } = messageWith(figure);

  decorateCopyables(root as unknown as HTMLElement);

  assert.ok(figure.classList.contains('copy-figure'), 'the figure is marked as dressed');
  assert.equal(figure.querySelector('.copy-kind')?.textContent, 'image');
  assert.ok(figure.querySelector('.copy-btn'), 'a picture control sits on the figure');
  assert.equal(figure.querySelector('.copy-block'), null, 'a figure is not also wrapped as a block');
});

test('a chart or diagram figure names itself for what it is', () => {
  const chart = el('figure', { class: 'chart-block' });
  chart.append(el('svg'));
  const diagram = el('figure', { class: 'diagram-block' });
  diagram.append(el('svg'));
  const { root } = messageWith(chart, diagram);

  decorateCopyables(root as unknown as HTMLElement);

  assert.equal(chart.querySelector('.copy-kind')?.textContent, 'chart');
  assert.equal(diagram.querySelector('.copy-kind')?.textContent, 'diagram');
});

test('a pre inside a figure does not grow a bar of its own', () => {
  const figure = el('figure', { class: 'media-block' });
  figure.append(el('pre', { text: 'Error: could not render the diagram' }));
  const { root, body } = messageWith(figure);

  decorateCopyables(root as unknown as HTMLElement);

  assert.equal(body.querySelectorAll('.copy-block').length, 0, 'the figure owns the block');
});

test('the whole message is copyable as Markdown', () => {
  const { root, body } = messageWith(el('pre', { class: 'md-pre', text: 'x' }));
  body.append(el('p', { text: 'Here is the prompt.' }));

  decorateCopyables(root as unknown as HTMLElement, { source: '# Task\n\nHere is the prompt.' });

  const row = root.querySelector('.msg-copy-row');
  assert.ok(row, 'a message-row control is appended');
  assert.equal(row.querySelector('.copy-btn')?.textContent?.trim(), 'Copy message');
});

test('a message with no text gets no message control', () => {
  const { root } = messageWith();

  decorateCopyables(root as unknown as HTMLElement, { source: '   ' });

  assert.equal(root.querySelector('.msg-copy-row'), null);
});

test('the pass is re-runnable, so a streaming message never stacks duplicate controls', () => {
  const { root, body } = messageWith(el('pre', { class: 'md-pre', dataset: { lang: 'ts' }, text: 'const a = 1;' }));
  const source = 'const a = 1;';

  decorateCopyables(root as unknown as HTMLElement, { source });
  decorateCopyables(root as unknown as HTMLElement, { source });

  assert.equal(body.querySelectorAll('.copy-block').length, 1);
  assert.equal(body.querySelectorAll('.copy-bar').length, 1);
  assert.equal(body.querySelectorAll('.copy-btn').length, 1);
  assert.equal(root.querySelectorAll('.msg-copy-row').length, 1);
});

test('a control paints an icon and keeps its words as the spoken name only', () => {
  const { root, body } = messageWith(el('pre', { class: 'md-pre', dataset: { lang: 'ts' }, text: 'const a = 1;' }));

  decorateCopyables(root as unknown as HTMLElement, { source: 'const a = 1;' });

  const blockButton = body.querySelector('.copy-bar')?.querySelector('.copy-btn');
  const messageButton = root.querySelector('.msg-copy-row')?.querySelector('.copy-btn');
  for (const button of [blockButton, messageButton]) {
    assert.ok(button, 'both controls were built');
    assert.match(button.querySelector('.copy-glyph')?.innerHTML ?? '', /^<svg /, 'what is drawn is a glyph');
    assert.ok(button.querySelector('.copy-label'), 'the label outlives the icon so it can be announced');
  }

  // The glyph itself is never text: the button reads as one square, not as a word.
  assert.equal(blockButton?.querySelector('.copy-glyph')?.textContent, '');
  assert.equal(body.querySelector('.copy-bar')?.querySelector('.copy-label')?.textContent, 'Copy code');
  assert.equal(root.querySelector('.msg-copy-row')?.querySelector('.copy-label')?.textContent, 'Copy message');
});
