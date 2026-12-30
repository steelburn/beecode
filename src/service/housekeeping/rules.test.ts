import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultPolicy } from '../../shared/defaults';
import type { HousekeepingDismissal, HousekeepingSignal, PolicyDocument } from '../../shared/protocol';
import type { HousekeepingDigest } from './collect';
import { applyChange, buildSuggestions, changeFor, changeId, hostOf, weightOf } from './rules';

const NOW = new Date('2024-06-20T12:00:00.000Z');

function signal(partial: Partial<HousekeepingSignal> & { kind: HousekeepingSignal['kind'] }): HousekeepingSignal {
  return {
    id: 'sig-1',
    summary: 'summary',
    count: 3,
    sessionCount: 2,
    firstSeen: '2024-06-10T10:00:00.000Z',
    lastSeen: '2024-06-19T10:00:00.000Z',
    evidence: [],
    ...partial,
  } as HousekeepingSignal;
}

function digest(signals: HousekeepingSignal[]): HousekeepingDigest {
  return {
    windowStart: '2024-06-06T12:00:00.000Z',
    windowEnd: '2024-06-20T12:00:00.000Z',
    auditEntries: 10,
    signals,
    archiveCandidates: [],
    archiveBytes: 0,
  };
}

function policy(): PolicyDocument {
  return defaultPolicy();
}

test('a refusal family proposes the wildcard prefix, not the refused line', () => {
  const denial = signal({
    kind: 'workaround',
    id: 'w1',
    tool: 'shell_run',
    action: 'shell',
    target: 'ffmpeg',
    prefix: 'ffmpeg ',
    refusal: 'prefix',
    variants: 4,
    substitute: 'desktop_launch',
  });

  const { suggestions } = buildSuggestions({ digest: digest([denial]), now: NOW });
  assert.equal(suggestions.length, 1);
  const [suggestion] = suggestions;
  assert.deepEqual(suggestion?.change, { kind: 'allow-command', command: 'ffmpeg ' });
  assert.equal(suggestion?.written, false);
  assert.deepEqual(suggestion?.signals, ['w1']);
  // The row says what the entry really grants — a wildcard, not the line that was refused.
  assert.match(suggestion?.rationale ?? '', /desktop_launch/);
  assert.match(suggestion?.rationale ?? '', /The entry is the prefix `ffmpeg `/);
  assert.match(suggestion?.rationale ?? '', /4 different commands were refused/);
});

test('a blocked pattern gets no policy edit, and a broad prefix says how broad it is', () => {
  const blocked = signal({
    kind: 'policy-denied',
    id: 'b1',
    action: 'shell',
    target: 'curl',
    prefix: 'curl ',
    refusal: 'blocked',
    count: 12,
  });
  // The guard fires before the allow-list, so an entry could not lift it — prose only.
  assert.equal(changeFor(blocked), undefined);
  const prose = buildSuggestions({ digest: digest([blocked]), now: NOW }).suggestions[0];
  assert.equal(prose?.change, undefined);
  assert.match(prose?.rationale ?? '', /blocked-pattern list/);
  assert.doesNotMatch(prose?.rationale ?? '', /The entry is the prefix/);

  // An interpreter is a broad grant, and the row has to say so out loud.
  const interpreter = signal({
    kind: 'workaround',
    id: 'n1',
    action: 'shell',
    target: 'node',
    prefix: 'node ',
    refusal: 'prefix',
    substitute: 'file_read',
  });
  const suggestion = buildSuggestions({ digest: digest([interpreter]), now: NOW }).suggestions[0];
  assert.deepEqual(suggestion?.change, { kind: 'allow-command', command: 'node ' });
  assert.match(suggestion?.rationale ?? '', /runs arbitrary commands/);
});

