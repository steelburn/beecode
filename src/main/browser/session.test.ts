import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  SessionSinks,
  browserPartition,
  isAllowedNavigation,
  isAllowedRequestUrl,
  type BrowserSessionOptions,
} from './sessionPolicy';

const options = (extra: Partial<BrowserSessionOptions> = {}): BrowserSessionOptions => ({
  persistSession: false,
  ...extra,
});

test('a second caller on the same partition replaces the sink instead of being ignored', () => {
  const sinks = new SessionSinks();
  const first = options({ workspace: '/ws-a' });
  assert.equal(sinks.set('persist:one', first), true, 'the first call installs the listeners');
  assert.equal(sinks.get('persist:one'), first);

  // This is the regression: the second host/config on the same partition used to be dropped,
  // so its download reporting and download folder never took effect.
  const second = options({ workspace: '/ws-b', maxDownloadMb: 5 });
  assert.equal(sinks.set('persist:one', second), false, 'listeners are installed once');
  assert.equal(sinks.get('persist:one'), second, 'the live sink is the newest one');

  sinks.forget('persist:one');
  assert.equal(sinks.get('persist:one'), undefined);
  // After a release the next caller installs again.
  assert.equal(sinks.set('persist:one', first), true);
});

test('partitions are per workspace and per persistence choice', () => {
  const ephemeral = browserPartition(options({ workspace: '/ws-a' }));
  const persisted = browserPartition(options({ workspace: '/ws-a', persistSession: true }));
  const otherWorkspace = browserPartition(options({ workspace: '/ws-b' }));
  assert.notEqual(ephemeral, persisted);
  assert.notEqual(ephemeral, otherWorkspace);
  assert.equal(
    browserPartition(options({ workspace: '/ws-a' })),
    ephemeral,
    'the same workspace maps to the same partition',
  );
  // Separators in a workspace path must not leak into the partition name.
  assert.equal(/[\\/]/.test(browserPartition(options({ workspace: 'C:\\Users\\x\\proj' }))), false);
});

test('only web pages may be requested at all', () => {
  assert.equal(isAllowedRequestUrl('https://example.test/page'), true);
  assert.equal(isAllowedRequestUrl('http://example.test/page'), true);
  assert.equal(isAllowedRequestUrl('file:///etc/passwd'), false);
  assert.equal(isAllowedRequestUrl('javascript:alert(1)'), false);
  assert.equal(isAllowedRequestUrl('chrome://settings'), false);
  // data:/blob: carry no reachable host — they stay available to in-page resources.
  assert.equal(isAllowedRequestUrl('data:text/html,<h1>x</h1>'), true);
});

test('a page cannot navigate the tab to a non-web scheme', () => {
  assert.equal(isAllowedNavigation('https://example.test/'), true);
  assert.equal(isAllowedNavigation('about:blank'), true);
  assert.equal(isAllowedNavigation('file:///C:/Windows/System32/drivers/etc/hosts'), false);
  assert.equal(isAllowedNavigation('ms-settings:privacy'), false);
});

// The policy is only testable because it is Electron-free, and it is only worth testing while it
// is the single source of truth — an inline copy in session.ts would compile, pass every test
// above, and be what actually runs.
test('session.ts uses the policy module instead of defining its own copy', () => {
  const policy = readFileSync('src/main/browser/sessionPolicy.ts', 'utf8');
  const runtime = readFileSync('src/main/browser/session.ts', 'utf8');

  assert.doesNotMatch(policy, /from 'electron'/, 'the policy stays importable under plain node');
  assert.match(runtime, /from '\.\/sessionPolicy'/);
  for (const symbol of ['ALLOWED_SCHEME', 'SessionSinks', 'sessionSinks', 'browserPartition']) {
    assert.match(policy, new RegExp(`(export )?(const|class|function) ${symbol}\\b`), symbol);
    assert.doesNotMatch(
      runtime,
      new RegExp(`^(export )?(const|class|function) ${symbol}\\b`, 'm'),
      `${symbol} is defined in both modules`,
    );
  }
  // The extracted functions are called at runtime, not merely re-exported for show.
  assert.match(runtime, /browserPartition\(/);
  assert.match(runtime, /sessionSinks\.set\(/);
  assert.match(runtime, /ALLOWED_SCHEME\.test\(/);
});
