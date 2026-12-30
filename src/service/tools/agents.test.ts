import assert from 'node:assert/strict';
import test from 'node:test';
import type { ToolContext, ToolPreview } from '../../shared/tools';
import type { SubagentRunner } from '../subagents/runner';
import { agentTools } from './agents';

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    sessionId: 'session',
    cwd: process.cwd(),
    mode: 'act',
    workspaceRoots: [process.cwd()],
    signal: new AbortController().signal,
    depth: 0,
    ...overrides,
  };
}

test('subagent_delegate still asks in autonomous mode, so the loop refuses it instead of approving', async () => {
  // `preview()` never touches the runner, so an empty stand-in is enough here.
  const delegate = agentTools({ subagents: {} as SubagentRunner, allowDelegation: true }).find(
    (tool) => tool.name === 'subagent_delegate',
  );
  assert.ok(delegate, 'subagent_delegate is registered');

  for (const mode of ['act', 'autonomous'] as const) {
    const preview: ToolPreview | undefined = await delegate.preview?.(
      { agent: 'internal', task: 'tidy the notes' },
      context({ mode }),
    );
    assert.equal(preview?.requiresApproval, true, `${mode} must not skip the card`);
    assert.match(preview?.summary ?? '', /Delegate a task to "internal"/);
    assert.doesNotMatch(preview?.reason ?? '', /autonomous/, 'the reason describes the cost, not the mode');
  }
});
