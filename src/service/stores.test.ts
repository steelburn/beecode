import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyGoal,
  GOAL_SAME_OBJECTIVE_RATIO,
  GoalStore,
  goalSimilarity,
  isNewObjective,
  MAX_ARCHIVED_GOALS,
  TodoStore,
} from './stores';

/** A store pair for one session, plus the two objectives the archive tests move between. */
function box() {
  const goals = new GoalStore();
  const todos = new TodoStore();
  const first = 'Ship the installer for Windows';
  const second = 'Audit the wallet permissions screen';
  return { goals, todos, first, second, session: 's1' };
}

test('applyGoal: a reworded goal keeps the steps it already had', () => {
  const { goals, todos, first, session } = box();
  applyGoal(goals, todos, session, first);
  todos.write(session, [
    { content: 'Build the NSIS package', status: 'completed' },
    { content: 'Publish the release notes', status: 'in_progress' },
  ]);

  const write = applyGoal(goals, todos, session, 'Ship the installer for Windows now');

  assert.equal(write.superseded, false);
  assert.equal(goals.read(session)?.text, 'Ship the installer for Windows now');
  assert.equal(todos.read(session).length, 2, 'the plan survives a rewording');
  assert.deepEqual(goals.readArchive(session), [], 'nothing was archived');
});

test('applyGoal: a different objective archives the old goal with its steps and starts clean', () => {
  const { goals, todos, first, second, session } = box();
  applyGoal(goals, todos, session, first);
  todos.write(session, [
    { content: 'Build the NSIS package', status: 'completed' },
    { content: 'Publish the release notes', status: 'pending' },
  ]);

  const write = applyGoal(goals, todos, session, second);

  assert.equal(write.superseded, true);
  assert.equal(write.archived?.goal.text, first, 'the archive keeps the goal that left');
  assert.equal(write.archived?.reason, 'superseded');
  assert.equal(write.archived?.remaining, 1, 'one step was still open');
  assert.equal(write.archived?.todos.length, 2, 'the steps it ended on come along');
  assert.equal(goals.read(session)?.text, second);
  assert.deepEqual(todos.read(session), [], 'the new objective starts with a clean list');
  assert.equal(goals.readArchive(session).length, 1);
});

test('applyGoal: a goal whose every step was done is archived as completed', () => {
  const { goals, todos, first, second, session } = box();
  applyGoal(goals, todos, session, first);
  todos.write(session, [{ content: 'Build the NSIS package', status: 'completed' }]);

  const write = applyGoal(goals, todos, session, second);

  assert.equal(write.archived?.reason, 'completed');
  assert.equal(write.archived?.remaining, 0);
});

test('applyGoal: empty text clears the goal, archives nothing and leaves the steps alone', () => {
  const { goals, todos, first, session } = box();
  applyGoal(goals, todos, session, first);
  todos.write(session, [{ content: 'Build the NSIS package', status: 'pending' }]);

  const write = applyGoal(goals, todos, session, '   ');

  assert.equal(write.superseded, false);
  assert.equal(goals.read(session), undefined);
  assert.deepEqual(goals.readArchive(session), []);
  assert.equal(todos.read(session).length, 1);
});

test('the archive is newest first and drops the oldest goal past the cap', () => {
  const goals = new GoalStore();
  const todos = new TodoStore();
  // Each objective shares no vocabulary with the last, so every one supersedes its predecessor.
  const objectives = Array.from(
    { length: MAX_ARCHIVED_GOALS + 3 },
    (_, i) => `deliverable${i} milestone${i} releaseitem${i}`,
  );
  for (const text of objectives) applyGoal(goals, todos, 's1', text);

  const archive = goals.readArchive('s1');
  assert.equal(archive.length, MAX_ARCHIVED_GOALS);
  assert.equal(archive[0].goal.text, objectives[objectives.length - 2], 'newest first');
  assert.equal(
    archive[archive.length - 1].goal.text,
    objectives[2],
    'the oldest goals fall off the end',
  );
  assert.equal(goals.read('s1')?.text, objectives[objectives.length - 1]);
});

