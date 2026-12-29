import { renderChart } from './chart';
import { renderDiagram } from './diagram';
import {
  inlineImage,
  isRasterLanguage,
  mediaLanguage,
  renderMediaFrame,
  renderRasterFrame,
  renderSvgFrame,
} from './media';
import { renderUiFence } from './uiFence';

type Props = Record<string, unknown> & {
  class?: string;
  text?: string;
  html?: string;
  on?: Record<string, (event: Event) => void>;
  dataset?: Record<string, string>;
};

/** Minimal element factory — no framework, no virtual DOM, no innerHTML for user text. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props | null = null,
  ...children: Array<Node | string | null | undefined | false>
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') el.className = String(value);
      else if (key === 'text') el.textContent = String(value);
      else if (key === 'html') el.innerHTML = String(value); // only ever called with markdown output
      else if (key === 'dataset') Object.assign(el.dataset, value as Record<string, string>);
      else if (key === 'on') {
        for (const [event, handler] of Object.entries(value as Record<string, (e: Event) => void>)) {
          el.addEventListener(event, handler);
        }
      } else if (key in el) {
        (el as unknown as Record<string, unknown>)[key] = value;
      } else {
        el.setAttribute(key, String(value));
      }
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return el;
}

/** The scroll containers a rebuilt node sits in: itself, then its ancestors. */
function scrollChain(node: HTMLElement): HTMLElement[] {
  const chain: HTMLElement[] = [];
  for (let el: HTMLElement | null = node; el; el = el.parentElement) chain.push(el);
  return chain;
}

/** Offsets taken by clear(), to be put back once its caller has built the new content. */
const heldScroll = new Map<HTMLElement, { top: number; left: number }>();
let scrollRestoreQueued = false;

/** The part of a scroll container restoreHeldScroll needs — an HTMLElement satisfies it. */
export interface ScrollBox {
  scrollTop: number;
  scrollLeft: number;
  isConnected: boolean;
}

/**
 * Put back the offsets a rebuild may keep: every container still in the document whose
 * offset differs from the one clear() read. Not "only while it reads 0": the browser's own
 * scroll anchoring shifts a container while the replacement content lays out, and that
 * shift must not win over the reader's place — a toggle moved the settings page by the
 * height of the row that changed. A render that positions a container itself says so with
 * releaseScroll().
 */
export function restoreHeldScroll(spots: ReadonlyArray<{ el: ScrollBox; top: number; left: number }>): void {
  for (const { el, top, left } of spots) {
    if (!el.isConnected) continue;
    if (el.scrollTop === top && el.scrollLeft === left) continue;
    el.scrollTop = top;
    el.scrollLeft = left;
  }
}

/**
 * The render positioned this container itself — a transcript pinned to the tail, a terminal
 * following its output — so forget the offset clear() took instead of putting it back over
 * the render's own choice. Only this node: an ancestor's offset is still the reader's.
 */
export function releaseScroll(node: HTMLElement): void {
  heldScroll.delete(node);
}

function flushHeldScroll(): void {
  scrollRestoreQueued = false;
  const spots = [...heldScroll].map(([el, spot]) => ({ el, ...spot }));
  heldScroll.clear();
  restoreHeldScroll(spots);
}

/**
 * Empty a node without losing the reader's place.
 *
 * Removing the children collapses the scroll height, which clamps every scroll container
 * around them to 0 — so a repaint (a ticked checkbox, a saved setting, a re-read list) used
 * to jump the page back to the top. The offsets are read first and put back on a microtask,
 * once the caller has synchronously built the replacement content.
 */
export function clear(node: HTMLElement): void {
  for (const el of scrollChain(node)) {
    if (el.scrollTop !== 0 || el.scrollLeft !== 0) heldScroll.set(el, { top: el.scrollTop, left: el.scrollLeft });
  }
  while (node.firstChild) node.removeChild(node.firstChild);
  if (heldScroll.size > 0 && !scrollRestoreQueued) {
    scrollRestoreQueued = true;
    queueMicrotask(flushHeldScroll);
  }
}

/**
 * Open the next rebuild of a node at the top: another settings section or another
 * side-panel tab is a different page, not a repaint of the one being read.
 */
