import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionSummary } from '../shared/protocol';
import {
  BACKGROUND_GROUP_KEY,
  groupSessions,
  isBackgroundSession,
  shortWorkspacePath,
  threadMatches,
  threadSessions,
  workspaceKey,
  workspaceLabel,
  workspaceOf,
} from './sessionGroups';

function session(id: string, workspace: string, updatedAt: string, cwd = workspace): SessionSummary {
  return {
    id,
    title: id,
    cwd,
    mode: 'act',
    model: 'test-model',
    status: 'idle',
    createdAt: updatedAt,
    updatedAt,
    messageCount: 1,
    workspace,
  };
}

test('the workspace falls back to the working directory', () => {
  assert.equal(workspaceOf({ workspace: 'D:\\work\\a', cwd: 'D:\\work\\a\\sub' }), 'D:\\work\\a');
  assert.equal(workspaceOf({ cwd: 'D:\\work\\a' } as never), 'D:\\work\\a');
  assert.equal(workspaceOf({ cwd: '' } as never), '');
});

test('paths are compared the way Windows compares them', () => {
  assert.equal(workspaceKey('D:\\Work\\A\\'), workspaceKey('d:/work/a'));
  assert.equal(workspaceLabel('D:\\work\\beecode-desktop'), 'beecode-desktop');
  assert.equal(workspaceLabel('D:\\work\\beecode-desktop\\'), 'beecode-desktop');
  assert.equal(workspaceLabel(''), '');
});

test('the open workspace comes first, the rest by recency', () => {
  const groups = groupSessions(
    [
      session('a1', 'D:\\work\\alpha', '2026-01-01T10:00:00.000Z'),
      session('b1', 'D:\\work\\beta', '2026-02-01T10:00:00.000Z'),
      session('a2', 'D:\\work\\alpha', '2026-03-01T10:00:00.000Z'),
    ],
    'd:/work/alpha/',
  );
  assert.deepEqual(
    groups.map((group) => group.label),
    ['alpha', 'beta'],
  );
  assert.equal(groups[0].current, true);
  assert.equal(groups[0].detail, 'D:\\work\\alpha');
  assert.deepEqual(
    groups[0].sessions.map((entry) => entry.id),
    ['a1', 'a2'],
  );
});

test('workspaces that differ only in case are one group', () => {
  const groups = groupSessions([
    session('one', 'D:\\Work\\Proj', '2026-01-01T10:00:00.000Z'),
    session('two', 'd:\\work\\proj', '2026-01-02T10:00:00.000Z'),
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].sessions.length, 2);
});

test('a fork is threaded under the session it was forked from', () => {
  const rows = threadSessions([
    session('parent', 'D:\\work\\alpha', '2026-03-01T10:00:00.000Z'),
    { ...session('fork1', 'D:\\work\\alpha', '2026-03-02T10:00:00.000Z'), forkOf: 'parent' },
    { ...session('fork2', 'D:\\work\\alpha', '2026-03-03T10:00:00.000Z'), forkOf: 'fork1' },
  ]);
  assert.deepEqual(
    rows.map((row) => [row.session.id, row.depth]),
    [
      ['parent', 0],
      ['fork1', 1],
      ['fork2', 2],
    ],
  );
});

test('a fork whose parent is gone still gets its own row', () => {
  const rows = threadSessions([
    { ...session('orphan', 'D:\\work\\alpha', '2026-03-01T10:00:00.000Z'), forkOf: 'deleted' },
  ]);
  assert.deepEqual(
    rows.map((row) => [row.session.id, row.depth]),
    [['orphan', 0]],
  );
});

test('two sessions forked from each other are shown once each', () => {
  const rows = threadSessions([
    { ...session('a', 'D:\\work\\alpha', '2026-03-01T10:00:00.000Z'), forkOf: 'b' },
    { ...session('b', 'D:\\work\\alpha', '2026-03-02T10:00:00.000Z'), forkOf: 'a' },
  ]);
  assert.deepEqual(rows.map((row) => row.session.id).sort(), ['a', 'b']);
});

