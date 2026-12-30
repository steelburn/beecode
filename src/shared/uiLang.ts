/**
 * The generative-UI DSL: the small assignment-based language the model writes inside a
 * ```ui fence, parsed into a component tree.
 *
 * This module is the *syntax* half and nothing else: no registry, no markup, no DOM. It is
 * dependency-free so the service can parse the very tree the renderer paints
 * (`uiRegistry.ts` declares what a component is, `uiCompile.ts` turns a tree into markup).
 *
 *     # a comment
 *     root = Stack([summary, files])
 *     summary = Callout("3 files changed", tone="info")
 *     files = Table(columns=["File", "Change"], rows=[["a.ts", "+12"], ["b.ts", "-3"]])
 *
 * Grammar:
 *
 *     program    := statement (NEWLINE statement)*
 *     statement  := name '=' expression
 *     expression := call | reference | string | number | boolean | array | object
 *     call       := UpperName '(' (argument (',' argument)*)? ')'
 *     argument   := expression | name '=' expression
 *     array      := '[' (expression (',' expression)*)? ']'
 *     object     := '{' (key ':' expression (',' key ':' expression)*)? '}'
 *
 * `root` is the entry point. A call's positional arguments bind to the component's props in
 * the order the registry declares them; named arguments bind by name. A bare lower-case
 * identifier references another statement, which is inlined (cycles are an error). Lines
 * starting with `#` are comments and newlines inside brackets are ignored, so a table can be
 * written one row per line.
 *
 * Every failure is returned as `{ ok: false, error }` with a line number — the model wrote
 * it, so an error is a normal outcome, not an exception.
 */

/** A component call: the registry decides whether the name and the props exist. */
export interface UiElement {
  kind: 'element';
  name: string;
  /** Positional arguments first, in written order; `key` is absent for those. */
  args: UiArgument[];
  /** Line the call was written on, for error messages. */
  line: number;
}

export interface UiArgument {
  key?: string;
  value: UiValue;
}

export interface UiObject {
  [key: string]: UiValue;
}

export type UiValue = string | number | boolean | null | UiValue[] | UiObject | UiElement;

export type UiParseResult = { ok: true; root: UiElement } | { ok: false; error: string };

/** Nesting guard: a runaway tree is a parse failure, not a blown stack. */
const MAX_DEPTH = 32;

const LITERALS = new Set(['true', 'false', 'null']);
const PUNCTUATION = '()[]{},=:';
const OPENERS = '([{';
const CLOSERS = ')]}';

type Token =
  | { t: 'name'; v: string; line: number }
  | { t: 'string'; v: string; line: number }
  | { t: 'number'; v: number; line: number }
  | { t: 'punct'; v: string; line: number }
  | { t: 'nl'; line: number };

type Node =
  | { t: 'string'; v: string; line: number }
  | { t: 'number'; v: number; line: number }
  | { t: 'boolean'; v: boolean; line: number }
  | { t: 'null'; line: number }
  | { t: 'reference'; name: string; line: number }
  | { t: 'array'; items: Node[]; line: number }
  | { t: 'object'; entries: { key: string; value: Node }[]; line: number }
  | { t: 'call'; name: string; args: { key?: string; value: Node }[]; line: number };

/** Internal: thrown inside the parser only, converted to a result at the boundary. */
class UiSyntaxError extends Error {
  constructor(
    readonly line: number,
    message: string,
  ) {
    super(message);
    this.name = 'UiSyntaxError';
  }
}

function isNameStart(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch);
}

function isNamePart(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}

function lex(source: string): Token[] {
  const tokens: Token[] = [];
  const text = source.replace(/\r\n?/g, '\n');
  let i = 0;
  let line = 1;
  let depth = 0;

  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === '\n') {
      if (depth === 0) tokens.push({ t: 'nl', line });
      line += 1;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const start = line;
      let value = '';
      i += 1;
      let closed = false;
      while (i < text.length) {
        const c = text[i] as string;
        if (c === '\n') break;
        if (c === '\\') {
          const next = text[i + 1] ?? '';
          if (next === 'n') value += '\n';
          else if (next === 't') value += '\t';
          else if (next === 'r') value += '\r';
          else if (next === '"' || next === "'" || next === '\\') value += next;
          else value += next;
          i += 2;
          continue;
        }
        if (c === ch) {
          closed = true;
          i += 1;
          break;
        }
        value += c;
        i += 1;
      }
      if (!closed) throw new UiSyntaxError(start, 'unterminated string');
      tokens.push({ t: 'string', v: value, line: start });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '-' && /[0-9]/.test(text[i + 1] ?? ''))) {
      const match = /^-?[0-9]+(\.[0-9]+)?/.exec(text.slice(i));
      const raw = match?.[0] ?? ch;
      tokens.push({ t: 'number', v: Number(raw), line });
      i += raw.length;
      continue;
    }
    if (isNameStart(ch)) {
      let j = i + 1;
      while (j < text.length && isNamePart(text[j] as string)) j += 1;
      tokens.push({ t: 'name', v: text.slice(i, j), line });
      i = j;
      continue;
    }
    if (PUNCTUATION.includes(ch)) {
      if (OPENERS.includes(ch)) depth += 1;
      if (CLOSERS.includes(ch)) depth = Math.max(0, depth - 1);
      tokens.push({ t: 'punct', v: ch, line });
      i += 1;
      continue;
    }
    throw new UiSyntaxError(line, `unexpected character ${JSON.stringify(ch)}`);
  }

  tokens.push({ t: 'nl', line });
  return tokens;
}

