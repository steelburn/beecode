import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HelperDriver } from './helperDriver';

function harness(marker = true) {
  const calls: string[] = [];
  const marks: unknown[][] = [];
  const client = {
    request: async <T>(cmd: string, args: object = {}) => {
      calls.push(`${cmd} ${JSON.stringify(args)}`);
      return (cmd === 'point' ? { x: 5, y: 6 } : { x: 1, y: 2 }) as T;
    },
    dispose: () => {
      calls.push('dispose');
    },
  };
  const driver = new HelperDriver(
    {
      pointerGlide: false,
      marker: marker
        ? async (point, _ms, kind) => {
            marks.push([point, kind, calls.length]);
          }
        : undefined,
    },
    client,
  );
  return { driver, calls, marks };
}

test('a click marks the point before it is sent', async () => {
  const { driver, calls, marks } = harness();
  await driver.click('42', 10.4, 20.6);
  assert.deepEqual(marks, [[{ x: 10, y: 21 }, 'click', 0]]);
  assert.deepEqual(calls, ['click {"handle":"42","x":10,"y":21,"glideMs":0}']);
});

test('a selector action asks the helper where it lands first', async () => {
  const { driver, calls, marks } = harness();
  await driver.invoke('42', { name: 'OK' });
  assert.equal(calls[0], 'point {"handle":"42","selector":{"name":"OK"}}');
  assert.deepEqual(marks, [[{ x: 5, y: 6 }, 'click', 1]]);
});

test('without a marker no extra tree walk happens', async () => {
  const { driver, calls } = harness(false);
  await driver.invoke('42', { name: 'OK' });
  assert.ok(!calls.some((call) => call.startsWith('point')));
});

test('dispose stops the helper', async () => {
  const { driver, calls } = harness();
  await driver.dispose();
  assert.deepEqual(calls, ['dispose']);
});
