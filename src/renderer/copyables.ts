/**
 * One-click copy for everything a message can hold: its text, a code or output block, a
 * table, a picture, a chart or a diagram.
 *
 * `renderMarkdown` emits plain markup with no controls, so the affordances are bolted on
 * afterwards by walking what it produced. One pass serves a finished message, a streaming
 * one (re-rendered on every delta) and a tool card. Each control is a real button showing a
 * glyph — a block carries a bar naming what it holds plus the copy square, so the faint `text`
 * chip that used to sit in the corner of a code block is now the thing you press.
 *
 * Pictures go out through the main process (`copyImage`) because the renderer's own
 * clipboard is refused under WSL; a diagram or a chart is inline SVG painted by the
 * stylesheet, so its computed paint is inlined before it is rasterised — the clone leaves the
 * document and would otherwise come out black.
 */

import { copyImage, copyText } from './clipboard';
import { h } from './dom';

export interface CopyablesOptions {
  /** Raw markdown behind the message: what "Copy message" puts on the clipboard. */
  source?: string;
  /** Reported when a copy fails, so the caller can raise its own notice. */
  notice?: (text: string, level?: 'info' | 'warn') => void;
}

/** Paint properties a stylesheet gave an inline SVG that the clone would lose. */
const PAINT_PROPS = [
  'fill',
  'fill-opacity',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-dasharray',
  'stroke-linecap',
  'stroke-linejoin',
  'opacity',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'letter-spacing',
  'text-anchor',
  'dominant-baseline',
];

// --------------------------------------------------------------- text shapes

/** A table as cells → tab-separated rows: the shape a spreadsheet pastes without a dialog. */
export function tableToTsv(rows: string[][]): string {
  return rows
    .map((cells) => cells.map((cell) => cell.replace(/\s+/g, ' ').trim()).join('\t'))
    .join('\n');
}

/** The text of one table element, cell by cell. */
function tsvOf(table: HTMLTableElement): string {
  const rows: string[][] = [];
  for (const tr of Array.from(table.querySelectorAll('tr'))) {
    rows.push(Array.from(tr.querySelectorAll('th,td')).map((cell) => cell.textContent ?? ''));
  }
  return tableToTsv(rows);
}

/** How many lines a block holds — the count is what makes "Copied" mean something. */
function lineCount(text: string): number {
  return text.length === 0 ? 0 : text.split('\n').length;
}

// ------------------------------------------------------------------ buttons

/** What a copy button paints: the control itself, then a check or a cross for the result.
 *  A glyph keeps the button one square in every state, where a word reflowed the bar. */
const COPY_GLYPH = {
  copy: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M15 5.6H7A2.6 2.6 0 0 0 4.4 8.2v8.2"/></svg>',
  done: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M5.6 12.6l4.2 4.2 8.6-9.4"/></svg>',
  failed: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M7.4 7.4l9.2 9.2"/><path d="M16.6 7.4l-9.2 9.2"/></svg>',
};

interface Flash {
  button: HTMLButtonElement;
  /** The square the glyph is painted into. */
  glyph: HTMLSpanElement;
  /** The spoken name — visually clipped, but it is what a screen reader announces. */
  label: HTMLSpanElement;
  text: string;
  /** The pending label-restore timer, so a second press cancels the first one. */
  timer: number;
}

/**
 * A button that copies, then says so for a moment with a check or a cross. The glyph is
 * restored on a timer, and being a fixed square it never moves under the reader's aim.
 */
function copyButton(text: string, run: () => Promise<boolean>, notice?: CopyablesOptions['notice']): Flash {
  const glyph = h('span', { class: 'copy-glyph' });
  glyph.innerHTML = COPY_GLYPH.copy;
  const label = h('span', { class: 'copy-label', text });
  const button = h('button', { type: 'button', class: 'btn ghost small copy-btn', title: 'Copy to the clipboard' });
  button.append(glyph, label);
  const flash: Flash = { button, glyph, label, text, timer: 0 };
  button.addEventListener('click', () => {
    void run().then((ok) => flashResult(flash, ok, notice));
  });
  return flash;
}

function flashResult(flash: Flash, ok: boolean, notice?: CopyablesOptions['notice']): void {
  flash.label.textContent = ok ? 'Copied' : 'Copy failed';
  flash.glyph.innerHTML = ok ? COPY_GLYPH.done : COPY_GLYPH.failed;
  flash.button.classList.toggle('copied', ok);
  flash.button.classList.toggle('failed', !ok);
  if (!ok) notice?.('The clipboard refused the copy.', 'warn');
  // A second press before the timer fires must not restore an older label over a newer result.
  window.clearTimeout(flash.timer);
  flash.timer = window.setTimeout(() => {
    flash.label.textContent = flash.text;
    flash.glyph.innerHTML = COPY_GLYPH.copy;
    flash.button.classList.remove('copied', 'failed');
  }, 1400);
}

