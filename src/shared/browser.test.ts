/**
 * User-agent presets: the dock has to look like the Chrome it actually is.
 *
 * The bug these pin down is Electron's own UA, which ends in `Electron/31.0.0` and
 * `beecode/0.1.5` — the exact tokens Cloudflare, Google sign-in and most bot walls reject.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BROWSER_USER_AGENT_PRESETS,
  browserUserAgent,
  changesWorkspace,
  DESKTOP_POINTER_GLIDE_MS,
  isBrowserUserAgentPreset,
  markerTravelMs,
} from './browser';

const ELECTRON_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'beecode/0.1.5 Chrome/126.0.6478.234 Electron/31.3.1 Safari/537.36';

test('user agent: the chrome preset carries no Electron product tokens', () => {
  const ua = browserUserAgent('chrome', ELECTRON_UA);
  assert.doesNotMatch(ua, /Electron\//);
  assert.doesNotMatch(ua, /beecode\//);
  assert.match(ua, /^Mozilla\/5\.0 \([^)]+\) AppleWebKit\/537\.36/);
  assert.match(ua, /Chrome\/\d+\.0\.0\.0 Safari\/537\.36$/);
});

test('user agent: the mobile preset asks for the mobile site', () => {
  const ua = browserUserAgent('chrome-mobile', ELECTRON_UA);
  assert.match(ua, /Android/);
  assert.match(ua, /Mobile Safari\/537\.36$/);
  assert.doesNotMatch(ua, /Electron\//);
});

test('user agent: the native preset keeps Electron string untouched', () => {
  assert.equal(browserUserAgent('native', ELECTRON_UA), ELECTRON_UA);
});

test('user agent: only the known presets are accepted', () => {
  assert.deepEqual(BROWSER_USER_AGENT_PRESETS, ['chrome', 'chrome-mobile', 'native']);
  for (const preset of BROWSER_USER_AGENT_PRESETS) assert.equal(isBrowserUserAgentPreset(preset), true);
  // A model-supplied UA string is a header-injection surface: it must not validate.
  assert.equal(isBrowserUserAgentPreset('Mozilla/5.0 (evil)'), false);
  assert.equal(isBrowserUserAgentPreset(''), false);
  assert.equal(isBrowserUserAgentPreset(undefined), false);
});

// The bug this pins down: switching the workspace folder goes through the service
// (`workspace.set`), not `config.set`, so the main process heard nothing and the browser kept
// the previous folder — no downloads folder, and the dock said "blocked — no workspace".
test('workspace: only the workspace RPCs count as a workspace change', () => {
  assert.equal(changesWorkspace('workspace.set'), true);
  assert.equal(changesWorkspace('workspace.forget'), true);
  assert.equal(changesWorkspace('workspace.state'), false);
  assert.equal(changesWorkspace('config.set'), false);
  assert.equal(changesWorkspace('browser/exec'), false);
});

// The marker is the agent's own cursor: it has to cross the screen on the same clock as the
// pointer glide, or the two arrive visibly apart. These pin the shared rule both sides use —
// and that a journey too short to see snaps instead of crawling.
test('marker travel: the glide rule, and a snap when there is nowhere to go', () => {
  // 0.9 ms a pixel, floored at 160 and capped at the glide budget.
  assert.equal(markerTravelMs(undefined, 100), 160);
  assert.equal(markerTravelMs(undefined, 400), 360);
  assert.equal(markerTravelMs(undefined, 5000), DESKTOP_POINTER_GLIDE_MS);
  // The driver's own budget replaces the default — that is the number that keeps them in step.
  assert.equal(markerTravelMs(300, 5000), 300);
  // Nothing to travel, or a caller that said "snap": no animation at all.
  assert.equal(markerTravelMs(undefined, 0), 0);
  assert.equal(markerTravelMs(undefined, 7), 0);
  assert.equal(markerTravelMs(0, 4000), 0);
});