test('a running subagent stays under the session that started it', () => {
  // The rail is handed the list newest first, so a busy subagent arrives before its parent
  // and a sibling that just wrote moves to the front. Neither may climb over the parent.
  const rows = threadSessions([
    {
      ...session('child-b', 'D:\\work\\alpha', '2026-03-01T10:09:00.000Z'),
      createdAt: '2026-03-01T10:06:00.000Z',
      parentSessionId: 'parent',
    },
    {
      ...session('child-a', 'D:\\work\\alpha', '2026-03-01T10:07:00.000Z'),
      createdAt: '2026-03-01T10:05:00.000Z',
      parentSessionId: 'parent',
    },
    session('parent', 'D:\\work\\alpha', '2026-03-01T10:00:00.000Z'),
  ]);
  assert.deepEqual(
    rows.map((row) => [row.session.id, row.depth]),
    [
      ['parent', 0],
      ['child-a', 1],
      ['child-b', 1],
    ],
  );
});

test('a subagent of a fork hangs one level below the fork, not below its root', () => {
  const rows = threadSessions([
    session('parent', 'D:\\work\\alpha', '2026-03-01T10:00:00.000Z'),
    { ...session('fork', 'D:\\work\\alpha', '2026-03-01T10:01:00.000Z'), forkOf: 'parent' },
    {
      ...session('sub', 'D:\\work\\alpha', '2026-03-01T10:02:00.000Z'),
      parentSessionId: 'fork',
    },
  ]);
  assert.deepEqual(
    rows.map((row) => [row.session.id, row.depth]),
    [
      ['parent', 0],
      ['fork', 1],
      ['sub', 2],
    ],
  );
});

test('a subagent whose parent is in another group still gets its own row', () => {
  const rows = threadSessions([
    {
      ...session('sub', 'D:\\work\\alpha', '2026-03-01T10:00:00.000Z'),
      parentSessionId: 'elsewhere',
    },
  ]);
  assert.deepEqual(
    rows.map((row) => [row.session.id, row.depth]),
    [['sub', 0]],
  );
});

test('a subagent hit sits under its parent instead of outranking it', () => {
  const parent = session('parent', 'D:\\work\\alpha', '2026-03-01T10:00:00.000Z');
  const sub = {
    ...session('sub', 'D:\\work\\alpha', '2026-03-01T10:05:00.000Z'),
    parentSessionId: 'parent',
  };
  const other = session('other', 'D:\\work\\alpha', '2026-03-01T10:02:00.000Z');
  // The search ranked the fresh subagent first; it still belongs right under its conversation.
  const rows = threadMatches([sub, other, parent], [parent, sub, other]);
  assert.deepEqual(
    rows.map((row) => [row.session.id, row.depth]),
    [
      ['other', 0],
      ['parent', 0],
      ['sub', 1],
    ],
  );
});

test('a hit whose parent did not match keeps its rank and its depth in the store', () => {
  const parent = session('parent', 'D:\\work\\alpha', '2026-03-01T10:00:00.000Z');
  const sub = {
    ...session('sub', 'D:\\work\\alpha', '2026-03-01T10:05:00.000Z'),
    parentSessionId: 'parent',
  };
  const other = session('other', 'D:\\work\\alpha', '2026-03-01T10:02:00.000Z');
  const rows = threadMatches([sub, other], [parent, sub, other]);
  assert.deepEqual(
    rows.map((row) => [row.session.id, row.depth]),
    [
      ['sub', 1],
      ['other', 0],
    ],
  );
});

