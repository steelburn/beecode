import assert from 'node:assert/strict';
import test from 'node:test';
import { renderMarkdown } from './dom';

test('renderMarkdown escapes raw html so model output cannot inject markup', () => {
  const html = renderMarkdown('<img src=x onerror="alert(1)">');
  assert.match(html, /&lt;img/);
  assert.ok(!html.includes('<img'));
});

test('renderMarkdown renders headings, rules and emphasis', () => {
  const html = renderMarkdown('# Title\n\n---\n\nSome **bold**, *italic* and ~~gone~~ text.');
  assert.match(html, /<h1 class="md-heading">Title<\/h1>/);
  assert.match(html, /<hr class="md-hr"\/>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<em>italic<\/em>/);
  assert.match(html, /<del>gone<\/del>/);
});

test('renderMarkdown nests ordered and unordered lists', () => {
  const html = renderMarkdown('- one\n  - nested\n- two\n\n1. first\n2. second');
  assert.match(html, /<ul class="md-list"><li>one<ul class="md-list"><li>nested<\/li><\/ul><\/li><li>two<\/li><\/ul>/);
  assert.match(html, /<ol class="md-list"><li>first<\/li><li>second<\/li><\/ol>/);
});

test('renderMarkdown renders a GFM table with alignment', () => {
  const html = renderMarkdown('| Tool | Calls |\n| --- | ---: |\n| shell | 3 |');
  assert.match(html, /<table class="md-table">/);
  assert.match(html, /<th style="text-align:right">Calls<\/th>/);
  assert.match(html, /<td style="text-align:left">shell<\/td>/);
});

test('renderMarkdown labels code fences and leaves their content unformatted', () => {
  const html = renderMarkdown('```ts\nconst a = **not bold**;\n```');
  assert.match(html, /<pre class="md-pre" data-lang="ts"><code>/);
  assert.match(html, /\*\*not bold\*\*/);
  assert.ok(!html.includes('<strong>'));
});

test('renderMarkdown keeps inline code literal and only links safe schemes', () => {
  const html = renderMarkdown('Use `**x**` and [docs](https://example.com/a?b=1&c=2) or [bad](javascript:alert(1)).');
  assert.match(html, /<code>\*\*x\*\*<\/code>/);
  assert.match(html, /<a href="https:\/\/example.com\/a\?b=1&amp;c=2" target="_blank" rel="noreferrer noopener">docs<\/a>/);
  assert.ok(!html.includes('href="javascript:'));
});

test('renderMarkdown turns a chart fence into a chart figure', () => {
  const html = renderMarkdown('```chart\n{"labels":["a","b"],"values":[1,2]}\n```');
  assert.match(html, /<figure class="chart-block">/);
  assert.ok(!html.includes('<pre'), 'the chart spec must not also be shown as code');
});

test('renderMarkdown keeps a soft line break so user messages show their newlines', () => {
  const html = renderMarkdown('first line\nsecond line');
  assert.match(html, /<p class="md-p">first line<br\/>second line<\/p>/);
});

test('renderMarkdown renders a blockquote and a still-streaming code fence', () => {
  const quote = renderMarkdown('> quoted **line**');
  assert.match(quote, /<blockquote class="md-quote">quoted <strong>line<\/strong><\/blockquote>/);
  const streaming = renderMarkdown('```js\nconst x = 1;');
  assert.match(streaming, /<pre class="md-pre" data-lang="js"><code>const x = 1;<\/code><\/pre>/);
});


/** A real 1×1 PNG: its header is what the size caption is read from. */
const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

test('renderMarkdown draws mermaid, svg and raster fences instead of printing them', () => {
  const diagram = renderMarkdown('```mermaid\nflowchart LR\n  A[Ask] --> B[Answer]\n```');
  assert.match(diagram, /<figure class="diagram-block"><figcaption>flowchart<\/figcaption>/);
  assert.match(diagram, /<svg class="diagram-svg"/);
  assert.ok(!diagram.includes('md-pre'), 'a drawn diagram is not also listed as code');

  // `graph` is both a chart alias and a Mermaid header: the first line decides.
  const mermaidGraph = renderMarkdown('```graph\ngraph TD\n  A --> B\n```');
  assert.match(mermaidGraph, /class="diagram-svg"/);
  const chartGraph = renderMarkdown('```graph\n{ "type": "bar", "labels": ["a"], "values": [1] }\n```');
  assert.match(chartGraph, /class="chart-block"/);

  const svg = renderMarkdown('```svg\n<svg viewBox="0 0 10 10"><rect width="10" height="10" /></svg>\n```');
  assert.match(svg, /<figure class="media-block media-svg">/);
  assert.match(svg, /src="data:image\/svg\+xml;charset=utf-8,/);
  assert.ok(!svg.includes('<rect'), 'the drawing ships as a data URL, not as markup');

  const png = renderMarkdown('```png\n' + PNG_1X1 + '\n```');
  assert.match(png, /<figure class="media-block media-raster">/);
  assert.match(png, /<figcaption>PNG · 1×1<\/figcaption>/);
});

test('renderMarkdown shows an inline data image and leaves a remote image as text', () => {
  const inline = renderMarkdown('before ![shot](data:image/png;base64,' + PNG_1X1 + ') after');
  assert.match(inline, /class="media-img media-img-inline"/);
  assert.match(inline, /alt="shot"/);
  assert.ok(!renderMarkdown('![shot](https://example.com/a.png)').includes('<img'));
});
