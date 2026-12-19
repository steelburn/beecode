import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clear, releaseScroll, resetScroll, restoreHeldScroll, type ScrollBox } from './dom';

/**
 * A scroll container with one child — as much of the DOM surface clear() touches. Taking
 * the child away collapses the scroll height, which clamps the offset to 0 like the browser.
 */
interface FakeBox extends ScrollBox {
  parentElement: HTMLElement | null;
  firstChild: unknown;
  removeChild(child: unknown): unknown;
}

function scrollBox(top: number): FakeBox {
  const box: FakeBox = {
    scrollTop: top,
    scrollLeft: 0,
    isConnected: true,
    parentElement: null,
    firstChild: {},
    removeChild(child: unknown) {
      box.firstChild = null;
      box.scrollTop = 0;
      return child;
    },
  };
  return box;
}

const asNode = (box: FakeBox): HTMLElement => box as unknown as HTMLElement;

/** Let the microtask clear() queued run. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test('clear() puts the scroll offset back once the rebuild has run', async () => {
  const box = scrollBox(240);
  clear(asNode(box));
  assert.equal(box.scrollTop, 0, 'removing the children clamps the offset');
  await settle();
  assert.equal(box.scrollTop, 240);
});

test('clear() keeps the offset the first clear took when a repaint runs twice', async () => {
  const box = scrollBox(240);
  clear(asNode(box));
  clear(asNode(box));
  await settle();
  assert.equal(box.scrollTop, 240);
});

test('clear() puts the offset back over a nudge the browser made while it rebuilt', async () => {
  // Scroll anchoring shifts the container while the new content lays out. That shift used
  // to look like "the render moved it", which left the reader a few dozen pixels off after
  // every toggle.
  const box = scrollBox(900);
  clear(asNode(box));
  box.scrollTop = 860;
  await settle();
  assert.equal(box.scrollTop, 900);
});

test('releaseScroll() lets a render that positions itself keep its own offset', async () => {
  const box = scrollBox(240);
  clear(asNode(box));
  box.scrollTop = 900; // the transcript pinned itself to the bottom
  releaseScroll(asNode(box));
  await settle();
  assert.equal(box.scrollTop, 900);
});

test('resetScroll() opens the next rebuild at the top', async () => {
  const box = scrollBox(240);
  clear(asNode(box));
  resetScroll(asNode(box));
  assert.equal(box.scrollTop, 0);
  await settle();
  assert.equal(box.scrollTop, 0);
});

test('restoreHeldScroll() skips a container that left the document', () => {
  const box = scrollBox(0);
  box.isConnected = false;
  restoreHeldScroll([{ el: box, top: 80, left: 0 }]);
  assert.equal(box.scrollTop, 0);
});
