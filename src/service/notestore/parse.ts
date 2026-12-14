/**
 * NoteStore front matter — the strict YAML subset from `docs/notestore.md` §3.2.
 *
 * Deliberately not a YAML library: the whole point of the note format is that a user can
 * open a `.md` file in their own editor, and the store must never accept a file it cannot
 * re-read byte-for-byte. A file without front matter is *rejected* (§3.1) rather than
 * silently accepted, because silent acceptance is how a hand-edited note loses `trust`.
 */

export type NoteValue = string | string[];
export interface ParsedNote {
  /** Fields in file order. Unknown fields are kept and ignored by the indexer (§3.4). */
  data: Record<string, NoteValue>;
  body: string;
}

/** A file the store could not accept. `reason` is the quarantine bucket (§3.5). */
export class NoteParseError extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = 'NoteParseError';
  }
}

const FENCE = '---';
const NAME_RE = /^([A-Za-z][A-Za-z0-9_-]*):(.*)$/;
const ITEM_RE = /^\s*-\s+/;

/** A scalar `serializeNote` can emit without quoting, and `parseNote` reads back as-is. */
const BARE_RE = /^[A-Za-z0-9_][A-Za-z0-9 _.,:/+()-]*$/;

/** Strip a trailing ` # comment` that is not inside quotes. */
function stripComment(raw: string): string {
  let quote = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) return raw.slice(0, i);
  }
  return raw;
}

function unquote(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value) as string;
    } catch {
      throw new NoteParseError('bad-quote', 'unterminated or invalid double-quoted value');
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

function quote(value: string): string {
  const bare = BARE_RE.test(value) && value.trim() === value && !/\s#/.test(value);
  return bare ? value : JSON.stringify(value);
}

/** `[a, "b c"]` → the items. One line only: a multi-line inline array is a parse error. */
function splitInlineArray(raw: string): string[] {
  if (!raw.endsWith(']')) throw new NoteParseError('bad-array', 'inline array is not closed');
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let current = '';
  let quoteChar = '';
  for (const ch of inner) {
    if (quoteChar) {
      if (ch === quoteChar) quoteChar = '';
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch;
      continue;
    }
    if (ch === ',') {
      items.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (quoteChar) throw new NoteParseError('bad-quote', 'unterminated quote in inline array');
  items.push(current.trim());
  return items.filter((item) => item.length > 0);
}

/** Parse one note file. Throws `NoteParseError`; never returns a partial result. */
export function parseNote(text: string): ParsedNote {
  const source = text.replace(/\r\n/g, '\n');
  if (source.charCodeAt(0) === 0xfeff) {
    throw new NoteParseError('bom', 'file starts with a byte-order mark');
  }
  const lines = source.split('\n');
  if (lines[0] !== FENCE) {
    throw new NoteParseError('no-front-matter', 'line 1 must be exactly "---"');
  }
  const data: Record<string, NoteValue> = {};
  let index = 1;
  for (; index < lines.length; index++) {
    const line = lines[index];
    if (line === FENCE) break;
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const match = NAME_RE.exec(line);
    if (!match) {
      throw new NoteParseError('bad-field', `line ${index + 1} is not "name: value"`);
    }
    const name = match[1];
    const rest = stripComment(match[2]).trim();
    if (rest.startsWith('[')) {
      data[name] = splitInlineArray(rest);
      continue;
    }
    if (rest === '') {
      const items: string[] = [];
      while (index + 1 < lines.length && ITEM_RE.test(lines[index + 1])) {
        index += 1;
        items.push(unquote(stripComment(lines[index].replace(ITEM_RE, ''))));
      }
      data[name] = items.length ? items : '';
      continue;
    }
    data[name] = unquote(rest);
  }
  if (index >= lines.length) {
    throw new NoteParseError('unterminated-front-matter', 'no closing "---"');
  }
  // §3.1: the closing fence is followed by one blank line, then the body.
  let bodyStart = index + 1;
  if (lines[bodyStart] === '') bodyStart += 1;
  return { data, body: lines.slice(bodyStart).join('\n').replace(/\s+$/, '') };
}

/** Write a note file: canonical field order, then the body. Round-trips through `parseNote`. */
export function serializeNote(data: Record<string, NoteValue>, body: string): string {
  const lines: string[] = [FENCE];
  for (const [name, value] of Object.entries(data)) {
    if (Array.isArray(value)) {
      if (!value.length) lines.push(`${name}: []`);
      else if (value.every((item) => BARE_RE.test(item)) && value.join(', ').length <= 72) {
        lines.push(`${name}: [${value.join(', ')}]`);
      } else {
        lines.push(`${name}:`, ...value.map((item) => `  - ${quote(item)}`));
      }
      continue;
    }
    lines.push(`${name}: ${quote(value)}`);
  }
  lines.push(FENCE, '', body.replace(/\s+$/, ''), '');
  return lines.join('\n');
}

/** A scalar field, or `undefined` when the file does not carry it. */
export function readScalar(data: Record<string, NoteValue>, name: string): string | undefined {
  const value = data[name];
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value.join(', ') : value;
}

/** An array field; a scalar is treated as a one-item list, an empty one as `[]`. */
export function readList(data: Record<string, NoteValue>, name: string): string[] {
  const value = data[name];
  if (value === undefined) return [];
  if (Array.isArray(value)) return value;
  return value ? [value] : [];
}