test('approving the same app every time proposes auto-approval, a desktop workaround an action', () => {
  const approved = signal({ kind: 'always-approved', id: 'a1', tool: 'desktop_click', action: 'click', target: 'notepad' });
  const workaround = signal({
    kind: 'workaround',
    id: 'w2',
    tool: 'desktop_click',
    action: 'click',
    target: 'notepad',
    substitute: 'desktop_key',
  });

  const suggestions = buildSuggestions({ digest: digest([approved, workaround]), now: NOW }).suggestions;
  const changes = suggestions.map((suggestion) => suggestion.change);
  assert.deepEqual(
    changes.sort((a, b) => (a?.kind ?? '').localeCompare(b?.kind ?? '')),
    [{ kind: 'allow-app-action', app: 'notepad', action: 'click' }, { kind: 'auto-approve-app', app: 'notepad' }],
  );
});

test('an unused allow-list entry proposes removing exactly what the policy holds', () => {
  const stale = signal({ kind: 'stale-allow', id: 's1', action: 'shell', target: 'magick ', count: 1, sessionCount: 0 });
  const { suggestions } = buildSuggestions({ digest: digest([stale]), now: NOW });
  assert.deepEqual(suggestions[0]?.change, { kind: 'remove-command', command: 'magick ' });
});

test('a browser target is reduced to its host', () => {
  assert.equal(hostOf('https://GitHub.com:443/pulls?q=1'), 'github.com');
  assert.equal(hostOf('docs.example.com/path'), 'docs.example.com');
  assert.equal(hostOf(''), undefined);

  const workaround = signal({
    kind: 'workaround',
    id: 'w3',
    tool: 'browser_open',
    action: 'browser',
    target: 'https://github.com/pulls',
    substitute: 'shell_run',
  });
  assert.deepEqual(changeFor(workaround), { kind: 'allow-host', host: 'github.com' });
});

test('signs with no policy edit stay as prose', () => {
  const denied = signal({ kind: 'policy-denied', id: 'd1', action: 'shell', target: 'format c:' });
  const noise = signal({ kind: 'log-noise', id: 'n1', action: 'warn', target: 'session.persist: <n> failed' });
  const suggestions = buildSuggestions({ digest: digest([denied, noise]), now: NOW }).suggestions;
  assert.equal(suggestions.length, 2);
  for (const suggestion of suggestions) {
    assert.equal(suggestion.change, undefined);
    assert.ok(suggestion.id.startsWith('prose:'), 'prose-only rows key off what they are about');
  }

  // Two call sites that trip over the same thing are one row, not two.
  const again = signal({ kind: 'policy-denied', id: 'd2', action: 'shell', target: 'FORMAT C:' });
  const merged = buildSuggestions({ digest: digest([denied, again]), now: NOW }).suggestions;
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0]?.signals, ['d1', 'd2']);
});

test('two signals that justify the same change collapse into one suggestion', () => {
  const worked = signal({
    kind: 'workaround',
    id: 'w1',
    action: 'shell',
    target: 'ffmpeg',
    prefix: 'ffmpeg ',
    refusal: 'prefix',
    substitute: 'desktop_launch',
    firstSeen: '2024-06-10T00:00:00.000Z',
    lastSeen: '2024-06-19T00:00:00.000Z',
  });
  // The same family, refused again with nothing to fall back on: one row, not two.
  const bare = signal({
    kind: 'policy-denied',
    id: 'd1',
    action: 'shell',
    target: 'ffmpeg',
    prefix: 'ffmpeg ',
    refusal: 'prefix',
    firstSeen: '2024-06-12T00:00:00.000Z',
    lastSeen: '2024-06-20T00:00:00.000Z',
  });

  const { suggestions } = buildSuggestions({ digest: digest([worked, bare]), now: NOW });
  assert.equal(suggestions.length, 1);
  assert.deepEqual(suggestions[0]?.change, { kind: 'allow-command', command: 'ffmpeg ' });
  assert.deepEqual(suggestions[0]?.signals, ['w1', 'd1']);
  assert.equal(suggestions[0]?.firstSeen, '2024-06-10T00:00:00.000Z');
});

