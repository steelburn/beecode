/**
 * Dependency-free diagrams for assistant messages.
 *
 * The model already knows Mermaid, so that is the syntax a fenced block carries; this
 * module turns the two diagram types that actually show up in a conversation — `flowchart`
 * (a.k.a. `graph`) and `sequenceDiagram` — into a markup-safe `<figure>`. There is no
 * layout engine and no DOM: the parser, the ranker and the SVG builder are pure, so
 * `diagram.test.ts` runs them in plain node exactly like `chart.ts`, and the same string
 * can be reused for exports.
 *
 * The layout is deliberately simple (longest-path ranking, insertion order inside a rank,
 * cubic spline edges with an explicit arrowhead polygon) — enough for the boxes-and-arrows
 * diagrams that document a decision or a call flow. Anything outside the subset comes back
 * as an error card naming the supported syntax, so the model can retry instead of the user
 * staring at a wall of source.
 */

/** Everything the model wrote is text first: nothing reaches the markup unescaped. */
function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const CHAR_W = 6.6; // ~ average glyph width at font-size 12
const LINE_H = 16;
const MAX_LABEL_CHARS = 22;

export type NodeShape =
  | 'rect'
  | 'round'
  | 'stadium'
  | 'subroutine'
  | 'cylinder'
  | 'diamond'
  | 'hexagon'
  | 'circle'
  | 'parallelogram';

export interface FlowNode {
  id: string;
  label: string;
  shape: NodeShape;
}

export interface FlowEdge {
  from: string;
  to: string;
  label: string;
  dashed: boolean;
}

export interface Flowchart {
  direction: 'TD' | 'LR' | 'RL' | 'BT';
  nodes: FlowNode[];
  edges: FlowEdge[];
}

export interface SeqParticipant {
  id: string;
  label: string;
  actor: boolean;
}

export interface SeqMessage {
  from: string;
  to: string;
  label: string;
  dashed: boolean;
}

export interface SeqNote {
  /** Participant ids the note spans; empty means "all of them". */
  over: string[];
  label: string;
}

export interface SequenceDiagram {
  participants: SeqParticipant[];
  /** Ordered: a note sits between the messages around it. */
  steps: Array<{ kind: 'message'; message: SeqMessage } | { kind: 'note'; note: SeqNote }>;
}

export type ParsedDiagram =
  | { ok: true; kind: 'flowchart'; flowchart: Flowchart }
  | { ok: true; kind: 'sequence'; sequence: SequenceDiagram }
  | { ok: false; error: string };

const SHAPES: Array<[open: string, close: string, shape: NodeShape]> = [
  ['((', '))', 'circle'],
  ['([', '])', 'stadium'],
  ['[[', ']]', 'subroutine'],
  ['[(', ')]', 'cylinder'],
  ['{{', '}}', 'hexagon'],
  ['[/', '/]', 'parallelogram'],
  ['[\\', '\\]', 'parallelogram'],
  ['[', ']', 'rect'],
  ['(', ')', 'round'],
  ['{', '}', 'diamond'],
];

