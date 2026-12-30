import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * Settings → Scheduled runs is painted by `renderScheduler(host, schedules, cb)`, and every
 * button it shows (Run now / Pause / Delete / the session link) goes through that callback
 * object. The object is `callbacks` built inside `renderPanels()`, which has a nested
 * `explorerCallbacks` literal right after it — dropping the scheduler's entries into that
 * nested object instead leaves `cb.saveSchedule?.()` and friends undefined, so the buttons
 * silently do nothing (no request, no error, no repaint). These assertions pin the entries
 * to the object the panel is actually handed.
 */
const MAIN = readFileSync('src/renderer/main.ts', 'utf8').replace(/\r\n/g, '\n');

/** The body of the top-level `const callbacks = { … }` literal (4-space properties). */
function callbacksBody(): string {
  const start = MAIN.indexOf('const callbacks = {');
  assert.ok(start >= 0, 'renderPanels() still builds a `callbacks` object');
  const end = MAIN.indexOf('\n  };\n', start);
  assert.ok(end > start, 'the `callbacks` literal closes at its own indentation');
  return MAIN.slice(start, end);
}

test('the scheduler panel receives a callback object that carries its actions', () => {
  assert.match(
    MAIN,
    /renderScheduler\(host, state\.schedules, callbacks\)/,
    'the section is handed the top-level callbacks object',
  );
  const body = callbacksBody();
  for (const member of ['saveSchedule', 'removeSchedule', 'runSchedule', 'openSession', 'repaint']) {
    assert.match(
      body,
      new RegExp(`\\n    ${member}[:)]`, ''),
      `callbacks.${member} must live in the object renderScheduler is given`,
    );
  }
});

test('the explorer callback object does not swallow the scheduler entries', () => {
  const start = MAIN.indexOf('const explorerCallbacks = {');
  assert.ok(start >= 0, 'explorerCallbacks still exists');
  const end = MAIN.indexOf('\n  };\n', start);
  const body = MAIN.slice(start, end);
  for (const member of ['saveSchedule', 'removeSchedule', 'runSchedule', 'openSession', 'repaint']) {
    assert.doesNotMatch(
      body,
      new RegExp(`\\n    ${member}[:)]`, ''),
      `explorerCallbacks must not define ${member}`,
    );
  }
});