// ------------------------------------------------------------------ raster

function canvasOf(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

/** How much bigger than CSS pixels the raster should be: crisp on a dense screen, not huge. */
function pixelScale(): number {
  return Math.min(2, Math.max(1, window.devicePixelRatio || 1));
}

function drawTo(canvas: HTMLCanvasElement, image: CanvasImageSource): string | null {
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  try {
    return canvas.toDataURL('image/png');
  } catch {
    // A cross-origin source taints the canvas; nothing to do but report it.
    return null;
  }
}

/** An `<img>` (raster fence, inline media, SVG-as-image) → a PNG data URL. */
async function rasterOfImage(img: HTMLImageElement): Promise<string | null> {
  if (!img.complete || !img.naturalWidth) {
    try {
      await img.decode();
    } catch {
      return null;
    }
  }
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  if (!width || !height) return null;
  const scale = pixelScale();
  return drawTo(canvasOf(width * scale, height * scale), img);
}

/**
 * An inline `<svg>` painted by the stylesheet → a PNG data URL.
 *
 * The clone is serialised and drawn through an `<img>`, which means it is rendered with no
 * stylesheet and no custom properties: every paint the class rules supplied is copied over
 * as a presentation attribute first, and the surface the block sat on is laid in behind it so
 * the picture does not land on a transparent hole.
 */
async function rasterOfSvg(svg: SVGSVGElement): Promise<string | null> {
  const box = svg.getBoundingClientRect();
  const width = Math.round(box.width || svg.clientWidth);
  const height = Math.round(box.height || svg.clientHeight);
  if (!width || !height) return null;

  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('width', String(width));
  clone.setAttribute('height', String(height));
  const from = [svg, ...Array.from(svg.querySelectorAll('*'))];
  const to = [clone, ...Array.from(clone.querySelectorAll('*'))];
  if (from.length !== to.length) return null;
  for (let i = 0; i < from.length; i += 1) {
    const source = from[i]!;
    const target = to[i]!;
    if (!(source instanceof Element) || !(target instanceof Element)) continue;
    const computed = getComputedStyle(source);
    for (const prop of PAINT_PROPS) {
      const value = computed.getPropertyValue(prop);
      if (value) target.setAttribute(prop, value);
    }
  }

  const surface = getComputedStyle(svg.closest('figure') ?? svg.parentElement ?? svg).backgroundColor;
  if (surface && surface !== 'transparent' && surface !== 'rgba(0, 0, 0, 0)') {
    const backdrop = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    backdrop.setAttribute('x', '0');
    backdrop.setAttribute('y', '0');
    backdrop.setAttribute('width', String(width));
    backdrop.setAttribute('height', String(height));
    backdrop.setAttribute('fill', surface);
    clone.insertBefore(backdrop, clone.firstChild);
  }

  const markup = new XMLSerializer().serializeToString(clone);
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
  const image = new Image();
  const loaded = new Promise<void>((resolve) => {
    image.onload = () => resolve();
    image.onerror = () => resolve();
  });
  image.src = url;
  await loaded;
  if (!image.naturalWidth) return null;
  const scale = pixelScale();
  return drawTo(canvasOf(width * scale, height * scale), image);
}

/** Whichever raster the node needs — the SVG path for a chart or a diagram, else the img. */
async function rasterOf(node: Element): Promise<string | null> {
  if (node instanceof HTMLImageElement) return rasterOfImage(node);
  if (node instanceof SVGSVGElement) return rasterOfSvg(node);
  const inner = node.querySelector('svg');
  if (inner instanceof SVGSVGElement) return rasterOfSvg(inner);
  const img = node.querySelector('img');
  return img instanceof HTMLImageElement ? rasterOfImage(img) : null;
}

// ------------------------------------------------------------------ blocks

/** The bar that sits above a copyable block: what it is on the left, the actions on the right.
 *  A `note` qualifies the label — why the block shows its source instead of rendering. */
function bar(label: string, flashes: Flash[], note?: string): HTMLElement {
  return h(
    'div',
    { class: 'copy-bar' },
    h('span', { class: 'copy-kind' }, label, note ? h('span', { class: 'copy-kind-note', text: note }) : null),
    ...flashes.map((flash) => flash.button),
  );
}

/** Put a bar + the block itself inside one `.copy-block`, so the bar scrolls with it. */
function wrapBlock(node: Element, head: HTMLElement): HTMLElement {
  const wrap = h('div', { class: 'copy-block' });
  node.replaceWith(wrap);
  wrap.append(head, node);
  return wrap;
}

function dressCodeBlock(pre: HTMLElement, notice?: CopyablesOptions['notice']): void {
  const text = pre.textContent ?? '';
  if (!text.trim()) return;
  const lang = pre.dataset.lang ?? pre.closest('figure')?.getAttribute('data-lang') ?? '';
  const flash = copyButton('Copy code', async () => {
    return copyText(text);
  }, notice);
  flash.button.title = `Copy ${lineCount(text)} ${lineCount(text) === 1 ? 'line' : 'lines'} to the clipboard`;
  // A ```ui fence whose widget did not compile stands in for the widget: say so on the bar.
  const note = pre.dataset.uiFailed ? 'not rendered' : undefined;
  wrapBlock(pre, bar(lang || 'output', [flash], note));
}

function dressTable(table: HTMLTableElement, notice?: CopyablesOptions['notice']): void {
  const tsv = tsvOf(table);
  if (!tsv.trim()) return;
  const rows = tsv.split('\n').length;
  const flash = copyButton('Copy table', async () => copyText(tsv), notice);
  flash.button.title = `Copy ${rows} ${rows === 1 ? 'row' : 'rows'} as tab-separated text`;
  wrapBlock(table, bar('table', [flash]));
}

/** A picture in a figure — a raster fence, an ```svg fence or a media frame. */
function dressFigure(figure: HTMLElement, notice?: CopyablesOptions['notice']): void {
  const picture = figure.querySelector('img.media-img');
  const drawing = picture ? null : figure.querySelector('svg');
  const target = picture ?? drawing;
  if (!target) return;
  const kind = figure.classList.contains('chart-block')
    ? 'chart'
    : figure.classList.contains('diagram-block')
      ? 'diagram'
      : 'image';
  const caption = figure.querySelector('figcaption')?.textContent?.trim() ?? '';
  const flash = copyButton('Copy image', async () => {
    const png = await rasterOf(target);
    return png ? copyImage(png) : false;
  }, notice);
  flash.button.title = caption ? `Copy “${caption}” as a PNG` : 'Copy as a PNG';
  const head = bar(kind, [flash]);
  // Inside the figure rather than around it: a figure is already the block, and its own
  // margins and border must stay where the stylesheet put them.
  figure.classList.add('copy-figure');
  figure.insertBefore(head, figure.firstChild);
}

/**
 * An image inside a paragraph. It is prose, not a block, so it keeps its line and gains a
 * chip that only appears over it — a bar here would break the sentence in half.
 */
function dressInlineImage(img: HTMLImageElement, notice?: CopyablesOptions['notice']): void {
  const flash = copyButton('Copy image', async () => {
    const png = await rasterOfImage(img);
    return png ? copyImage(png) : false;
  }, notice);
  const wrap = h('span', { class: 'copy-inline' });
  img.replaceWith(wrap);
  wrap.append(img, h('span', { class: 'copy-inline-chip' }, flash.button));
}

function dressMessage(root: HTMLElement, source: string, body: HTMLElement | null, notice?: CopyablesOptions['notice']): void {
  if (root.querySelector('.msg-copy-row')) return;
  const text = source.trim().length > 0 ? source : (body?.textContent ?? '');
  if (!text.trim()) return;
  const flash = copyButton('Copy message', async () => copyText(text), notice);
  flash.button.title = 'Copy this message as Markdown';
  root.append(h('div', { class: 'msg-copy-row' }, flash.button));
}

// -------------------------------------------------------------------- pass

/**
 * Dress `root` with its copy controls.
 *
 * Re-runnable: every guard is structural (a wrapped block carries `.copy-block`, a dressed
 * figure `copy-figure`, a message one `.msg-copy-row`), so the streaming path can call this
 * again after every re-render of the body without stacking a second set of controls on a
 * node that survived.
 */
export function decorateCopyables(root: HTMLElement, options: CopyablesOptions = {}): void {
  const notice = options.notice;

  // Figures first: their error cards and captions contain <pre> elements that must not each
  // grow a bar of their own.
  for (const figure of Array.from(root.querySelectorAll('figure'))) {
    if (figure.classList.contains('copy-figure')) continue;
    dressFigure(figure as HTMLElement, notice);
  }

  for (const pre of Array.from(root.querySelectorAll('pre'))) {
    if (pre.closest('figure') || pre.closest('.copy-block')) continue;
    dressCodeBlock(pre as HTMLElement, notice);
  }

  for (const table of Array.from(root.querySelectorAll('table'))) {
    if (table.closest('.copy-block')) continue;
    dressTable(table as HTMLTableElement, notice);
  }

  for (const img of Array.from(root.querySelectorAll('img.media-img-inline'))) {
    if (img.closest('.copy-inline')) continue;
    dressInlineImage(img as HTMLImageElement, notice);
  }

  if (options.source !== undefined) {
    dressMessage(root, options.source, root.querySelector('.body'), notice);
  }
}
