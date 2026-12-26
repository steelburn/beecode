/**
 * A slice of the DOM for renderer tests.
 *
 * Enough of one for `h`, the copy decorator and the tool card: a node tree with parent links,
 * `querySelector` / `querySelectorAll` / `closest` over the simple selectors those modules ask
 * for (`pre`, `.copy-block`, `img.media-img`, `th,td`, `*`), and the properties `h` assigns.
 * Not a browser: no layout, no styles, no parsing of `innerHTML`, and `addEventListener` only
 * records the event type, so a test can assert a control was wired without firing it.
 */

export class FakeText {
  constructor(public text: string) {}
}

export class FakeElement {
  readonly tagName: string;
  className = '';
  /** An input's text, empty until a test (or `h`) sets it — paint loops read it every time. */
  value = '';
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  children: Array<FakeElement | FakeText> = [];
  parentNode: FakeElement | null = null;
  title = '';
  /** `h` assigns it as a property, so a block a page hides can be checked for it. */
  hidden = false;
  /** Recorded, never parsed: a card that sets markup has no children in this shim. */
  innerHTML = '';
  open = false;
  /** The real button reflects the flag as an attribute, and so does this one. */
  get disabled(): boolean {
    return this.attributes.disabled !== undefined;
  }

  set disabled(value: boolean) {
    if (value) this.attributes.disabled = 'true';
    else delete this.attributes.disabled;
  }

  style: Record<string, string> = {};
  listeners: string[] = [];

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get tag(): string {
    return this.tagName.toLowerCase();
  }

  get firstChild(): FakeElement | FakeText | null {
    return this.children[0] ?? null;
  }

  get textContent(): string {
    return this.children.map((child) => (child instanceof FakeElement ? child.textContent : child.text)).join('');
  }

  set textContent(value: string) {
    this.children = value ? [new FakeText(value)] : [];
  }

  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    const write = (next: string[]) => {
      this.className = next.join(' ');
    };
    return {
      contains: (name: string) => names().includes(name),
      add: (name: string) => {
        if (!names().includes(name)) write([...names(), name]);
      },
      remove: (name: string) => write(names().filter((n) => n !== name)),
      toggle: (name: string, force?: boolean) => {
        const on = force ?? !names().includes(name);
        if (on) this.classList.add(name);
        else this.classList.remove(name);
        return on;
      },
    };
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
    if (name === 'class') this.className = value;
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }

  addEventListener(type: string): void {
    this.listeners.push(type);
  }

  append(...nodes: Array<FakeElement | FakeText>): void {
    for (const node of nodes) {
      if (node instanceof FakeElement) node.parentNode = this;
      this.children.push(node);
    }
  }

  insertBefore(node: FakeElement, ref: FakeElement | FakeText | null): void {
    node.parentNode = this;
    const at = ref ? this.children.indexOf(ref) : -1;
    if (at < 0) this.children.push(node);
    else this.children.splice(at, 0, node);
  }

  replaceWith(node: FakeElement): void {
    const parent = this.parentNode;
    if (!parent) return;
    const at = parent.children.indexOf(this);
    if (at >= 0) parent.children.splice(at, 1, node);
    node.parentNode = parent;
    this.parentNode = null;
  }

  remove(): void {
    const parent = this.parentNode;
    if (!parent) return;
    const at = parent.children.indexOf(this);
    if (at >= 0) parent.children.splice(at, 1);
    this.parentNode = null;
  }

  /** `clear()` empties a container by taking its first child away until there is none left. */
  removeChild(node: FakeElement | FakeText): void {
    const at = this.children.indexOf(node);
    if (at < 0) return;
    this.children.splice(at, 1);
    if (node instanceof FakeElement) node.parentNode = null;
  }

  matches(selector: string): boolean {
    return selector.split(',').some((part) => matchSimple(this, part.trim()));
  }

  closest(selector: string): FakeElement | null {
    let node: FakeElement | null = this;
    while (node) {
      if (node.matches(selector)) return node;
      node = node.parentNode;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const found: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (!(child instanceof FakeElement)) continue;
        if (child.matches(selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

/** `tag`, `.class`, `tag.class` and `*` — every shape the modules under test ask for. */
function matchSimple(el: FakeElement, selector: string): boolean {
  if (selector === '*' || selector === '') return true;
  const match = /^([a-zA-Z][\w-]*)?((?:\.[\w-]+)*)$/.exec(selector);
  if (!match) return false;
  const [, tag, classes] = match;
  if (tag && el.tag !== tag.toLowerCase()) return false;
  const wanted = (classes ?? '').split('.').filter(Boolean);
  const have = el.className.split(/\s+/).filter(Boolean);
  return wanted.every((name) => have.includes(name));
}

/** The `document` the renderer modules reach for, installed as a global. */
export function installFakeDocument(): void {
  (globalThis as unknown as { document: unknown }).document = {
    createElement: (tag: string) => new FakeElement(tag),
    // The SVG icons are built in the SVG namespace; the shim does not care which one it is.
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => new FakeText(text),
  };
}

/** Build a fixture element in one line. */
export function el(
  tag: string,
  options: {
    class?: string;
    dataset?: Record<string, string>;
    text?: string;
    attrs?: Record<string, string>;
  } = {},
): FakeElement {
  const node = new FakeElement(tag);
  if (options.class) node.className = options.class;
  if (options.dataset) node.dataset = { ...options.dataset };
  if (options.text) node.textContent = options.text;
  for (const [name, value] of Object.entries(options.attrs ?? {})) node.setAttribute(name, value);
  return node;
}
