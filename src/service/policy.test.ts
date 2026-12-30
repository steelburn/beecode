import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_FILESYSTEM_AUTORUN,
  DEFAULT_SHELL_AUTORUN,
  DEFAULT_SHELL_RUNTIMES,
  defaultPolicy,
} from '../shared/defaults';
import { POLICY_DOCUMENT_VERSION } from '../shared/protocol';
import type { DesktopAction } from '../shared/protocol';
import { migratePolicy, PolicyEngine } from './policy';

/**
 * Fixtures are built with the host's own separator. The engine resolves the roots and the
 * targets it judges with \`node:path\`, so a hard-coded \`C:\work\demo\` is a *relative* path
 * on POSIX and the containment assertions would grade the runner's cwd instead of a root.
 */
const WORKSPACE = resolve('work', 'demo');
const WINDOWS = resolve('Windows');
const OUTSIDE = resolve('other', 'proj');
const KNOWLEDGE = resolve('lib', 'knowledge');

async function engine(): Promise<PolicyEngine> {
  const policy = new PolicyEngine(defaultPolicy(), [WORKSPACE]);
  return policy;
}

test('migratePolicy gives a version 6 document the media starter set', () => {
  const stale = { ...defaultPolicy(), version: 6 } as Partial<typeof defaultPolicy> & object;
  delete (stale as { media?: unknown }).media;
  const migrated = migratePolicy(stale as never);
  assert.equal(migrated.version, POLICY_DOCUMENT_VERSION);
  assert.deepEqual(migrated.media.autoRunLocal, defaultPolicy().media.autoRunLocal);
});

/** The 19 prefixes a 0.4.4 `policy.json` carried in its single `shell.allowedCommands`. */
const LEGACY_SHELL = [
  'git status',
  'git diff',
  'git log',
  'git branch',
  'dir',
  'echo',
  'node --version',
  'npm run',
  'npm install',
  'python',
  'python3',
  'py',
  'pip',
  'pip3',
  'node',
  'ffmpeg',
  'copy',
  'type',
  'gh',
];

test('migratePolicy classifies all 19 legacy shell prefixes and drops none', () => {
  const lines: string[] = [];
  // Version 5: one prefix list, no tiers, and `copy` / `type` the read-only defaults do not seed.
  const legacy = {
    ...defaultPolicy(),
    version: 5,
    shell: { enabled: true, allowedCommands: [...LEGACY_SHELL], blocked: [] },
  };
  const migrated = migratePolicy(legacy as never, (line) => lines.push(line));
  assert.equal(migrated.version, POLICY_DOCUMENT_VERSION);
  assert.equal(
    (migrated.shell as { allowedCommands?: unknown }).allowedCommands,
    undefined,
    'the legacy single list is gone, not carried along',
  );
  // `node --version` and `npm run` are the two the interpreter rule pins; the install and the
  // bare interpreters keep asking. The rest of the default set is unioned in behind them.
  const seeded = new Set([
    'git status',
    'git diff',
    'git log',
    'git branch',
    'dir',
    'echo',
    'npm run',
    'type',
  ]);
  assert.deepEqual(migrated.shell.autoRun, [
    'git status',
    'git diff',
    'git log',
    'git branch',
    'dir',
    'echo',
    'node --version',
    'npm run',
    'copy',
    'type',
    ...DEFAULT_SHELL_AUTORUN.filter((entry) => !seeded.has(entry)),
  ]);
  assert.deepEqual(migrated.shell.needsApproval, [
    'npm install',
    'python',
    'python3',
    'py',
    'pip',
    'pip3',
    'node',
    'ffmpeg',
    'gh',
  ]);
  const placed = [...migrated.shell.autoRun, ...migrated.shell.needsApproval];
  for (const prefix of LEGACY_SHELL) {
    assert.equal(placed.filter((entry) => entry === prefix).length, 1, `${prefix} is in one tier`);
  }
  // Nothing the seeding adds is a second copy of an entry the legacy list already had.
  assert.equal(new Set(placed).size, placed.length, 'every prefix appears once');
  // One line, with the counts the operator needs to see that nothing went missing.
  assert.equal(lines.length, 1);
  assert.match(lines[0], /migrated 19 prefixes/);
  assert.match(lines[0], /33 run without asking/);
  assert.match(lines[0], /9 need approval/);
  assert.match(lines[0], /31 seeded from the default commands/);
  assert.match(lines[0], /0 left out/);
});

