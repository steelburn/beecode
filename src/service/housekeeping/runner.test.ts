import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultConfig, defaultPolicy } from '../../shared/defaults';
import type { AuditEntry, HousekeepingConfig, HousekeepingState } from '../../shared/protocol';
import type { Logger } from '../logger';
import {
  HousekeepingRunner,
  HousekeepingStore,
  PROMPT_MAX_CHARS,
  PROMPT_TEXT_CHARS,
  buildPhrasePrompt,
  clipForPrompt,
  parsePhrase,
} from './runner';

const silent: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const NOW = new Date('2024-06-20T12:00:00.000Z');

function audit(partial: Partial<AuditEntry> & { at: string }): AuditEntry {
  return {
    id: `${partial.at}-${Math.random().toString(36).slice(2, 8)}`,
    tool: 'shell_run',
    action: 'shell',
    outcome: 'allowed',
    ...partial,
  } as AuditEntry;
}

/**
 * One command family refused twice, each time worked around: the smallest thing that is a
 * trend rather than a hiccup, and the smallest thing a pass may recommend on.
 */
function workaroundAudit(): AuditEntry[] {
  const reason = 'command does not start with an allowed prefix (git, dir)';
  const denied = (at: string, target: string) =>
    audit({ at, sessionId: 's1', target, outcome: 'denied', detail: reason });
  const viaApp = (at: string) =>
    audit({
      at,
      sessionId: 's1',
      tool: 'desktop_launch',
      action: 'launch',
      target: 'ffmpeg',
      outcome: 'allowed',
    });
  return [
    denied('2024-06-19T10:00:00.000Z', 'ffmpeg -i in.mp4 out.mp3'),
    viaApp('2024-06-19T10:00:30.000Z'),
    // Same program, other arguments: counted as one family, so the entry is the prefix.
    denied('2024-06-19T10:10:00.000Z', 'ffmpeg -version'),
    viaApp('2024-06-19T10:10:30.000Z'),
  ];
}