test('restoreArchive: a saved archive round-trips through JSON', () => {
  const { goals, todos, first, second, session } = box();
  applyGoal(goals, todos, session, first);
  todos.write(session, [{ content: 'Build the NSIS package', status: 'completed' }]);
  applyGoal(goals, todos, session, second);
  const saved = JSON.parse(JSON.stringify(goals.readArchive(session)));

  const restored = new GoalStore();
  restored.restoreArchive(session, saved);

  assert.deepEqual(
    restored.readArchive(session),
    goals.readArchive(session),
    'the archive survives a session reload',
  );
});

test('restoreArchive: an unknown reason falls back to superseded and the cap still holds', () => {
  const goals = new GoalStore();
  const entry = {
    goal: { text: 'Ship the installer for Windows', createdAt: 'now', updatedAt: 'now' },
    todos: [{ id: 't1', content: 'Build the NSIS package', status: 'pending' as const }],
    remaining: 1,
    reason: 'whatever' as unknown as 'superseded',
    archivedAt: 'now',
  };

  goals.restoreArchive('s1', Array.from({ length: MAX_ARCHIVED_GOALS + 5 }, () => entry));

  const archive = goals.readArchive('s1');
  assert.equal(archive.length, MAX_ARCHIVED_GOALS);
  assert.equal(archive[0].reason, 'superseded');
});

test('the goal listener hears the new goal together with the archive behind it', () => {
  const { goals, todos, first, second, session } = box();
  applyGoal(goals, todos, session, first);
  const heard: Array<{ text?: string; archived: number }> = [];
  goals.onWrite((_id, goal, archived) => {
    heard.push({ text: goal?.text, archived: archived?.length ?? 0 });
  });

  applyGoal(goals, todos, session, second);

  assert.deepEqual(heard, [{ text: second, archived: 1 }]);
});

test('forget drops the archive with the session; clear keeps it', () => {
  const { goals, todos, first, second, session } = box();
  applyGoal(goals, todos, session, first);
  applyGoal(goals, todos, session, second);

  goals.clear(session);
  assert.equal(goals.read(session), undefined);
  assert.equal(goals.readArchive(session).length, 1, 'clearing the goal keeps its history');

  goals.forget(session);
  assert.deepEqual(goals.readArchive(session), [], 'the session is gone, so is its archive');
});

test('isNewObjective: a light reword is the same objective, unrelated work is a new one', () => {
  const goal = 'Ship the installer for Windows';

  assert.equal(isNewObjective(goal, 'Ship the installer for Windows 0.3.1'), false);
  assert.equal(isNewObjective(goal, `  ${goal}  `), false, 'identical text is never a new objective');
  assert.equal(isNewObjective(goal, 'Audit the wallet permissions screen'), true);
  assert.ok(goalSimilarity(goal, 'Audit the wallet permissions screen') < GOAL_SAME_OBJECTIVE_RATIO);
  assert.ok(goalSimilarity(goal, 'Ship the installer for Windows 0.3.1') >= GOAL_SAME_OBJECTIVE_RATIO);
});

test('todo items carry a group and dependencies resolved to ids', () => {
  const { todos, session } = box();
  const items = todos.write(session, [
    { content: 'Read the loop', group: ' research ' },
    { content: 'Read the prompt', group: 'research' },
    { content: 'Rewrite the loop', dependsOn: ['1', 't2'] },
  ]);

  assert.equal(items[0].group, 'research', 'the group label is trimmed');
  assert.equal(items[1].group, 'research');
  assert.equal(items[2].group, undefined, 'no group means it runs on its own');
  assert.deepEqual(items[2].dependsOn, ['t1', 't2'], 'positions resolve to ids, duplicates dropped');
});

test('a dependency that names nothing in the list is dropped, not stored', () => {
  const { todos, session } = box();
  const items = todos.write(session, [
    { content: 'Only step', dependsOn: ['t9', 9, 'nonsense', ''] },
  ]);

  assert.equal(items[0].dependsOn, undefined);
});

test('an item cannot depend on itself', () => {
  const { todos, session } = box();
  const items = todos.write(session, [{ content: 'First', dependsOn: [1] }]);

  assert.equal(items[0].dependsOn, undefined, 'a self-edge would deadlock the plan');
});