export function resetScroll(node: HTMLElement): void {
  for (const el of scrollChain(node)) {
    heldScroll.delete(el);
    el.scrollTop = 0;
    el.scrollLeft = 0;
  }
}

/**
 * What a scroll event on the transcript means. A reader scrolling up into the history leaves
 * the tail. A viewport that merely shrank — the composer growing when its hint line appears,
 * or the input wrapping — moves the tail out of reach without the reader touching anything:
 * the offset is identical, only `scrollHeight - clientHeight` grew. Reading that as the
 * reader leaving is what freezes the transcript while the agent is still writing.
 */
export function followTailAfterScroll(input: {
  /** Whether the view was following the tail before this event. */
  following: boolean;
  /** The container's offset now. */
  scrollTop: number;
  /** The offset the app last set or observed. */
  lastScrollTop: number;
  /** Whether the container sits at its tail now. */
  atTail: boolean;
}): boolean {
  if (input.atTail) return true;
  return input.scrollTop === input.lastScrollTop ? input.following : false;
}

/** A node of an icon: the centre of a donut on the icon's 24x24 grid. */
export type IconNode = readonly [x: number, y: number];

/**
 * Inline SVG glyph on a 24x24 grid, stroked in `currentColor` so it takes the colour of the
 * button it sits in. `nodes` are donuts — stroked circles with a hole — which is what makes a
 * branch glyph read as three connected points instead of a plain line.
 */
export function svgIcon(spec: { paths?: readonly string[]; nodes?: readonly IconNode[] }): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg' as const;
  const svg = document.createElementNS(ns, 'svg') as SVGSVGElement;
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of spec.paths ?? []) {
    const path = document.createElementNS(ns, 'path') as SVGPathElement;
    path.setAttribute('d', d);
    svg.append(path);
  }
  for (const [cx, cy] of spec.nodes ?? []) {
    const node = document.createElementNS(ns, 'circle') as SVGCircleElement;
    node.setAttribute('cx', String(cx));
    node.setAttribute('cy', String(cy));
    // r + stroke-width / 2 is the outer edge, so the ring is exactly as thick as a line.
    node.setAttribute('r', '2.5');
    svg.append(node);
  }
  return svg;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * `graph` is both a chart alias and a Mermaid header (`graph LR`), so the first meaningful
 * line of the fence decides which renderer owns it.
 */
function isMermaidHeader(source: string): boolean {
  const first = source
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith('%%'));
  return !!first && /^(?:flowchart|graph)\b/i.test(first);
}

/**
 * Safe Markdown for assistant and user messages: headings, nested ordered/unordered lists, GFM
 * tables, blockquotes, rules, fenced code with a language label and inline formatting
 * (code, links, bold, italic, strikethrough). Raw HTML is escaped first, so model output
 * can never inject markup. A fence that draws rather than reads never reaches the <pre>:
 * \`\`\`chart goes to chart.ts, \`\`\`mermaid and \`\`\`diagram to diagram.ts, \`\`\`svg and the raster
 * languages (\`\`\`png / \`\`\`jpg / \`\`\`gif / \`\`\`webp) to media.ts, everything else stays code.
 */
