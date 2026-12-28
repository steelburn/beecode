import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HelperClient } from './helperClient';

/** A stand-in helper: replies with its pid, and misbehaves on request. */
const FAKE = `
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, cmd, args } = JSON.parse(line);
  if (cmd === 'hang') return;
  if (cmd === 'crash') process.exit(3);
  if (cmd === 'garbage') return console.log('not json');
  if (cmd === 'fail') return console.log(JSON.stringify({ id, error: 'nope' }));
  console.log(JSON.stringify({ id, ok: { pid: process.pid, args } }));
});
`;

type Echo = { pid: number; args: unknown };

function client(): HelperClient {
  return new HelperClient({ command: process.execPath, args: ['-e', FAKE] });
}

test('one process serves successive requests', async () => {
  const helper = client();
  try {
    const first = await helper.request<Echo>('echo', { n: 1 });
    const second = await helper.request<Echo>('echo', { n: 2 });
    assert.deepEqual(second.args, { n: 2 });
    assert.equal(first.pid, second.pid);
  } finally {
    helper.dispose();
  }
});

test('an error reply rejects without restarting the helper', async () => {
  const helper = client();
  try {
    const before = await helper.request<Echo>('echo');
    await assert.rejects(helper.request('fail'), /nope/);
    assert.equal((await helper.request<Echo>('echo')).pid, before.pid);
  } finally {
    helper.dispose();
  }
});

for (const [cmd, message] of [
  ['hang', /did not answer "hang"/],
  ['crash', /exited \(3\)/],
  ['garbage', /unreadable reply/],
] as const) {
  test(`after "${cmd}" the queued request runs on a fresh process`, async () => {
    const helper = client();
    try {
      const before = await helper.request<Echo>('echo');
      const failed = helper.request(cmd, {}, 500);
      const queued = helper.request<Echo>('echo');
      await assert.rejects(failed, message);
      assert.notEqual((await queued).pid, before.pid);
    } finally {
      helper.dispose();
    }
  });
}

test('a helper that cannot start rejects the request', async () => {
  const helper = new HelperClient({ command: 'beecode-no-such-helper' });
  await assert.rejects(helper.request('list'), /could not start/);
  helper.dispose();
});

test('dispose fails the request in flight and everything after it', async () => {
  const helper = client();
  await helper.request('echo');
  const inFlight = helper.request('hang');
  await new Promise((resolve) => setImmediate(resolve));
  helper.dispose();
  await assert.rejects(inFlight, /was stopped/);
  await assert.rejects(helper.request('echo'), /was stopped/);
});
