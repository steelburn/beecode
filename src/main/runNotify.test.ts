import assert from 'node:assert/strict';
import test from 'node:test';
import { RunNotifier, isBusy, runNotice, type RunNotice } from './runNotify';

const looking = { background: true };

/** A notifier over a remembering sink, with "is the window in front" under test control. */
function harness(background: boolean) {
  looking.background = background;
  const shown: RunNotice[] = [];
  const notifier = new RunNotifier({
    isBackground: () => looking.background,
    show: (notice) => shown.push(notice),
  });
  return { notifier, shown };
}

test('a run that finishes earns a notice, a session that was already idle does not', () => {
  assert.equal(runNotice('thinking', 'idle')?.title, 'beeCode is done');
  assert.equal(runNotice('running-tool', 'idle')?.title, 'beeCode is done');
  assert.equal(runNotice('idle', 'idle'), undefined);
});

test('a first sighting of a session is not a finished run', () => {
  assert.equal(runNotice(undefined, 'idle'), undefined);
});

test('waiting for approval is announced once, not on every repeat', () => {
  assert.equal(runNotice('thinking', 'awaiting-approval')?.title, 'beeCode is waiting for you');
  assert.equal(runNotice('awaiting-approval', 'awaiting-approval'), undefined);
});

test('moving between busy states stays quiet', () => {
  assert.equal(runNotice('thinking', 'running-tool'), undefined);
  assert.equal(runNotice('running-tool', 'thinking'), undefined);
});

test('busy is the three states a run occupies', () => {
  assert.equal(isBusy('thinking'), true);
  assert.equal(isBusy('running-tool'), true);
  assert.equal(isBusy('awaiting-approval'), true);
  assert.equal(isBusy('idle'), false);
  assert.equal(isBusy('error'), false);
});

test('notices are raised while the window is in the background only', () => {
  const front = harness(false);
  front.notifier.observe('s1', 'thinking');
  front.notifier.observe('s1', 'idle');
  assert.deepEqual(front.shown, [], 'the user is looking at the app; the corner already says it');

  const behind = harness(true);
  behind.notifier.observe('s1', 'thinking');
  behind.notifier.observe('s1', 'idle');
  assert.equal(behind.shown.length, 1);
  assert.equal(behind.shown[0].title, 'beeCode is done');
});

test('a status that settles in front of the user does not fire later', () => {
  const { notifier, shown } = harness(false);
  notifier.observe('s1', 'thinking');
  notifier.observe('s1', 'idle');
  looking.background = true;
  notifier.observe('s1', 'idle');
  assert.deepEqual(shown, []);
});

test('sessions are tracked apart and can be forgotten', () => {
  const { notifier, shown } = harness(true);
  notifier.observe('s1', 'thinking');
  notifier.observe('s2', 'thinking');
  notifier.observe('s2', 'idle');
  assert.equal(shown.length, 1);

  notifier.observe('s1', 'idle');
  assert.equal(shown.length, 2);

  notifier.forget('s1');
  notifier.observe('s1', 'idle');
  assert.equal(shown.length, 2, 'a forgotten session starts over instead of finishing twice');
});

test('a scheduled run that is signed out says so once, even with the window in front', () => {
  const { notifier, shown } = harness(false);
  notifier.observeReply('e0', 'user', 'SIGN-IN REQUIRED: quoted by the prompt');
  notifier.observeReply('e1', 'assistant', 'All done.');
  notifier.observeReply('e2', 'assistant', 'SIGN-IN REQUIRED: example.com\nStopped.');
  notifier.observeReply('e2', 'assistant', 'SIGN-IN REQUIRED: example.com\nStopped.');
  assert.deepEqual(shown, [{ title: 'beeCode: sign-in needed', body: 'example.com' }]);
});
