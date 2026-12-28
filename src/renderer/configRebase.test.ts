import test from 'node:test';
import assert from 'node:assert/strict';
import { rebaseChanges } from './configHistory';

test('a write from elsewhere reaches a held draft without losing its own edits', () => {
  const before = { tools: { disabled: [] as string[] }, agent: { maxSteps: 10 } };
  const after = { tools: { disabled: ['shell'] }, agent: { maxSteps: 20 } };
  const draft = { tools: { disabled: [] as string[] }, agent: { maxSteps: 30 } };
  rebaseChanges(draft, before, after);
  assert.deepEqual(draft, { tools: { disabled: ['shell'] }, agent: { maxSteps: 30 } });
});