async function bench(options: {
  audit?: AuditEntry[];
  config?: Partial<HousekeepingConfig>;
  complete?: (system: string, user: string) => Promise<string | undefined>;
  busy?: () => boolean;
  state?: Partial<HousekeepingState>;
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'beecode-housekeeping-'));
  const file = join(dir, 'housekeeping.json');
  const store = new HousekeepingStore(file);
  if (options.state) await store.write({ dismissals: [], applied: [], ...options.state });

  let clock = NOW;
  const notified: HousekeepingState[] = [];
  const runner = new HousekeepingRunner({
    store,
    config: () => ({ ...defaultConfig().housekeeping, ...options.config }),
    log: silent,
    feed: async () => ({
      audit: options.audit ?? workaroundAudit(),
      sessions: [],
      policy: defaultPolicy(),
    }),
    protect: () => [],
    busy: options.busy ?? (() => false),
    ...(options.complete ? { complete: options.complete } : {}),
    notify: (state) => notified.push(state),
    now: () => clock,
  });

  return {
    runner,
    store,
    file,
    notified,
    advance: (ms: number) => {
      clock = new Date(clock.getTime() + ms);
    },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

test('the first tick only schedules — it does not run in the middle of start-up', async () => {
  const box = await bench();
  await box.runner.tick();
  const state = await box.store.read();
  assert.equal(state.report, undefined);
  assert.equal(state.lastRunAt, undefined);
  assert.equal(
    state.nextRunAt,
    new Date(NOW.getTime() + 5 * 60_000).toISOString(),
  );
  await box.cleanup();
});

test('a due pass turns the audit trail into a report with suggestions', async () => {
  const box = await bench({ state: { nextRunAt: NOW.toISOString() } });
  await box.runner.tick();

  const state = await box.store.read();
  const report = state.report;
  assert.ok(report, 'expected a report');
  assert.equal(report?.ranAt, NOW.toISOString());
  assert.equal(report?.auditEntries, 4);
  assert.equal(report?.localOnly, true);
  assert.equal(report?.suggestions.length, 1);
  assert.deepEqual(report?.suggestions[0]?.change, {
    kind: 'allow-command',
    command: 'ffmpeg ',
  });
  // The cursor is the newest audit line, so the next pass can tell "nothing new".
  assert.equal(state.cursor, '2024-06-19T10:10:30.000Z');
  assert.equal(state.nextRunAt, new Date(NOW.getTime() + 24 * 3_600_000).toISOString());
  assert.equal(box.notified.length, 1);
  await box.cleanup();
});

test('the state file is what the next process reads back', async () => {
  const box = await bench({ state: { nextRunAt: NOW.toISOString() } });
  await box.runner.tick();

  const onDisk = JSON.parse(await readFile(box.file, 'utf8')) as {
    version: number;
    state: HousekeepingState;
  };
  assert.equal(onDisk.version, 1);
  assert.equal(onDisk.state.report?.suggestions.length, 1);

  const reloaded = new HousekeepingStore(box.file);
  assert.equal((await reloaded.read()).report?.suggestions.length, 1);
  await box.cleanup();
});

test('forget() makes a write from another process visible to the same store', async () => {
  const box = await bench({ state: { nextRunAt: NOW.toISOString() } });
  await box.runner.tick();
  assert.equal((await box.store.read()).report?.suggestions.length, 1);

  // A second process (another service, a CLI pass) rewrites the file under us.
  const external = new HousekeepingStore(box.file);
  const state = await external.read();
  await external.write({ ...state, report: undefined });

  // The cached copy is what the panel would keep showing until it is dropped.
  assert.equal((await box.store.read()).report?.suggestions.length, 1);
  box.store.forget();
  assert.equal((await box.store.read()).report, undefined);
  await box.cleanup();
});

test('a pass with nothing new leaves the last report standing', async () => {
  const box = await bench({ state: { nextRunAt: NOW.toISOString() } });
  await box.runner.tick();
  const first = (await box.store.read()).report;
  assert.ok(first);

  // A day later, same audit trail: the timer wakes, sees no movement, and stops there.
  box.advance(24 * 3_600_000);
  await box.runner.tick();
  const state = await box.store.read();
  assert.equal(state.report?.ranAt, first?.ranAt);
  assert.equal(state.lastRunAt, new Date(NOW.getTime() + 24 * 3_600_000).toISOString());
  await box.cleanup();
});

test('a due pass waits while a session is streaming, but "Run now" does not', async () => {
  let busy = true;
  const box = await bench({ state: { nextRunAt: NOW.toISOString() }, busy: () => busy });
  await box.runner.tick();
  assert.equal((await box.store.read()).report, undefined, 'the timer waits for a quiet machine');

  const manual = await box.runner.run('manual');
  assert.ok(manual.report);
  busy = false;
  await box.cleanup();
});

test('local-only mode says so and never calls a model', async () => {
  let called = 0;
  const box = await bench({
    state: { nextRunAt: NOW.toISOString() },
    config: { useModel: false },
    complete: async () => {
      called += 1;
      return '{}';
    },
  });
  await box.runner.tick();
  const report = (await box.store.read()).report;
  assert.equal(called, 0);
  assert.equal(report?.localOnly, true);
  assert.match(report?.note ?? '', /Local-only/);
  assert.equal(report?.suggestions[0]?.written, false);
  await box.cleanup();
});

test('the model may reword and reorder, and its prose is marked as written', async () => {
  const box = await bench({
    state: { nextRunAt: NOW.toISOString() },
    config: { useModel: true },
    complete: async () =>
      '```json\n{"order": [], "notes": {"' +
      'not-a-real-id": "ignore me"}}\n```',
  });
  await box.runner.tick();
  const report = (await box.store.read()).report;
  // An id that was never in the input is dropped, and no note was applied — that is a
  // failed phrasing pass, so the report stays local-only rather than claiming model prose.
  assert.equal(report?.localOnly, true);
  assert.equal(report?.suggestions[0]?.written, false);
  await box.cleanup();
});

test('a model answer keyed by a real suggestion rewrites exactly that one', async () => {
  const box = await bench({ state: { nextRunAt: NOW.toISOString() }, config: { useModel: true } });
  // First pass gets the ids the rules generated.
  await box.runner.tick();
  const first = await box.store.read();
  const id = first.report?.suggestions[0]?.id;
  assert.ok(id);

  box.advance(24 * 3_600_000);
  const second = new HousekeepingRunner({
    store: box.store,
    config: () => ({ ...defaultConfig().housekeeping, useModel: true }),
    log: silent,
    feed: async () => ({
      // A fresh, louder refusal so the pass has something to say again.
      audit: workaroundAudit().concat(
        workaroundAudit().map((entry, index) => ({ ...entry, at: `2024-06-20T09:0${index}:00.000Z` })),
      ),
      sessions: [],
      policy: defaultPolicy(),
    }),
    protect: () => [],
    busy: () => false,
    complete: async () =>
      JSON.stringify({ order: [id], notes: { [id]: 'You have hit this 4 times; allow it once.' } }),
    notify: () => {},
    now: () => NOW,
  });

  const state = await second.run('manual');
  const report = state.report;
  assert.equal(report?.localOnly, false);
  const suggestion = report?.suggestions.find((entry) => entry.id === id);
  assert.equal(suggestion?.written, true);
  assert.equal(suggestion?.rationale, 'You have hit this 4 times; allow it once.');
  // The change payload is untouched by the model.
  assert.deepEqual(suggestion?.change, { kind: 'allow-command', command: 'ffmpeg ' });
  await box.cleanup();
});

test('a model that returns prose instead of JSON is a degraded run, not a crash', async () => {
  const box = await bench({
    state: { nextRunAt: NOW.toISOString() },
    config: { useModel: true },
    complete: async () => 'Sure! Here are my thoughts on your policy…',
  });
  await box.runner.tick();
  const report = (await box.store.read()).report;
  assert.equal(report?.localOnly, true);
  assert.match(report?.note ?? '', /no usable answer/);
  assert.equal(report?.suggestions.length, 1, 'the rules still wrote a usable report');
  await box.cleanup();
});

test('a model that throws leaves the report standing', async () => {
  const box = await bench({
    state: { nextRunAt: NOW.toISOString() },
    config: { useModel: true },
    complete: async () => {
      throw new Error('endpoint down');
    },
  });
  await box.runner.tick();
  const report = (await box.store.read()).report;
  assert.equal(report?.localOnly, true);
  assert.equal(report?.suggestions.length, 1);
  await box.cleanup();
});

test('a buried row stays on the report, and undismissing offers it again', async () => {
  const box = await bench({ state: { nextRunAt: NOW.toISOString() } });
  await box.runner.tick();
  const id = (await box.store.read()).report?.suggestions[0]?.id;
  assert.ok(id);

  // First dismissal: the row leaves the panel until a pass re-derives it.
  await box.runner.dismiss(id);
  box.advance(24 * 3_600_000);
  const again = await box.runner.run('manual');
  assert.equal(again.report?.suggestions[0]?.reappeared, true);

  // The second one buries it — off the proposals, still on the report.
  const second = await box.runner.dismiss(id);
  assert.equal(second.dismissals[0]?.count, 2);
  assert.deepEqual(second.report?.suggestions, [], 'the row is no longer proposed');
  assert.deepEqual(
    second.report?.buried?.map((row) => row.id),
    [id],
    'but it is kept on the report, not dropped',
  );

  const undone = await box.runner.undismiss(id);
  assert.deepEqual(undone.dismissals, [], 'the dismissal memory is cleared');
  assert.deepEqual(undone.report?.buried, [], 'and it leaves the buried list');
  assert.deepEqual(
    undone.report?.suggestions.map((row) => row.id),
    [id],
    'so it is proposed again',
  );
  assert.equal(
    undone.report?.suggestions[0]?.reappeared,
    undefined,
    'without the warning it was buried with',
  );

  // And the next pass agrees: a fresh proposal, not a nag.
  box.advance(24 * 3_600_000);
  const fresh = await box.runner.run('manual');
  assert.equal(fresh.report?.suggestions[0]?.id, id);
  assert.equal(fresh.report?.suggestions[0]?.reappeared, undefined);
  await box.cleanup();
});

test('dismissing twice buries a suggestion across runs; applying clears it for good', async () => {
  const box = await bench({ state: { nextRunAt: NOW.toISOString() } });
  await box.runner.tick();
  const id = (await box.store.read()).report?.suggestions[0]?.id;
  assert.ok(id);

  const once = await box.runner.dismiss(id);
  assert.equal(once.dismissals.length, 1);
  assert.equal(once.report?.suggestions.length, 0, 'the dismissed row leaves the panel');

  box.advance(24 * 3_600_000);
  const second = await box.runner.run('manual');
  assert.equal(second.report?.suggestions[0]?.id, id);
  assert.equal(second.report?.suggestions[0]?.reappeared, true);

  await box.runner.dismiss(id);
  box.advance(24 * 3_600_000);
  const third = await box.runner.run('manual');
  assert.deepEqual(third.report?.suggestions, []);

  const applied = await box.runner.markApplied(id);
  assert.deepEqual(applied.applied, [id]);
  assert.equal(applied.dismissals.length, 0, 'applying clears the dismissal memory');
  await box.cleanup();
});

test('the prompt carries the digest and the ids the model must stay inside', () => {
  const prompt = buildPhrasePrompt(
    {
      windowStart: '2024-06-06T12:00:00.000Z',
      windowEnd: '2024-06-20T12:00:00.000Z',
      auditEntries: 4,
      signals: [
        {
          id: 'sig-1',
          kind: 'workaround',
          summary: '3× refused',
          count: 3,
          sessionCount: 2,
          firstSeen: '2024-06-10T00:00:00.000Z',
          lastSeen: '2024-06-19T00:00:00.000Z',
          target: 'ffmpeg',
          evidence: [],
        },
      ],
      archiveCandidates: [],
      archiveBytes: 0,
    },
    [
      {
        id: 'abc123',
        signals: ['sig-1'],
        change: { kind: 'allow-command', command: 'ffmpeg' },
        title: 'Allow ffmpeg',
        rationale: 'refused 3×',
        firstSeen: '2024-06-10T00:00:00.000Z',
        lastSeen: '2024-06-19T00:00:00.000Z',
        written: false,
      },
    ],
  );

  assert.match(prompt.system, /JSON only/);
  assert.match(prompt.system, /Do not invent commands/);
  const payload = JSON.parse(prompt.user) as { suggestions: { id: string }[]; signals: { id: string }[] };
  assert.equal(payload.suggestions[0]?.id, 'abc123');
  assert.equal(payload.signals[0]?.id, 'sig-1');
});

test('the prompt stays bounded and never carries a raw audit line', () => {
  const longCommand =
    'powershell -NoProfile -Command "Get-ChildItem $env:USERPROFILE\\Downloads -ApiKey sk-live-abcdef1234567890 -Force |' +
    ' Sort-Object LastWriteTime -Descending | Select-Object -First 40 Name,Length,LastWriteTime"';
  const signals = Array.from({ length: 40 }, (_, index) => ({
    id: 'sig-' + index,
    kind: 'workaround' as const,
    summary: '3× refused',
    count: 3,
    sessionCount: 2,
    firstSeen: '2024-06-10T00:00:00.000Z',
    lastSeen: '2024-06-19T00:00:00.000Z',
    target: longCommand,
    substitute: 'desktop_screenshot',
    evidence: [{ at: '2024-06-10T00:00:00.000Z', sessionId: 's1', tool: 'shell_run', outcome: 'denied', detail: 'raw' }],
  }));

  const prompt = buildPhrasePrompt(
    {
      windowStart: '2024-06-06T12:00:00.000Z',
      windowEnd: '2024-06-20T12:00:00.000Z',
      auditEntries: 2000,
      signals,
      archiveCandidates: [],
      archiveBytes: 0,
    },
    [
      {
        id: 'abc123',
        signals: ['sig-39'],
        change: { kind: 'allow-command', command: longCommand },
        title: 'Allow ffmpeg',
        rationale: 'refused 3×',
        firstSeen: '2024-06-10T00:00:00.000Z',
        lastSeen: '2024-06-19T00:00:00.000Z',
        written: false,
      },
    ],
  );

  assert.ok(prompt.user.length <= PROMPT_MAX_CHARS, 'prompt ' + prompt.user.length + ' chars exceeds the ceiling');
  const payload = JSON.parse(prompt.user) as {
    window: { scannedAuditLines: number };
    suggestions: { changeKind: string }[];
    signals: { id: string; target: string }[];
  };
  assert.equal(payload.window.scannedAuditLines, 2000, 'the count is sent, not the lines');
  assert.equal(payload.suggestions[0]?.changeKind, 'allow-command');

  // The signal backing a suggestion goes in first, whatever its position in the digest.
  assert.equal(payload.signals[0]?.id, 'sig-39');

  // Nothing that identifies an audit line, and no key that sat in the command line.
  assert.doesNotMatch(prompt.user, /"outcome"|"sessionId"|"evidence"/);
  assert.doesNotMatch(prompt.user, /sk-live-abcdef/);
  assert.match(prompt.user, /sk-\*\*\*/);
  for (const row of payload.signals) assert.ok(row.target.length <= PROMPT_TEXT_CHARS, 'target was not clipped');
});

test('clipForPrompt masks secrets, flattens whitespace and clips', () => {
  assert.equal(clipForPrompt(undefined), null);
  assert.equal(clipForPrompt('ghp_abcdefghijklmnopqrstuvwxyz0123'), 'gh-***');
  assert.equal(
    clipForPrompt('curl -H "Authorization: Bearer abcdef1234567890"'),
    'curl -H "Authorization: ***"',
  );
  assert.equal(clipForPrompt('run --password=hunter2 now'), 'run --password=*** now');
  assert.equal(clipForPrompt('  a\n  b\tc  '), 'a b c');
  assert.equal(clipForPrompt('x'.repeat(400)), 'x'.repeat(PROMPT_TEXT_CHARS - 1) + '…');
});

test('parsePhrase tolerates fences and prose, and rejects everything else', () => {
  assert.deepEqual(parsePhrase('{"order":["a"],"notes":{"a":"hi"}}'), {
    order: ['a'],
    notes: { a: 'hi' },
  });
  assert.deepEqual(parsePhrase('Here you go:\n```json\n{"notes":{"a":"hi"}}\n```'), {
    order: [],
    notes: { a: 'hi' },
  });
  assert.equal(parsePhrase('not json at all'), undefined);
  assert.equal(parsePhrase(undefined), undefined);
  assert.equal(parsePhrase('{}'), undefined);
  // Non-string notes are dropped rather than rendered as "[object Object]".
  assert.deepEqual(parsePhrase('{"notes":{"a":42,"b":"ok"}}'), { order: [], notes: { b: 'ok' } });
});
