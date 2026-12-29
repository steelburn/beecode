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
  registerStage,
  stageBand,
  stageOnScreen,
  stageRects,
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

test('the band a popup may use ends at the page in its way', () => {
  // The window of the model picker screenshot: a 660x520 window, the trigger in the top bar and
  // the browser page starting just below it. The page is painted above the document, so the
  // band below the trigger ends at the page's top edge — not at the viewport.
  const page = { left: 0, top: 192, width: 660, height: 437 };
  const off = registerStage(() => page);
  try {
    const band = stageBand({ top: 66, bottom: 88 }, 520, 4, 8);
    assert.deepEqual(band, { down: 100, up: 54 });
    // Nothing on screen: the band runs to the top and bottom of the window.
    off();
    assert.deepEqual(stageBand({ top: 66, bottom: 88 }, 520, 4, 8), { down: 420, up: 54 });
  } finally {
    off();
  }
});

test('a started watcher lends its box to the popups that must stay clear of it', () => {
  const dom = frameLoop();
  try {
    const own = element();
    const box = { left: 10, top: 190, width: 600, height: 400 };
    let gone = false;
    const watcher = watchStage({
      rect: () => box,
      own: () => own,
      hidden: () => gone,
      report: () => {},
    });
    dom.show(own);
    assert.deepEqual(stageRects(), []);
    watcher.start();
    dom.tick();
    assert.deepEqual(stageRects(), [box]);
    // A hidden page covers nothing, so a popup has nothing to avoid.
    gone = true;
    dom.tick();
    assert.deepEqual(stageRects(), []);
    gone = false;
    dom.tick();
    assert.deepEqual(stageRects(), [box]);
    watcher.stop();
    assert.deepEqual(stageRects(), []);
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

import { popupFreeBox, popupStrips } from './nativeStage';

test('a page gives the band an open popup covers away instead of being painted over', () => {
  const page = { left: 240, top: 60, width: 900, height: 700 };

  // The workspace menu hangs off the topbar and starts inside the page: the page keeps
  // everything below it, which is the shape of the bug — the menu, drawn behind the page.
  assert.deepEqual(popupFreeBox(page, [{ left: 250, top: 100, width: 270, height: 260 }]), {
    left: 240,
    top: 360,
    width: 900,
    height: 400,
  });
  // A composer menu opens upwards: the page keeps the part above it.
  assert.deepEqual(popupFreeBox(page, [{ left: 300, top: 600, width: 270, height: 200 }]), {
    left: 240,
    top: 60,
    width: 900,
    height: 540,
  });
  // A popup inside the page takes the smaller side: a page cannot tile round a hole.
  assert.deepEqual(popupFreeBox(page, [{ left: 300, top: 300, width: 270, height: 200 }]), {
    left: 240,
    top: 500,
    width: 900,
    height: 260,
  });
  // Beside the page, or clear of it: nothing is taken.
  assert.deepEqual(popupFreeBox(page, [{ left: 1200, top: 0, width: 270, height: 260 }]), page);
  assert.deepEqual(popupFreeBox(page, [{ left: 250, top: 0, width: 270, height: 40 }]), page);
  assert.deepEqual(popupFreeBox(page, []), page);
  // A page too short to give a band up keeps its width instead of standing down...
  const shallow = { left: 0, top: 100, width: 900, height: 280 };
  assert.deepEqual(popupFreeBox(shallow, [{ left: 300, top: 40, width: 270, height: 460 }]), {
    left: 570,
    top: 100,
    width: 330,
    height: 280,
  });
  // ...and a popup that leaves no usable side at all stands the page down.
  assert.equal(popupFreeBox(page, [{ left: 240, top: 0, width: 900, height: 800 }]), null);
  assert.equal(popupFreeBox(shallow, [{ left: 0, top: 0, width: 900, height: 460 }]), null);
  // A page that was never there stays absent.
  assert.equal(popupFreeBox(null, [{ left: 250, top: 100, width: 270, height: 260 }]), null);
  assert.equal(popupFreeBox(undefined, []), null);
});

test('a page gives up the side that is actually free, not the one that only looks larger', () => {
  // The internal browser with the side sheet out and the workspace menu open over it: the
  // wider remainder may be exactly where the sheet already is, and taking it leaves nothing.
  const surface = { left: 240, top: 137, width: 1024, height: 288 };
  const menu = { left: 577, top: 47, width: 260, height: 463 };
  const sheet = { left: 904, top: 137, width: 360, height: 288 };
  assert.deepEqual(popupFreeBox(surface, [menu, sheet]), {
    left: 240,
    top: 137,
    width: 337,
    height: 288,
  });
});

test('only a popup that opts into a stage strip is read', () => {
  const box = { left: 10, top: 20, width: 260, height: 120 };
  const popup = (open: boolean) => ({
    hasAttribute: (name: string) => (name === 'hidden' ? !open : false),
    getClientRects: () => (open ? [box] : []),
    getBoundingClientRect: () => box,
  });
  const doc = { querySelectorAll: () => [popup(true), popup(false)] } as unknown as Document;
  assert.deepEqual(popupStrips(doc), [box]);
  assert.deepEqual(popupStrips({} as Document), []);
});

test('a pane that was put away is not on screen, so its watcher stands down', () => {
  assert.equal(stageOnScreen({ isConnected: true, hidden: false } as unknown as HTMLElement), true);
  assert.equal(stageOnScreen({ isConnected: true, hidden: true } as unknown as HTMLElement), false);
  assert.equal(stageOnScreen({ isConnected: false, hidden: false } as unknown as HTMLElement), false);
  assert.equal(stageOnScreen(null), false);
});
