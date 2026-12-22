import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bootPhase, bootPlaceholder, timeoutSurvives } from './bootPhase';

test('the card follows the service through starting -> opening -> gone', () => {
  assert.equal(bootPhase({ supervisor: 'starting', timedOut: false, ready: false }), 'starting');
  assert.equal(bootPhase({ supervisor: 'ready', timedOut: false, ready: false }), 'opening');
  // The workspace is in: the real screen owns the transcript.
  assert.equal(bootPhase({ supervisor: 'ready', timedOut: false, ready: true }), undefined);
});

test('a dead service and a watch that gave up both read as failed', () => {
  assert.equal(bootPhase({ supervisor: 'failed', timedOut: false, ready: false }), 'failed');
  assert.equal(bootPhase({ supervisor: 'stopped', timedOut: false, ready: false }), 'failed');
  // The poll stopped asking while the supervisor still said "starting".
  assert.equal(bootPhase({ supervisor: 'starting', timedOut: true, ready: false }), 'failed');
  assert.equal(bootPhase({ supervisor: 'restarting', timedOut: false, ready: false }), 'restarting');
});

test('a verdict from a watch that ended does not outlive a service that is moving again', () => {
  // This is the retry: the poll timed out, the user presses ⟳ and the supervisor starts.
  assert.equal(timeoutSurvives(true, 'restarting'), false);
  assert.equal(timeoutSurvives(true, 'starting'), false);
  assert.equal(timeoutSurvives(true, 'ready'), false);
  assert.equal(timeoutSurvives(true, 'failed'), true);
  assert.equal(timeoutSurvives(true, 'stopped'), true);
  assert.equal(timeoutSurvives(false, 'failed'), false);
});

test('after the retry the card shows the restarting phase, not the failure', () => {
  let timedOut = true; // the first watch gave up
  timedOut = timeoutSurvives(timedOut, 'restarting');
  assert.equal(bootPhase({ supervisor: 'restarting', timedOut, ready: false }), 'restarting');
  timedOut = timeoutSurvives(timedOut, 'ready');
  assert.equal(bootPhase({ supervisor: 'ready', timedOut, ready: false }), 'opening');
  // and with the workspace loaded the card is gone for good
  assert.equal(bootPhase({ supervisor: 'ready', timedOut, ready: true }), undefined);
});

test('the disabled composer explains each wait in its own words', () => {
  assert.match(bootPlaceholder('starting'), /Starting the agent service/);
  assert.match(bootPlaceholder('opening'), /Loading your sessions/);
  assert.match(bootPlaceholder('restarting'), /Restarting/);
  assert.match(bootPlaceholder('failed'), /not running/);
  assert.notEqual(bootPlaceholder('failed'), bootPlaceholder('restarting'));
});
