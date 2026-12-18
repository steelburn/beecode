import assert from 'node:assert/strict';
import test from 'node:test';
import type { ToolDefinition } from '../../shared/tools';
import type { ToolCallRecord } from '../../shared/protocol';
import { isParallelSafeCall, planToolBatches } from './AgentLoop';
import type { ToolLookup } from './AgentLoop';

/** A stub registry: only the fields the batching rule reads are meaningful. */
function lookup(tools: Partial<ToolDefinition>[]): ToolLookup {
  const byName = new Map<string, ToolDefinition>();
  for (const tool of tools) {
    byName.set(tool.name!, { name: '', description: '', mutating: false, ...tool } as ToolDefinition);
  }
  return { get: (name: string) => byName.get(name) };
}

function call(name: string, id = name): ToolCallRecord {
  return { id, name, args: {} } as ToolCallRecord;
}

test('consecutive read-only calls collapse into one batch and keep their order', () => {
  const tools = lookup([
    { name: 'fs_read' },
    { name: 'fs_search' },
    { name: 'fs_list' },
  ]);
  const batches = planToolBatches(tools, [call('fs_list'), call('fs_search'), call('fs_read')]);
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].map((c) => c.name), ['fs_list', 'fs_search', 'fs_read']);
});

test('a mutating call gets its own batch, so the turn order survives it', () => {
  const tools = lookup([
    { name: 'fs_read' },
    { name: 'fs_search' },
    { name: 'fs_write', mutating: true },
  ]);
  const batches = planToolBatches(tools, [
    call('fs_read', 'a'),
    call('fs_search', 'b'),
    call('fs_write', 'c'),
    call('fs_read', 'd'),
  ]);
  assert.deepEqual(
    batches.map((batch) => batch.map((c) => c.id)),
    [['a', 'b'], ['c'], ['d']],
  );
});

test('a tool with a preview never shares a batch — an approval prompt is single-slot', () => {
  const tools = lookup([
    { name: 'fs_read' },
    {
      name: 'mcp_call',
      preview: () => ({ requiresApproval: false, summary: 's', reason: 'r' }),
    },
  ]);
  assert.equal(isParallelSafeCall(tools, call('fs_read')), true);
  assert.equal(isParallelSafeCall(tools, call('mcp_call')), false);
  assert.equal(planToolBatches(tools, [call('fs_read', 'a'), call('mcp_call', 'b')]).length, 2);
});

test('neverAutoApprove and ask_user are never fanned out', () => {
  const tools = lookup([
    { name: 'desktop_driver', neverAutoApprove: true },
    { name: 'ask_user' },
  ]);
  assert.equal(isParallelSafeCall(tools, call('desktop_driver')), false);
  assert.equal(isParallelSafeCall(tools, call('ask_user')), false);
});

test('stateful read-only families stay sequential even though they are not mutating', () => {
  const tools = lookup([
    { name: 'browser_snapshot' },
    { name: 'desktop_ui_tree' },
    { name: 'fs_read' },
  ]);
  assert.equal(isParallelSafeCall(tools, call('browser_snapshot')), false);
  assert.equal(isParallelSafeCall(tools, call('desktop_ui_tree')), false);
  assert.equal(isParallelSafeCall(tools, call('fs_read')), true);
});

test('an unknown tool still runs, alone — it is the gate below that reports it', () => {
  const tools = lookup([{ name: 'fs_read' }]);
  assert.equal(isParallelSafeCall(tools, call('nope')), false);
  assert.deepEqual(
    planToolBatches(tools, [call('nope', 'a'), call('fs_read', 'b'), call('fs_read', 'c')])
      .map((batch) => batch.map((c) => c.id)),
    [['a'], ['b', 'c']],
  );
});
