import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultPolicy, defaultConfig } from '../../shared/defaults';
import type { AuditEntry, PolicyDocument, SessionSummary } from '../../shared/protocol';
import { collectDigest, normalizeMessage } from './collect';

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

function policy(overrides: Partial<PolicyDocument> = {}): PolicyDocument {
  return { ...defaultPolicy(), ...overrides };
}

function session(partial: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    title: partial.id,
    cwd: 'C:/work',
    mode: 'ask',
    model: 'preset',
    status: 'idle',
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    messageCount: 2,
    ...partial,
  } as SessionSummary;
}

test('a refusal family the agent worked around becomes one workaround signal', () => {
  const deny = (at: string, target: string) =>
    audit({
      at,
      sessionId: 's1',
      target,
      outcome: 'denied',
      detail: 'command does not start with an allowed prefix (git, dir)',
    });
  const viaApp = (at: string) =>
    audit({
      at,
      sessionId: 's1',
      tool: 'desktop_launch',
      action: 'launch',
      target: 'ffmpeg',
      outcome: 'allowed',
    });
  const digest = collectDigest({
    audit: [
      deny('2024-06-19T10:00:00.000Z', 'ffmpeg -i in.mp4 out.mp3'),
      viaApp('2024-06-19T10:00:40.000Z'),
      // The same program asked for again with other arguments. The audit trail spells the two
      // as unrelated strings; the family does not, which is the point of counting it.
      deny('2024-06-19T10:20:00.000Z', 'ffmpeg -version'),
      viaApp('2024-06-19T10:20:40.000Z'),
    ],
    sessions: [],
    policy: policy(),
    now: NOW,
    archiveAfterDays: 30,
  });

  const workaround = digest.signals.find((signal) => signal.kind === 'workaround');
  assert.ok(workaround, 'expected a workaround signal');
  assert.equal(workaround?.count, 2);
  assert.equal(workaround?.sessionCount, 1);
  assert.equal(workaround?.substitute, 'desktop_launch');
  // The family is the program, and the entry it supports is the prefix covering every variant.
  assert.equal(workaround?.target, 'ffmpeg');
  assert.equal(workaround?.prefix, 'ffmpeg ');
  assert.equal(workaround?.variants, 2);
  assert.equal(workaround?.refusal, 'prefix');
  assert.equal(workaround?.evidence[0]?.outcome, 'denied');
  assert.equal(workaround?.evidence[1]?.outcome, 'allowed');
  assert.equal(digest.signals.some((signal) => signal.kind === 'policy-denied'), false);
});

test('a refusal has to repeat before it is a recommendation', () => {
  const prefix = 'command does not start with an allowed prefix (git, dir)';
  const deny = (at: string, target: string) =>
    audit({ at, sessionId: 's1', target, outcome: 'denied', detail: prefix });
  const digestOf = (targets: string[]) =>
    collectDigest({
      audit: [
        deny('2024-06-19T10:00:00.000Z', targets[0]),
        deny('2024-06-19T11:00:00.000Z', targets[1]),
        deny('2024-06-19T12:00:00.000Z', targets[2]),
      ].filter((entry) => !!entry.target),
      sessions: [],
      policy: policy(),
      now: NOW,
      archiveAfterDays: 30,
    });

  // One refusal is a correction: the agent tried, was told no and moved on.
  assert.equal(digestOf(['curl -sL http://example.com']).signals.length, 0);
  // Two is still short of a trend when there was nothing to fall back on.
  assert.equal(digestOf(['curl -sL http://example.com', 'curl -I http://example.com']).signals.length, 0);

  const denied = digestOf([
    'curl -sL http://example.com',
    'curl -I http://example.com',
    'curl -s http://example.com/a.pdf -o a.pdf',
  ]).signals.find((signal) => signal.kind === 'policy-denied');
  assert.ok(denied, 'expected three refusals of one program to be a recommendation');
  assert.equal(denied?.count, 3);
  assert.equal(denied?.target, 'curl');
  assert.equal(denied?.prefix, 'curl ');
  assert.equal(denied?.variants, 3);
  assert.equal(denied?.refusal, 'prefix');
});

