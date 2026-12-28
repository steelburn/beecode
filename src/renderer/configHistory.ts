/**
 * Session-only history of configuration changes, so auto-saved edits can be undone.
 * Each entry stores only the fields that save changed, so undoing one leaves the others alone.
 */
export interface FieldChange {
  /** Object keys down to the value; `#id` selects an item in a list of objects with ids. */
  path: string[];
  before: unknown;
  after: unknown;
}

export interface HistoryEntry {
  id: number;
  time: number;
  label: string;
  changes: FieldChange[];
}

const LIMIT = 20;
let entries: HistoryEntry[] = [];
let nextId = 1;

type Obj = Record<string, unknown>;

const isObject = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const isIdList = (v: unknown): v is Obj[] => Array.isArray(v) && v.every((x) => isObject(x) && typeof x.id === 'string');
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const copy = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

export function diffConfig(before: unknown, after: unknown, path: string[] = []): FieldChange[] {
  if (same(before, after)) return [];
  if (isObject(before) && isObject(after)) {
    const names = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...names].flatMap((k) => diffConfig(before[k], after[k], [...path, k]));
  }
  if (isIdList(before) && isIdList(after)) {
    const ids = new Set([...before, ...after].map((x) => x.id as string));
    return [...ids].flatMap((id) =>
      diffConfig(before.find((x) => x.id === id), after.find((x) => x.id === id), [...path, `#${id}`]),
    );
  }
  return [{ path, before: copy(before), after: copy(after) }];
}

export function describe(change: FieldChange): string {
  const name = change.path.map((p) => p.replace(/^#/, '')).join(' › ');
  const { before, after } = change;
  if (before === undefined) return `${name}: added`;
  if (after === undefined) return `${name}: removed`;
  // Nested values and anything that looks like a credential are never spelled out.
  if (typeof after === 'object' || /key|token|secret|password/i.test(name)) return `${name}: changed`;
  const show = (v: unknown): string =>
    typeof v === 'boolean' ? (v ? 'on' : 'off') : String(v).slice(0, 40) || '(empty)';
  return `${name}: ${show(before)} → ${show(after)}`;
}

export function recordChange(before: unknown, after: unknown): void {
  const changes = diffConfig(before, after);
  if (!changes.length) return;
  const label = changes.map(describe).join('; ');
  entries = [{ id: nextId++, time: Date.now(), label, changes }, ...entries].slice(0, LIMIT);
}

/** Newest first. */
export function historyEntries(): readonly HistoryEntry[] {
  return entries;
}

export function dropHistory(ids: readonly number[]): void {
  entries = entries.filter((e) => !ids.includes(e.id));
}

/** A copy of `target` with the changes of these entries (newest first) taken back. */
export function applyBefore<T>(target: T, selected: readonly { changes: FieldChange[] }[]): T {
  const result = copy(target);
  for (const entry of selected) {
    for (const change of entry.changes) setAt(result, change.path, copy(change.before));
  }
  return result;
}

/** `config` with the selected entries reverted, newest first. Later edits are overwritten. */
export function revertChanges<T>(config: T, ids: readonly number[]): T {
  const result = copy(config);
  for (const entry of entries.filter((e) => ids.includes(e.id))) {
    for (const change of entry.changes) setAt(result, change.path, copy(change.before));
  }
  return result;
}

function setAt(target: unknown, path: string[], value: unknown): void {
  const [head, ...rest] = path;
  if (head === undefined) return;
  if (head.startsWith('#')) {
    if (!Array.isArray(target)) return;
    const list = target as Obj[];
    const index = list.findIndex((x) => x.id === head.slice(1));
    if (rest.length) {
      if (index >= 0) setAt(list[index], rest, value);
    } else if (value === undefined) {
      if (index >= 0) list.splice(index, 1);
    } else if (index >= 0) list[index] = value as Obj;
    else list.push(value as Obj);
    return;
  }
  if (!isObject(target)) return;
  if (rest.length) setAt(target[head], rest, value);
  else if (value === undefined) delete target[head];
  else target[head] = value;
}

/**
 * Carry a write made elsewhere into a copy that is still being edited, in place. A field the
 * copy has changed itself is left alone, so a newer unsaved edit wins.
 */
export function rebaseChanges(draft: unknown, before: unknown, after: unknown): void {
  for (const change of diffConfig(before, after)) {
    if (same(valueAt(draft, change.path), change.before)) {
      setAt(draft, change.path, change.after === undefined ? undefined : structuredClone(change.after));
    }
  }
}

function valueAt(target: unknown, path: string[]): unknown {
  return path.reduce<unknown>((value, key) => {
    if (key.startsWith('#')) return isIdList(value) ? value.find((x) => x.id === key.slice(1)) : undefined;
    return isObject(value) ? value[key] : undefined;
  }, target);
}