export function renderMarkdown(text: string): string {
  if (!text) return '';
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const fence = /^\s*(\x60\x60\x60+|~~~+)\s*([\w+#.-]*)/.exec(line);
    if (fence) {
      const marker = fence[1] ?? '\x60\x60\x60';
      const lang = (fence[2] ?? '').toLowerCase();
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith(marker)) {
        body.push(lines[i] ?? '');
        i += 1;
      }
      const closed = i < lines.length;
      i += 1; // the closing fence (absent while a message is still streaming)
      const source = body.join('\n');
      if (lang === 'mermaid' || lang === 'diagram' || (lang === 'graph' && isMermaidHeader(source))) {
        // A Mermaid flowchart or sequence diagram, laid out and drawn as themed inline SVG.
        out.push(renderDiagram(source));
      } else if (lang === 'svg' || lang === 'svg+xml') {
        // A drawing: shipped to an <img> data URL, so its scripts never run in this page.
        out.push(renderSvgFrame(source));
      } else if (isRasterLanguage(lang)) {
        // A picture: base64 or a data: URL, captioned with the size read from its header.
        out.push(renderRasterFrame(source, lang));
      } else if (mediaLanguage(lang)) {
        out.push(renderMediaFrame(source, lang));
      } else if (lang === 'chart' || lang === 'chartjs' || lang === 'plot' || lang === 'graph') {
        // Includes bare ```graph, which is a chart spec unless its first line is a Mermaid header.
        out.push(renderChart(source));
      } else {
        // Generative UI: a closed ```ui fence compiles to a widget. While the model is still
        // writing it — or when it does not compile — the fence keeps the code block it would
        // have shown as any other fence — marked `data-ui-failed` when the widget did not compile,
        // so the bar can say so — and a failed widget adds the reason underneath.
        const widget = lang === 'ui' && closed ? renderUiFence(source) : undefined;
        if (widget?.ok) {
          out.push(widget.html);
        } else {
          const label = lang ? ' data-lang="' + escapeHtml(lang) + '"' : '';
          const failed = widget ? ' data-ui-failed="1"' : '';
          out.push('<pre class="md-pre"' + label + failed + '><code>' + escapeHtml(source) + '</code></pre>');
          if (widget) out.push('<p class="ui-error">' + escapeHtml(widget.error) + '</p>');
        }
      }
      continue;
    }

    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const level = (heading[1] ?? '#').length;
      out.push('<h' + level + ' class="md-heading">' + inline(heading[2] ?? '') + '</h' + level + '>');
      i += 1;
      continue;
    }

    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push('<hr class="md-hr"/>');
      i += 1;
      continue;
    }

    if (/^\s{0,3}>/.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i] ?? '')) {
        quoted.push((lines[i] ?? '').replace(/^\s{0,3}>\s?/, ''));
        i += 1;
      }
      out.push('<blockquote class="md-quote">' + inline(quoted.join('\n')) + '</blockquote>');
      continue;
    }

    if (isTableStart(lines, i)) {
      const rendered = renderTable(lines, i);
      out.push(rendered.html);
      i = rendered.next;
      continue;
    }

    if (LIST_ITEM.test(line)) {
      const rendered = renderList(lines, i);
      out.push(rendered.html);
      i = rendered.next;
      continue;
    }

    const paragraph: string[] = [];
    while (i < lines.length) {
      const current = lines[i] ?? '';
      if (!current.trim() || startsBlock(lines, i)) break;
      paragraph.push(inline(current.trim()));
      i += 1;
    }
    if (paragraph.length) out.push('<p class="md-p">' + paragraph.join('<br/>') + '</p>');
  }

  return out.join('');
}

const LIST_ITEM = /^\s*([-*+]|\d+[.)])\s+/;

/** True when the line opens a new block, so a running paragraph has to stop. */
function startsBlock(lines: string[], index: number): boolean {
  const line = lines[index] ?? '';
  if (/^\s*(\x60\x60\x60+|~~~+)/.test(line)) return true;
  if (/^\s{0,3}#{1,6}\s+/.test(line)) return true;
  if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) return true;
  if (/^\s{0,3}>/.test(line)) return true;
  if (LIST_ITEM.test(line)) return true;
  return isTableStart(lines, index);
}

function isTableStart(lines: string[], index: number): boolean {
  const header = lines[index] ?? '';
  const separator = lines[index + 1] ?? '';
  if (!header.includes('|') || !separator.includes('|')) return false;
  return /^[\s|:-]+$/.test(separator) && separator.includes('-');
}

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function renderTable(lines: string[], start: number): { html: string; next: number } {
  const header = splitRow(lines[start] ?? '');
  const alignments = splitRow(lines[start + 1] ?? '').map((cell) => {
    if (/^:.*:$/.test(cell)) return 'center';
    if (/:$/.test(cell)) return 'right';
    return 'left';
  });
  const head =
    '<thead><tr>' +
    header
      .map((cell, index) => '<th style="text-align:' + (alignments[index] ?? 'left') + '">' + inline(cell) + '</th>')
      .join('') +
    '</tr></thead>';
  const rows: string[] = [];
  let i = start + 2;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (!line.trim() || !line.includes('|')) break;
    const cells = splitRow(line);
    rows.push(
      '<tr>' +
        cells
          .map((cell, index) => '<td style="text-align:' + (alignments[index] ?? 'left') + '">' + inline(cell) + '</td>')
          .join('') +
        '</tr>',
    );
    i += 1;
  }
  return { html: '<table class="md-table">' + head + '<tbody>' + rows.join('') + '</tbody></table>', next: i };
}

