import assert from 'node:assert/strict';
import test from 'node:test';
import { renderMarkdown } from './dom';
import { renderUiFence } from './uiFence';

const WIDGET = ['```ui', 'root = Callout("2 files changed", tone="ok")', '```'].join('\n');

test('renderUiFence paints a closed fence as a widget', () => {
  const result = renderUiFence('root = Callout("hi")');
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.match(result.html, /<figure class="ui-block" data-ui="1">/);
});

test('renderMarkdown paints a closed ui fence and leaves no code block behind', () => {
  const html = renderMarkdown(WIDGET);
  assert.match(html, /<figure class="ui-block" data-ui="1">/);
  assert.match(html, /<p>2 files changed<\/p>/);
  assert.ok(!html.includes('md-pre'));
  assert.ok(!html.includes('ui-error'));
});

test('a ui fence still streaming stays the code block it already was', () => {
  const html = renderMarkdown(['```ui', 'root = Stack([', '  Callout("half written")'].join('\n'));
  assert.match(html, /<pre class="md-pre" data-lang="ui"><code>/);
  assert.ok(!html.includes('data-ui-failed'), 'a fence still being written has not failed');
  assert.ok(!html.includes('ui-block'));
  assert.ok(!html.includes('ui-error'));
});

test('a ui fence that does not compile keeps its source and shows the reason', () => {
  const html = renderMarkdown(['```ui', 'root = Sparkle("x")', '```'].join('\n'));
  assert.match(html, /<pre class="md-pre" data-lang="ui" data-ui-failed="1"><code>root = Sparkle\(&quot;x&quot;\)<\/code><\/pre>/);
  assert.match(html, /<p class="ui-error">line 1: unknown component &quot;Sparkle&quot;/);
  assert.ok(!html.includes('ui-block'));
});

test('a failed widget shows an escaped error, never markup from the source', () => {
  const html = renderMarkdown(['```ui', 'root = Callout("<img src=x onerror=alert(1)>", tone="loud")', '```'].join('\n'));
  assert.ok(!html.includes('<img'));
  assert.match(html, /ui-error/);
});

test('prose around a widget still renders, and a second fence is handled the same way', () => {
  const html = renderMarkdown(
    ['Before.', '', WIDGET, '', 'Between.', '', '```ui', 'root = List(["a", "b"])', '```', '', 'After.'].join(
      '\n',
    ),
  );
  assert.equal(html.match(/class="ui-block"/g)?.length, 2);
  assert.match(html, /<p class="md-p">Before\.<\/p>/);
  assert.match(html, /<p class="md-p">Between\.<\/p>/);
  assert.match(html, /<p class="md-p">After\.<\/p>/);
  assert.match(html, /<ul><li>a<\/li><li>b<\/li><\/ul>/);
});

test('a ui fence never reaches an html slate through the markdown path', () => {
  const html = renderMarkdown(['```ui', 'root = Callout("x")', '```'].join('\n'));
  assert.ok(!/<script|onerror=/.test(html));
});

test('a widget that collects input is refused in the transcript', () => {
  const html = renderMarkdown(['```ui', 'root = Choice("Ship it?", ["Yes", "No"])', '```'].join('\n'));
  // The transcript can paint a widget but cannot post anything back, so the fence stays
  // a refusal that names the place it can run instead.
  assert.match(html, /only a slate can send it/);
  assert.ok(!html.includes('<form'));
  assert.ok(!html.includes('<input'));
});