test('migratePolicy puts the seeded read-only entries back into an emptied autoRun', () => {
  // The shape 0.4.8 left behind: version 7, the asking tier intact, autoRun wiped by the
  // migration that classified an empty legacy list and kept the stored tier out of the
  // rebuilt shell block.
  const shipped = {
    ...defaultPolicy(),
    version: 7,
    shell: {
      enabled: true,
      autoRun: [],
      needsApproval: ['node', 'gh', 'ffmpeg'],
      blocked: [],
    },
  };
  const migrated = migratePolicy(shipped as never);
  assert.deepEqual(migrated.shell.autoRun, defaultPolicy().shell.autoRun);
  // The asking tier is carried over as it was, with the default runtimes unioned in exactly
  // as they always were — a migration only ever adds there.
  assert.deepEqual(migrated.shell.needsApproval, [
    'node',
    'gh',
    'ffmpeg',
    ...DEFAULT_SHELL_RUNTIMES,
  ]);
});

test('an autoRun the user emptied at the current version is left empty', () => {
  const current = defaultPolicy();
  const emptied = {
    ...current,
    shell: { ...current.shell, autoRun: [] },
  };
  assert.deepEqual(migratePolicy(emptied).shell.autoRun, []);
});

test('a tiered policy keeps its own tiers: nothing is re-tiered or moved', () => {
  const base = defaultPolicy();
  // A user who deliberately put a plain program behind a card keeps it there, and one who
  // added their own auto-run entry keeps that too.
  const tuned = {
    ...base,
    version: POLICY_DOCUMENT_VERSION - 1,
    shell: {
      enabled: true,
      autoRun: ['git status', 'my-tool'],
      needsApproval: ['node', 'git diff'],
      blocked: [],
    },
  };
  const migrated = migratePolicy(tuned as never);
  assert.ok(migrated.shell.autoRun.includes('my-tool'));
  assert.ok(migrated.shell.needsApproval.includes('git diff'), 'a hand-placed card stays a card');
  assert.ok(!migrated.shell.autoRun.includes('git diff'));
});

test('allowsLocalMedia answers from the policy document, nothing else', () => {
  const approving = new PolicyEngine(
    { ...defaultPolicy(), media: { autoRunLocal: ['asr'] } },
    [WORKSPACE],
  );
  assert.equal(approving.allowsLocalMedia('asr'), true);
  assert.equal(approving.allowsLocalMedia('tts'), false, 'not listed, so it asks');
  const fresh = new PolicyEngine(defaultPolicy(), [WORKSPACE]);
  assert.equal(fresh.allowsLocalMedia('asr'), true, 'the starter set approves the local presets');
  assert.equal(fresh.allowsLocalMedia('tts'), true);
});

test('migratePolicy widens a curated rule with the actions added since it was written', () => {
  const stale = defaultPolicy();
  const calc = stale.allowedApps.find((r) => r.id === 'calculator');
  assert.ok(calc);
  // A policy written by a build that predates desktop_click / desktop_resize / desktop_drag.
  const older = {
    ...stale,
    version: POLICY_DOCUMENT_VERSION - 1,
    allowedApps: stale.allowedApps.map((r) =>
      r.id === 'calculator'
        ? {
            ...r,
            actions: r.actions.filter((a) => a !== 'click' && a !== 'resize' && a !== 'drag'),
          }
        : r,
    ),
  };
  const migrated = migratePolicy(older);
  const after = migrated.allowedApps.find((r) => r.id === 'calculator');
  assert.ok(after);
  assert.ok(after.actions.includes('click'));
  assert.ok(after.actions.includes('resize'));
  // v5: an app that may be clicked may also be dragged — a user who allowed Paint before
  // the drag existed must not be told the gesture is denied on an app they already granted.
  assert.ok(after.actions.includes('drag'));
  assert.equal(migrated.version, POLICY_DOCUMENT_VERSION);
});

test('migratePolicy never widens a repointed or hand-written rule', () => {
  const stale = defaultPolicy();
  const calc = stale.allowedApps.find((r) => r.id === 'calculator');
  assert.ok(calc);
  const older = {
    ...stale,
    version: POLICY_DOCUMENT_VERSION - 1,
    allowedApps: [
      // Same id, different executable: the curated grant no longer describes this app.
      { ...calc, exe: ['something-else.exe'], actions: ['read'] as DesktopAction[] },
      { id: 'mine', name: 'Mine', exe: ['mine.exe'], actions: ['read'] as DesktopAction[] },
    ],
  };
  const migrated = migratePolicy(older);
  const repointed = migrated.allowedApps.find((r) => r.id === 'calculator');
  assert.deepEqual(repointed?.actions, ['read']);
  assert.deepEqual(migrated.allowedApps.find((r) => r.id === 'mine')?.actions, ['read']);
});