interface ListItem {
  level: number;
  ordered: boolean;
  text: string;
}

function renderList(lines: string[], start: number): { html: string; next: number } {
  const items: ListItem[] = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const match = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (!match) {
      // A blank line ends the list; an indented line continues the previous item.
      const previous = items[items.length - 1];
      if (previous && line.trim() && /^\s{2,}\S/.test(line)) {
        previous.text += ' ' + line.trim();
        i += 1;
        continue;
      }
      break;
    }
    const indent = (match[1] ?? '').replace(/\t/g, '  ').length;
    items.push({
      level: Math.min(Math.floor(indent / 2), 5),
      ordered: /^\d/.test(match[2] ?? ''),
      text: match[3] ?? '',
    });
    i += 1;
  }
  return { html: buildList(items), next: i };
}

function buildList(items: ListItem[]): string {
  const tag = (ordered: boolean): string => (ordered ? 'ol' : 'ul');
  let html = '';
  const stack: Array<{ level: number; ordered: boolean }> = [];
  for (const item of items) {
    const top = stack[stack.length - 1];
    if (!top) {
      stack.push({ level: item.level, ordered: item.ordered });
      html += '<' + tag(item.ordered) + ' class="md-list">';
    } else if (item.level > top.level) {
      stack.push({ level: item.level, ordered: item.ordered });
      html += '<' + tag(item.ordered) + ' class="md-list">';
    } else {
      while (stack.length > 1 && item.level < (stack[stack.length - 1] as { level: number }).level) {
        const closed = stack.pop() as { level: number; ordered: boolean };
        html += '</li></' + tag(closed.ordered) + '>';
      }
      const current = stack[stack.length - 1] as { level: number; ordered: boolean };
      if (current.ordered !== item.ordered) {
        stack.pop();
        html += '</li></' + tag(current.ordered) + '>';
        stack.push({ level: item.level, ordered: item.ordered });
        html += '<' + tag(item.ordered) + ' class="md-list">';
      } else {
        html += '</li>';
      }
    }
    html += '<li>' + inline(item.text);
  }
  while (stack.length) {
    const closed = stack.pop() as { level: number; ordered: boolean };
    html += '</li></' + tag(closed.ordered) + '>';
  }
  return html;
}

/**
 * Inline formatting. The text is escaped before any pattern runs, so the only markup in the
 * result is the one produced here; code spans are parked behind placeholders so their
 * content is never formatted twice.
 */
function inline(text: string): string {
  const codeSpans: string[] = [];
  let work = escapeHtml(text).replace(/\x60([^\x60]+)\x60/g, (_match, code: string) => {
    codeSpans.push(code);
    return '\u0000' + (codeSpans.length - 1) + '\u0000';
  });
  work = work
    // `![alt](data:image/…;base64,…)` first — the link rule below would swallow the label.
    .replace(
      /!\[([^\]]*)\]\(([^)\s]+)\)/g,
      (match: string, alt: string, href: string) => inlineImage(alt, href) ?? match,
    )
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match: string, labelText: string, href: string) => {
      if (!/^(https?:|mailto:)/i.test(href)) return match;
      return '<a href="' + href + '" target="_blank" rel="noreferrer noopener">' + labelText + '</a>';
    })
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/(^|[^_\w])_([^_\n]+)_(?![\w])/g, '$1<em>$2</em>');
  return work.replace(/\u0000(\d+)\u0000/g, (_match, codeIndex: string) => {
    return '<code>' + (codeSpans[Number(codeIndex)] ?? '') + '</code>';
  });
}

/** Pretty-print a JSON tool payload, clipped so a tool card stays readable. */
export function formatJsonForDisplay(value: string, maxChars = 4000): string {
  try {
    const pretty = JSON.stringify(JSON.parse(value), null, 2);
    return pretty.length > maxChars ? `${pretty.slice(0, maxChars)}\n…[truncated]` : pretty;
  } catch {
    return value.length > maxChars ? `${value.slice(0, maxChars)}…` : value;
  }
}
