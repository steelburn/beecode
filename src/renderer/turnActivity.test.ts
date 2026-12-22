import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { formatTurnElapsed, turnActivityClock, turnActivityLabel } from './turnActivity';

/** The strip is looked up by id at boot, so the markup and the renderer have to agree. */
const HTML = readFileSync('src/renderer/index.html', 'utf8');
const MAIN = readFileSync('src/renderer/main.ts', 'utf8');

test('a running turn says which tool it is inside', () => {
  assert.equal(turnActivityLabel('running-tool', 'read_file'), 'Running read_file…');
  assert.equal(
    turnActivityLabel('running-tool'),
    'Running a tool…',
    'the status can arrive before the call that names it',
  );
  assert.equal(turnActivityLabel('thinking'), 'Thinking…');
  assert.equal(turnActivityLabel('awaiting-approval'), 'Waiting for your approval…');
});

test('a turn that is not running has nothing to say', () => {
  assert.equal(turnActivityLabel('idle', 'read_file'), '');
  assert.equal(turnActivityLabel('aborted'), '');
  assert.equal(turnActivityLabel('error'), '');
  assert.equal(turnActivityLabel(undefined), '', 'no session on screen, no strip');
});

test('the elapsed clock stays readable as the wait grows', () => {
  assert.equal(formatTurnElapsed(0), '0s');
  assert.equal(formatTurnElapsed(7000), '7s');
  assert.equal(formatTurnElapsed(59_400), '59s');
  assert.equal(formatTurnElapsed(60_000), '1m 00s');
  assert.equal(formatTurnElapsed(125_000), '2m 05s');
  assert.equal(formatTurnElapsed(7_200_000), '2h 00m');
  assert.equal(formatTurnElapsed(-5), '0s', 'a clock that went backwards does not print "-0s"');
});

test('the clock is held back until the wait is worth counting', () => {
  assert.equal(turnActivityClock(1200), '', 'a step that finishes at once needs no stopwatch');
  assert.equal(turnActivityClock(5000), '· 5s');
  assert.equal(turnActivityClock(65_000), '· 1m 05s');
});

test('the strip has its three elements in the markup and the renderer looks all of them up', () => {
  for (const id of ['turn-activity', 'turn-activity-label', 'turn-activity-clock']) {
    assert.ok(HTML.includes(`id="${id}"`), `index.html carries #${id}`);
    assert.ok(
      MAIN.includes(`document.getElementById('${id}')`),
      `main.ts reaches #${id} at boot`,
    );
  }
});

test('only the label is announced: the ticking clock is hidden from a screen reader', () => {
  assert.match(HTML, /id="turn-activity-label"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(HTML, /id="turn-activity-clock"[^>]*aria-hidden="true"/);
});

test('the strip shows at every verbosity, not only where the cards are hidden', () => {
  const start = MAIN.indexOf('function renderTurnActivity(');
  assert.ok(start >= 0, 'main.ts defines renderTurnActivity');
  const rest = MAIN.slice(start);
  const end = rest.search(/\r?\n\}/);
  assert.ok(end > 0, 'the function ends at column 0');
  assert.ok(
    !rest.slice(0, end).includes('chatVerbosity'),
    'renderTurnActivity does not gate the strip on the chat verbosity',
  );
});