test('a detour lowers the bar: one workaround plus one more refusal is a trend', () => {
  const deny = (at: string, target: string) =>
    audit({
      at,
      sessionId: 's1',
      target,
      outcome: 'denied',
      detail: 'command does not start with an allowed prefix (git, dir)',
    });
  const digest = collectDigest({
    audit: [
      deny('2024-06-19T10:00:00.000Z', 'ffmpeg -i in.mp4 out.mp3'),
      audit({
        at: '2024-06-19T10:00:30.000Z',
        sessionId: 's1',
        tool: 'desktop_launch',
        action: 'launch',
        target: 'ffmpeg',
        outcome: 'allowed',
      }),
      deny('2024-06-19T10:30:00.000Z', 'ffmpeg -version'),
    ],
    sessions: [],
    policy: policy(),
    now: NOW,
    archiveAfterDays: 30,
  });

  const family = digest.signals.filter((signal) => signal.target === 'ffmpeg');
  // Counted as one family: the refusal that was worked around plus the bare one after it.
  assert.equal(family.reduce((total, signal) => total + signal.count, 0), 2);
  assert.equal(family.some((signal) => signal.kind === 'workaround'), true);
  assert.equal(family.every((signal) => signal.prefix === 'ffmpeg '), true);
});

test('a blocked pattern is categorised apart, because no allow entry can lift it', () => {
  const blocked = (at: string) =>
    audit({
      at,
      sessionId: 's1',
      target: 'curl -sL http://example.com',
      outcome: 'denied',
      detail: 'command contains blocked pattern "curl "',
    });
  const digest = collectDigest({
    audit: [
      blocked('2024-06-19T10:00:00.000Z'),
      blocked('2024-06-19T11:00:00.000Z'),
      blocked('2024-06-19T12:00:00.000Z'),
    ],
    sessions: [],
    policy: policy(),
    now: NOW,
    archiveAfterDays: 30,
  });

  const denied = digest.signals.find((signal) => signal.kind === 'policy-denied');
  assert.ok(denied, 'expected the blocked family to be reported');
  assert.equal(denied?.count, 3);
  assert.equal(denied?.target, 'curl');
  assert.equal(denied?.prefix, 'curl ');
  assert.equal(denied?.refusal, 'blocked');
});

test('a substitute in another session does not count as a workaround', () => {
  const deny = (at: string, sessionId: string) =>
    audit({
      at,
      sessionId,
      target: 'ffmpeg',
      outcome: 'denied',
      detail: 'command does not start with an allowed prefix (git, dir)',
    });
  const digest = collectDigest({
    audit: [
      deny('2024-06-19T10:00:00.000Z', 's1'),
      deny('2024-06-19T11:00:00.000Z', 's1'),
      deny('2024-06-19T12:00:00.000Z', 's2'),
      audit({
        at: '2024-06-19T10:00:20.000Z',
        sessionId: 's2',
        tool: 'desktop_launch',
        action: 'launch',
        target: 'ffmpeg',
        outcome: 'allowed',
      }),
    ],
    sessions: [],
    policy: policy(),
    now: NOW,
    archiveAfterDays: 30,
  });

  assert.equal(digest.signals.some((signal) => signal.kind === 'workaround'), false);
  assert.equal(digest.signals.find((signal) => signal.kind === 'policy-denied')?.count, 3);
});

test('the window bounds the audit lines that are counted', () => {
  const digest = collectDigest({
    audit: [
      audit({ at: '2024-05-01T10:00:00.000Z', sessionId: 's1', target: 'old.exe', outcome: 'denied' }),
      audit({ at: '2024-05-01T11:00:00.000Z', sessionId: 's1', target: 'old.exe', outcome: 'denied' }),
      audit({ at: '2024-05-01T12:00:00.000Z', sessionId: 's1', target: 'old.exe', outcome: 'denied' }),
      audit({ at: '2024-06-19T10:00:00.000Z', sessionId: 's1', target: 'new.exe', outcome: 'denied' }),
      audit({ at: '2024-06-19T10:10:00.000Z', sessionId: 's1', target: 'new.exe', outcome: 'denied' }),
      audit({ at: '2024-06-19T10:20:00.000Z', sessionId: 's1', target: 'new.exe', outcome: 'denied' }),
    ],
    sessions: [],
    policy: policy(),
    now: NOW,
    archiveAfterDays: 30,
  });

  assert.equal(digest.auditEntries, 3);
  assert.deepEqual(
    digest.signals.filter((signal) => signal.kind === 'policy-denied').map((signal) => signal.target),
    // The family is the program, so the reported target is the root of `new.exe`.
    ['new'],
  );
});

