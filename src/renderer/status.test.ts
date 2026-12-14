import assert from 'node:assert/strict';
import { test } from 'node:test';
import { statusRoute, statusTtl } from './status';

test('a composer message stays in the composer hint', () => {
  assert.equal(statusRoute('composer').channel, 'composer');
});

test('a panel message goes to the panel notice row, not the hint line', () => {
  assert.equal(statusRoute('panel').channel, 'panel');
});

test('a panel message falls back to the corner stack while the panel is collapsed', () => {
  assert.equal(statusRoute('panel', 'info', false).channel, 'corner');
  assert.equal(statusRoute('composer', 'info', false).channel, 'composer');
});

test('severity decides both the class and the lifetime', () => {
  assert.deepEqual(statusRoute('composer', 'info'), {
    channel: 'composer',
    ttl: 6000,
    className: '',
  });
  assert.equal(statusRoute('panel', 'warn').className, 'warn');
  // Errors never clear on their own — they need to be dismissed or replaced.
  assert.equal(statusTtl('error'), 0);
  assert.equal(statusRoute('panel', 'error').ttl, 0);
  assert.ok(statusTtl('warn') > statusTtl('info'));
});
