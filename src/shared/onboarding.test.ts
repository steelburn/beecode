import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ONBOARDING_STEPS,
  PROVIDER_KINDS,
  blockingReason,
  isLastStep,
  isLocalEndpoint,
  manualModelPreset,
  manualModelProblem,
  nextStep,
  parseOnboardingState,
  previousStep,
  providerKind,
  startStep,
  stepAt,
  stepIndexOf,
  type OnboardingFacts,
} from './onboarding';

const READY: OnboardingFacts = { workspaceRoot: 'C:\\work\\bee', modelReady: true };
const NOTHING: OnboardingFacts = { workspaceRoot: '', modelReady: false };

test('the steps run welcome → workspace → model → permissions → appearance → ready', () => {
  assert.deepEqual(
    ONBOARDING_STEPS.map((step) => step.id),
    ['welcome', 'workspace', 'model', 'permissions', 'appearance', 'ready'],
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
  // Paint is never a gate: nothing about the app stops working on any colour scheme.
  assert.equal(blockingReason('appearance', NOTHING), undefined);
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

test('the provider list names endpoint families, never a model to pick', () => {
  assert.deepEqual(
    PROVIDER_KINDS.map((kind) => kind.provider),
    ['anthropic', 'openai', 'azure-openai', 'ollama', 'openai-compatible'],
  );
  for (const kind of PROVIDER_KINDS) {
    assert.ok(kind.label.length > 0, `${kind.provider} needs a label`);
    // A placeholder for the shape of an id, not a recommendation — setup offers no samples.
    assert.ok(kind.modelHint.length > 0, `${kind.provider} needs a model placeholder`);
    assert.equal(kind.needsBaseUrl, kind.baseUrlHint.length > 0);
    assert.equal(providerKind(kind.provider)?.provider, kind.provider);
  }
  assert.equal(providerKind('bedrock'), undefined);
});

test('a hand-configured model becomes one preset, key and all', () => {
  const preset = manualModelPreset({
    provider: 'anthropic',
    baseUrl: '',
    model: '  claude-sonnet-4-5  ',
    apiKey: '  sk-ant-1  ',
  });
  assert.equal(preset.id, 'manual');
  assert.equal(preset.label, 'Anthropic');
  assert.equal(preset.provider, 'anthropic');
  assert.equal(preset.model, 'claude-sonnet-4-5');
  assert.equal(preset.apiKey, 'sk-ant-1');
  assert.equal(preset.baseUrl, undefined);
  // No env var is named: the key typed here is the one that gets used.
  assert.equal(preset.apiKeyEnv, undefined);
});

test('the endpoint is kept as typed, minus a trailing slash', () => {
  const preset = manualModelPreset({
    provider: 'openai-compatible',
    baseUrl: ' https://api.example.com/v1/ ',
    model: 'm',
    apiKey: 'k',
  });
  assert.equal(preset.baseUrl, 'https://api.example.com/v1');
  assert.equal(preset.label, 'Any OpenAI-compatible endpoint');
});

test('a key is only skippable for an endpoint on this machine', () => {
  assert.equal(isLocalEndpoint('http://localhost:8080/v1'), true);
  assert.equal(isLocalEndpoint('http://127.0.0.1:11434/v1'), true);
  assert.equal(isLocalEndpoint('127.0.0.1:11434'), true);
  assert.equal(isLocalEndpoint('https://api.example.com/v1'), false);
  assert.equal(isLocalEndpoint(''), false);

  assert.equal(
    manualModelProblem({ provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3.1', apiKey: '' }),
    undefined,
  );
  assert.match(manualModelProblem({ provider: 'openai', baseUrl: '', model: 'gpt-4o', apiKey: '' }) ?? '', /key/);
});

test('every missing piece is named before a model can be saved', () => {
  assert.match(
    manualModelProblem({ provider: 'anthropic', baseUrl: '', model: '   ', apiKey: 'k' }) ?? '',
    /model id/,
  );
  assert.match(
    manualModelProblem({ provider: 'openai-compatible', baseUrl: '', model: 'm', apiKey: 'k' }) ?? '',
    /endpoint/,
  );
  assert.equal(manualModelProblem({ provider: 'anthropic', baseUrl: '', model: 'm', apiKey: 'k' }), undefined);
});

test('a model on a sign-in needs no key, and the preset names the sign-in', () => {
  // Signing in replaces the key: there is nothing to paste, and a key typed before signing in
  // is not kept beside it — the token lives in the service.
  assert.equal(
    manualModelProblem({ provider: 'anthropic', baseUrl: '', model: 'claude-opus-4-1', apiKey: '', login: 'anthropic' }),
    undefined,
  );
  const preset = manualModelPreset({
    provider: 'anthropic',
    baseUrl: '',
    model: ' claude-opus-4-1 ',
    apiKey: '  sk-ant-typed-then-signed-in  ',
    login: 'anthropic',
  });
  assert.equal(preset.login, 'anthropic');
  assert.equal(preset.apiKey, undefined);
  assert.equal(preset.model, 'claude-opus-4-1');
});

test('a model without a sign-in still asks for a key and stores no sign-in', () => {
  assert.match(
    manualModelProblem({ provider: 'openai', baseUrl: '', model: 'gpt-4o', apiKey: '' }) ?? '',
    /key/i,
  );
  const preset = manualModelPreset({ provider: 'openai', baseUrl: '', model: 'gpt-4o', apiKey: ' sk-live ' });
  assert.equal(preset.login, undefined);
  assert.equal(preset.apiKey, 'sk-live');
});
