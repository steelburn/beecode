/**
 * The watcher the slate live pages and the browser dock stand on: a pane that *moves* without
 * resizing has to be reported, and the page has to stand down (a zero rectangle) while an
 * overlay covers it — a native view paints above the DOM, so nothing else can hide it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { stageBoundsOf, stageCovered, watchStage } from './nativeStage';

/** The globals the watcher touches, faked so a frame can be pumped by hand. */
interface FrameLoop {
  /** Run every callback waiting for the next frame, once. */
  tick(): void;
  /** What `document.elementFromPoint` answers from now on. */
  show(element: unknown): void;
  restore(): void;
}

function frameLoop(): FrameLoop {
  const store = globalThis as unknown as Record<string, unknown>;
  const saved = new Map<string, unknown>([
    ['document', store.document],
    ['requestAnimationFrame', store.requestAnimationFrame],
    ['cancelAnimationFrame', store.cancelAnimationFrame],
  ]);
  let next = 1;
  const waiting = new Map<number, () => void>();
  let hit: unknown = null;
  store.document = { elementFromPoint: () => hit };
  store.requestAnimationFrame = (callback: () => void): number => {
    const id = next;
    next += 1;
    waiting.set(id, callback);
    return id;
  };
  store.cancelAnimationFrame = (id: number): void => {
    waiting.delete(id);
  };
  return {
    tick(): void {
      const callbacks = [...waiting.values()];
      waiting.clear();
      for (const callback of callbacks) callback();
    },
    show(element: unknown): void {
      hit = element;
    },
    restore(): void {
      for (const [key, value] of saved) {
        if (value === undefined) delete store[key];
        else store[key] = value;
      }
    },
  };
}

/** An element that contains nothing, so a hit on it is the page itself, not a cover. */
function element(): Element {
  return { contains: () => false } as unknown as Element;
}

test('a covered or empty box is reported as a zero rectangle', () => {
  assert.deepEqual(stageBoundsOf({ left: 10.4, top: 20.6, width: 300.5, height: 199.2 }), {
    x: 10,
    y: 21,
    width: 301,
    height: 199,
  });
  assert.deepEqual(stageBoundsOf({ left: 10, top: 20, width: 300, height: 200 }, true), {
    x: 0,
    y: 0,
    width: 0,
    height: 0,
  });
  assert.deepEqual(stageBoundsOf({ left: 10, top: 20, width: 0, height: 200 }), {
    x: 0,
    y: 0,
    width: 0,
    height: 0,
  });
  assert.deepEqual(stageBoundsOf(null), { x: 0, y: 0, width: 0, height: 0 });
});

test('a hit inside the page does not cover it, a hit outside does', () => {
  const dom = frameLoop();
  try {
    const own = element();
    const box = { left: 20, top: 200, width: 400, height: 300 };
    dom.show(own);
    assert.equal(stageCovered(box, own), false);
    dom.show(element());
    assert.equal(stageCovered(box, own), true);
    // Off-window: nothing is painted there, so nothing covers the page either.
    dom.show(null);
    assert.equal(stageCovered(box, own), false);
  } finally {
    dom.restore();
  }
});

test('a move without a resize is reported, and a cover takes the page off the window', () => {
  const dom = frameLoop();
  try {
    const own = element();
    const box = { left: 20, top: 200, width: 400, height: 300 };
    const seen: string[] = [];
    const watcher = watchStage({
      rect: () => box,
      own: () => own,
      report: (bounds) => seen.push(`${bounds.x},${bounds.y},${bounds.width},${bounds.height}`),
    });
    dom.show(own);
    watcher.start();
    dom.tick();
    assert.deepEqual(seen, ['20,200,400,300']);
    // The same size, 120px lower: a panel opened above the box. A ResizeObserver sees nothing.
    box.top = 320;
    dom.tick();
    assert.equal(seen.at(-1), '20,320,400,300');
    // A dialog over the centre: the view comes off the window, keeping its size for later.
    dom.show(element());
    dom.tick();
    assert.equal(seen.at(-1), '0,0,0,0');
    // …and it is back as it was once the dialog closes.
    dom.show(own);
    dom.tick();
    assert.equal(seen.at(-1), '20,320,400,300');
    // A frame that changes nothing is not sent to the host again.
    const sent = seen.length;
    dom.tick();
    dom.tick();
    assert.equal(seen.length, sent);
    watcher.stop();
    box.top = 500;
    dom.tick();
    assert.equal(seen.length, sent);
  } finally {
    dom.restore();
  }
});

test('a pane that left the document ends the watch', () => {
  const dom = frameLoop();
  try {
    const own = element();
    const seen: string[] = [];
    let gone = false;
    const watcher = watchStage({
      rect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
      own: () => own,
      hidden: () => gone,
      report: (bounds) => seen.push(String(bounds.width)),
    });
    dom.show(own);
    watcher.start();
    dom.tick();
    assert.deepEqual(seen, ['100']);
    gone = true;
    dom.tick();
    dom.tick();
    assert.deepEqual(seen, ['100']);
  } finally {
    dom.restore();
  }
});