test('migratePolicy is a no-op for a current document', () => {
  const current = defaultPolicy();
  assert.equal(migratePolicy(current), current);
});

test('denies an application that is not on the permissible list', async () => {
  const policy = await engine();
  const decision = policy.evaluateDesktop('focus', { appId: 'excel' });
  assert.equal(decision.allowed, false);
  assert.match(decision.reason, /not in the permissible-application list/);
});

test('allows a permitted action and flags approval when the app is not auto-approved', async () => {
  const policy = await engine();
  const allowed = policy.evaluateDesktop('focus', { appId: 'paint' });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.requiresApproval, true);

  const autoApproved = policy.evaluateDesktop('focus', { appId: 'notepad' });
  assert.equal(autoApproved.allowed, true);
  assert.equal(autoApproved.requiresApproval, false);
});

test('denies an action the app rule does not include', async () => {
  const policy = await engine();
  // explorer is read-only in the default policy
  const decision = policy.evaluateDesktop('type', { appId: 'explorer' });
  assert.equal(decision.allowed, false);
  assert.match(decision.reason, /not permitted for "explorer"/);
});

test('denied executables win over an app rule', async () => {
  const policy = await engine();
  const p = policy.get();
  p.allowedApps.push({ id: 'shell', name: 'Shell', exe: ['cmd.exe'], actions: ['launch'] });
  const decision = policy.evaluateDesktop('launch', { appId: 'shell', exe: 'cmd.exe' });
  assert.equal(decision.allowed, false);
  assert.match(decision.reason, /denied-executable/);
});

test('process image must match the app rule', async () => {
  const policy = await engine();
  const decision = policy.evaluateDesktop('read', { appId: 'notepad', exe: 'evil.exe' });
  assert.equal(decision.allowed, false);
  assert.match(decision.reason, /does not match app rule/);
});

test('launch requires an absolute path that matches the rule', async () => {
  const policy = await engine();
  const rule = policy.findApp('notepad')!;
  assert.equal(policy.evaluateLaunch(rule, 'notepad.exe').allowed, false);
  assert.equal(policy.evaluateLaunch(rule, join(WINDOWS, 'notepad.exe')).allowed, true);
  assert.equal(policy.evaluateLaunch(rule, join(WINDOWS, 'System32', 'cmd.exe')).allowed, false);
});

test('shell policy refuses blocked patterns and non-allow-listed prefixes', async () => {
  const policy = await engine();
  assert.equal(policy.evaluateShell('git status').allowed, true);
  assert.equal(policy.evaluateShell('format c:').allowed, false);
  // `npm install` is permitted but always asks — that is what the tier split changed; an
  // unlisted program is still refused outright.
  const install = policy.evaluateShell('npm install electron');
  assert.equal(install.allowed, true);
  assert.equal(install.requiresApproval, true);
  assert.equal(policy.evaluateShell('wget https://example.com').allowed, false);
  assert.equal(policy.evaluateShell('git status && rm -rf /').allowed, false);
});

test('the bundled Python is allowed by default, also when named by absolute path', async () => {
  const policy = await engine();
  assert.equal(policy.evaluateShell('python --version').allowed, true);
  assert.equal(policy.evaluateShell('python -c "print(1)"').allowed, true);
  // venv + pip are the point of the bundled runtime.
  assert.equal(policy.evaluateShell('python -m venv .venv').allowed, true);
  assert.equal(policy.evaluateShell('python -m pip install requests').allowed, true);
  assert.equal(policy.evaluateShell('py -3 script.py').allowed, true);
  assert.equal(policy.evaluateShell('pip install requests').allowed, true);
  assert.equal(
    policy.evaluateShell('"C:\\Program Files\\beeCode\\resources\\python\\python.exe" -V').allowed,
    true,
  );
  // ...but a full path must not launder a blocked binary.
  assert.equal(
    policy.evaluateShell('"C:\\Windows\\System32\\curl.exe" -s https://example.com').allowed,
    false,
  );
});

test('filesystem policy keeps tools inside the workspace', async () => {
  const policy = await engine();
  assert.equal(policy.evaluateFile(join(WORKSPACE, 'notes.txt'), false).allowed, true);
  assert.equal(policy.evaluateFile(join(WORKSPACE, '..', 'secrets.txt'), false).allowed, false);
  assert.equal(policy.evaluateFile(join(WINDOWS, 'win.ini'), false).allowed, false);
});

