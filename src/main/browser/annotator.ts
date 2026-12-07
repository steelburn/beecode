/**
 * The page side of marked-area feedback: the user drags rectangles over the page, writes what
 * is wrong with each, and the crops plus the comments go to the model as one message.
 *
 * `annotateInPage` is *not* called from here — it is stringified with
 * `Function.prototype.toString()` and evaluated inside the page's isolated world (the same
 * world the AI cursor is drawn from). So it must stay self-contained: no imports, no
 * module-level helpers, no module-level constants. The mark cap is therefore repeated inside
 * it instead of imported from `shared/browserAnnotation`.
 *
 * Several areas are marked before anything is sent ("multi-marker"): each committed rectangle
 * keeps a number badge, the badge stays inside the crop, and main numbers the comments the
 * same way — so the model can line picture 3 up with "3." instead of guessing. Nothing leaves
 * the page until the user sends, so a half-marked screen cannot leak into the conversation.
 */

/** Source that arms marking mode. Resolves with an `AnnotationDraft`. */
export function annotateSource(): string {
  return 'return (' + annotateInPage.toString() + ')();';
}

function annotateInPage(): Promise<unknown> {
  return new Promise(function (resolve) {
    const HOST_ID = '__beecode_annotate_overlay';
    /** Mirrors `ANNOTATION_MAX_MARKS` — this function cannot import it. */
    const MAX_MARKS = 12;
    const MIN_SIZE = 8;

    if (document.getElementById(HOST_ID)) {
      // Arming twice would stack two overlays (and two promises) on one page.
      resolve({ ok: false, reason: 'busy' });
      return;
    }

    const viewportWidth = (): number => document.documentElement.clientWidth;
    const viewportHeight = (): number => document.documentElement.clientHeight;

    let settled = false;
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let pending: { x: number; y: number; width: number; height: number } | undefined;
    const marks: Array<{
      rect: { x: number; y: number; width: number; height: number };
      comment: string;
      el: HTMLDivElement;
    }> = [];

    /* ------------------------------------------------------------------ the overlay */

    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;';
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent =
      '.root{position:fixed;inset:0;cursor:crosshair;font:13px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;color:#e5e7eb}' +
      '.box{position:fixed;box-sizing:border-box;border:2px solid #38bdf8;border-radius:3px;' +
      'background:rgba(56,189,248,.12);box-shadow:0 0 0 100vmax rgba(15,23,42,.42);pointer-events:none}' +
      '.box.drag{border-style:dashed}' +
      '.badge{position:absolute;left:2px;top:2px;min-width:18px;height:18px;padding:0 4px;border-radius:9px;' +
      'background:#2563eb;color:#fff;font:600 12px/18px system-ui,sans-serif;text-align:center;' +
      'box-shadow:0 1px 4px rgba(0,0,0,.4)}' +
      '.size{position:absolute;left:50%;top:-6px;transform:translate(-50%,-100%);padding:1px 6px;' +
      'border-radius:5px;background:rgba(15,23,42,.9);color:#e5e7eb;' +
      'font:11px/16px Consolas,monospace;white-space:nowrap}' +
      '.hint{position:fixed;left:50%;top:12px;transform:translateX(-50%);padding:6px 12px;' +
      'border-radius:999px;background:rgba(15,23,42,.94);box-shadow:0 6px 18px rgba(0,0,0,.35);' +
      'font:12px/18px system-ui,sans-serif;white-space:nowrap;pointer-events:none}' +
      '.card{position:fixed;width:300px;box-sizing:border-box;padding:10px;border-radius:10px;' +
      'background:#0f172a;border:1px solid #1e293b;box-shadow:0 14px 34px rgba(0,0,0,.5);pointer-events:auto}' +
      '.card .note{display:block;width:100%;box-sizing:border-box;min-height:58px;max-height:170px;' +
      'padding:6px 8px;border:1px solid #334155;border-radius:6px;background:#111827;color:#e5e7eb;' +
      'font:13px/1.45 system-ui,sans-serif;resize:vertical;outline:none}' +
      '.card .note:focus{border-color:#38bdf8}' +
      '.card .actions{display:flex;gap:6px;align-items:center;justify-content:flex-end;margin-top:8px}' +
      '.card button{appearance:none;border:1px solid #334155;border-radius:6px;background:#1e293b;' +
      'color:#e5e7eb;font:12px/18px system-ui,sans-serif;padding:4px 9px;cursor:pointer}' +
      '.card button:hover{background:#273549}' +
      '.card button:disabled{opacity:.45;cursor:default}' +
      '.card button.primary{background:#2563eb;border-color:#2563eb;color:#fff}' +
      '.card button.primary:hover{background:#1d4ed8}' +
      '.card button.ghost{background:transparent;border-color:transparent;color:#94a3b8;margin-right:auto}' +
      '.root.finishing .hint,.root.finishing .card,.root.finishing .size{display:none}' +
      '.root.finishing .box{box-shadow:none;background:transparent}';
    const root = document.createElement('div');
    root.className = 'root';
    shadow.append(style, root);
    document.documentElement.appendChild(host);

    const hint = document.createElement('div');
    hint.className = 'hint';
    const dragBox = document.createElement('div');
    dragBox.className = 'box drag';
    dragBox.style.display = 'none';
    const dragSize = document.createElement('span');
    dragSize.className = 'size';
    dragBox.appendChild(dragSize);
    const card = document.createElement('div');
    card.className = 'card';
    card.style.display = 'none';
    const note = document.createElement('textarea');
    note.className = 'note';
    note.placeholder = 'What is wrong with this area?';
    const actions = document.createElement('div');
    actions.className = 'actions';
    const makeButton = (label: string, className: string): HTMLButtonElement => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      if (className) button.className = className;
      return button;
    };
    const cancelButton = makeButton('Cancel', 'ghost');
    const undoButton = makeButton('Undo', '');
    const addButton = makeButton('Add another', '');
    const sendButton = makeButton('Send', 'primary');
    actions.append(cancelButton, undoButton, addButton, sendButton);
    card.append(note, actions);
    root.append(hint, dragBox, card);

    /* ------------------------------------------------------------------ painting */

    interface Rect {
      x: number;
      y: number;
      width: number;
      height: number;
    }

    const place = (el: HTMLElement, rect: Rect): void => {
      el.style.left = rect.x + 'px';
      el.style.top = rect.y + 'px';
      el.style.width = rect.width + 'px';
      el.style.height = rect.height + 'px';
    };

    const rectFrom = (x: number, y: number): Rect => {
      const left = Math.max(0, Math.min(startX, x));
      const top = Math.max(0, Math.min(startY, y));
      const right = Math.min(viewportWidth(), Math.max(startX, x));
      const bottom = Math.min(viewportHeight(), Math.max(startY, y));
      return {
        x: Math.round(left),
        y: Math.round(top),
        width: Math.max(0, Math.round(right - left)),
        height: Math.max(0, Math.round(bottom - top)),
      };
    };

    const total = (): number => marks.length + (pending ? 1 : 0);

    const paintHint = (): void => {
      if (pending) {
        hint.textContent = 'Enter sends · Shift+Enter adds a line · Ctrl+Enter marks another · Esc cancels';
        return;
      }
      if (marks.length === 0) {
        hint.textContent = 'Drag to mark an area · Esc to cancel';
        return;
      }
      hint.textContent =
        (marks.length === 1 ? '1 area marked' : marks.length + ' areas marked') +
        ' · drag to add another · Esc cancels';
    };

    const paintActions = (): void => {
      const count = total();
      sendButton.textContent = count > 1 ? 'Send ' + count + ' areas' : 'Send';
      addButton.style.display = pending ? '' : 'none';
      addButton.disabled = marks.length >= MAX_MARKS;
      undoButton.style.display = marks.length ? '' : 'none';
    };

    const showCard = (): void => {
      const rect = pending;
      if (!rect) return;
      card.style.display = 'block';
      paintActions();
      const width = Math.min(300, viewportWidth() - 16);
      card.style.width = width + 'px';
      card.style.left = Math.min(Math.max(8, rect.x), Math.max(8, viewportWidth() - width - 8)) + 'px';
      const below = rect.y + rect.height + 8;
      const top =
        below + card.offsetHeight <= viewportHeight() - 8
          ? below
          : Math.max(8, rect.y - card.offsetHeight - 8);
      card.style.top = top + 'px';
      note.focus();
      // Again on the next frame: a textarea that was hidden a moment ago drops the first
      // keystroke otherwise.
      requestAnimationFrame(function () {
        note.focus();
      });
    };

    /* -------------------------------------------------------------- the mark list */

    const commit = (): boolean => {
      const rect = pending;
      if (!rect) return false;
      pending = undefined;
      dragBox.style.display = 'none';
      card.style.display = 'none';
      if (marks.length < MAX_MARKS) {
        const box = document.createElement('div');
        box.className = 'box';
        place(box, rect);
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = String(marks.length + 1);
        box.appendChild(badge);
        // Before the card, so the comment box is never painted under a badge.
        root.insertBefore(box, card);
        marks.push({ rect, comment: note.value.trim(), el: box });
        note.value = '';
      }
      paintHint();
      paintActions();
      return true;
    };

    const undo = (): void => {
      const last = marks.pop();
      if (last && last.el.parentNode) last.el.parentNode.removeChild(last.el);
      paintHint();
      paintActions();
    };

    /* ------------------------------------------------------------- leaving the mode */

    const removeHost = (): void => {
      if (host.parentNode) host.parentNode.removeChild(host);
    };

    const teardown = (): void => {
      root.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mouseup', onUp, true);
      root.removeEventListener('keydown', onKey, true);
      window.removeEventListener('keydown', onWindowKey, true);
      window.removeEventListener('wheel', block, { capture: true });
      window.removeEventListener('touchmove', block, { capture: true });
      window.removeEventListener('scroll', hold, true);
    };

    const cancel = (): void => {
      if (settled) return;
      settled = true;
      teardown();
      removeHost();
      resolve({ ok: false, reason: 'cancelled' });
    };

    const send = (): void => {
      if (settled) return;
      commit();
      if (marks.length === 0) {
        cancel();
        return;
      }
      settled = true;
      teardown();
      const payload = {
        ok: true,
        marks: marks.map((mark) => ({ rect: mark.rect, comment: mark.comment })),
        url: location.href,
        title: document.title,
      };
      // Drop the dimming but keep the numbers: main crops what is painted from here on, so
      // the badges have to survive one more paint.
      root.classList.add('finishing');
      // The paint is a wish, not a gate. An unfocused or occluded view runs no frames at all,
      // and waiting for one left Send hanging forever with the mark still on the page. So the
      // first of the two wins: the frame when there is one (badges land in the crop), the
      // timer when there is not.
      let done = false;
      const settle = function (): void {
        if (done) return;
        done = true;
        resolve(payload);
      };
      requestAnimationFrame(function () {
        setTimeout(settle, 32);
      });
      setTimeout(settle, 150);
    };

    /* ------------------------------------------------------------------ gestures */

    const block = (event: Event): void => {
      event.preventDefault();
    };

    /** Scroll is frozen while marking: a mark is a viewport rectangle, so the page must not move. */
    let scrollX = 0;
    let scrollY = 0;
    const hold = (): void => {
      if (window.scrollX !== scrollX || window.scrollY !== scrollY) window.scrollTo(scrollX, scrollY);
    };

    const onDown = (event: MouseEvent): void => {
      if (event.button !== 0) return;
      if (card.contains(event.target as Node)) return;
      event.preventDefault();
      event.stopPropagation();
      dragging = true;
      startX = event.clientX;
      startY = event.clientY;
      pending = undefined;
      card.style.display = 'none';
      dragBox.style.display = 'none';
      paintHint();
    };

    const onMove = (event: MouseEvent): void => {
      if (!dragging) return;
      event.preventDefault();
      const rect = rectFrom(event.clientX, event.clientY);
      place(dragBox, rect);
      dragBox.style.display = 'block';
      dragSize.textContent = rect.width + ' × ' + rect.height;
      pending = rect.width >= MIN_SIZE && rect.height >= MIN_SIZE ? rect : undefined;
      paintHint();
    };

    const onUp = (event: MouseEvent): void => {
      if (!dragging) return;
      event.preventDefault();
      dragging = false;
      if (!pending) {
        dragBox.style.display = 'none';
        paintHint();
        return;
      }
      paintHint();
      showCard();
    };

    /**
     * Keys typed into the note. This listener sits *inside* the shadow root on purpose: from
     * outside it a key event is retargeted to the host element, so `event.target` would never
     * be the textarea and every Enter would be swallowed without a trace.
     */
    const onKey = (event: KeyboardEvent): void => {
      if (event.target !== note || event.key !== 'Enter' || event.shiftKey) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.ctrlKey || event.metaKey) {
        commit();
        note.focus();
        return;
      }
      send();
    };

    /** Escape leaves marking mode no matter who holds the focus. */
    const onWindowKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };

    cancelButton.addEventListener('click', function (event) {
      event.preventDefault();
      cancel();
    });
    undoButton.addEventListener('click', function (event) {
      event.preventDefault();
      undo();
      note.focus();
    });
    addButton.addEventListener('click', function (event) {
      event.preventDefault();
      commit();
      note.focus();
    });
    sendButton.addEventListener('click', function (event) {
      event.preventDefault();
      send();
    });

    root.addEventListener('mousedown', onDown, true);
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('mouseup', onUp, true);
    root.addEventListener('keydown', onKey, true);
    window.addEventListener('keydown', onWindowKey, true);
    window.addEventListener('wheel', block, { capture: true, passive: false });
    window.addEventListener('touchmove', block, { capture: true, passive: false });
    window.addEventListener('scroll', hold, true);
    scrollX = window.scrollX;
    scrollY = window.scrollY;

    (host as unknown as { __beeCodeAnnotateCancel?: () => void }).__beeCodeAnnotateCancel = cancel;
    // Introspection hook: the probe and the smoke script drive this via the host element, which
    // is the only handle they have on a closed shadow root.
    (
      host as unknown as {
        __beeCodeAnnotateState?: () => { marks: number; pending: boolean; card: boolean; note: string };
      }
    ).__beeCodeAnnotateState = function () {
      return {
        marks: marks.length,
        pending: pending !== undefined,
        card: card.style.display !== 'none',
        note: note.value,
      };
    };

    paintHint();
    paintActions();
  });
}

/** Source that pulls the overlay back out; resolves when it has been removed. */
export function cancelAnnotateSource(): string {
  return (
    'var host = document.getElementById("__beecode_annotate_overlay");' +
    'if (host && typeof host.__beeCodeAnnotateCancel === "function") host.__beeCodeAnnotateCancel();' +
    'if (host && host.parentNode) host.parentNode.removeChild(host);' +
    'return true;'
  );
}
