/**
 * Marked-area feedback: the geometry the drag produces and the prompt it turns into.
 *
 * The two things worth pinning are the ones a user notices when they are wrong — a drag
 * that ran past the window edge and produced a crop Electron refuses, and a prompt header
 * that does not say which page the picture came from.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ANNOTATION_MAX_MARKS,
  ANNOTATION_MIN_SIZE,
  annotationsPromptText,
} from './browserAnnotation';
import { annotateSource } from '../main/browser/annotator';
import { annotationPromptText, normalizeAnnotationRect } from './browserAnnotation';

const VIEWPORT = { width: 1280, height: 800 };

test('rect: a drag in any direction gives the same rectangle', () => {
  const downRight = normalizeAnnotationRect({ x: 100, y: 60 }, { x: 300, y: 200 }, VIEWPORT);
  const upLeft = normalizeAnnotationRect({ x: 300, y: 200 }, { x: 100, y: 60 }, VIEWPORT);
  assert.deepEqual(downRight, { x: 100, y: 60, width: 200, height: 140 });
  assert.deepEqual(upLeft, downRight);
});

test('rect: a drag past the window edge is clipped, not rejected', () => {
  const rect = normalizeAnnotationRect({ x: 1200, y: 700 }, { x: 5000, y: 5000 }, VIEWPORT);
  assert.deepEqual(rect, { x: 1200, y: 700, width: 80, height: 100 });
});

test('rect: a drag from outside the viewport is pulled back in', () => {
  const rect = normalizeAnnotationRect({ x: -40, y: -10 }, { x: 200, y: 100 }, VIEWPORT);
  assert.deepEqual(rect, { x: 0, y: 0, width: 200, height: 100 });
});

test('rect: a click that barely moved is not a marked area', () => {
  const tiny = ANNOTATION_MIN_SIZE - 1;
  assert.equal(normalizeAnnotationRect({ x: 10, y: 10 }, { x: 10 + tiny, y: 10 + tiny }, VIEWPORT), undefined);
  assert.ok(normalizeAnnotationRect({ x: 10, y: 10 }, { x: 10 + ANNOTATION_MIN_SIZE, y: 10 + ANNOTATION_MIN_SIZE }, VIEWPORT));
});

test('rect: without a viewport only the drag itself decides', () => {
  const rect = normalizeAnnotationRect({ x: 0, y: 0 }, { x: 40, y: 30 });
  assert.deepEqual(rect, { x: 0, y: 0, width: 40, height: 30 });
});

test('prompt: the header names the page and the crop size, the comment stays verbatim', () => {
  const text = annotationPromptText({
    comment: '  this button is misaligned\nand the label wraps  ',
    url: 'https://example.com/pricing',
    title: 'Pricing — Example',
    rect: { x: 10, y: 20, width: 320, height: 180 },
  });
  const [header, blank, ...rest] = text.split('\n');
  assert.equal(
    header,
    'Feedback on a marked area (320×180 px) of “Pricing — Example” — https://example.com/pricing:',
  );
  assert.equal(blank, '');
  assert.deepEqual(rest, ['this button is misaligned', 'and the label wraps']);
});

test('prompt: a mark without a comment or title is still sendable', () => {
  const text = annotationPromptText({
    comment: '   ',
    url: '',
    title: '',
    rect: { x: 0, y: 0, width: 20, height: 20 },
  });
  assert.equal(text, 'Feedback on a marked area (20×20 px) of the page:');
});

test('several marks become a numbered list the crops can be matched to', () => {
  const text = annotationsPromptText([
    {
      comment: 'overlaps the logo',
      url: 'https://e.test/a',
      title: 'A',
      rect: { x: 10, y: 20, width: 100, height: 40 },
    },
    { comment: '', url: 'https://e.test/a', title: 'A', rect: { x: 0, y: 0, width: 20, height: 20 } },
  ]);
  assert.match(text, /^Feedback on 2 marked areas of “A” — https:\/\/e\.test\/a\./);
  assert.match(text, /\n1\. 100×40 px at 10,20\n {3}overlaps the logo/);
  assert.match(text, /\n2\. 20×20 px at 0,0$/);
});

test('one mark keeps the plain wording, no list and no header count', () => {
  const single = annotationsPromptText([
    { comment: 'x', url: '', title: '', rect: { x: 0, y: 0, width: 20, height: 20 } },
  ]);
  assert.equal(single, 'Feedback on a marked area (20×20 px) of the page:\n\nx');
  assert.equal(annotationsPromptText([]), '');
});

test('the page script keeps the same mark cap as the shared contract', () => {
  // The annotator is stringified into the page and cannot import, so the cap is repeated
  // there; drift would silently truncate a send in the UI instead of at the contract.
  assert.ok(annotateSource().includes(`MAX_MARKS = ${ANNOTATION_MAX_MARKS};`));
});
