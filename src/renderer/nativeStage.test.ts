/**
 * The watcher the slate live pages and the browser dock stand on: a pane that *moves* without
 * resizing has to be reported, and the page has to stand down (a zero rectangle) while an
 * overlay covers it — a native view paints above the DOM, so nothing else can hide it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  restingSheetBox,
  stageBoundsOf,
  stageCovered,
  stageFreeBox,
  watchStage,
} from './nativeStage';

/** The globals the watcher touches, faked so a frame can be pumped by hand. */
interface FrameLoop {
  /** Run every callback waiting for the next frame, once. */
  tick(): void;
  /** What `document.elementFromPoint` answers from now on. */
  show(element: unknown): void;
  restore(): void;
}

function frameLoop(sheet?: { left: number; top: number; width: number; height: number }): FrameLoop {
  const store = globalThis as unknown as Record<string, unknown>;
  const saved = new Map<string, unknown>([
    ['document', store.document],
    ['requestAnimationFrame', store.requestAnimationFrame],
    ['cancelAnimationFrame', store.cancelAnimationFrame],
    ['getComputedStyle', store.getComputedStyle],
  ]);
  let next = 1;
  const waiting = new Map<number, () => void>();
  let hit: unknown = null;
  // Only a test that asks for one gets a floating side sheet to clip the page against.
  const panel = sheet
    ? {
        getBoundingClientRect: () => ({
          ...sheet,
          right: sheet.left + sheet.width,
          bottom: sheet.top + sheet.height,
        }),
      }
    : null;
  store.getComputedStyle = () => ({ display: 'block', visibility: 'visible', transform: 'none' });
  store.document = {
    elementFromPoint: () => hit,
    querySelector: () => (sheet ? {} : null),
    getElementById: () => panel,
    defaultView: { innerWidth: 1400 },
  };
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

test('a page gives the floating side sheet its strip up instead of painting over it', () => {
  const page = { left: 240, top: 60, width: 900, height: 700 };
  const sheet = { left: 1000, top: 0, width: 360, height: 800 };

  // The sheet slides over the right of the page: the page keeps everything to its left.
  assert.deepEqual(stageFreeBox(page, sheet), { left: 240, top: 60, width: 760, height: 700 });

  // Beside the page (tucked out, or a wider window) nothing is taken from it.
  assert.deepEqual(stageFreeBox(page, { ...sheet, left: 1400, width: 200 }), page);
  // Nor when it does not overlap vertically.
  assert.deepEqual(stageFreeBox(page, { ...sheet, top: -400, height: 300 }), page);
  // Pinned: the sheet is a grid column, so no clipping applies.
  assert.deepEqual(stageFreeBox(page, null), page);

  // A sheet pinned to the left keeps the right-hand part instead.
  assert.deepEqual(stageFreeBox(page, { left: 0, top: 0, width: 500, height: 800 }), {
    left: 500,
    top: 60,
    width: 640,
    height: 700,
  });

  // Covered down to a sliver: nothing worth painting, so the page stands down entirely.
  assert.equal(stageFreeBox(page, { left: 400, top: 0, width: 900, height: 800 }), null);
  // And a page that was never there stays absent.
  assert.equal(stageFreeBox(null, sheet), null);
});

test('a page under the floating side sheet reports only the strip the sheet leaves free', () => {
  // The sheet rests at 1040..1400 in a 1400px window. The page underneath gives its right strip
  // up, because a native view would otherwise be painted on top of the sheet.
  const dom = frameLoop({ left: 1040, top: 0, width: 360, height: 800 });
  try {
    const own = element();
    const seen: string[] = [];
    const watcher = watchStage({
      rect: () => ({ left: 240, top: 60, width: 900, height: 700 }),
      own: () => own,
      report: (bounds) => seen.push(`${bounds.x},${bounds.y},${bounds.width},${bounds.height}`),
    });
    dom.show(own);
    watcher.start();
    dom.tick();
    assert.deepEqual(seen, ['240,60,800,700']);
    watcher.stop();
  } finally {
    dom.restore();
  }
});

test("a sheet comes to rest where it lands, but only counts while it is in the window", () => {
  const box = { top: 0, width: 360, height: 800 };
  // Fully out: rendered exactly where it comes to rest.
  assert.deepEqual(restingSheetBox({ ...box, left: 1040 }, 1040, 1400), {
    ...box,
    left: 1040,
  });
  // Mid-slide: still in the window, so the page trims once, to the resting strip.
  assert.deepEqual(restingSheetBox({ ...box, left: 1200 }, 1040, 1400), {
    ...box,
    left: 1040,
  });
});

test("a tucked sheet covers nothing, however on-screen its resting place is", () => {
  // Translated past the right edge. The resting place (1040) is on screen, and reading that
  // instead of the rendered box is what reserved a strip for a panel nobody could see.
  assert.equal(restingSheetBox({ left: 1400, top: 0, width: 360, height: 800 }, 1040, 1400), null);
  // A sliver still inside the window is not tucked yet: the page trims until the slide ends.
  assert.deepEqual(restingSheetBox({ left: 1380, top: 0, width: 360, height: 800 }, 1040, 1400), {
    left: 1040,
    top: 0,
    width: 360,
    height: 800,
  });
  // Tucked to the left edge.
  assert.equal(restingSheetBox({ left: -360, top: 0, width: 360, height: 800 }, -360, 1400), null);
});

import { chromeFreeBox, chromeStrips } from './nativeStage';

test('a page keeps out of the strip a collapsed column handle sits in', () => {
  // The right edge of the page is the window edge, where the handle sits.
  const page = { left: 240, top: 60, width: 1040, height: 700 };
  const rightHandle = { left: 1264, top: 60, width: 16, height: 700 };
  const leftHandle = { left: 0, top: 60, width: 18, height: 700 };
  // The page stops in front of the handle, so the handle stays clickable.
  assert.deepEqual(chromeFreeBox(page, [rightHandle]), {
    left: 240, top: 60, width: 1024, height: 700,
  });
  // A collapsed rail: the page starts at the window edge too.
  const railPage = { left: 0, top: 60, width: 1040, height: 700 };
  assert.deepEqual(chromeFreeBox(railPage, [leftHandle]), {
    left: 18, top: 60, width: 1022, height: 700,
  });
  // A handle nowhere near the page changes nothing, and no handle is no strip.
  assert.deepEqual(
    chromeFreeBox(page, [{ left: 1300, top: 60, width: 16, height: 700 }]),
    page,
  );
  assert.deepEqual(chromeFreeBox(page, []), page);
  // A strip that is all the room there is: the page stands down instead of keeping a sliver.
  assert.equal(chromeFreeBox({ left: 1264, top: 0, width: 16, height: 700 }, [rightHandle]), null);
  assert.equal(chromeFreeBox(null, [rightHandle]), null);
});

test('only handles on screen count as a strip', () => {
  const rect = () => ({ left: 1264, top: 60, width: 16, height: 700 });
  const handle = (hidden: boolean, rendered: boolean) => ({
    hasAttribute: () => hidden,
    getClientRects: () => (rendered ? [{}] : []),
    getBoundingClientRect: rect,
  });
  const doc = {
    querySelectorAll: () => [handle(false, true), handle(true, true), handle(false, false)],
  } as unknown as Document;
  assert.deepEqual(chromeStrips(doc), [rect()]);
  assert.deepEqual(chromeStrips({} as Document), []);
});