test('a dismissal is remembered: once nags, twice buries it', () => {
  const stale = signal({ kind: 'stale-allow', id: 's1', action: 'shell', target: 'magick', count: 1, sessionCount: 0 });
  const id = changeId({ kind: 'remove-command', command: 'magick' });

  const once = buildSuggestions({
    digest: digest([stale]),
    dismissals: [{ id, at: '2024-06-15T00:00:00.000Z', count: 1 }],
    now: NOW,
  });
  assert.equal(once.suggestions.length, 1);
  assert.equal(once.suggestions[0]?.reappeared, true);

  const twice = buildSuggestions({
    digest: digest([stale]),
    dismissals: [{ id, at: '2024-06-15T00:00:00.000Z', count: 2 }],
    now: NOW,
  });
  assert.equal(twice.suggestions.length, 0);
  assert.equal(twice.suppressed, 1);

  // Buried, not dropped: the panel needs the row to offer a way back to it.
  assert.deepEqual(
    twice.buried.map((row) => row.id),
    [id],
  );
  assert.equal(twice.buried[0]?.title, once.suggestions[0]?.title);
});

test('an applied suggestion is never offered again', () => {
  const stale = signal({ kind: 'stale-allow', id: 's1', action: 'shell', target: 'magick', count: 1, sessionCount: 0 });
  const id = changeId({ kind: 'remove-command', command: 'magick' });
  const result = buildSuggestions({ digest: digest([stale]), applied: [id], now: NOW });
  assert.deepEqual(result.suggestions, []);
  assert.equal(result.suppressed, 1);
});

test('the list is capped and ordered by how much trouble the signal causes', () => {
  const loud = signal({ kind: 'policy-denied', id: 'loud', action: 'shell', target: 'blocked', count: 40, sessionCount: 5 });
  const quiet = signal({
    kind: 'policy-denied',
    id: 'quiet',
    action: 'shell',
    target: 'rare',
    count: 2,
    sessionCount: 1,
    lastSeen: '2024-04-01T00:00:00.000Z',
  });
  const { suggestions } = buildSuggestions({ digest: digest([quiet, loud]), now: NOW });
  assert.equal(suggestions[0]?.id, 'prose:policy-denied:shell:blocked');
  assert.ok(weightOf(loud, NOW) > weightOf(quiet, NOW));

  // A row that carries a policy edit takes a slot before a louder row that only diagnoses.
  const fixable = signal({
    kind: 'workaround',
    id: 'w1',
    action: 'shell',
    target: 'ffmpeg',
    prefix: 'ffmpeg ',
    refusal: 'prefix',
    count: 1,
    sessionCount: 1,
  });
  const mixed = buildSuggestions({ digest: digest([loud, fixable]), now: NOW }).suggestions;
  assert.equal(mixed[0]?.change?.kind, 'allow-command');
  assert.ok(weightOf(loud, NOW) > weightOf(fixable, NOW), 'the prose row really was the louder one');

  // More than the cap, and the tail is dropped rather than shown in a wall of rows.
  const many = Array.from({ length: 12 }, (_, index) =>
    signal({ kind: 'policy-denied', id: `s${index}`, action: 'shell', target: `cmd-${index}`, count: index + 1 }),
  );
  assert.equal(buildSuggestions({ digest: digest(many), now: NOW }).suggestions.length, 8);
});

test('applying a change edits the policy once and reports what it did', () => {
  const base = policy();

  const added = applyChange(base, { kind: 'allow-command', command: 'magick ' });
  assert.equal(added.changed, true);
  assert.ok(added.policy.shell.autoRun.includes('magick '));
  assert.equal(base.shell.autoRun.includes('magick '), false, 'the input policy is untouched');
  assert.match(added.summary, /magick/);

  // Same change twice (or a case/whitespace variant) is a no-op the second time.
  assert.equal(applyChange(added.policy, { kind: 'allow-command', command: 'magick ' }).changed, false);
  assert.equal(applyChange(added.policy, { kind: 'allow-command', command: 'MAGICK' }).changed, false);

  const removed = applyChange(added.policy, { kind: 'remove-command', command: 'magick' });
  assert.equal(removed.changed, true);
  assert.equal(removed.policy.shell.autoRun.includes('magick '), false);
  assert.equal(removed.policy.shell.needsApproval.includes('magick '), false);
  assert.equal(applyChange(removed.policy, { kind: 'remove-command', command: 'magick' }).changed, false);
});

