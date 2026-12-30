/**
 * The model picker over a live page.
 *
 * The panel is DOM on `document.body`, the browser page is a `WebContentsView` painted above the
 * whole document, so a panel that reaches into the page is *covered*, never clipped — a scrollbar
 * over the hidden rows is a lie. A dropdown panel is clamped into the band the page leaves; the
 * palette instead centres itself over a scrim, which covers the stage so the dock detaches the
 * page for as long as it is open. Both are what these tests pin: the real component, mounted
 * against as much of a DOM as it touches.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SearchGroup } from './optionSearch';
import { registerStage } from './nativeStage';
import { searchSelect } from './searchSelect';

/** What the panel wants to be: pad, border, filter box and a full-height list. */
const PANEL_NATURAL = 271;

/** Where the trigger of the top bar sits in the window the screenshot was taken in. */
const TRIGGER_RECT = { left: 170, top: 66, right: 320, bottom: 88, width: 150, height: 22 };
/** The browser page right under it, as the dock reports it. */
const PAGE_BOX = { left: 0, top: 192, width: 660, height: 437 };
/** The window: 660x520, which is the shape that left three rows of a 271px panel visible. */
const WINDOW = { width: 660, height: 520 };

const MODELS: SearchGroup[] = [
  {
    label: 'LLM PORTAL (ENTER.NE1.DEV)',
    options: [
      { value: 'llm-portal', label: 'LLM PORTAL (ENTER.NE1.DEV) — OPENAI-COMPATIBLE' },
      { value: 'deepseek-flash', label: 'deepseek-flash' },
      { value: 'claude-haiku-latest', label: 'claude-haiku-latest' },
      { value: 'qwen3-max', label: 'qwen3-max' },
      { value: 'glm-4.6', label: 'glm-4.6' },
    ],
  },
];

type Handler = (event: unknown) => void;

/** As much of an element as the picker touches, plus the two measurements it places by. */
class FakeElement {
  className = '';
  textContent = '';
  value = '';
  title = '';
  type = '';
  id = '';
  placeholder = '';
  disabled = false;
  scrollTop = 0;
  scrollLeft = 0;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  private attrs = new Map<string, string>();
  private handlers = new Map<string, Handler[]>();

  constructor(readonly tag: string) {}

  get classList() {
    const names = (): string[] => this.className.split(/\s+/).filter(Boolean);
    const write = (next: string[]): void => {
      this.className = [...new Set(next)].join(' ');
    };
    return {
      add: (name: string) => write([...names(), name]),
      remove: (name: string) => write(names().filter((n) => n !== name)),
      contains: (name: string) => names().includes(name),
      toggle: (name: string, on?: boolean) =>
        write((on ?? !names().includes(name)) ? [...names(), name] : names().filter((n) => n !== name)),
    };
  }

  append(...nodes: Array<FakeElement | string>): void {
    for (const node of nodes) {
      if (typeof node === 'string') {
        this.textContent += node;
        continue;
      }
      node.parentElement = this;
      this.children.push(node);
    }
  }

