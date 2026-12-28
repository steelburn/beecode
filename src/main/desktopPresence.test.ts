import assert from 'node:assert/strict';
import { test } from 'node:test';
import { desktopTools } from '../service/tools/desktop';
import { desktopActivityMessage } from '../service/tools/desktopActivity';
import { DesktopPresence } from './desktopPresence';

function setup() {
  const log: string[] = [];
  const presence = new DesktopPresence(
    {
      outline: (visible) => log.push(`outline:${visible}`),
      tooltip: (message) => log.push(`tooltip:${message}`),
      notify: (message) => log.push(`notify:${message}`),
    },
    () => 0,
  );
  return { log, presence };
}

test('the outline stays up across actions and goes when the session stops', () => {
  const { log, presence } = setup();
  presence.act('a', 'Opening notepad');
  presence.status('a', 'thinking', true);
  presence.act('a', 'Typing in notepad');
  presence.status('a', 'idle', false);
  assert.deepEqual(
    log.filter((line) => line.startsWith('outline')),
    ['outline:true', 'outline:false'],
  );
  assert.equal(log.at(-1), 'notify:Done with the desktop');
  // The throttled pop-up is dropped once the run is over.
  assert.ok(!log.includes('notify:Typing in notepad'));
});

test('another session finishing does not remove the outline', () => {
  const { log, presence } = setup();
  presence.act('a', 'Clicking in notepad');
  presence.status('b', 'idle', true);
  assert.ok(!log.includes('outline:false'));
  presence.reset();
  assert.ok(log.includes('outline:false'));
});

test('a nested run without a status is released when nothing is working', () => {
  const { log, presence } = setup();
  presence.act('nested', 'Reading notepad');
  presence.status('parent', 'error', false);
  assert.ok(log.includes('outline:false'));
});

test('messages are short and never carry typed text', () => {
  assert.equal(desktopActivityMessage('desktop_type', { app: 'notepad', text: 'secret' }), 'Typing in notepad');
  assert.equal(desktopActivityMessage('desktop_click', { handle: '1' }), 'Clicking in an app');
  assert.equal(desktopActivityMessage('desktop_list_apps', {}), null);
});

test('running a real desktop tool raises the outline, and the idle status removes it', async () => {
  const { log, presence } = setup();
  const tools = desktopTools({
    controller: { listWindows: async () => [] } as never,
    policy: {} as never,
    desktopBusy: (sessionId, message) =>
      presence.handle({ type: 'desktop.busy', payload: { sessionId, message } }, true),
  });
  const tool = tools.find((entry) => entry.name === 'desktop_list_windows');
  assert.ok(tool);
  await tool.handler({}, { sessionId: 'a' } as never);
  assert.deepEqual(log, ['outline:true', 'tooltip:Looking at open windows', 'notify:Looking at open windows']);
  presence.handle({ type: 'session.status', payload: { sessionId: 'a', status: 'idle' } }, false);
  assert.deepEqual(log.slice(3), ['outline:false', 'tooltip:null', 'notify:Done with the desktop']);
});