test('app changes only ever touch an app rule that already exists', () => {
  const base = policy();
  // File Explorer ships read-only: no clicking, no auto-approval — so both edits are real.
  const rule = base.allowedApps.find((entry) => entry.id === 'explorer');
  assert.ok(rule, 'the default policy ships the explorer rule');
  assert.equal(rule.autoApprove === true, false);

  const action = applyChange(base, { kind: 'allow-app-action', app: rule.id, action: 'click' });
  assert.equal(action.changed, true);
  assert.ok(action.policy.allowedApps.find((entry) => entry.id === rule.id)?.actions.includes('click'));

  const auto = applyChange(base, { kind: 'auto-approve-app', app: rule.id });
  assert.equal(auto.changed, true);
  assert.equal(auto.policy.allowedApps.find((entry) => entry.id === rule.id)?.autoApprove, true);

  // An app the policy has never heard of is not invented.
  assert.equal(applyChange(base, { kind: 'auto-approve-app', app: 'ghost-app' }).changed, false);
  assert.equal(applyChange(base, { kind: 'allow-app-action', app: 'ghost-app', action: 'click' }).changed, false);
  assert.equal(applyChange(base, { kind: 'allow-app-action', app: rule.id, action: 'launch' }).changed, false);
  assert.equal(applyChange(base, { kind: 'remove-app-rule', app: 'ghost-app' }).changed, false);
});

test('browser hosts are added and removed the same way', () => {
  const base = policy();
  const added = applyChange(base, { kind: 'allow-host', host: 'example.com' });
  assert.equal(added.changed, true);
  assert.ok(added.policy.browser.allowedHosts.includes('example.com'));
  assert.equal(applyChange(added.policy, { kind: 'allow-host', host: 'EXAMPLE.COM' }).changed, false);

  const removed = applyChange(added.policy, { kind: 'remove-host', host: 'example.com' });
  assert.equal(removed.changed, true);
  assert.equal(removed.policy.browser.allowedHosts.includes('example.com'), false);
});

test('the loudest diagnosis keeps a slot when every other row is actionable', () => {
  const edits = Array.from({ length: 8 }, (_, index) =>
    signal({
      kind: 'workaround',
      id: `w${index}`,
      action: 'shell',
      target: `tool${index}`,
      prefix: `tool${index} `,
      refusal: 'prefix',
      substitute: 'file_read',
      count: 20 - index,
    }),
  );
  // Louder than all of them, but it cannot carry an edit: curl is guarded by a blocked pattern.
  const blocked = signal({
    kind: 'policy-denied',
    id: 'b1',
    action: 'shell',
    target: 'curl',
    prefix: 'curl ',
    refusal: 'blocked',
    count: 40,
    sessionCount: 5,
  });

  const { suggestions } = buildSuggestions({ digest: digest([...edits, blocked]), now: NOW });
  assert.equal(suggestions.length, 8);
  assert.equal(suggestions[suggestions.length - 1]?.signals.includes('b1'), true);
  assert.equal(suggestions.slice(0, 7).every((row) => row.change?.kind === 'allow-command'), true);
});

test('a dismissal list keyed by another change does not suppress this one', () => {
  const stale = signal({ kind: 'stale-allow', id: 's1', action: 'shell', target: 'magick', count: 1, sessionCount: 0 });
  const dismissals: HousekeepingDismissal[] = [{ id: 'someone-else', at: '2024-06-15T00:00:00.000Z', count: 9 }];
  const result = buildSuggestions({ digest: digest([stale]), dismissals, now: NOW });
  assert.equal(result.suggestions.length, 1);
  assert.equal(result.suggestions[0]?.reappeared, undefined);
});