test('a target has to fail twice before it is reported', () => {
  const once = collectDigest({
    audit: [
      audit({
        at: '2024-06-19T10:00:00.000Z',
        sessionId: 's1',
        target: 'C:/missing/report.docx',
        outcome: 'failed',
      }),
    ],
    sessions: [],
    policy: policy(),
    now: NOW,
    archiveAfterDays: 30,
  });
  assert.equal(once.signals.some((signal) => signal.kind === 'failing-target'), false);

  const twice = collectDigest({
    audit: [
      audit({ at: '2024-06-19T10:00:00.000Z', sessionId: 's1', target: 'C:/missing/report.docx', outcome: 'failed' }),
      audit({ at: '2024-06-19T10:05:00.000Z', sessionId: 's2', target: 'C:/missing/report.docx', outcome: 'failed' }),
    ],
    sessions: [],
    policy: policy(),
    now: NOW,
    archiveAfterDays: 30,
  });
  const failing = twice.signals.find((signal) => signal.kind === 'failing-target');
  assert.equal(failing?.count, 2);
  assert.equal(failing?.sessionCount, 2);
});

test('approving the same app every time is a signal, approving it once is not', () => {
  const approvals = [1, 2, 3].map((n) =>
    audit({
      at: `2024-06-1${n}T10:00:00.000Z`,
      sessionId: `s${n}`,
      tool: 'desktop_click',
      action: 'click',
      app: 'notepad',
      target: 'Save',
      outcome: 'approved',
    }),
  );
  const digest = collectDigest({
    audit: approvals,
    sessions: [],
    policy: policy(),
    now: NOW,
    archiveAfterDays: 30,
  });
  const always = digest.signals.find((signal) => signal.kind === 'always-approved');
  assert.equal(always?.count, 3);
  assert.equal(always?.target, 'notepad');

  // One plain allow in the mix means it is not "always" — the allow rule is working.
  const mixed = collectDigest({
    audit: [
      ...approvals,
      audit({
        at: '2024-06-14T10:00:00.000Z',
        tool: 'desktop_click',
        action: 'click',
        app: 'notepad',
        outcome: 'allowed',
      }),
    ],
    sessions: [],
    policy: policy(),
    now: NOW,
    archiveAfterDays: 30,
  });
  assert.equal(mixed.signals.some((signal) => signal.kind === 'always-approved'), false);
});

test('an allow-list entry nobody used in the window is offered for removal', () => {
  const base = defaultPolicy();
  const digest = collectDigest({
    audit: [
      // `git status` is a shipped default and stays put; `magick` is the user's own addition.
      audit({ at: '2024-06-19T10:00:00.000Z', sessionId: 's1', target: 'git status', outcome: 'allowed' }),
    ],
    sessions: [],
    policy: policy({
      shell: { ...base.shell, allowedCommands: [...base.shell.allowedCommands, 'magick '] },
      allowedApps: [
        { id: 'unused-app', name: 'Unused', exe: ['unused.exe'], actions: ['launch'], autoApprove: false },
      ],
      browser: { ...base.browser, allowedHosts: [...base.browser.allowedHosts, 'unused.example.com'] },
    }),
    now: NOW,
    archiveAfterDays: 30,
  });

  const stale = digest.signals.filter((signal) => signal.kind === 'stale-allow');
  const targets = stale.map((signal) => signal.target).sort();
  assert.deepEqual(targets, ['magick ', 'unused-app', 'unused.example.com']);

  // A command that *was* used recently is not stale.
  const used = collectDigest({
    audit: [audit({ at: '2024-06-19T10:00:00.000Z', sessionId: 's1', target: 'magick convert a.png b.png' })],
    sessions: [],
    policy: policy({ shell: { ...base.shell, allowedCommands: ['magick '] } }),
    now: NOW,
    archiveAfterDays: 30,
  });
  assert.equal(used.signals.some((signal) => signal.kind === 'stale-allow'), false);
});

