import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeSubagentCapabilities, type SubagentCapability } from '../../shared/protocol';
import { buildToolRegistry, SUBAGENT_TOOL_ALLOWLIST, type ToolDeps } from './index';

/** Nothing in a registry build dereferences the deps, so a stub is enough here. */
const deps = {} as unknown as ToolDeps;

function nestedNames(capabilities?: readonly SubagentCapability[]): string[] {
  return buildToolRegistry(deps, { allowDelegation: false, readOnly: true, capabilities }).names();
}

test('capability names are normalised, deduped and rejects reported', () => {
  assert.deepEqual(normalizeSubagentCapabilities(undefined), { capabilities: [], rejected: [] });
  assert.deepEqual(normalizeSubagentCapabilities([]), { capabilities: [], rejected: [] });
  assert.deepEqual(normalizeSubagentCapabilities(['browser']), {
    capabilities: ['browser'],
    rejected: [],
  });
  assert.deepEqual(normalizeSubagentCapabilities(['BROWSER', ' browser ', 'browser']), {
    capabilities: ['browser'],
    rejected: [],
  });
  assert.deepEqual(normalizeSubagentCapabilities(['shell', 'desktop', 'shell']), {
    capabilities: [],
    rejected: ['shell', 'desktop'],
  });
  // Non-strings are dropped without becoming "rejected" noise.
  assert.deepEqual(normalizeSubagentCapabilities([42, 'browser', null] as unknown as string[]), {
    capabilities: ['browser'],
    rejected: [],
  });
});

test('a nested registry is the allowlist and nothing more', () => {
  const names = nestedNames();
  for (const name of names) assert.ok(SUBAGENT_TOOL_ALLOWLIST.has(name), name);
  assert.ok(names.includes('fs_read'));
  assert.ok(names.includes('skill_review'));
});

test('the browser capability adds exactly the browser group', () => {
  const plain = new Set(nestedNames());
  const granted = nestedNames(['browser']);
  const added = granted.filter((name) => !plain.has(name));

  assert.ok(added.length > 0);
  for (const name of added) assert.match(name, /^browser_/);
  for (const name of granted) assert.ok(SUBAGENT_TOOL_ALLOWLIST.has(name) || /^browser_/.test(name));
});

test('a capability never unlocks the parent-only groups', () => {
  const granted = new Set(nestedNames(['browser']));
  for (const name of [
    'shell_run',
    'fs_write',
    'desktop_launch',
    'skill_create',
    'skill_promote',
    'subagent_delegate',
  ]) {
    assert.ok(!granted.has(name), `${name} leaked into a nested registry`);
  }
});

test('delegation stays off in a nested registry even when a capability is granted', () => {
  const granted = buildToolRegistry(deps, {
    allowDelegation: true,
    readOnly: true,
    capabilities: ['browser'],
  }).names();
  assert.ok(!granted.includes('subagent_delegate'));
});
