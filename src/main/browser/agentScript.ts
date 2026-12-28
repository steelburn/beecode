/**
 * The page-side half of the internal browser.
 *
 * `installAgentBridge` is *not* imported by anything at runtime — it is stringified with
 * `Function.prototype.toString()` and evaluated inside the page (isolated world 1001). That
 * keeps the DOM glue in TypeScript (so it is typechecked and lint-clean) while still
 * shipping as page script. Two consequences to respect when editing it:
 *
 *   - it must be self-contained: no imports, no references to module-level helpers;
 *   - it must not rely on TypeScript syntax surviving — esbuild strips types, so only the
 *     emitted JavaScript is sent to the page. Enums/parameter properties would break.
 *
 * Why an isolated world: the page cannot see or shim our functions, so a hostile page
 * cannot rewrite `snapshot()` to lie to the model. The DOM the script touches is the real
 * one, and the cursor overlay it appends is a normal (invisible to page JS) DOM node, which
 * is exactly what we want — the user sees the AI pointer, the page does not get to move it.
 */

/** World id shared by the injected bootstrap; 999 is used by Electron internals on some paths. */
export const AGENT_WORLD_ID = 1001;

/** Attribute holding the ref of the last snapshot, so a stale ref fails instead of misfiring. */
export const REF_ATTRIBUTE = 'data-beecode-ref';

/** Ref whose element is `<body>` — used for page-level scroll and text reads. */
export const DOCUMENT_REF = 'document';