test('a session working directory is allowed as an extra file root for that call only', async () => {
  const policy = await engine();
  assert.equal(policy.evaluateFile(join(OUTSIDE, 'notes.txt'), false).allowed, false);
  assert.equal(policy.evaluateFile(join(OUTSIDE, 'notes.txt'), false, [OUTSIDE]).allowed, true);
  assert.equal(policy.evaluateFile(join(OUTSIDE, '..', '..', 'Windows', 'win.ini'), false, [OUTSIDE]).allowed, false);
  // the extra root does not leak into the next call
  assert.equal(policy.evaluateFile(join(OUTSIDE, 'notes.txt'), false).allowed, false);
});

test('knowledge folders are readable but never writable', async () => {
  const policy = await engine();
  policy.setKnowledgeRoots([KNOWLEDGE]);

  // A knowledge root outside the workspace is readable, and only inside it.
  assert.equal(policy.evaluateFile(join(KNOWLEDGE, 'notes.md'), false).allowed, true);
  assert.equal(policy.evaluateFile(join(KNOWLEDGE, 'src', 'a.ts'), false).allowed, true);
  assert.equal(policy.evaluateFile(join(KNOWLEDGE, '..', 'secrets.txt'), false).allowed, false);
  assert.equal(policy.evaluateFile(join(KNOWLEDGE, '..', 'other', 'notes.md'), false).allowed, false);

  // Every write is refused, and the refusal says why so the model can adapt.
  const denied = policy.evaluateFile(join(KNOWLEDGE, 'notes.md'), true);
  assert.equal(denied.allowed, false);
  assert.match(denied.reason ?? '', /read-only/);

  // Reading is not an approval gate: a knowledge folder is reference material.
  assert.equal(policy.evaluateFile(join(KNOWLEDGE, 'notes.md'), false).requiresApproval, false);
});

test('a knowledge folder inside the workspace still shadows the write grant', async () => {
  const policy = await engine();
  policy.setKnowledgeRoots([join(WORKSPACE, 'docs')]);

  assert.equal(policy.evaluateFile(join(WORKSPACE, 'src', 'app.ts'), true).allowed, true);
  assert.equal(policy.evaluateFile(join(WORKSPACE, 'docs', 'guide.md'), true).allowed, false);
  assert.equal(policy.evaluateFile(join(WORKSPACE, 'docs', 'guide.md'), false).allowed, true);
});

