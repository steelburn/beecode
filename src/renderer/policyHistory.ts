/**
 * Session-only history of permission changes. Kept apart from the configuration history
 * because the policy is a separate document, saved through its own call.
 */
import type { PolicyDocument } from '../shared/protocol';
import { applyBefore, describe, diffConfig, type FieldChange } from './configHistory';

export interface PolicyEntry {
  id: number;
  time: number;
  label: string;
  changes: FieldChange[];
}

const LIMIT = 20;
let entries: PolicyEntry[] = [];
let nextId = 1;

/** The timestamp changes on every save and is nothing to undo. */
const body = (policy: PolicyDocument): PolicyDocument => ({ ...policy, updatedAt: undefined });

export function recordPolicyChange(before: PolicyDocument, after: PolicyDocument): void {
  const changes = diffConfig(body(before), body(after));
  if (!changes.length) return;
  const label = changes.map(describe).join('; ');
  entries = [{ id: nextId++, time: Date.now(), label, changes }, ...entries].slice(0, LIMIT);
}

export function policyEntries(): readonly PolicyEntry[] {
  return entries;
}

export function dropPolicyHistory(ids: readonly number[]): void {
  entries = entries.filter((entry) => !ids.includes(entry.id));
}

export function revertPolicy(policy: PolicyDocument, ids: readonly number[]): PolicyDocument {
  return applyBefore(policy, entries.filter((entry) => ids.includes(entry.id)));
}

/** Lists where an added item grants more. */
const ALLOW = ['allowedApps', 'actions', 'autoRun', 'needsApproval', 'allowedHosts', 'allowedPaths', 'allowedRoots', 'exe', 'autoApproveTools', 'autoRunLocal'];
/** Lists where a removed item grants more. */
const DENY = ['deniedExe', 'blocked', 'deniedHosts'];
/** Allow lists that restrict nothing once empty. */
const OPEN_WHEN_EMPTY = ['allowedPaths', 'allowedRoots'];
/** Switches that restrict while on. */
const GUARDS = ['workspaceOnly', 'requireApproval'];
const SWITCHES = [
  'enabled',
  'writable',
  'allowAnyHost',
  'allowInput',
  'autoApprove',
  'autoRunInterpreter',
  'autoRunWorkspace',
];

/**
 * What going from `current` to `next` would give back, one line each; empty when it only
 * takes access away. A change to a field not listed above is reported too, to be safe.
 */
export function restoredAccess(current: unknown, next: unknown): string[] {
  const found: string[] = [];
  const walk = (a: unknown, b: unknown, key: string, where: string): void => {
    if (JSON.stringify(a) === JSON.stringify(b)) return;
    if (ALLOW.includes(key) || DENY.includes(key)) {
      const before = (Array.isArray(a) ? a : []) as unknown[];
      const after = (Array.isArray(b) ? b : []) as unknown[];
      const idOf = (x: unknown): string =>
        typeof x === 'string' ? x : String((x as { id?: unknown }).id);
      const had = before.map(idOf);
      const has = after.map(idOf);
      if (DENY.includes(key)) {
        for (const item of had) if (!has.includes(item)) found.push(`${where}: stop blocking ${item}`);
        return;
      }
      for (const item of has) if (!had.includes(item)) found.push(`${where}: allow ${item}`);
      if (OPEN_WHEN_EMPTY.includes(key) && had.length && !has.length) found.push(`${where}: no restriction`);
      for (const item of after) {
        const old = before.find((x) => typeof x === 'object' && idOf(x) === idOf(item));
        if (old) walk(old, item, '', `${where} ${idOf(item)}`);
      }
      return;
    }
    if (SWITCHES.includes(key)) {
      if (b === true) found.push(`${where}: on`);
      return;
    }
    if (GUARDS.includes(key)) {
      if (b !== true) found.push(`${where}: off`);
      return;
    }
    if (a && b && typeof a === 'object' && typeof b === 'object') {
      const x = a as Record<string, unknown>;
      const y = b as Record<string, unknown>;
      for (const name of new Set([...Object.keys(x), ...Object.keys(y)])) {
        if (name !== 'updatedAt') walk(x[name], y[name], name, where ? `${where}.${name}` : name);
      }
      return;
    }
    found.push(`${where}: changed`);
  };
  walk(current, next, '', '');
  return found;
}