function installAgentBridge(): void {
  const w = globalThis as unknown as Record<string, unknown>;
  if (w.__beeCodeBrowser) return;

  const REF_ATTR = 'data-beecode-ref';
  const MAX_ELEMENTS = 120;
  const MAX_TEXT = 6000;
  const NAME_LIMIT = 120;

  const CANDIDATE_SELECTOR = [
    'a[href]',
    'button',
    'input',
    'textarea',
    'select',
    'summary',
    '[role]:not([role=""])',
    '[contenteditable="true"]',
    '[onclick]',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  const norm = (value: unknown, limit: number): string =>
    String(value ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, limit);

  const rectOf = (el: Element) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
  };

  const isVisible = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    if (Number(style.opacity || '1') === 0) return false;
    // Elements far outside the viewport are still clickable after a scroll, so keep them —
    // but drop ones taller than the document (hidden off-canvas menus live there).
    return r.bottom > -5000 && r.top < 100000;
  };

  const roleOf = (el: Element): string => {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'submit' || type === 'button' || type === 'reset') return 'button';
      if (type === 'search') return 'searchbox';
      return 'textbox';
    }
    if ((el as HTMLElement).isContentEditable) return 'textbox';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    return 'element';
  };

  const nameOf = (el: Element): string => {
    const candidates: unknown[] = [
      el.getAttribute('aria-label'),
      el.getAttribute('aria-placeholder'),
      el.getAttribute('placeholder'),
      el.getAttribute('title'),
      el.getAttribute('alt'),
      el.getAttribute('name'),
      (el as HTMLInputElement).innerText,
      (el as HTMLInputElement).value,
      (el.textContent ?? ''),
    ];
    for (const candidate of candidates) {
      const text = norm(candidate, NAME_LIMIT);
      if (text) return text;
    }
    return el.tagName.toLowerCase();
  };

  const editableOf = (el: Element): boolean => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      return !['checkbox', 'radio', 'submit', 'button', 'reset', 'file', 'image'].includes(type);
    }
    return tag === 'textarea' || (el as HTMLElement).isContentEditable === true || el.getAttribute('role') === 'textbox';
  };

  const byRef = (ref: string): Element | null => {
    if (!ref || ref === 'document') return document.body;
    const all = document.querySelectorAll('[' + REF_ATTR + '="' + ref.replace(/"/g, '') + '"]');
    return all.length ? (all[0] as Element) : null;
  };

  const bySelector = (selector: string): Element | null => {
    try {
      return document.querySelector(selector);
    } catch {
      return null;
    }
  };

  const scrollIntoView = (el: Element): void => {
    try {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
    } catch {
      el.scrollIntoView();
    }
  };

  /* ------------------------------------------------------------- AI cursor overlay */

  /**
   * The overlay's shadow root. `mode: 'closed'` makes `element.shadowRoot` null even for the
   * script that attached it, so the handle is kept here — reading it back off the host found
   * nothing, every move() returned early, and the cursor never drew.
   */
  let cursorRoot: ShadowRoot | null = null;

  /**
   * How long the overlay keeps its place after the last paint, ms.
   *
   * The cursor is drawn before the input fires and nothing else ever took it down, so the
   * last action of a turn left the pointer, its label and the ring around the element it hit
   * sitting on the page until the user closed the tab. Every new paint pushes the deadline
   * out, so a run of actions keeps the cursor up and a settled turn clears itself away.
   */
  const CURSOR_LINGER_MS = 2400;
  let cursorLinger: ReturnType<typeof setTimeout> | undefined;

  const ensureCursor = (): ShadowRoot | null => {
    const existing = document.getElementById('beecode-ai-cursor');
    if (existing && cursorRoot) return cursorRoot;
    // An overlay left by an earlier injection: its closed root is out of reach, so rebuild it.
    if (existing) existing.remove();
    if (!document.documentElement) return null;

    const host = document.createElement('div');
    host.id = 'beecode-ai-cursor';
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText =
      'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;' +
      'contain:layout style;will-change:transform;';

    const root = host.attachShadow ? host.attachShadow({ mode: 'closed' }) : (host as unknown as ShadowRoot);
    root.innerHTML =
      '<style>' +
      '.pointer{position:fixed;left:0;top:0;--accent:#4c8dff;transform:translate3d(-120px,-120px,0);' +
      'transition:transform 240ms cubic-bezier(.22,.61,.36,1);will-change:transform}' +
      // One glyph per action, so the shape itself says what is about to happen — but every
      // shape is a cursor you already know: an arrow to travel, the same arrow in another
      // colour to click, that arrow with a dotted trail to drag, an I-beam to type, a mouse to
      // scroll and a keycap to press a key.
      // Each is anchored on the exact point the action will hit — the arrow on its tip, the
      // I-beam on its middle.
      '.glyph{position:absolute;display:none;filter:drop-shadow(0 2px 6px rgba(0,0,0,.6))}' +
      '.pointer[data-kind="move"] .glyph[data-k="move"],' +
      '.pointer[data-kind="click"] .glyph[data-k="click"],' +
      '.pointer[data-kind="type"] .glyph[data-k="type"],' +
      '.pointer[data-kind="scroll"] .glyph[data-k="scroll"],' +
      '.pointer[data-kind="key"] .glyph[data-k="key"],' +
      '.pointer[data-kind="drag"] .glyph[data-k="drag"]{display:block}' +
      '.halo{position:absolute;left:-15px;top:-15px;width:30px;height:30px;border-radius:50%;' +
      'border:1.5px solid var(--accent);box-shadow:0 0 12px var(--accent);opacity:.5}' +
      '.ripple{position:absolute;left:-18px;top:-18px;width:36px;height:36px;border-radius:50%;' +
      'border:3px solid var(--accent);opacity:0;transform:scale(.35)}' +
      '.ripple.pulse{animation:beecode-pulse 640ms ease-out 1}' +
      '.label{position:absolute;left:18px;top:16px;max-width:280px;white-space:nowrap;overflow:hidden;' +
      'text-overflow:ellipsis;font:600 12.5px/1.45 -apple-system,Segoe UI,Roboto,sans-serif;color:#fff;' +
      'background:rgba(11,14,22,.96);border:1px solid var(--accent);border-left:4px solid var(--accent);' +
      'border-radius:7px;padding:4px 9px;opacity:0;transition:opacity 160ms ease;' +
      'box-shadow:0 6px 18px rgba(0,0,0,.55)}' +
      '.label.on{opacity:1}' +
      '@keyframes beecode-pulse{0%{opacity:.9;transform:scale(.4)}100%{opacity:0;transform:scale(2.2)}}' +
      '</style>' +
      '<div class="pointer" data-kind="move">' +
      '<div class="halo"></div>' +
      '<div class="ripple"></div>' +
      '<svg class="glyph" data-k="move" style="left:0;top:0" width="20" height="26" viewBox="0 0 20 26" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M2 1.5 L2 20 L6.6 15.6 L9.6 23.4 L12.6 22.2 L9.7 14.7 L16 14.2 Z" ' +
      'fill="#4c8dff" stroke="#1b1f2a" stroke-width="1.6" stroke-linejoin="round"/></svg>' +
      '<svg class="glyph" data-k="click" style="left:0;top:0" width="20" height="26" viewBox="0 0 20 26" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M2 1.5 L2 20 L6.6 15.6 L9.6 23.4 L12.6 22.2 L9.7 14.7 L16 14.2 Z" ' +
      'fill="#ff4d6d" stroke="#1b1f2a" stroke-width="1.6" stroke-linejoin="round"/></svg>' +
      '<svg class="glyph" data-k="type" style="left:-7px;top:-12px" width="14" height="24" viewBox="0 0 14 24" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M3 3h8M3 21h8M7 3v18" stroke="#0b0f18" stroke-width="4.6" stroke-linecap="round"/>' +
      '<path d="M3 3h8M3 21h8M7 3v18" stroke="#22d3a6" stroke-width="2.2" stroke-linecap="round"/></svg>' +
      '<svg class="glyph" data-k="scroll" style="left:-10px;top:-13px" width="20" height="26" viewBox="0 0 20 26" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="4" y="3" width="12" height="20" rx="6" fill="none" stroke="#0b0f18" stroke-width="4.6"/>' +
      '<rect x="4" y="3" width="12" height="20" rx="6" fill="none" stroke="#ffb020" stroke-width="2.2"/>' +
      '<path d="M10 7v4" stroke="#0b0f18" stroke-width="4" stroke-linecap="round"/>' +
      '<path d="M10 7v4" stroke="#ffb020" stroke-width="2" stroke-linecap="round"/></svg>' +
      '<svg class="glyph" data-k="key" style="left:-15px;top:-12px" width="30" height="24" viewBox="0 0 30 24" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="3" y="3" width="24" height="18" rx="5" fill="#0b0f18" stroke="#0b0f18" stroke-width="2"/>' +
      '<rect x="3" y="3" width="24" height="18" rx="5" fill="rgba(16,12,32,.94)" stroke="#a78bfa" stroke-width="2"/>' +
      '<path d="M20 8v6h-8m0 0l3.2-3.2M12 14l3.2 3.2" fill="none" stroke="#a78bfa" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
      '<svg class="glyph" data-k="drag" style="left:0;top:0" width="34" height="28" viewBox="0 0 34 28" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M2 1.5 L2 20 L6.6 15.6 L9.6 23.4 L12.6 22.2 L9.7 14.7 L16 14.2 Z" ' +
      'fill="#a3e635" stroke="#1b1f2a" stroke-width="1.6" stroke-linejoin="round"/>' +
      '<circle cx="22.4" cy="9.4" r="2.3" fill="#a3e635" stroke="#1b1f2a" stroke-width=".8" opacity=".9"/>' +
      '<circle cx="27" cy="13.2" r="1.7" fill="#a3e635" stroke="#1b1f2a" stroke-width=".8" opacity=".7"/>' +
      '<circle cx="30.4" cy="16.6" r="1.2" fill="#a3e635" stroke="#1b1f2a" stroke-width=".7" opacity=".5"/></svg>' +
      '<div class="label"></div>' +
      '</div>';

    document.documentElement.appendChild(host);
    cursorRoot = root as ShadowRoot;
    return cursorRoot;
  };

  /** The accent each kind is drawn and labelled in; the page-side CSS repeats the hex values. */
  const CURSOR_ACCENTS: Record<string, string> = {
    move: '#4c8dff',
    click: '#ff4d6d',
    type: '#22d3a6',
    scroll: '#ffb020',
    key: '#a78bfa',
    drag: '#a3e635',
  };

  /** The one way out for the overlay: the linger and the host's `hide()` must agree. */
  const clearOverlay = (): boolean => {
    if (cursorLinger) clearTimeout(cursorLinger);
    cursorLinger = undefined;
    const host = document.getElementById('beecode-ai-cursor');
    if (host) host.remove();
    cursorRoot = null;
    return true;
  };

  /** Push the deadline out: the last paint decides when the overlay goes. */
  const postponeClear = (): void => {
    if (cursorLinger) clearTimeout(cursorLinger);
    cursorLinger = setTimeout(clearOverlay, CURSOR_LINGER_MS);
  };

  const cursorApi = {
    move(spot: { x?: number; y?: number; label?: string; kind?: string }) {
      const root = ensureCursor();
      if (!root) return false;
      const pointer = root.querySelector('.pointer') as HTMLElement | null;
      const label = (root as ShadowRoot).querySelector('.label') as HTMLElement | null;
      const ripple = (root as ShadowRoot).querySelector('.ripple') as HTMLElement | null;
      if (!pointer) return false;
      const x = Math.round(Number(spot.x) || 0);
      const y = Math.round(Number(spot.y) || 0);
      // An unknown kind falls back to the arrow rather than showing no glyph at all.
      const kind = String(spot.kind ?? 'move');
      const accent = CURSOR_ACCENTS[kind];
      pointer.dataset.kind = accent ? kind : 'move';
      pointer.style.setProperty('--accent', accent ?? CURSOR_ACCENTS.move);
      pointer.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0)';
      if (label) {
        const text = String(spot.label ?? '').slice(0, 80);
        label.textContent = text;
        label.classList.toggle('on', text.length > 0);
      }
      if (ripple && kind !== 'move') {
        ripple.classList.remove('pulse');
        // Force a reflow so the animation restarts on a repeated click.
        void ripple.offsetWidth;
        ripple.classList.add('pulse');
      }
      postponeClear();
      return true;
    },
    hide() {
      return clearOverlay();
    },
    /** Redraw the highlight ring around an element the agent is about to touch. */
    marker(rect: { x: number; y: number; width: number; height: number } | null) {
      const root = ensureCursor();
      if (!root) return false;
      let box = root.querySelector('.target') as HTMLElement | null;
      if (!rect) {
        if (box) box.remove();
        return true;
      }
      if (!box) {
        box = document.createElement('div');
        box.className = 'target';
        box.style.cssText =
          'position:fixed;border:2px solid rgba(76,141,255,.9);border-radius:4px;' +
          'background:rgba(76,141,255,.10);transition:all 180ms ease;pointer-events:none';
        root.appendChild(box);
      }
      box.style.left = rect.x + 'px';
      box.style.top = rect.y + 'px';
      box.style.width = rect.width + 'px';
      box.style.height = rect.height + 'px';
      postponeClear();
      return true;
    },
  };

  /* ------------------------------------------------------------------- reading */

  const snapshot = () => {
    const nodes = Array.from(document.querySelectorAll(CANDIDATE_SELECTOR));
    const elements: unknown[] = [];
    let truncated = false;
    let counter = 0;
    for (const el of nodes) {
      if (elements.length >= MAX_ELEMENTS) {
        truncated = true;
        break;
      }
      if (!isVisible(el)) continue;
      counter += 1;
      const ref = 'e' + counter;
      el.setAttribute(REF_ATTR, ref);
      elements.push({
        ref,
        role: roleOf(el),
        name: nameOf(el),
        tag: el.tagName.toLowerCase(),
        value: editableOf(el) ? norm((el as HTMLInputElement).value, NAME_LIMIT) : undefined,
        rect: rectOf(el),
        disabled: (el as HTMLButtonElement).disabled === true || el.getAttribute('aria-disabled') === 'true',
        editable: editableOf(el),
      });
    }

    const body = document.body;
    const text = norm(body ? body.innerText || body.textContent || '' : '', MAX_TEXT * 2);
    return {
      url: location.href,
      title: document.title || '',
      text: text.slice(0, MAX_TEXT),
      truncated: truncated || text.length > MAX_TEXT,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
      },
      elements,
    };
  };

  const resolve = (target: { ref?: string; selector?: string; x?: number; y?: number }) => {
    if (typeof target.x === 'number' && typeof target.y === 'number') {
      return { ok: true, point: { x: Math.round(target.x), y: Math.round(target.y) }, role: 'point', name: 'coordinates' };
    }
    const el = target.ref ? byRef(target.ref) : target.selector ? bySelector(target.selector) : null;
    if (!el) return { ok: false, error: 'element not found (the page changed since the last snapshot)' };
    scrollIntoView(el);
    const rect = rectOf(el);
    if (rect.width < 1 || rect.height < 1) return { ok: false, error: 'element is not visible' };
    return {
      ok: true,
      point: { x: rect.x + Math.round(rect.width / 2), y: rect.y + Math.round(rect.height / 2) },
      rect,
      role: roleOf(el),
      name: nameOf(el),
      editable: editableOf(el),
      disabled: (el as HTMLButtonElement).disabled === true,
    };
  };

  /**
   * Where a keystroke will land: the focused element's box and centre.
   *
   * Null when nothing is focused but the document itself — a key then acts on the page as a
   * whole and there is no element for the AI cursor to point at.
   */
  const focusTarget = () => {
    const el = (document.activeElement as Element) || null;
    if (!el || el === document.body || el === document.documentElement) return null;
    const rect = rectOf(el);
    if (rect.width < 1 || rect.height < 1) return null;
    return {
      ok: true,
      point: { x: rect.x + Math.round(rect.width / 2), y: rect.y + Math.round(rect.height / 2) },
      rect,
      role: roleOf(el),
      name: nameOf(el),
    };
  };

  /* ------------------------------------------------------- DOM fallbacks for input */
  // Used only when the Chrome DevTools protocol is unavailable; CDP input is preferred in
  // the main process because the events are trusted and behave like a real pointer.

  const elementOf = (target: { ref?: string; selector?: string }): Element | null => {
    if (target && target.ref) return byRef(target.ref);
    if (target && target.selector) return bySelector(target.selector);
    return (document.activeElement as Element) || null;
  };

  const domType = (target: { ref?: string; selector?: string }, text: string) => {
    const el = elementOf(target) as HTMLElement | null;
    if (!el) return { ok: false, error: 'element not found' };
    el.focus?.();
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : el instanceof HTMLInputElement
          ? HTMLInputElement.prototype
          : null;
    if (proto) {
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, text);
      else (el as HTMLInputElement).value = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (el.isContentEditable) {
      el.textContent = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      return { ok: false, error: 'element does not accept text' };
    }
    return { ok: true };
  };

  const domClick = (target: { ref?: string; selector?: string }) => {
    const el = elementOf(target) as HTMLElement | null;
    if (!el) return { ok: false, error: 'element not found' };
    el.focus?.();
    el.click();
    return { ok: true };
  };

  const domKey = (key: string) => {
    const codes: Record<string, number> = {
      Enter: 13,
      Tab: 9,
      Escape: 27,
      Backspace: 8,
      Delete: 46,
      ArrowUp: 38,
      ArrowDown: 40,
      ArrowLeft: 37,
      ArrowRight: 39,
      PageUp: 33,
      PageDown: 34,
      Home: 36,
      End: 35,
    };
    const code = codes[key];
    if (code === undefined) return { ok: false, error: 'unsupported key "' + key + '"' };
    const target = (document.activeElement as HTMLElement) || document.body;
    if (!target) return { ok: false, error: 'no focused element' };
    for (const type of ['keydown', 'keyup'] as const) {
      const event = new KeyboardEvent(type, { key, bubbles: true, cancelable: true });
      Object.defineProperty(event, 'keyCode', { get: () => code });
      Object.defineProperty(event, 'which', { get: () => code });
      target.dispatchEvent(event);
    }
    if (key === 'Enter' && target instanceof HTMLInputElement && target.form) {
      target.form.requestSubmit?.();
    }
    return { ok: true };
  };

  const domScroll = (deltaY: number) => {
    window.scrollBy(0, deltaY);
    return { ok: true, scrollY: Math.round(window.scrollY) };
  };

  w.__beeCodeBrowser = {
    snapshot,
    resolve,
    cursor: cursorApi,
    domType,
    domClick,
    domKey,
    domScroll,
    focusTarget,
    version: 1,
  };
}

/**
 * Source injected before every action. Idempotent — the bridge installs once per document
 * and the call is a no-op afterwards, so the round trip costs a string compare.
 */
export function agentBootstrapSource(): string {
  return `(${installAgentBridge.toString()})();`;
}
