import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { annotationCropRect } from './browserAnnotation';

describe('annotationCropRect', () => {
  it('leaves a mark alone at 1:1 zoom', () => {
    assert.deepEqual(annotationCropRect({ x: 100, y: 120, width: 240, height: 140 }, 1), {
      x: 100,
      y: 120,
      width: 240,
      height: 140,
    });
  });

  it('scales a drag by the page zoom, because capturePage wants the view’s own pixels', () => {
    assert.deepEqual(annotationCropRect({ x: 10, y: 20, width: 100, height: 50 }, 1.5), {
      x: 15,
      y: 30,
      width: 150,
      height: 75,
    });
  });

  it('rounds to whole pixels, which is all capturePage accepts', () => {
    assert.deepEqual(annotationCropRect({ x: 10.4, y: 20.6, width: 99.5, height: 49.2 }, 1.25), {
      x: 13,
      y: 26,
      width: 124,
      height: 62,
    });
  });

  it('never asks for an empty crop, which Electron refuses outright', () => {
    const rect = annotationCropRect({ x: 5, y: 5, width: 8, height: 8 }, 0.05);
    assert.deepEqual(rect, { x: 0, y: 0, width: 1, height: 1 });
  });

  it('falls back to 1:1 for a zoom that is missing or nonsensical', () => {
    const mark = { x: 4, y: 8, width: 40, height: 20 };
    assert.deepEqual(annotationCropRect(mark, 0), mark);
    assert.deepEqual(annotationCropRect(mark, Number.NaN), mark);
    assert.deepEqual(annotationCropRect(mark, -2), mark);
  });
});