class Parser {
  private i = 0;

  constructor(private readonly tokens: Token[]) {}

  parseProgram(): Map<string, Node> {
    const statements = new Map<string, Node>();
    this.skipNewlines();
    while (!this.atEnd()) {
      const token = this.peek();
      if (token.t !== 'name') throw new UiSyntaxError(token.line, 'expected a statement name');
      const name = token.v;
      if (LITERALS.has(name)) throw new UiSyntaxError(token.line, `"${name}" is reserved`);
      if (name === 'root' && statements.has('root')) {
        throw new UiSyntaxError(token.line, 'root is assigned twice');
      }
      if (!/^[a-z_$]/.test(name)) {
        throw new UiSyntaxError(token.line, `statement name "${name}" must start lower-case`);
      }
      if (statements.has(name)) throw new UiSyntaxError(token.line, `"${name}" is assigned twice`);
      this.i += 1;
      this.expectPunct('=', `"${name}" must be followed by "="`);
      statements.set(name, this.parseExpression(0));
      const rest = this.peek();
      if (!this.atEnd() && rest.t !== 'nl') {
        throw new UiSyntaxError(rest.line, 'expected a newline after the statement');
      }
      this.skipNewlines();
    }
    return statements;
  }

  private parseExpression(depth: number): Node {
    if (depth > MAX_DEPTH) throw new UiSyntaxError(this.peek().line, 'nesting is too deep');
    const token = this.peek();
    if (token.t === 'string') {
      this.i += 1;
      return { t: 'string', v: token.v, line: token.line };
    }
    if (token.t === 'number') {
      this.i += 1;
      return { t: 'number', v: token.v, line: token.line };
    }
    if (token.t === 'punct' && token.v === '[') return this.parseArray(depth);
    if (token.t === 'punct' && token.v === '{') return this.parseObject(depth);
    if (token.t === 'name') {
      if (token.v === 'true' || token.v === 'false') {
        this.i += 1;
        return { t: 'boolean', v: token.v === 'true', line: token.line };
      }
      if (token.v === 'null') {
        this.i += 1;
        return { t: 'null', line: token.line };
      }
      if (this.peekAt(1)?.t === 'punct' && (this.peekAt(1) as { v: string }).v === '(') {
        return this.parseCall(depth);
      }
      if (/^[A-Z]/.test(token.v)) {
        throw new UiSyntaxError(token.line, `${token.v} is a component — call it, ${token.v}(…)`);
      }
      this.i += 1;
      return { t: 'reference', name: token.v, line: token.line };
    }
    if (token.t === 'nl') throw new UiSyntaxError(token.line, 'expected a value');
    throw new UiSyntaxError(token.line, `expected a value, found ${JSON.stringify(token.v)}`);
  }

  private parseArray(depth: number): Node {
    const open = this.peek() as { line: number };
    this.i += 1;
    const items: Node[] = [];
    for (;;) {
      const next = this.peek();
      if (next.t === 'punct' && next.v === ']') {
        this.i += 1;
        return { t: 'array', items, line: open.line };
      }
      if (next.t === 'nl') throw new UiSyntaxError(next.line, 'unclosed array');
      items.push(this.parseExpression(depth + 1));
      const sep = this.peek();
      if (sep.t === 'punct' && sep.v === ',') {
        this.i += 1;
        continue;
      }
      if (sep.t === 'punct' && sep.v === ']') continue;
      if (sep.t === 'nl') throw new UiSyntaxError(sep.line, 'unclosed array');
      throw new UiSyntaxError(sep.line, 'expected "," or "]" in the array');
    }
  }

  private parseObject(depth: number): Node {
    const open = this.peek() as { line: number };
    this.i += 1;
    const entries: { key: string; value: Node }[] = [];
    for (;;) {
      const next = this.peek();
      if (next.t === 'punct' && next.v === '}') {
        this.i += 1;
        return { t: 'object', entries, line: open.line };
      }
      if (next.t === 'nl') throw new UiSyntaxError(next.line, 'unclosed object');
      if (next.t !== 'name' && next.t !== 'string') {
        throw new UiSyntaxError(next.line, 'expected a key in the object');
      }
      this.i += 1;
      this.expectPunct(':', `key ${JSON.stringify(next.v)} must be followed by ":"`);
      entries.push({ key: next.v, value: this.parseExpression(depth + 1) });
      const sep = this.peek();
      if (sep.t === 'punct' && sep.v === ',') {
        this.i += 1;
        continue;
      }
      if (sep.t === 'punct' && sep.v === '}') continue;
      if (sep.t === 'nl') throw new UiSyntaxError(sep.line, 'unclosed object');
      throw new UiSyntaxError(sep.line, 'expected "," or "}" in the object');
    }
  }

