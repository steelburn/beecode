import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Schedule, ScheduleInput } from './protocol';
import {
  applyScheduleInput,
  computeNextRun,
  describeKind,
  describeSchedule,
  formatWhen,
  parseWhen,
  sortSchedules,
} from './schedule';

/** Local noon, so "09:00 has passed today" and "17:30 has not" both hold in any time zone. */
const NOW = new Date(2026, 3, 1, 12, 0, 0);

const create = (when: string, extra: Partial<ScheduleInput> = {}, now: Date = NOW): Schedule =>
  applyScheduleInput(
    undefined,
    { name: 'Morning triage', prompt: 'Summarise my inbox', when, ...extra },
    now,
  );

/* ---------------------------------------------------------------- parseWhen */

test('parseWhen reads every rule shape the form offers', () => {
  assert.deepEqual(parseWhen('daily:09:00', NOW), { kind: 'daily', time: '09:00' });
  assert.deepEqual(parseWhen('every:30m', NOW), { kind: 'interval', everyMinutes: 30 });
  assert.deepEqual(parseWhen('every:2h', NOW), { kind: 'interval', everyMinutes: 120 });
  assert.deepEqual(parseWhen('weekly:mon,thu@17:30', NOW), {
    kind: 'weekly',
    time: '17:30',
    days: [1, 4],
  });
  assert.deepEqual(parseWhen('weekly:weekdays@08:15', NOW), {
    kind: 'weekly',
    time: '08:15',
    days: [1, 2, 3, 4, 5],
  });
});

test('parseWhen turns a one-off into an instant, and reads a bare clock as the next one', () => {
  const dated = parseWhen('once:2026-04-02 09:00', NOW);
  assert.equal(dated.kind, 'once');
  const at = new Date(dated.at ?? '');
  assert.equal(at.getFullYear(), 2026);
  assert.equal(at.getMonth(), 3);
  assert.equal(at.getDate(), 2);
  assert.equal(at.getHours(), 9);

  // "once:09:00" is already past at noon, so it means tomorrow morning, never yesterday.
  const clock = parseWhen('once:09:00', NOW);
  assert.equal(clock.kind, 'once');
  const soon = new Date(clock.at ?? '');
  assert.equal(soon.getDate(), 2);
  assert.equal(soon.getHours(), 9);
});

test('parseWhen refuses a rule it does not know', () => {
  assert.throws(() => parseWhen('sometimes:09:00', NOW), /unknown schedule/);
});

/* ---------------------------------------------------------------- formatWhen */

test('formatWhen is the inverse of parseWhen for every kind', () => {
  assert.equal(formatWhen(create('daily:09:00')), 'daily:09:00');
  assert.equal(formatWhen(create('every:45m')), 'every:45m');
  assert.equal(formatWhen(create('weekly:mon,thu@17:30')), 'weekly:mon,thu@17:30');

  const once = create('once:2026-04-02 09:00');
  // A one-off is written back in local wall-clock time, not the UTC instant in the store,
  // so re-saving it unchanged keeps the moment the user picked.
  assert.equal(formatWhen(once), 'once:2026-04-02 09:00');
  const rewritten = applyScheduleInput(once, { id: once.id, when: formatWhen(once) }, NOW);
  assert.equal(rewritten.at, once.at);
});

/* ---------------------------------------------------------------- computeNextRun */

test('computeNextRun puts a passed daily slot on tomorrow and a future one on today', () => {
  const daily = create('daily:09:00');
  const next = new Date(computeNextRun(daily, NOW) ?? '');
  assert.equal(next.getDate(), 2);
  assert.equal(next.getHours(), 9);

  const evening = create('daily:17:30');
  const later = new Date(computeNextRun(evening, NOW) ?? '');
  assert.equal(later.getDate(), 1);
  assert.equal(later.getHours(), 17);
  assert.equal(later.getMinutes(), 30);
});

