import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ONBOARDING_STEPS,
  blockingReason,
  isLastStep,
  nextStep,
  parseOnboardingState,
  previousStep,
  startStep,
  stepAt,
  stepIndexOf,
  type OnboardingFacts,
} from './onboarding';

const READY: OnboardingFacts = { workspaceRoot: 'C:\\work\\bee', modelReady: true };
const NOTHING: OnboardingFacts = { workspaceRoot: '', modelReady: false };

test('the steps run welcome → workspace → model → permissions → ready', () => {
  assert.deepEqual(
    ONBOARDING_STEPS.map((step) => step.id),
    ['welcome', 'workspace', 'model', 'permissions', 'ready'],
  );
});

test('every step has a heading and a lead sentence', () => {
  for (const step of ONBOARDING_STEPS) {
    assert.ok(step.title.length > 0, `${step.id} needs a title`);
    assert.ok(step.lead.length > 0, `${step.id} needs a lead`);
  }
});

test('the sequence stops at both ends instead of wrapping', () => {
  assert.equal(previousStep('welcome'), undefined);
  assert.equal(nextStep('ready'), undefined);
  assert.equal(nextStep('welcome'), 'workspace');
  assert.equal(previousStep('model'), 'workspace');
  assert.equal(isLastStep('ready'), true);
  assert.equal(isLastStep('permissions'), false);
});

test('stepAt clamps out-of-range indexes to a real page', () => {
  assert.equal(stepAt(-3).id, 'welcome');
  assert.equal(stepAt(99).id, 'ready');
  assert.equal(stepIndexOf('permissions'), 3);
});

test('a step is only left once its decision exists', () => {
  assert.match(blockingReason('workspace', NOTHING) ?? '', /folder/);
  assert.match(blockingReason('model', NOTHING) ?? '', /key/);
  assert.equal(blockingReason('workspace', READY), undefined);
  assert.equal(blockingReason('model', READY), undefined);
  // The pages that ask nothing cannot block: welcome explains, permissions has a default.
  assert.equal(blockingReason('welcome', NOTHING), undefined);
  assert.equal(blockingReason('permissions', NOTHING), undefined);
  assert.equal(blockingReason('ready', NOTHING), undefined);
});

test('a re-run opens on the decision that is still missing', () => {
  assert.equal(startStep(NOTHING, 'act'), 'workspace');
  assert.equal(startStep({ workspaceRoot: 'C:\\work\\bee', modelReady: false }, 'act'), 'model');
  // Nothing missing: someone who left it on the loosest mode gets that page first.
  assert.equal(startStep(READY, 'autonomous'), 'permissions');
  assert.equal(startStep(READY, 'act'), 'welcome');
});

test('the stored state survives what a hand-edited file can contain', () => {
  assert.deepEqual(parseOnboardingState(undefined), { complete: false });
  assert.deepEqual(parseOnboardingState('complete'), { complete: false });
  assert.deepEqual(parseOnboardingState({ complete: 'yes' }), { complete: false });
  assert.deepEqual(parseOnboardingState({ complete: true, completedAt: 5, version: '' }), { complete: true });
  assert.deepEqual(parseOnboardingState({ complete: true, completedAt: 'now', version: '0.2.2', skipped: true }), {
    complete: true,
    completedAt: 'now',
    version: '0.2.2',
    skipped: true,
  });
});