test('policy round-trips through disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'beecode-policy-'));
  try {
    const file = join(dir, 'policy.json');
    const policy = await engine();
    policy.set({ ...defaultPolicy(), allowedApps: [] });
    await policy.save(file);

    const reloaded = new PolicyEngine(defaultPolicy(), [WORKSPACE]);
    await reloaded.load(file);
    assert.equal(reloaded.get().allowedApps.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test('a policy.json written before version 4 gains the bundled runtimes on load', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bee-policy-migrate-'));
  const file = join(dir, 'policy.json');
  try {
    const stale = defaultPolicy();
    // Exactly what the pre-v4 build wrote: no python/py/pip prefixes, and this user had removed
    // `dir` from the list on purpose.
    const older = {
      ...stale,
      version: POLICY_DOCUMENT_VERSION - 1,
      shell: {
        enabled: stale.shell.enabled,
        blocked: stale.shell.blocked,
        allowedCommands: [...stale.shell.autoRun, ...stale.shell.needsApproval].filter(
          (command) => !DEFAULT_SHELL_RUNTIMES.includes(command) && command !== 'dir',
        ),
      },
    };
    await writeFile(file, JSON.stringify(older, null, 2), 'utf8');

    const policy = new PolicyEngine(defaultPolicy(), ['C:\\work\\demo']);
    await policy.load(file);

    // The interpreter beeCode ships is usable straight after an upgrade.
    assert.equal(policy.evaluateShell('python --version').allowed, true);
    assert.equal(policy.evaluateShell('python -m venv .venv').allowed, true);
    assert.equal(policy.evaluateShell('pip install requests').allowed, true);
    // A seeded read-only entry this user had removed comes back as part of the migration —
    // that is the rule, and it is why Settings → Permissions needs the explicit
    // "Restore the default commands" action for the case it is not wanted back.
    // What must not be re-seeded is a policy already at the current version: see "an autoRun
    // the user emptied at the current version is left empty".
    assert.equal(policy.evaluateShell('dir').allowed, true);

    // The migration is written back, so the file stops claiming to be the old version and is not
    // re-migrated on every start.
    const rewritten = JSON.parse(await readFile(file, 'utf8')) as { version: number };
    assert.equal(rewritten.version, POLICY_DOCUMENT_VERSION);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a command that chains or redirects is one approval card, never an auto-run', () => {
  const engine = new PolicyEngine(defaultPolicy(), [process.cwd()]);
  for (const command of [
    'git status && del /s /q *',
    'git status | more',
    'git log > secrets.txt',
    'git log < input.txt',
    'git status ^& whoami',
    'git status & whoami',
    'echo ok; whoami',
    'git status $(whoami)',
    'git log \u0060whoami\u0060',
    'git status\nwhoami',
  ]) {
    const verdict = engine.evaluateShell(command);
    // A card, not a wall: the whole line is shown and approved as one, so nothing in it runs
    // unattended and nothing is refused before the user has seen it.
    assert.equal(verdict.allowed, true, command);
    assert.equal(verdict.requiresApproval, true, command);
    assert.match(verdict.reason, /chain|redirect|approval/i, command);
  }
  // The single-command form of the same line still runs without a card: the rule is about the
  // line, not about git.
  const single = engine.evaluateShell('git status --short');
  assert.equal(single.allowed, true);
  assert.equal(single.requiresApproval, false);
});

test('a character that only expands, escapes or groups no longer costs a card', () => {
  const engine = new PolicyEngine(defaultPolicy(), [process.cwd()]);
  for (const command of [
    'git log --format=%H',
    'git status %COMSPEC%',
    'git status !PATH!',
    'dir "C:\\Program Files (x86)"',
  ]) {
    const verdict = engine.evaluateShell(command);
    assert.equal(verdict.allowed, true, command);
    assert.equal(verdict.requiresApproval, false, command);
  }
});

test('an interpreter called by its absolute path is still gated, not refused for the drive letter', () => {
  const engine = new PolicyEngine(defaultPolicy(), [process.cwd()]);
  const verdict = engine.evaluateShell(
    '"C:\\Program Files\\beeCode\\resources\\python\\python.exe" -m venv .venv',
  );
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.requiresApproval, true);
});

test('a prefix only matches at a token boundary', () => {
  const engine = new PolicyEngine(defaultPolicy(), [process.cwd()]);
  assert.equal(engine.evaluateShell('git status').allowed, true);
  assert.equal(engine.evaluateShell('git status --short').allowed, true);
  assert.equal(engine.evaluateShell('git statusx').allowed, false);
  assert.equal(engine.evaluateShell('git').allowed, false);
});

test('a blocked entry catches its flags when they are written apart', () => {
  const engine = new PolicyEngine(defaultPolicy(), [process.cwd()]);
  assert.equal(engine.evaluateShell('rm -rf /').allowed, false);
  assert.equal(engine.evaluateShell('rm -r -f /').allowed, false);
  // The trailing space in the `format ` entry is what keeps it away from `--format=`: reading a
  // log is not formatting a disk, and the entry has to keep saying so.
  assert.equal(engine.evaluateShell('format c:').allowed, false);
  assert.equal(engine.evaluateShell('git log --format=%H').allowed, true);
});

test('shell.trustedAutoRun is the deliberate exception to the tier guarantee', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bee-policy-trust-'));
  const file = join(dir, 'policy.json');
  try {
    const doc = defaultPolicy();
    doc.shell.autoRun = [...doc.shell.autoRun, 'node --version', 'curl -s http://localhost:3000'];
    doc.shell.needsApproval = doc.shell.needsApproval.filter((command) => command !== 'node');
    doc.shell.trustedAutoRun = ['node --version'];
    await writeFile(file, JSON.stringify(doc, null, 2), 'utf8');

    const loaded = new PolicyEngine(defaultPolicy(), [WORKSPACE]);
    await loaded.load(file);
    const shell = loaded.get().shell;
    // The opted-in line stays where the user put it; the one that was not opted in moves.
    assert.equal(shell.autoRun.includes('node --version'), true);
    assert.equal(shell.needsApproval.includes('node --version'), false);
    assert.equal(shell.autoRun.includes('curl -s http://localhost:3000'), false);
    assert.equal(shell.needsApproval.includes('curl -s http://localhost:3000'), true);
    assert.deepEqual(shell.trustedAutoRun, ['node --version']);
    // And the gate honours it: the trusted line runs unattended, a wider one does not.
    assert.equal(loaded.evaluateShell('node --version').requiresApproval, false);
    assert.equal(loaded.evaluateShell('node -e process.exit()').allowed, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('shell.trustedInline auto-runs the named inline form and nothing wider', () => {
  const doc = defaultPolicy();
  doc.shell.trustedInline = ['python -c'];
  const engine = new PolicyEngine(doc, [WORKSPACE]);
  // The opted-in form carries its code on the line and now runs with nobody watching.
  const inline = engine.evaluateShell('python -c print(1)');
  assert.equal(inline.allowed, true);
  assert.equal(inline.requiresApproval, false);
  assert.match(inline.reason, /python -c/);
  // The flag is part of the prefix: another form of the same program is still a card.
  assert.equal(engine.evaluateShell('python -m venv .venv').requiresApproval, true);
  // Another program is untouched: the opt-in is a prefix, not a permission.
  assert.equal(engine.evaluateShell('node -e process.exit()').requiresApproval, true);
  // A chain is decided before the tiers, so no opt-in reaches one.
  assert.equal(engine.evaluateShell('python -c print(1) && del /s /q *').requiresApproval, true);
  // Including the `;` inside the code: that one is a script file, not a one-liner.
  assert.equal(
    engine.evaluateShell('python -c "import sys; print(sys.version)"').requiresApproval,
    true,
  );
});

test('shell.autoRunInterpreter runs every interpreter form and keeps the two hard stops', () => {
  const doc = defaultPolicy();
  // The prefix is even in the asking tier: the switch outranks the lists.
  doc.shell.needsApproval = [...doc.shell.needsApproval, 'python -c'];
  doc.shell.autoRunInterpreter = true;
  const engine = new PolicyEngine(doc, [WORKSPACE]);
  const forms = [
    'python -c print(1)',
    'node -e process.exit()',
    'npm install electron',
    'npx prettier',
    'python',
  ];
  for (const command of forms) {
    const verdict = engine.evaluateShell(command);
    assert.equal(verdict.allowed, true, command);
    assert.equal(verdict.requiresApproval, false, command);
    assert.match(verdict.reason, /shell\.autoRunInterpreter is on/, command);
  }
  // A blocked word still refuses the line, and a chain is carded before the rule is read.
  const loud = defaultPolicy();
  loud.shell.autoRunInterpreter = true;
  loud.shell.blocked = ['shutdown'];
  const blocked = new PolicyEngine(loud, [WORKSPACE]).evaluateShell(
    'python -c print(shutdown)',
  );
  assert.equal(blocked.allowed, false);
  const chained = engine.evaluateShell('python -c print(1) && del /s /q *');
  assert.equal(chained.allowed, true);
  assert.equal(chained.requiresApproval, true);
});
test('a trusted prefix that chains commands is refused when the policy is saved', () => {
  const engine = new PolicyEngine(defaultPolicy(), [process.cwd()]);
  const doc = defaultPolicy();
  doc.shell.trustedAutoRun = ['git status && del /s /q *'];
  assert.throws(() => engine.set(doc), /trustedAutoRun.*chains commands/);
  // Both trusted lists are prefixes, and neither may promise what the gate cannot grant.
  const inline = defaultPolicy();
  inline.shell.trustedInline = ['node -e process.exit(); process.exit(1)'];
  assert.throws(() => engine.set(inline), /trustedInline.*chains commands/);
});

test("the shell gate auto-runs the project's own scripts and asks about inline code", () => {
  const engine = new PolicyEngine(defaultPolicy(), [process.cwd()]);
  // Pinned: the line names the script on disk, so it joins the auto-run tier unlisted.
  for (const command of [
    'npm run build',
    'npm test',
    'node scripts/build.mjs',
    'python tools/report.py',
    'node --version',
    'tsc --noEmit',
    'pytest -q',
    'git show HEAD',
    'ls -la',
  ]) {
    const verdict = engine.evaluateShell(command);
    assert.equal(verdict.allowed, true, command);
    assert.equal(verdict.requiresApproval, false, command);
  }
  // Inline code, an install, a fetching runner and a bare interpreter still need a person.
  for (const command of [
    'node -e process.exit(0)',
    'python -c print(1)',
    'python -m venv .venv',
    'npm install left-pad',
    'npm ci',
    'npx tsc',
    'node',
  ]) {
    const verdict = engine.evaluateShell(command);
    assert.equal(verdict.allowed, true, command);
    assert.equal(verdict.requiresApproval, true, command);
  }
});

test('a policy.json that puts an interpreter in autoRun is locked back on load', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bee-policy-lock-'));
  const file = join(dir, 'policy.json');
  try {
    const doc = defaultPolicy();
    doc.shell.autoRun = [...doc.shell.autoRun, 'node'];
    doc.shell.needsApproval = doc.shell.needsApproval.filter((command) => command !== 'node');
    await writeFile(file, JSON.stringify(doc, null, 2), 'utf8');

    const warnings: string[] = [];
    const engine = new PolicyEngine(defaultPolicy(), [dir], [], (line) => warnings.push(line));
    await engine.load(file);

    assert.equal(engine.get().shell.autoRun.includes('node'), false);
    assert.ok(engine.get().shell.needsApproval.includes('node'));
    assert.ok(
      warnings.some((line) => line.includes('approval tier')),
      warnings.join('\n'),
    );
    // Still usable, just never without a card: the bare program and the inline code ask, while
    // the pinned script form runs (see the interpreter rule).
    const inline = engine.evaluateShell('node -e process.exit()');
    assert.equal(inline.allowed, true);
    assert.equal(inline.requiresApproval, true);
    const pinned = engine.evaluateShell('node scripts/build.mjs');
    assert.equal(pinned.allowed, true);
    assert.equal(pinned.requiresApproval, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a flat allowedCommands list from 0.4.4 is split into the two tiers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bee-policy-legacy-'));
  const file = join(dir, 'policy.json');
  try {
    const doc = defaultPolicy();
    const legacy = {
      ...doc,
      version: POLICY_DOCUMENT_VERSION - 1,
      shell: {
        enabled: doc.shell.enabled,
        blocked: doc.shell.blocked,
        allowedCommands: ['git status', 'node', 'powershell'],
      },
    };
    await writeFile(file, JSON.stringify(legacy, null, 2), 'utf8');

    const warnings: string[] = [];
    const engine = new PolicyEngine(defaultPolicy(), [dir], [], (line) => warnings.push(line));
    await engine.load(file);

    const shell = engine.get().shell;
    // The seeded default set is unioned in, so a 0.4.4 list does not start out with an
    // auto-run tier that cannot even run `git diff`.
    assert.deepEqual(shell.autoRun, [...DEFAULT_SHELL_AUTORUN]);
    assert.ok(shell.needsApproval.includes('node'));
    assert.ok(shell.needsApproval.includes('powershell'));
    assert.equal('allowedCommands' in shell, false, 'the flat list is not carried along');
    assert.ok(warnings.some((line) => line.includes('approval tier')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// filesystem.autoRun — the tier that lets an unattended session write its own scratch and slates.
// ---------------------------------------------------------------------------------------------

test('a fresh policy ships the scratch and docs globs, and they need no card', async () => {
  assert.deepEqual(defaultPolicy().filesystem.autoRun, [...DEFAULT_FILESYSTEM_AUTORUN]);
  const policy = await engine();
  for (const target of [
    join(WORKSPACE, '.beecode', 'tmp', 'x.py'),
    join(WORKSPACE, '.beecode', 'slates', 'plan.md'),
    join(WORKSPACE, '.beecode', 'slates', 'nested', 'plan.md'),
    join(WORKSPACE, 'docs', 'guide.md'),
    join(WORKSPACE, 'docs', 'nested', 'guide.md'),
  ]) {
    const decision = policy.evaluateFile(target, true);
    assert.equal(decision.allowed, true, target);
    assert.equal(decision.requiresApproval, false, target);
    assert.match(decision.reason, /filesystem\.autoRun/, target);
  }
});

test('a workspace write outside filesystem.autoRun keeps its card and names the rule', async () => {
  const policy = await engine();
  const decision = policy.evaluateFile(join(WORKSPACE, 'src', 'app.ts'), true);
  assert.equal(decision.allowed, true);
  assert.equal(decision.requiresApproval, true);
  assert.match(decision.reason, /matches no filesystem\.autoRun glob/);
});

test('filesystem.autoRunWorkspace drops the card for every workspace write', async () => {
  const policy = new PolicyEngine(
    {
      ...defaultPolicy(),
      filesystem: { ...defaultPolicy().filesystem, autoRunWorkspace: true },
    },
    [WORKSPACE],
  );
  for (const target of [
    join(WORKSPACE, 'src', 'app.ts'),
    join(WORKSPACE, 'package.json'),
    join(WORKSPACE, 'README.md'),
  ]) {
    const decision = policy.evaluateFile(target, true);
    assert.equal(decision.allowed, true, target);
    assert.equal(decision.requiresApproval, false, target);
    assert.match(decision.reason, /filesystem\.autoRunWorkspace/, target);
  }
  // A read stays a read: it never carried a card, and the switch is not named for it.
  const read = policy.evaluateFile(join(WORKSPACE, 'src', 'app.ts'), false);
  assert.equal(read.allowed, true);
  assert.equal(read.requiresApproval, false);
  assert.doesNotMatch(read.reason, /autoRunWorkspace/);
});

test('filesystem.autoRunWorkspace removes the card, not the boundary', async () => {
  const knowledge = join(WORKSPACE, 'docs');
  const policy = new PolicyEngine(
    {
      ...defaultPolicy(),
      filesystem: { ...defaultPolicy().filesystem, autoRunWorkspace: true },
    },
    [WORKSPACE],
    [knowledge],
  );
  // Confinement: a target outside the workspace is refused, card or no card.
  const outside = policy.evaluateFile(join(tmpdir(), 'bee-not-here', 'x.txt'), true);
  assert.equal(outside.allowed, false);
  assert.match(outside.reason, /outside the workspace/);
  // A knowledge folder stays read-only.
  const note = policy.evaluateFile(join(knowledge, 'note.md'), true);
  assert.equal(note.allowed, false);
  assert.match(note.reason, /knowledge folder/);
  // And `writable: false` still wins over the switch.
  const readOnly = new PolicyEngine(
    {
      ...defaultPolicy(),
      filesystem: { ...defaultPolicy().filesystem, autoRunWorkspace: true, writable: false },
    },
    [WORKSPACE],
  );
  const blocked = readOnly.evaluateFile(join(WORKSPACE, 'src', 'app.ts'), true);
  assert.equal(blocked.allowed, false);
  assert.match(blocked.reason, /writes are disabled/);
});

test('a glob that would match everything is not trusted at evaluation either', async () => {
  const policy = new PolicyEngine(
    {
      ...defaultPolicy(),
      filesystem: { ...defaultPolicy().filesystem, autoRun: ['**', '../escape/**'] },
    },
    [WORKSPACE],
  );
  const decision = policy.evaluateFile(join(WORKSPACE, '.beecode', 'tmp', 'x.py'), true);
  assert.equal(decision.requiresApproval, true);
});

test('policy.set refuses a filesystem.autoRun glob that could leave the workspace', async () => {
  const policy = await engine();
  for (const bad of [['../escape/**'], ['/etc/**'], ['C:\\work\\**'], ['**']]) {
    const next = {
      ...defaultPolicy(),
      filesystem: { ...defaultPolicy().filesystem, autoRun: bad },
    };
    assert.throws(() => policy.set(next), /filesystem\.autoRun/, bad.join(', '));
  }
});

test('a symlink under the scratch folder cannot carry an auto-run write outside the workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bee-autorun-root-'));
  const outside = await mkdtemp(join(tmpdir(), 'bee-autorun-outside-'));
  try {
    const scratch = join(root, '.beecode', 'tmp');
    await mkdir(scratch, { recursive: true });
    await symlink(outside, join(scratch, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const policy = new PolicyEngine(defaultPolicy(), [root]);
    // The folder itself is granted: a plain file next to the link still runs without a card.
    assert.equal(policy.evaluateFile(join(scratch, 'x.py'), true).requiresApproval, false);
    // The link is not: resolved, the target is outside the workspace, so the write keeps its card.
    const escaped = policy.evaluateFile(join(scratch, 'link', 'x.py'), true);
    assert.equal(escaped.requiresApproval, true);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('a knowledge folder inside the workspace stays read-only, glob or no glob', async () => {
  const knowledge = join(WORKSPACE, 'docs');
  const policy = new PolicyEngine(defaultPolicy(), [WORKSPACE], [knowledge]);
  policy.set({
    ...defaultPolicy(),
    filesystem: { ...defaultPolicy().filesystem, autoRun: ['docs/**'] },
  });
  const decision = policy.evaluateFile(join(knowledge, 'note.md'), true);
  assert.equal(decision.allowed, false);
  assert.match(decision.reason, /knowledge folder/);
});

test('migratePolicy unions the default filesystem.autoRun globs into an older policy', () => {
  const stale = { ...defaultPolicy(), version: 8 };
  stale.filesystem = { ...stale.filesystem, autoRun: ['docs/**'] };
  const migrated = migratePolicy(stale);
  assert.equal(migrated.version, POLICY_DOCUMENT_VERSION);
  assert.deepEqual(migrated.filesystem.autoRun, [
    'docs/**',
    '.beecode/tmp/**',
    '.beecode/slates/**',
  ]);
});

test('a current-version policy keeps an emptied filesystem.autoRun empty', () => {
  const emptied = { ...defaultPolicy(), version: POLICY_DOCUMENT_VERSION };
  emptied.filesystem = { ...emptied.filesystem, autoRun: [] };
  const migrated = migratePolicy(emptied);
  assert.deepEqual(migrated.filesystem.autoRun, []);
});