  remove(): void {
    const parent = this.parentElement;
    if (!parent) return;
    parent.children = parent.children.filter((c) => c !== this);
    this.parentElement = null;
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  removeChild(child: FakeElement): void {
    this.children = this.children.filter((c) => c !== child);
    child.parentElement = null;
  }

  contains(node: unknown): boolean {
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }

  get isConnected(): boolean {
    let at: FakeElement | null = this;
    while (at) {
      if (at.tag === 'body') return true;
      at = at.parentElement;
    }
    return false;
  }

  addEventListener(kind: string, handler: Handler): void {
    const list = this.handlers.get(kind) ?? [];
    list.push(handler);
    this.handlers.set(kind, list);
  }

  removeEventListener(kind: string, handler: Handler): void {
    this.handlers.set(kind, (this.handlers.get(kind) ?? []).filter((h) => h !== handler));
  }

  /** Press the element, the way a pointer or a key would. */
  fire(kind: string, event: Record<string, unknown> = {}): void {
    for (const handler of this.handlers.get(kind) ?? []) {
      handler({ preventDefault() {}, stopPropagation() {}, target: this, ...event });
    }
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  focus(): void {}
  select(): void {}

  getBoundingClientRect(): typeof this.rect {
    return this.rect;
  }

  /**
   * The panel is the one element whose height the placement reads back: its natural height, capped
   * by the `max-height` the placement just wrote — which is how a real box behaves.
   */
  get offsetHeight(): number {
    const natural = this.className.includes('search-select-popup') ? PANEL_NATURAL : 0;
    const cap = Number.parseFloat(this.style.maxHeight ?? '');
    return Number.isFinite(cap) ? Math.min(natural, cap) : natural;
  }
}

interface Harness {
  mount: FakeElement;
  body: FakeElement;
  restore(): void;
}

/** Install the globals the picker and the element factory reach for. */
function harness(): Harness {
  const store = globalThis as unknown as Record<string, unknown>;
  const saved = { document: store.document, window: store.window };
  const body = new FakeElement('body');
  store.document = {
    body,
    createElement: (tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => {
      const node = new FakeElement('#text');
      node.textContent = text;
      return node;
    },
    createDocumentFragment: () => new FakeElement('#fragment'),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  store.window = {
    innerWidth: WINDOW.width,
    innerHeight: WINDOW.height,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  return {
    mount: new FakeElement('div'),
    body,
    restore() {
      store.document = saved.document;
      store.window = saved.window;
    },
  };
}

/** The panel the picker put on `document.body`, if any. */
function popupOn(body: FakeElement): FakeElement | undefined {
  return body.children.find((child) => child.className.includes('search-select-popup'));
}

/**
 * Mount the real picker, open it, and hand back the panel it hung — with `box` registered as a
 * native page the panel has to stay clear of.
 */
function openPicker(
  box: { left: number; top: number; width: number; height: number } | null,
  options: {
    variant?: 'dropdown' | 'palette';
    innerHeight?: number;
    trigger?: { left: number; top: number; right: number; bottom: number; width: number; height: number };
  } = {},
): {
  panel: FakeElement | undefined;
  scrim: FakeElement | undefined;
  body: FakeElement;
  close(): void;
  unregister(): void;
  restore(): void;
} {
  const dom = harness();
  if (options.innerHeight !== undefined) {
    (globalThis as unknown as { window: { innerHeight: number } }).window.innerHeight = options.innerHeight;
  }
  const unregister = registerStage(() => box);
  const handle = searchSelect({
    mount: dom.mount as unknown as HTMLElement,
    list: () => MODELS,
    value: () => 'deepseek-flash',
    onPick: () => {},
    placeholder: 'deepseek-flash',
    searchPlaceholder: 'Filter…',
    ...(options.variant ? { variant: options.variant } : {}),
  });
  const trigger = dom.mount.children[0];
  trigger.rect = (options.trigger ?? TRIGGER_RECT) as unknown as FakeElement['rect'];
  handle.open();
  return {
    panel: popupOn(dom.body),
    scrim: dom.body.children.find((child) => child.className.includes('search-select-scrim')),
    body: dom.body,
    close: () => handle.close(),
    unregister: () => {
      unregister();
      handle.close();
    },
    restore: () => dom.restore(),
  };
}

test('the model picker is clamped into the band the browser page leaves, not left under it', () => {
  const { panel, scrim, unregister, restore } = openPicker(PAGE_BOX);
  try {
    assert.ok(panel, 'the picker opened a panel');
    assert.equal(scrim, undefined, 'a dropdown panel dims nothing');
    // 192 (page top) - 88 (trigger bottom) - 4 (gap) = the 100px the page leaves, so the panel
    // shrinks to it instead of the 271px it wants: the list scrolls, and the scrollbar is honest.
    assert.equal(panel.style.maxHeight, '100px');
    assert.equal(panel.style.top, '92px');
  } finally {
    unregister();
    restore();
  }
});

test('with no page on screen the panel keeps its own height', () => {
  const { panel, unregister, restore } = openPicker(null);
  try {
    assert.ok(panel, 'the picker opened a panel');
    assert.equal(panel.style.maxHeight, '');
    assert.equal(panel.style.top, '92px');
  } finally {
    unregister();
    restore();
  }
});

test('a page that leaves no room below makes the panel flip up and clamp there', () => {
  // The page starts 12px under the trigger: too little below, so the panel goes above it and is
  // clamped to that band in turn (96px is the floor: the filter box and a row, never a sliver).
  const { panel, unregister, restore } = openPicker({ left: 0, top: 100, width: 660, height: 420 });
  try {
    assert.ok(panel, 'the picker opened a panel');
    assert.equal(panel.style.maxHeight, '96px');
    assert.equal(panel.style.top, '8px');
  } finally {
    unregister();
    restore();
  }
});

test('the panel hangs from its trigger and stays inside the window at the right edge', () => {
  // 150 wide trigger at 170: the 240px panel starts at the trigger and fits. Without `left`
  // the fixed panel falls back to its static position and lands on the far side of the window.
  const left = openPicker(null);
  try {
    assert.equal(left.panel?.style.left, '170px', 'the panel starts at the trigger');
  } finally {
    left.unregister();
    left.restore();
  }
  // The same trigger pushed against the right edge of the 660px window: 500 + 240 would run
  // past it, so the panel is right-aligned to the trigger it hangs from.
  const right = openPicker(null, { trigger: { left: 500, top: 66, right: 650, bottom: 88, width: 150, height: 22 } });
  try {
    assert.equal(right.panel?.style.left, '410px', 'the panel is right-aligned to the trigger');
  } finally {
    right.unregister();
    right.restore();
  }
});

test('a palette is centred in the window and ignores the page it covers', () => {
  const { panel, unregister, restore } = openPicker(PAGE_BOX, { variant: 'palette' });
  try {
    assert.ok(panel, 'the palette opened a panel');
    assert.ok(panel.className.includes('search-select-palette'), 'the panel carries the palette class');
    // 520 wide in a 660px window → 70px either side. The cap is the window, not the page: the
    // scrim is what keeps the page out of the way, so the page box must not move the panel.
    assert.equal(panel.style.width, '520px');
    assert.equal(panel.style.left, '70px');
    assert.equal(panel.style.maxHeight, '504px');
    // 520 - 2*8 inset = 504, so the 271px panel is not clamped; (520 - 271) / 2 = 124.5 → 125.
    assert.equal(panel.style.top, '125px');
  } finally {
    unregister();
    restore();
  }
});

test('a palette caps itself to a short window and keeps the filter box on screen', () => {
  const { panel, unregister, restore } = openPicker(null, { variant: 'palette', innerHeight: 200 });
  try {
    assert.ok(panel);
    // 200 - 2*8 = 184, less than the 271px it wants: it shrinks and sits 8px from the top edge.
    assert.equal(panel.style.maxHeight, '184px');
    assert.equal(panel.style.top, '8px');
  } finally {
    unregister();
    restore();
  }
});

test('a palette dims the stage with a scrim and takes both away when it closes', () => {
  const { panel, scrim, body, close, unregister, restore } = openPicker(PAGE_BOX, { variant: 'palette' });
  try {
    assert.ok(panel);
    assert.ok(scrim, 'the palette laid a scrim over the window');
    assert.equal(scrim.parentElement, body);
    // The scrim is the fix, not decoration: it covers the stage, so the dock's overlay test sees
    // the page covered and detaches the view until the palette closes.
    assert.ok(!panel.className.includes('search-select-scrim'), 'the scrim is a sibling, not the panel');
    close();
    assert.equal(popupOn(body), undefined, 'the panel left with the palette');
    assert.ok(
      !body.children.some((child) => child.className.includes('search-select-scrim')),
      'the scrim left with the panel',
    );
  } finally {
    unregister();
    restore();
  }
});