test('computeNextRun returns nothing for a rule with no future run', () => {
  const weekly = create('weekly:mon@09:00');
  assert.equal(computeNextRun({ ...weekly, days: [] }, NOW), undefined);

  const spent = create('once:2026-04-02 09:00');
  assert.equal(computeNextRun(spent, new Date(2026, 3, 3, 12, 0, 0)), undefined);
});

test('computeNextRun restarts an interval one period from the last run, not the gap', () => {
  const interval = create('every:30m');
  const fired = new Date(NOW.getTime() - 5 * 60 * 60 * 1000).toISOString();
  const next = computeNextRun({ ...interval, lastRunAt: fired }, NOW);
  // Five hours behind on a half-hour rule: one run now-ish, not a backlog of ten.
  assert.ok(next);
  assert.ok(Date.parse(next) - NOW.getTime() <= 30 * 60 * 1000 + 1000);
});

/* ---------------------------------------------------------------- applyScheduleInput */

test('applyScheduleInput clears the working folder when the picker is emptied', () => {
  const scheduled = create('daily:09:00', { cwd: 'D:/work/project' });
  assert.equal(scheduled.cwd, 'D:/work/project');

  // An emptied picker sends "", which has to clear what was there before.
  const cleared = applyScheduleInput(scheduled, { id: scheduled.id, cwd: '' }, NOW);
  assert.equal(cleared.cwd, undefined);

  // A write that says nothing about the folder leaves it alone.
  const renamed = applyScheduleInput(scheduled, { id: scheduled.id, name: 'Evening triage' }, NOW);
  assert.equal(renamed.cwd, 'D:/work/project');
});

test('applyScheduleInput refuses a one-off whose time has already passed', () => {
  assert.throws(
    () => create('once:2025-04-01 09:00'),
    /already passed.*pick one in the future/,
  );
  // Refused rather than stored: a schedule that can never fire would sit in the list enabled
  // and could be "resumed" forever.
  const soon = create('once:2026-04-02 09:00');
  assert.ok(soon.nextRunAt);
});

test('applyScheduleInput refuses a weekly rule with no weekday', () => {
  assert.throws(() => create('weekly:@09:00'), /needs days|at least one weekday/);
});

test('applyScheduleInput pauses a schedule by leaving it without a next run', () => {
  const scheduled = create('daily:09:00');
  assert.ok(scheduled.nextRunAt);
  const paused = applyScheduleInput(scheduled, { id: scheduled.id, enabled: false }, NOW);
  assert.equal(paused.enabled, false);
  assert.equal(paused.nextRunAt, undefined);
  const resumed = applyScheduleInput(paused, { id: paused.id, enabled: true }, NOW);
  assert.equal(resumed.enabled, true);
  assert.ok(resumed.nextRunAt);
});

/* ---------------------------------------------------------------- wording */

test('a kind is named for the badge, and a schedule gets a one-line description', () => {
  assert.equal(describeKind('once'), 'One-off');
  assert.equal(describeKind('interval'), 'Repeating');
  assert.equal(describeKind('daily'), 'Daily');
  assert.equal(describeKind('weekly'), 'Weekly');

  assert.equal(describeSchedule(create('daily:17:30')), 'Every day at 17:30');
  assert.match(describeSchedule(create('weekly:mon,thu@17:30')), /^Weekly on Mon, Thu at 17:30$/);
  assert.match(describeSchedule(create('every:45m')), /^Every 45 minutes$/);
  assert.match(describeSchedule(create('once:2026-04-02 09:00')), /^Once on 2026-04-02 09:00$/);
});

test('sortSchedules puts the soonest first and keeps the rest by name', () => {
  const later = create('daily:17:30');
  const sooner = create('daily:13:00');
  const soonest = create('daily:13:00', { name: 'A first thing' });
  const sorted = sortSchedules([later, sooner, soonest]);
  assert.deepEqual(
    sorted.map((entry) => entry.name),
    ['A first thing', 'Morning triage', 'Morning triage'],
  );
});