test('a grandchild hit is indented for the whole thread, not just the matched part', () => {
  const parent = session('parent', 'D:\\work\\alpha', '2026-03-01T10:00:00.000Z');
  const fork = {
    ...session('fork', 'D:\\work\\alpha', '2026-03-01T10:01:00.000Z'),
    forkOf: 'parent',
  };
  const sub = {
    ...session('sub', 'D:\\work\\alpha', '2026-03-01T10:02:00.000Z'),
    parentSessionId: 'fork',
  };
  const rows = threadMatches([sub, fork], [parent, fork, sub]);
  assert.deepEqual(
    rows.map((row) => [row.session.id, row.depth]),
    [
      ['fork', 1],
      ['sub', 2],
    ],
  );
});

test('a parent cycle among the hits loses no row', () => {
  const one = {
    ...session('one', 'D:\\work\\alpha', '2026-03-01T10:00:00.000Z'),
    parentSessionId: 'two',
  };
  const two = {
    ...session('two', 'D:\\work\\alpha', '2026-03-01T10:01:00.000Z'),
    parentSessionId: 'one',
  };
  const rows = threadMatches([one, two], [one, two]);
  assert.deepEqual(
    rows.map((row) => row.session.id).sort(),
    ['one', 'two'],
  );
});

test('a session without a workspace keeps its own group', () => {
  const groups = groupSessions([session('loose', '', '2026-01-01T10:00:00.000Z')], 'D:\\work\\alpha');
  assert.equal(groups.length, 1);
  assert.equal(groups[0].label, 'No workspace');
  assert.equal(groups[0].current, false);
});

test('a short workspace path is shown whole', () => {
  assert.equal(shortWorkspacePath('D:\\Development\\beecode'), 'D:\\Development\\beecode');
});

test('a long workspace path keeps its tail, not its head', () => {
  const path = 'D:\\Development\\vscode\\clients\\acme\\very-long-project-name\\desktop-app';
  const short = shortWorkspacePath(path, 40);
  assert.ok(short.length <= 40, short);
  assert.ok(short.startsWith('…\\'), short);
  assert.ok(short.endsWith('desktop-app'), short);
  assert.ok(!short.includes('Development'), short);
});

test('a folder longer than the budget still says which one it is', () => {
  const short = shortWorkspacePath('C:\\' + 'x'.repeat(80), 20);
  assert.equal(short.length, 20);
  assert.ok(short.startsWith('…\\'));
  assert.ok(!short.includes('C:\\'));
});

test('an empty workspace has no path to shorten', () => {
  assert.equal(shortWorkspacePath(''), '');
  assert.equal(shortWorkspacePath('   '), '');
});

test('housekeeping runs share one Background group, below every workspace', () => {
  const groups = groupSessions(
    [
      session('chat', 'D:\\work\\alpha', '2026-03-01T10:00:00.000Z'),
      { ...session('hk', 'D:\\work\\alpha', '2026-04-01T10:00:00.000Z'), origin: 'housekeeping' as const },
    ],
    'd:/work/alpha/',
  );
  assert.deepEqual(
    groups.map((group) => group.label),
    ['alpha', 'Background'],
  );
  const background = groups[1];
  // The run recorded the open workspace, and still is not part of it.
  assert.equal(background.background, true);
  assert.equal(background.current, false);
  assert.equal(background.root, '');
  assert.deepEqual(background.sessions.map((entry) => entry.id), ['hk']);
  assert.deepEqual(groups[0].sessions.map((entry) => entry.id), ['chat']);
});

test('background runs from different workspaces are one group', () => {
  const groups = groupSessions([
    { ...session('one', 'D:\\work\\alpha', '2026-03-01T10:00:00.000Z'), origin: 'housekeeping' as const },
    { ...session('two', 'D:\\work\\beta', '2026-04-01T10:00:00.000Z'), origin: 'housekeeping' as const },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].label, 'Background');
  assert.equal(groups[0].sessions.length, 2);
});

test('only a housekeeping origin counts as background', () => {
  assert.equal(isBackgroundSession({ origin: 'housekeeping' }), true);
  assert.equal(isBackgroundSession({ origin: 'chat' }), false);
  assert.equal(isBackgroundSession({}), false);
  assert.equal(BACKGROUND_GROUP_KEY.includes('background'), true);
});