/** ```mermaid / ```diagram blocks both land here. */
export function parseDiagram(source: string): ParsedDiagram {
  const lines = source
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/%%.*$/, '').trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return { ok: false, error: 'the diagram block is empty' };

  const header = lines[0];
  const flow = /^(?:flowchart|graph)\b\s*([a-zA-Z]{2})?/.exec(header);
  if (flow) {
    const direction = directionOf(flow[1]);
    try {
      return { ok: true, kind: 'flowchart', flowchart: parseFlowchart(lines.slice(1), direction) };
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  }
  if (/^sequenceDiagram\b/i.test(header)) {
    try {
      return { ok: true, kind: 'sequence', sequence: parseSequence(lines.slice(1)) };
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  }
  return {
    ok: false,
    error: `unsupported diagram type "${header.split(' ')[0]}" — use flowchart (graph) TD/LR or sequenceDiagram`,
  };
}

function directionOf(raw: string | undefined): Flowchart['direction'] {
  switch ((raw ?? '').toUpperCase()) {
    case 'LR':
      return 'LR';
    case 'RL':
      return 'RL';
    case 'BT':
      return 'BT';
    default:
      return 'TD';
  }
}

// ---------------------------------------------------------------- flowchart parsing

const IGNORED_FLOW_STATEMENT =
  /^(?:subgraph|end|classDef|class|style|linkStyle|click|direction)\b/i;

function parseFlowchart(lines: string[], direction: Flowchart['direction']): Flowchart {
  const nodes = new Map<string, FlowNode>();
  const edges: FlowEdge[] = [];
  const remember = (ref: NodeRef): void => {
    const known = nodes.get(ref.id);
    // A later `A[Real label]` after a bare `A` wins; a bare `A` never erases a label.
    if (!known) nodes.set(ref.id, { id: ref.id, label: ref.label, shape: ref.shape });
    else if (ref.shaped) nodes.set(ref.id, { id: ref.id, label: ref.label, shape: ref.shape });
  };

  for (const line of lines) {
    if (IGNORED_FLOW_STATEMENT.test(line)) continue;
    for (const statement of splitStatements(line)) parseFlowStatement(statement, remember, edges);
  }
  if (nodes.size === 0) throw new Error('no nodes found — expected lines like `A[Start] --> B{Ok?}`');
  return { direction, nodes: [...nodes.values()], edges };
}

/** `;` separates two statements on one line in Mermaid. */
function splitStatements(line: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '[' || ch === '(' || ch === '{') depth += 1;
    else if (ch === ']' || ch === ')' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === ';' && depth === 0) {
      parts.push(line.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(line.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

interface NodeRef {
  id: string;
  label: string;
  shape: NodeShape;
  /** true when the statement wrote a shape (`A[label]`), so its label is authoritative. */
  shaped: boolean;
}

function parseFlowStatement(
  statement: string,
  remember: (ref: NodeRef) => void,
  edges: FlowEdge[],
): void {
  let pos = 0;
  const first = readNode(statement, pos);
  if (!first) throw new Error(`cannot read "${statement}" — expected a node id such as \`A[Start]\``);
  pos = first.end;
  remember(first.ref);
  let group: NodeRef[] = [first.ref];

  while (pos < statement.length) {
    pos = skipSpaces(statement, pos);
    if (pos >= statement.length) break;
    if (statement[pos] === '&') {
      const next = readNode(statement, skipSpaces(statement, pos + 1));
      if (!next) throw new Error(`cannot read the node after \`&\` in "${statement}"`);
      remember(next.ref);
      group.push(next.ref);
      pos = next.end;
      continue;
    }
    const arrow = matchEdge(statement, pos);
    if (!arrow) {
      throw new Error(
        `cannot read "${statement.slice(pos)}" — expected an arrow such as \`-->\`, \`-->|label|\` or \`-. label .->\``,
      );
    }
    pos = skipSpaces(statement, arrow.end);
    let label = arrow.label;
    if (statement[pos] === '|') {
      const close = statement.indexOf('|', pos + 1);
      if (close < 0) throw new Error(`unclosed edge label in "${statement}"`);
      label = cleanLabel(statement.slice(pos + 1, close));
      pos = skipSpaces(statement, close + 1);
    }
    const target = readNode(statement, pos);
    if (!target) throw new Error(`cannot read the node after \`${arrow.token}\` in "${statement}"`);
    remember(target.ref);
    for (const from of group) {
      edges.push({ from: from.id, to: target.ref.id, label, dashed: arrow.dashed });
    }
    group = [target.ref];
    pos = target.end;
  }
}

function skipSpaces(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  return i;
}

function readNode(text: string, pos: number): { ref: NodeRef; end: number } | null {
  const start = skipSpaces(text, pos);
  const id = /^[A-Za-z_][\w$-]*/.exec(text.slice(start));
  if (!id) return null;
  const after = start + id[0].length;
  for (const [open, close, shape] of SHAPES) {
    if (!text.startsWith(open, after)) continue;
    const end = text.indexOf(close, after + open.length);
    if (end < 0) continue;
    return {
      ref: { id: id[0], label: cleanLabel(text.slice(after + open.length, end)), shape, shaped: true },
      end: end + close.length,
    };
  }
  return { ref: { id: id[0], label: id[0], shape: 'rect', shaped: false }, end: after };
}

/** `A -- text --> B` and `A -.text.-> B` carry the label inside the operator, `A -->|text| B` after it. */
function matchEdge(
  text: string,
  pos: number,
): { token: string; end: number; label: string; dashed: boolean } | null {
  // Mermaid also writes the dotted label without spaces (`C -.optional.-> P`), so the label may
  // sit between the two halves of the operator; a bare `-.->` still falls through to `simple`.
  const inline =
    /^(<?)(--|==|-\.)(?:\s+(.+?)\s+|([^.\->|]+?)\s*)(?:--+>>?|==+>>?|\.-+>>?|--+>|==+>)/.exec(
      text.slice(pos),
    );
  const simple = /^(<?)(-{2,}|={2,}|-\.+-?)([>xo])?/.exec(text.slice(pos));
  if (inline && (!simple || inline[0].length > simple[0].length)) {
    return {
      token: inline[0],
      end: pos + inline[0].length,
      label: cleanLabel(inline[3] ?? inline[4]),
      dashed: inline[2] === '-.',
    };
  }
  if (!simple) return null;
  const op = simple[2];
  return {
    token: simple[0],
    end: pos + simple[0].length,
    label: '',
    dashed: op.startsWith('-.'), // dotted edge
  };
}

function cleanLabel(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/^["']|["']$/g, '')
    .trim();
}

// ---------------------------------------------------------------- flowchart layout

interface Placed {
  node: FlowNode;
  lines: string[];
  x: number;
  y: number;
  w: number;
  h: number;
}

function wrapLabel(label: string): string[] {
  const out: string[] = [];
  for (const paragraph of label.split('\n')) {
    const words = paragraph.split(/\s+/).filter((word) => word.length > 0);
    if (words.length === 0) {
      out.push('');
      continue;
    }
    let line = '';
    for (const word of words) {
      const pieces =
        word.length > MAX_LABEL_CHARS
          ? word.match(new RegExp(`.{1,${MAX_LABEL_CHARS}}`, 'g')) ?? [word]
          : [word];
      for (const piece of pieces) {
        if (!line) line = piece;
        else if ((line + ' ' + piece).length <= MAX_LABEL_CHARS) line += ' ' + piece;
        else {
          out.push(line);
          line = piece;
        }
      }
    }
    if (line) out.push(line);
  }
  return out.length > 0 ? out : [''];
}

function sizeNode(node: FlowNode): Placed {
  const lines = wrapLabel(node.label);
  const chars = Math.max(...lines.map((line) => line.length), 1);
  const w = Math.min(220, Math.max(78, Math.round(chars * CHAR_W + 26)));
  const h = lines.length * LINE_H + 20;
  return { node, lines, x: 0, y: 0, w, h };
}

/**
 * Rank every node by longest path from a source. Cycles are common in real diagrams
 * ("retry" arrows), so a DFS marks the edges that close a cycle and ranking simply skips
 * them — the edge is still drawn, it just does not push its target a rank down.
 */
function rankNodes(flowchart: Flowchart): { rank: Map<string, number>; back: Set<FlowEdge> } {
  const forward: FlowEdge[] = [];
  const back = new Set<FlowEdge>();
  const outgoing = new Map<string, FlowEdge[]>();
  for (const edge of flowchart.edges) {
    if (edge.from === edge.to) {
      back.add(edge);
      continue;
    }
    const list = outgoing.get(edge.from) ?? [];
    list.push(edge);
    outgoing.set(edge.from, list);
  }
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (id: string): void => {
    const seen = state.get(id) ?? 0;
    if (seen !== 0) return;
    state.set(id, 1);
    for (const edge of outgoing.get(id) ?? []) {
      if (state.get(edge.to) === 1) back.add(edge);
      else visit(edge.to);
    }
    state.set(id, 2);
  };
  for (const node of flowchart.nodes) visit(node.id);
  for (const edge of flowchart.edges) if (!back.has(edge)) forward.push(edge);

  const rank = new Map<string, number>();
  for (const node of flowchart.nodes) rank.set(node.id, 0);
  let changed = true;
  for (let guard = 0; changed && guard <= flowchart.nodes.length; guard += 1) {
    changed = false;
    for (const edge of forward) {
      const next = (rank.get(edge.from) ?? 0) + 1;
      if (next > (rank.get(edge.to) ?? 0)) {
        rank.set(edge.to, next);
        changed = true;
      }
    }
  }
  return { rank, back };
}

function layoutFlowchart(flowchart: Flowchart): {
  placed: Placed[];
  width: number;
  height: number;
  rank: Map<string, number>;
  back: Set<FlowEdge>;
} {
  const { rank, back } = rankNodes(flowchart);
  const horizontal = flowchart.direction === 'LR' || flowchart.direction === 'RL';
  const sizes = new Map(flowchart.nodes.map((node) => [node.id, sizeNode(node)]));
  const bands = new Map<number, Placed[]>();
  for (const node of flowchart.nodes) {
    const at = rank.get(node.id) ?? 0;
    const list = bands.get(at) ?? [];
    list.push(sizes.get(node.id)!);
    bands.set(at, list);
  }

  // One barycenter pass: a node sits near the average of its parents, which keeps the
  // long edges from crossing a band for no reason.
  const order = new Map<string, number>();
  flowchart.nodes.forEach((node, index) => order.set(node.id, index));
  const parents = new Map<string, string[]>();
  for (const edge of flowchart.edges) {
    if (back.has(edge)) continue;
    const list = parents.get(edge.to) ?? [];
    list.push(edge.from);
    parents.set(edge.to, list);
  }
  for (const list of bands.values()) {
    list.sort((a, b) => {
      const score = (item: Placed): number => {
        const from = (parents.get(item.node.id) ?? []).map((id) => order.get(id) ?? 0);
        const own = order.get(item.node.id) ?? 0;
        return from.length === 0 ? own : from.reduce((sum, v) => sum + v, 0) / from.length;
      };
      return score(a) - score(b);
    });
  }

  const bandGap = 62;
  const nodeGap = 42;
  const keys = [...bands.keys()].sort((a, b) => a - b);
  let cross = 0;
  for (const key of keys) {
    const list = bands.get(key)!;
    const span = list.reduce((sum, item) => sum + (horizontal ? item.h : item.w), 0)
      + nodeGap * Math.max(0, list.length - 1);
    let along = -span / 2;
    for (const item of list) {
      if (horizontal) {
        item.x = cross;
        item.y = along;
        along += item.h + nodeGap;
      } else {
        item.x = along;
        item.y = cross;
        along += item.w + nodeGap;
      }
    }
    const thickness = Math.max(...list.map((item) => (horizontal ? item.w : item.h)));
    cross += thickness + bandGap;
  }

  const placed = [...sizes.values()];
  const pad = 8;
  const minX = Math.min(...placed.map((item) => item.x));
  const minY = Math.min(...placed.map((item) => item.y));
  for (const item of placed) {
    item.x = Math.round(item.x - minX + pad);
    item.y = Math.round(item.y - minY + pad);
  }
  const width = Math.round(Math.max(...placed.map((item) => item.x + item.w)) + pad);
  const height = Math.round(Math.max(...placed.map((item) => item.y + item.h)) + pad);
  return { placed, width, height, rank, back };
}

// ---------------------------------------------------------------- flowchart SVG

function shapeMarkup(item: Placed): string {
  const { x, y, w, h } = item;
  const cls = `dg-node dg-node-${item.node.shape}`;
  switch (item.node.shape) {
    case 'round':
      return `<rect class="${cls}" x="${x}" y="${y}" width="${w}" height="${h}" rx="14" />`;
    case 'stadium':
      return `<rect class="${cls}" x="${x}" y="${y}" width="${w}" height="${h}" rx="${Math.round(h / 2)}" />`;
    case 'subroutine':
      return (
        `<rect class="${cls}" x="${x}" y="${y}" width="${w}" height="${h}" rx="4" />` +
        `<path class="dg-node-mark" d="M${x + 8} ${y} L${x + 8} ${y + h} M${x + w - 8} ${y} L${x + w - 8} ${y + h}" />`
      );
    case 'cylinder': {
      const cap = 9;
      return (
        `<path class="${cls}" d="M${x} ${y + cap} A${w / 2} ${cap} 0 0 1 ${x + w} ${y + cap} ` +
        `L${x + w} ${y + h - cap} A${w / 2} ${cap} 0 0 1 ${x} ${y + h - cap} Z" />` +
        `<path class="dg-node-mark" d="M${x} ${y + cap} A${w / 2} ${cap} 0 0 0 ${x + w} ${y + cap}" />`
      );
    }
    case 'diamond': {
      const midY = y + h / 2;
      return `<polygon class="${cls}" points="${x + w / 2},${y} ${x + w},${midY} ${x + w / 2},${y + h} ${x},${midY}" />`;
    }
    case 'hexagon': {
      const notch = Math.min(16, w / 4);
      const midY = y + h / 2;
      return (
        `<polygon class="${cls}" points="${x + notch},${y} ${x + w - notch},${y} ${x + w},${midY} ` +
        `${x + w - notch},${y + h} ${x + notch},${y + h} ${x},${midY}" />`
      );
    }
    case 'circle': {
      const r = Math.max(w, h) / 2;
      return `<ellipse class="${cls}" cx="${x + w / 2}" cy="${y + h / 2}" rx="${r}" ry="${h / 2}" />`;
    }
    case 'parallelogram': {
      const skew = Math.min(14, w / 4);
      return (
        `<polygon class="${cls}" points="${x + skew},${y} ${x + w},${y} ${x + w - skew},${y + h} ${x},${y + h}" />`
      );
    }
    default:
      return `<rect class="${cls}" x="${x}" y="${y}" width="${w}" height="${h}" rx="8" />`;
  }
}

function labelMarkup(item: Placed): string {
  const cx = item.x + item.w / 2;
  const top = item.y + item.h / 2 - ((item.lines.length - 1) * LINE_H) / 2;
  const spans = item.lines
    .map(
      (line, index) =>
        `<tspan x="${cx}" y="${top + index * LINE_H}">${esc(line)}</tspan>`,
    )
    .join('');
  return `<text class="dg-label" text-anchor="middle" dominant-baseline="central">${spans}</text>`;
}

/** A closed triangle whose tip sits on `(tx, ty)`, pointing away from `(fx, fy)`. */
function arrowHead(fx: number, fy: number, tx: number, ty: number): string {
  const angle = Math.atan2(ty - fy, tx - fx);
  const size = 8;
  const spread = 0.42;
  const ax = tx - size * Math.cos(angle - spread);
  const ay = ty - size * Math.sin(angle - spread);
  const bx = tx - size * Math.cos(angle + spread);
  const by = ty - size * Math.sin(angle + spread);
  const round = (value: number): string => value.toFixed(1);
  return `<polygon class="dg-arrow" points="${round(tx)},${round(ty)} ${round(ax)},${round(ay)} ${round(bx)},${round(by)}" />`;
}

function edgeMarkup(
  edge: FlowEdge,
  from: Placed,
  to: Placed,
  horizontal: boolean,
  route: 'forward' | 'side',
  bow: number,
  side: number,
): string {
  let x0: number;
  let y0: number;
  let x1: number;
  let y1: number;
  let c0x: number;
  let c0y: number;
  let c1x: number;
  let c1y: number;
  if (horizontal) {
    if (route === 'side') {
      // A cycle or a same-rank edge: loop out of the top or bottom of the band rather than
      // drawing straight through the nodes in between.
      const outward = side > 0 ? 1 : -1;
      x0 = from.x + from.w / 2;
      y0 = outward > 0 ? from.y + from.h : from.y;
      x1 = to.x + to.w / 2;
      y1 = outward > 0 ? to.y + to.h : to.y;
      const loop =
        (outward > 0 ? Math.max(from.y + from.h, to.y + to.h) : Math.min(from.y, to.y)) +
        outward * 26;
      c0x = x0;
      c0y = loop;
      c1x = x1;
      c1y = loop;
    } else {
      x0 = from.x + from.w;
      y0 = from.y + from.h / 2;
      x1 = to.x;
      y1 = to.y + to.h / 2;
      const bend = Math.max(18, (x1 - x0) / 2);
      c0x = x0 + bend;
      c0y = y0 + side * bow;
      c1x = x1 - bend;
      c1y = y1 + side * bow;
    }
  } else if (route === 'side') {
    const outward = side > 0 ? 1 : -1;
    x0 = outward > 0 ? from.x + from.w : from.x;
    y0 = from.y + from.h / 2;
    x1 = outward > 0 ? to.x + to.w : to.x;
    y1 = to.y + to.h / 2;
    const loop =
      (outward > 0 ? Math.max(from.x + from.w, to.x + to.w) : Math.min(from.x, to.x)) +
      outward * 26;
    c0x = loop;
    c0y = y0;
    c1x = loop;
    c1y = y1;
  } else {
    x0 = from.x + from.w / 2;
    y0 = from.y + from.h;
    x1 = to.x + to.w / 2;
    y1 = to.y;
    const bend = Math.max(16, (y1 - y0) / 2);
    c0x = x0 + side * bow;
    c0y = y0 + bend;
    c1x = x1 + side * bow;
    c1y = y1 - bend;
  }
  const dash = edge.dashed ? ' stroke-dasharray="4 3"' : '';
  const path =
    `<path class="dg-edge" d="M${x0.toFixed(1)} ${y0.toFixed(1)} C${c0x.toFixed(1)} ${c0y.toFixed(1)} ` +
    `${c1x.toFixed(1)} ${c1y.toFixed(1)} ${x1.toFixed(1)} ${y1.toFixed(1)}"${dash} />`;
  const head = arrowHead(c1x, c1y, x1, y1);
  if (!edge.label) return path + head;
  const midX = (x0 + 3 * c0x + 3 * c1x + x1) / 8;
  const midY = (y0 + 3 * c0y + 3 * c1y + y1) / 8;
  const width = edge.label.length * CHAR_W + 10;
  return (
    `${path}${head}` +
    `<rect class="dg-edge-label-bg" x="${(midX - width / 2).toFixed(1)}" y="${(midY - 9).toFixed(1)}" ` +
    `width="${width.toFixed(1)}" height="18" rx="5" />` +
    `<text class="dg-edge-label" x="${midX.toFixed(1)}" y="${midY.toFixed(1)}" ` +
    `text-anchor="middle" dominant-baseline="central">${esc(edge.label)}</text>`
  );
}

/**
 * How far an edge has to swing sideways to miss the nodes it skips over. A cubic whose two
 * control points sit `bow` off the straight line bulges by 0.75·bow, so that is the number
 * divided back out here.
 */
function bowFor(
  from: Placed,
  to: Placed,
  horizontal: boolean,
  ranks: number[],
  placed: Placed[],
  rank: Map<string, number>,
): number {
  const line = horizontal
    ? (from.y + from.h / 2 + to.y + to.h / 2) / 2
    : (from.x + from.w / 2 + to.x + to.w / 2) / 2;
  let need = 0;
  for (const item of placed) {
    const at = rank.get(item.node.id) ?? 0;
    if (at <= Math.min(ranks[0]!, ranks[1]!) || at >= Math.max(ranks[0]!, ranks[1]!)) continue;
    const cross = horizontal ? item.y + item.h / 2 : item.x + item.w / 2;
    const half = horizontal ? item.h / 2 : item.w / 2;
    const distance = Math.abs(cross - line) + half + 12;
    need = Math.max(need, distance);
  }
  return need === 0 ? 0 : Math.ceil(need / 0.75);
}

export function flowchartSvg(flowchart: Flowchart): string {
  const { placed, width, height, rank, back } = layoutFlowchart(flowchart);
  const horizontal = flowchart.direction === 'LR' || flowchart.direction === 'RL';
  const byId = new Map(placed.map((item) => [item.node.id, item]));
  let maxBow = 0;
  let edgeIndex = 0;
  const edges = flowchart.edges
    .map((edge) => {
      const from = byId.get(edge.from);
      const to = byId.get(edge.to);
      if (!from || !to) return '';
      if (edge.from === edge.to) {
        // A self loop: a small curl on the right edge of the node.
        const x = from.x + from.w;
        const y = from.y + from.h / 2;
        return (
          `<path class="dg-edge" d="M${x} ${y - 6} C${x + 30} ${y - 24} ${x + 30} ${y + 24} ${x} ${y + 6}" />` +
          arrowHead(x + 30, y + 24, x, y + 6)
        );
      }
      const r0 = rank.get(edge.from) ?? 0;
      const r1 = rank.get(edge.to) ?? 0;
      const route = back.has(edge) || r1 <= r0 ? 'side' : 'forward';
      const side = edgeIndex % 2 === 0 ? 1 : -1;
      edgeIndex += 1;
      const bow =
        route === 'forward' && r1 - r0 > 1
          ? bowFor(from, to, horizontal, [r0, r1], placed, rank)
          : 0;
      maxBow = Math.max(maxBow, bow);
      return edgeMarkup(edge, from, to, horizontal, route, bow, side);
    })
    .join('');
  // A bowed edge leaves the box the layout measured: grow the viewBox instead of clipping it.
  const swing = maxBow === 0 ? 0 : Math.ceil(maxBow * 0.8);
  const viewBox = horizontal
    ? `0 ${-swing} ${width} ${height + 2 * swing}`
    : `${-swing} 0 ${width + 2 * swing} ${height}`;
  const nodes = placed
    .map((item) => `<g class="dg-node-group">${shapeMarkup(item)}${labelMarkup(item)}</g>`)
    .join('');
  const label = flowchart.nodes.map((node) => node.label).join(' → ').slice(0, 120);
  return (
    `<svg class="diagram-svg" viewBox="${viewBox}" width="${width + (horizontal ? 0 : 2 * swing)}" ` +
    `height="${height + (horizontal ? 2 * swing : 0)}" role="img" aria-label="${esc(label)}">` +
    `<g transform="translate(${horizontal ? 0 : swing} ${horizontal ? swing : 0})">` +
    `<g class="dg-edges">${edges}</g>` +
    `<g class="dg-nodes">${nodes}</g></g></svg>`
  );
}

// ---------------------------------------------------------------- sequence diagram

function parseSequence(lines: string[]): SequenceDiagram {
  const participants: SeqParticipant[] = [];
  const index = new Map<string, number>();
  const steps: SequenceDiagram['steps'] = [];
  const touch = (raw: string): void => {
    const id = raw.trim();
    if (!id || index.has(id)) return;
    index.set(id, participants.length);
    participants.push({ id, label: id, actor: false });
  };

  for (const line of lines) {
    const participant = /^(participant|actor)\s+(.+?)(?:\s+as\s+(.+))?$/i.exec(line);
    if (participant) {
      const id = (participant[2] ?? '').trim();
      touch(id);
      const entry = participants[index.get(id)!]!;
      entry.label = cleanLabel(participant[3] ?? id);
      entry.actor = (participant[1] ?? '').toLowerCase() === 'actor';
      continue;
    }
    const note = /^note\s+(?:over|left of|right of)\s+([^:]+):\s*(.*)$/i.exec(line);
    if (note) {
      const over = (note[1] ?? '').split(',').map((id) => id.trim()).filter((id) => id.length > 0);
      for (const id of over) touch(id);
      steps.push({ kind: 'note', note: { over, label: cleanLabel(note[2] ?? '') } });
      continue;
    }
    if (/^(loop|alt|else|opt|par|and|critical|break|rect|end|activate|deactivate|autonumber|title)\b/i.test(line)) {
      continue;
    }
    const message = /^(\S+?)\s*(-->>|->>|-->|->|--x|-x|--\)|-\))\s*(\S+?)\s*:\s*(.*)$/.exec(line);
    if (message) {
      const from = (message[1] ?? '').trim();
      const to = (message[3] ?? '').trim();
      touch(from);
      touch(to);
      steps.push({
        kind: 'message',
        message: {
          from,
          to,
          label: cleanLabel(message[4] ?? ''),
          dashed: (message[2] ?? '').startsWith('--'),
        },
      });
      continue;
    }
    throw new Error(`cannot read "${line}" — expected \`A -> B: text\`, \`participant A as Alice\` or \`Note over A: text\``);
  }
  if (participants.length === 0) throw new Error('no participants found — expected `A -> B: message`');
  return { participants, steps };
}

export function sequenceSvg(sequence: SequenceDiagram): string {
  const boxH = 34;
  const stepH = 38;
  const gap = 26;
  const widths = sequence.participants.map((participant) =>
    Math.max(112, Math.round(participant.label.length * CHAR_W + 34)),
  );
  const centers: number[] = [];
  let cursor = 8;
  for (const width of widths) {
    centers.push(cursor + width / 2);
    cursor += width + gap;
  }
  const width = cursor - gap + 8;
  const height = boxH + 18 + sequence.steps.length * stepH + 26;
  const columnOf = new Map(sequence.participants.map((participant, i) => [participant.id, i]));

  const lifelines = sequence.participants
    .map((_, i) => {
      const cx = centers[i]!;
      return `<path class="dg-lifeline" d="M${cx} ${boxH} L${cx} ${height - 12}" stroke-dasharray="4 4" />`;
    })
    .join('');
  const boxes = sequence.participants
    .map((participant, i) => {
      const w = widths[i]!;
      const cx = centers[i]!;
      const cls = participant.actor ? 'dg-node dg-node-actor' : 'dg-node';
      return (
        `<g class="dg-node-group">` +
        (participant.actor
          ? `<circle class="${cls}" cx="${cx}" cy="${boxH / 2}" r="${boxH / 2 - 4}" />` +
            `<text class="dg-label" x="${cx}" y="${boxH + 2}" text-anchor="middle" dominant-baseline="central">${esc(participant.label)}</text>`
          : `<rect class="${cls}" x="${cx - w / 2}" y="0" width="${w}" height="${boxH}" rx="8" />` +
            `<text class="dg-label" x="${cx}" y="${boxH / 2}" text-anchor="middle" dominant-baseline="central">${esc(participant.label)}</text>`) +
        `</g>`
      );
    })
    .join('');

  const steps = sequence.steps
    .map((step, i) => {
      const y = boxH + 18 + i * stepH + stepH / 2;
      if (step.kind === 'note') {
        const span = step.note.over
          .map((id) => columnOf.get(id))
          .filter((value): value is number => value !== undefined);
        const from = span.length > 0 ? Math.min(...span) : 0;
        const to = span.length > 0 ? Math.max(...span) : sequence.participants.length - 1;
        const left = centers[from]! - widths[from]! / 2;
        const right = centers[to]! + widths[to]! / 2;
        const w = Math.max(90, right - left);
        return (
          `<rect class="dg-note" x="${left.toFixed(1)}" y="${(y - 13).toFixed(1)}" width="${w.toFixed(1)}" height="26" rx="6" />` +
          `<text class="dg-note-label" x="${(left + w / 2).toFixed(1)}" y="${y.toFixed(1)}" text-anchor="middle" dominant-baseline="central">${esc(step.note.label)}</text>`
        );
      }
      const from = centers[columnOf.get(step.message.from) ?? 0]!;
      const to = centers[columnOf.get(step.message.to) ?? 0]!;
      const dash = step.message.dashed ? ' stroke-dasharray="4 3"' : '';
      const label = step.message.label
        ? `<text class="dg-edge-label" x="${((from + to) / 2).toFixed(1)}" y="${(y - 10).toFixed(1)}" text-anchor="middle">${esc(step.message.label)}</text>`
        : '';
      if (Math.abs(to - from) < 1) {
        const loop = `<path class="dg-edge" d="M${from} ${y - 8} C${from + 34} ${y - 8} ${from + 34} ${y + 10} ${from} ${y + 10}"${dash} />`;
        return label + loop + arrowHead(from + 34, y + 10, from, y + 10);
      }
      const end = to > from ? to - 2 : to + 2;
      const line = `<path class="dg-edge" d="M${from} ${y} L${end} ${y}"${dash} />`;
      return label + line + arrowHead(from, y, end, y);
    })
    .join('');

  const label = sequence.participants.map((participant) => participant.label).join(', ').slice(0, 120);
  return (
    `<svg class="diagram-svg" viewBox="0 0 ${Math.round(width)} ${Math.round(height)}" ` +
    `width="${Math.round(width)}" height="${Math.round(height)}" role="img" aria-label="${esc(label)}">` +
    `<g class="dg-lifelines">${lifelines}</g><g class="dg-steps">${steps}</g>` +
    `<g class="dg-nodes">${boxes}</g></svg>`
  );
}

// ---------------------------------------------------------------- message block

/**
 * Full message-block markup for a ```mermaid / ```diagram fence: a figure with the
 * diagram, or an error card naming what the parser could not read (mirrors `renderChart`).
 */
export function renderDiagram(source: string): string {
  const parsed = parseDiagram(source);
  if (!parsed.ok) {
    return (
      `<figure class="diagram-block diagram-error">` +
      `<figcaption class="diagram-error-title">Diagram not rendered</figcaption>` +
      `<p class="diagram-error-reason">${esc(parsed.error)}</p>` +
      `<pre>${esc(source.trim())}</pre></figure>`
    );
  }
  const svg = parsed.kind === 'flowchart' ? flowchartSvg(parsed.flowchart) : sequenceSvg(parsed.sequence);
  const kind = parsed.kind === 'flowchart' ? 'flowchart' : 'sequence diagram';
  return `<figure class="diagram-block"><figcaption>${kind}</figcaption>${svg}</figure>`;
}
