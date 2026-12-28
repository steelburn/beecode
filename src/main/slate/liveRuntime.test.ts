import assert from 'node:assert/strict';
import { test } from 'node:test';
import { slateRuntimeAllowed } from './liveRuntime';

const target = { sessionId: 's1', id: 'hours' };
const form = { sessionId: 's1', id: 'hours', submit: { fields: [{ name: 'hours' }] } };

test('the runtime is served to the form page that asked for it, on a GET', () => {
  assert.equal(slateRuntimeAllowed(target, 'GET', form), true);
});

test('a document that declared no form never gets the runtime', () => {
  assert.equal(slateRuntimeAllowed(target, 'GET', { sessionId: 's1', id: 'hours' }), false);
});

test('the runtime is not served for another slate, or for no slate at all', () => {
  assert.equal(slateRuntimeAllowed({ sessionId: 's1', id: 'other' }, 'GET', form), false);
  assert.equal(slateRuntimeAllowed({ sessionId: 's2', id: 'hours' }, 'GET', form), false);
  assert.equal(slateRuntimeAllowed(target, 'GET', null), false);
});

test('only a GET may read the runtime', () => {
  assert.equal(slateRuntimeAllowed(target, 'POST', form), false);
  assert.equal(slateRuntimeAllowed(target, 'HEAD', form), false);
});
