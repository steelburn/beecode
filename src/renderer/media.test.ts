import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeBase64,
  extractSvg,
  inlineImage,
  isRasterLanguage,
  parseRaster,
  renderRasterFrame,
  renderSvgFrame,
} from './media';

/** A real 1×1 PNG — the header is what the dimension reader looks at. */
const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

test('decodeBase64 round trips bytes and rejects non-base64 text', () => {
  assert.deepEqual([...decodeBase64('aGk=')!], [0x68, 0x69]);
  assert.deepEqual([...decodeBase64('aGk')!], [0x68, 0x69], 'unpadded input is accepted');
  assert.equal(decodeBase64('not base64!'), null);
  assert.equal(decodeBase64(''), null);
});

test('parseRaster reads raw base64 and reports the pixel size', () => {
  const parsed = parseRaster(PNG_1X1, 'png');
  assert.equal(parsed.ok, true);
  if (!parsed.ok) throw new Error('expected a payload');
  assert.equal(parsed.payload.mime, 'image/png');
  assert.equal(parsed.payload.width, 1);
  assert.equal(parsed.payload.height, 1);
});

test('parseRaster accepts a data URL and takes its mime', () => {
  const parsed = parseRaster(`data:image/png;base64,${PNG_1X1}`, 'image');
  assert.equal(parsed.ok, true);
  if (!parsed.ok) throw new Error('expected a payload');
  assert.equal(parsed.payload.mime, 'image/png');
  assert.equal(parsed.payload.base64, PNG_1X1);
});

test('parseRaster refuses bytes that are not the declared format', () => {
  const mislabelled = parseRaster(PNG_1X1, 'jpg');
  assert.equal(mislabelled.ok, false);
  if (mislabelled.ok) throw new Error('expected a failure');
  assert.match(mislabelled.error, /says image\/jpeg but the bytes are image\/png/);

  const junk = parseRaster(Buffer.from('hello world').toString('base64'), 'png');
  assert.equal(junk.ok, false);
  if (junk.ok) throw new Error('expected a failure');
  assert.match(junk.error, /not a recognised image/);
});

test('renderRasterFrame builds an <img> figure, or a card saying what was wrong', () => {
  const html = renderRasterFrame(PNG_1X1, 'png');
  assert.match(html, /<figure class="media-block media-raster">/);
  assert.match(html, /<figcaption>PNG · 1×1<\/figcaption>/);
  assert.match(html, new RegExp(`src="data:image/png;base64,${PNG_1X1.replace(/[+/=]/g, '\\$&')}"`));
  assert.match(html, /width="1" height="1"/);

  const broken = renderRasterFrame('!!!', 'png');
  assert.match(broken, /Image not rendered/);
  assert.match(broken, /<pre>!!!<\/pre>/);
});

test('isRasterLanguage only answers for the declared fence languages', () => {
  assert.equal(isRasterLanguage('png'), true);
  assert.equal(isRasterLanguage('JPG'), true);
  assert.equal(isRasterLanguage('constructor'), false);
  assert.equal(isRasterLanguage('svg'), false);
});

test('extractSvg drops the prolog and reads the intrinsic size', () => {
  const source = `<?xml version="1.0"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x">\n<!-- a note -->\n<svg width="120" height="60" xmlns="http://www.w3.org/2000/svg"><rect width="120" height="60" fill="#0af"/></svg>`;
  const extracted = extractSvg(source);
  assert.equal(extracted.ok, true);
  if (!extracted.ok) throw new Error('expected markup');
  assert.equal(extracted.markup.startsWith('<svg width="120"'), true);
  assert.equal(extracted.width, 120);
  assert.equal(extracted.height, 60);
});

test('extractSvg refuses a page masquerading as a drawing', () => {
  const script = extractSvg('<svg><script>alert(1)</script></svg>');
  assert.equal(script.ok, false);
  if (script.ok) throw new Error('expected a failure');
  assert.match(script.error, /script or foreignObject/);

  assert.equal(extractSvg('<div>not a drawing</div>').ok, false);
  assert.equal(extractSvg('<svg><rect></svg>').ok, false, 'an unclosed element stays out');
});

test('renderSvgFrame ships the drawing as an inert data URL, never inline markup', () => {
  const html = renderSvgFrame('<svg width="10" height="10"><rect fill="#ff0"/></svg>');
  assert.match(html, /<figure class="media-block media-svg">/);
  assert.match(html, /<figcaption>SVG · 10×10<\/figcaption>/);
  assert.match(html, /src="data:image\/svg\+xml;charset=utf-8,/);
  assert.match(html, /%23ff0/, 'the # of a colour survives the URL');
  assert.ok(!/<svg/i.test(html), 'the source markup is not inlined into the transcript');
});

test('inlineImage renders a base64 raster data URL and ignores everything else', () => {
  const html = inlineImage('a shot', `data:image/png;base64,${PNG_1X1}`);
  assert.ok(html);
  assert.match(html!, /class="media-img media-img-inline"/);
  assert.match(html!, /alt="a shot"/);
  assert.match(html!, /width="1" height="1"/);

  assert.equal(inlineImage('remote', 'https://example.com/x.png'), null);
  assert.equal(inlineImage('svg', 'data:image/svg+xml,%3Csvg%2F%3E'), null);
  assert.equal(inlineImage('junk', 'data:image/png;base64,!!!'), null);
});