  private parseCall(depth: number): Node {
    const name = this.peek() as { v: string; line: number };
    this.i += 2; // name, '('
    const args: { key?: string; value: Node }[] = [];
    for (;;) {
      const next = this.peek();
      if (next.t === 'punct' && next.v === ')') {
        this.i += 1;
        return { t: 'call', name: name.v, args, line: name.line };
      }
      if (next.t === 'nl') throw new UiSyntaxError(next.line, `unclosed call to ${name.v}`);
      if (
        next.t === 'name' &&
        this.peekAt(1)?.t === 'punct' &&
        (this.peekAt(1) as { v: string }).v === '='
      ) {
        this.i += 2;
        args.push({ key: next.v, value: this.parseExpression(depth + 1) });
      } else {
        args.push({ value: this.parseExpression(depth + 1) });
      }
      const sep = this.peek();
      if (sep.t === 'punct' && sep.v === ',') {
        this.i += 1;
        continue;
      }
      if (sep.t === 'punct' && sep.v === ')') continue;
      if (sep.t === 'nl') throw new UiSyntaxError(sep.line, `unclosed call to ${name.v}`);
      throw new UiSyntaxError(sep.line, `expected "," or ")" in the call to ${name.v}`);
    }
  }

  private expectPunct(value: string, message: string): void {
    const token = this.peek();
    if (token.t !== 'punct' || token.v !== value) throw new UiSyntaxError(token.line, message);
    this.i += 1;
  }

  private skipNewlines(): void {
    while (!this.atEnd() && this.peek().t === 'nl') this.i += 1;
  }

  private peek(): Token {
    return this.tokens[this.i] as Token;
  }

  private peekAt(offset: number): Token | undefined {
    return this.tokens[this.i + offset];
  }

  private atEnd(): boolean {
    return this.i >= this.tokens.length;
  }
}

function resolveNode(
  node: Node,
  statements: Map<string, Node>,
  stack: string[],
  depth: number,
): UiValue {
  if (depth > MAX_DEPTH) throw new UiSyntaxError(node.line, 'references nest too deeply');
  switch (node.t) {
    case 'string':
    case 'number':
    case 'boolean':
      return node.v;
    case 'null':
      return null;
    case 'array':
      return node.items.map((item) => resolveNode(item, statements, stack, depth + 1));
    case 'object': {
      const out: UiObject = {};
      for (const entry of node.entries) out[entry.key] = resolveNode(entry.value, statements, stack, depth);
      return out;
    }
    case 'reference': {
      const target = statements.get(node.name);
      if (!target) throw new UiSyntaxError(node.line, `unknown reference "${node.name}"`);
      if (stack.includes(node.name)) {
        throw new UiSyntaxError(node.line, `"${node.name}" refers to itself`);
      }
      return resolveNode(target, statements, [...stack, node.name], depth + 1);
    }
    case 'call': {
      if (LITERALS.has(node.name)) throw new UiSyntaxError(node.line, `"${node.name}" is reserved`);
      // The registry answers unknown names — this layer only knows syntax.
      const args: UiArgument[] = node.args.map((arg) => ({
        ...(arg.key === undefined ? {} : { key: arg.key }),
        value: resolveNode(arg.value, statements, stack, depth + 1),
      }));
      return { kind: 'element', name: node.name, args, line: node.line };
    }
  }
}

/**
 * Names of the statements that resolve to a component. Only consulted when `root` is
 * missing: a statement that fails to resolve is not a candidate, because the normal path
 * reports its error with a line number.
 */
function componentEntries(statements: Map<string, Node>): string[] {
  const names: string[] = [];
  for (const [name, node] of statements) {
    try {
      if (isElement(resolveNode(node, statements, [name], 0))) names.push(name);
    } catch {
      // Not a candidate — parsing the real root (or the error below) reports it.
    }
  }
  return names;
}

/** Parse a `ui` fence body. Never throws: a bad widget is a result, not a crash. */
export function uiParse(source: string): UiParseResult {
  try {
    const statements = new Parser(lex(source)).parseProgram();
    let entry = 'root';
    if (!statements.has(entry)) {
      const entries = componentEntries(statements);
      if (entries.length !== 1) {
        const found = entries.length > 1 ? ` (components: ${entries.join(', ')})` : '';
        return { ok: false, error: `no root: assign the widget to \`root = …\`${found}` };
      }
      // One widget and no `root`: the entry is unambiguous, so name it instead of failing.
      entry = entries[0] as string;
    }
    const value = resolveNode(statements.get(entry) as Node, statements, [entry], 0);
    if (!isElement(value)) {
      return { ok: false, error: 'root must be a component call, e.g. `root = Stack([...])`' };
    }
    return { ok: true, root: value };
  } catch (err) {
    if (err instanceof UiSyntaxError) return { ok: false, error: `line ${err.line}: ${err.message}` };
    throw err;
  }
}

/** True for a component call (an array, object or scalar is a plain value). */
export function isElement(value: UiValue): value is UiElement {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && 'kind' in value;
}