test('the shipped default allow-list never generates removal noise', () => {
  const digest = collectDigest({
    audit: [],
    sessions: [],
    policy: policy(),
    now: NOW,
    archiveAfterDays: 30,
  });
  assert.equal(
    digest.signals.filter((signal) => signal.kind === 'stale-allow' && signal.action === 'shell').length,
    0,
  );
});

test('a repeated log line is noise only after masking and only on the third time', () => {
  assert.equal(
    normalizeMessage('session.persist: 42 failed at 2024-06-19T10:00:00.000Z (0xdeadbeef)'),
    'session.persist: <n> failed at <time> (<hex>)',
  );

  const logText = [
    '[2024-06-19T10:00:00.000Z] warn session.persist: 1 failed',
    '[2024-06-19T10:01:00.000Z] warn session.persist: 2 failed',
    '[2024-06-19T10:02:00.000Z] info all good',
  ].join('\n');
  const twice = collectDigest({
    audit: [],
    sessions: [],
    logText,
    policy: policy(),
    now: NOW,
    archiveAfterDays: 30,
  });
  assert.equal(twice.signals.some((signal) => signal.kind === 'log-noise'), false);

  const thrice = collectDigest({
    audit: [],
    sessions: [],
    logText: `${logText}\n[2024-06-19T10:03:00.000Z] error session.persist: 7 failed`,
    policy: policy(),
    now: NOW,
    archiveAfterDays: 30,
  });
  const noise = thrice.signals.find((signal) => signal.kind === 'log-noise');
  // warn and error are counted separately: two warns and one error is not three of anything.
  assert.equal(noise, undefined);

  const sameLevel = collectDigest({
    audit: [],
    sessions: [],
    logText: `${logText}\n[2024-06-19T10:03:00.000Z] warn session.persist: 7 failed`,
    policy: policy(),
    now: NOW,
    archiveAfterDays: 30,
  });
  assert.equal(sameLevel.signals.find((signal) => signal.kind === 'log-noise')?.count, 3);
});

test('the session inventory falls back to updatedAt when openedAt was never recorded', () => {
  const sessions = [
    session({ id: 'old-never-opened', updatedAt: '2024-01-02T00:00:00.000Z' }),
    // Opened yesterday even though the transcript was written in January: still in use.
    session({ id: 'reopened', updatedAt: '2024-01-05T00:00:00.000Z', openedAt: '2024-06-19T00:00:00.000Z' }),
    session({ id: 'just-written', updatedAt: '2024-06-18T00:00:00.000Z' }),
    session({ id: 'pinned', updatedAt: '2024-01-02T00:00:00.000Z' }),
  ];
  const digest = collectDigest({
    audit: [],
    sessions,
    sizes: { 'old-never-opened': 1200, pinned: 900 },
    policy: policy(),
    now: NOW,
    archiveAfterDays: 30,
    protect: ['pinned'],
  });

  assert.deepEqual(
    digest.archiveCandidates.map((row) => row.id),
    ['old-never-opened'],
  );
  assert.equal(digest.archiveCandidates[0]?.idleDays, 170);
  assert.equal(digest.archiveCandidates[0]?.bytes, 1200);
  assert.equal(digest.archiveBytes, 1200);
  // A session opened recently is never a candidate, however old the file is.
  assert.equal(digest.archiveCandidates.some((row) => row.id === 'reopened'), false);
});

test('a session that carries an agreement of its own is left out of the digest', () => {
  const digest = collectDigest({
    audit: [],
    sessions: [session({ id: 'kept', updatedAt: '2024-01-01T00:00:00.000Z' })],
    policy: policy(),
    now: NOW,
    archiveAfterDays: 30,
    protect: ['kept'],
  });
  assert.deepEqual(digest.archiveCandidates, []);
  assert.equal(digest.archiveBytes, 0);
});

test('the default housekeeping config archives at 30 days and runs daily', () => {
  const config = defaultConfig();
  assert.equal(config.housekeeping.archiveAfterDays, 30);
  assert.equal(config.housekeeping.intervalHours, 24);
  assert.equal(config.housekeeping.autoArchive, false);
});
