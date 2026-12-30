import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_SHELL_AUTORUN, defaultPolicy } from './defaults';
import {
  CHAIN_CHARACTERS,
  EXPANSION_CHARACTERS,
  interpreterInvocation,
  isChainedCommand,
  splitTiers,
  tierForPrefix,
  withDefaultAutoRun,
} from './shellPolicy';

/**
 * The 19 prefixes a 0.4.4 `policy.json` carried in its single `shell.allowedCommands` list.
 *
 * The 0.4.8 migration had to give every one of them a tier, and the machine it was found on
 * came back with 11 — the eight read-only ones had vanished from both lists.
 */
const LEGACY_0_4_4 = [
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

test('shell.autoRunInterpreter is a switch, not a prefix list', () => {
  // Off by default, and off is still the rule: every form but a pinned script asks.
  assert.equal(defaultPolicy().shell.autoRunInterpreter, false);
  assert.equal(tierForPrefix('python -c print(1)'), 'needsApproval');
  // On, every form the interpreter rule gates moves to the run-without-asking tier.
  assert.equal(tierForPrefix('python -c print(1)', [], [], true), 'autoRun');
  assert.equal(tierForPrefix('node -e process.exit()', [], [], true), 'autoRun');
  assert.equal(tierForPrefix('npm install electron', [], [], true), 'autoRun');
  assert.equal(tierForPrefix('npx prettier', [], [], true), 'autoRun');
  assert.equal(tierForPrefix('python', [], [], true), 'autoRun');
  // It is the interpreter rule and nothing wider: a tool outside reach still asks.
  assert.equal(tierForPrefix('curl -s https://example.com', [], [], true), 'needsApproval');
  // And the tier split stops demoting them, so a stored prefix stays where the user put it.
  const split = splitTiers(['python -c print(1)', 'npm install'], [], [], [], true);
  assert.deepEqual(split.autoRun, ['python -c print(1)', 'npm install']);
  assert.deepEqual(split.needsApproval, []);
  assert.deepEqual(split.moved, []);
});
test('shell.trustedInline only widens an inline invocation of the prefix it names', () => {
  assert.equal(tierForPrefix('python -c print(1)', [], ['python -c']), 'autoRun');
  // The flag is part of the prefix, so `-c` cannot cover `-m`, and another program is untouched.
  assert.equal(tierForPrefix('python -m venv .venv', [], ['python -c']), 'needsApproval');
  assert.equal(tierForPrefix('node -e process.exit()', [], ['python -c']), 'needsApproval');
  // It is not a second way to trust a program that reaches the network either.
  assert.equal(tierForPrefix('curl -s https://example.com', [], ['curl']), 'needsApproval');
  const split = splitTiers(['python -c print(1)'], [], [], ['python -c']);
  assert.deepEqual(split.autoRun, ['python -c print(1)']);
  assert.deepEqual(split.moved, []);
});

test('splitTiers is a partition of the full 0.4.4 list', () => {
  const split = splitTiers(LEGACY_0_4_4);
  // `node --version` and `npm run` join the auto-run tier: the interpreter rule pins the first to
  // a probe and the second to the project's own scripts. The bare interpreters, the install and
  // the outside-reach tools keep asking.
  assert.deepEqual(split.autoRun, [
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
  ]);
  assert.deepEqual(split.needsApproval, [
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
  assert.equal(split.autoRun.length + split.needsApproval.length, LEGACY_0_4_4.length);
  for (const prefix of LEGACY_0_4_4) {
    const inAutoRun = split.autoRun.includes(prefix);
    const inNeedsApproval = split.needsApproval.includes(prefix);
    assert.ok(inAutoRun !== inNeedsApproval, `${prefix} is in exactly one tier`);
  }
});

test('splitTiers classifies a program it has never seen instead of dropping it', () => {
  const split = splitTiers(['bluebird --sing', 'python -m venv .venv', 'solo']);
  assert.equal(tierForPrefix('bluebird --sing'), 'autoRun');
  assert.equal(tierForPrefix('python -m venv .venv'), 'needsApproval');
  assert.deepEqual(split.autoRun, ['bluebird --sing', 'solo']);
  assert.deepEqual(split.needsApproval, ['python -m venv .venv']);
  // A prefix with no program at all cannot be classified, so it asks rather than runs.
  assert.deepEqual(splitTiers(['   ']), { autoRun: [], needsApproval: [], moved: [] });
  assert.equal(tierForPrefix('   '), 'needsApproval');
});

test('splitTiers puts an un-classifiable entry in the asking tier and says so', () => {
  const split = splitTiers(['git status', 'node']);
  assert.deepEqual(split.moved, ['node']);
  // A prefix handed in as `keep` stays put whatever the tier rule says, and is not reported.
  const kept = splitTiers(['git status'], ['node']);
  assert.deepEqual(kept.needsApproval, ['node']);
  assert.deepEqual(kept.moved, []);
});

test('the default autoRun list is the read-only set plus the project\'s own scripts, without copy', () => {
  assert.deepEqual([...DEFAULT_SHELL_AUTORUN], [
    'git status',
    'git diff',
    'git log',
    'git branch',
    'git show',
    'git rev-parse',
    'git ls-files',
    'git blame',
    'git describe',
    'git shortlog',
    'git stash list',
    'dir',
    'ls',
    'tree',
    'cat',
    'type',
    'head',
    'tail',
    'findstr',
    'wc',
    'where',
    'which',
    'pwd',
    'echo',
    'printf',
    'npm run',
    'npm test',
    'pnpm run',
    'yarn run',
    'pytest',
    'tsc --noEmit',
  ]);
  assert.deepEqual(defaultPolicy().shell.autoRun, [...DEFAULT_SHELL_AUTORUN]);
  // `copy` writes a file the file policy never sees, so auto-running it would route around
  // the write gate.
  assert.ok(!defaultPolicy().shell.autoRun.includes('copy'));
});

test('withDefaultAutoRun is the restore action: it unions and removes nothing', () => {
  // What the Settings button does to a list the migration emptied.
  assert.deepEqual(withDefaultAutoRun([], DEFAULT_SHELL_AUTORUN), [...DEFAULT_SHELL_AUTORUN]);
  // A user's own entries survive, and the defaults already present are not added twice.
  assert.deepEqual(
    withDefaultAutoRun(['my-tool', 'dir'], DEFAULT_SHELL_AUTORUN),
    ['my-tool', 'dir', ...DEFAULT_SHELL_AUTORUN.filter((entry) => entry !== 'dir')],
  );
  // Idempotent: the second click changes nothing.
  const once = withDefaultAutoRun(['dir'], DEFAULT_SHELL_AUTORUN);
  assert.deepEqual(withDefaultAutoRun(once, DEFAULT_SHELL_AUTORUN), once);
  // It only touches autoRun — needsApproval is passed in and comes back as it was.
  const policy = defaultPolicy();
  assert.deepEqual(
    withDefaultAutoRun(policy.shell.needsApproval, DEFAULT_SHELL_AUTORUN).slice(
      0,
      policy.shell.needsApproval.length,
    ),
    [...policy.shell.needsApproval],
  );
});

test('the characters the panel names are exactly the ones the chain rule reads', () => {
  for (const char of CHAIN_CHARACTERS) {
    assert.equal(isChainedCommand(`dir ${char} x`), true, char);
  }
  assert.equal(isChainedCommand('dir\nx'), true);
  assert.equal(isChainedCommand('dir x'), false);
  // What a path may legitimately carry is not in the list, so naming these does not turn
  // every path into a card.
  for (const char of ['-', '_', '.', ':', '\\', '/', '"', "'"]) {
    assert.equal(CHAIN_CHARACTERS.includes(char), false, char);
  }
});

test('only the chain set is a chain: expanding and grouping characters leave one command', () => {
  for (const char of EXPANSION_CHARACTERS) {
    assert.equal(CHAIN_CHARACTERS.includes(char), false, char);
    assert.equal(isChainedCommand(`dir ${char} x`), false, char);
  }
  // The three lines that used to be refused as chains with a message about chaining.
  for (const line of ['git log --format=%H', 'dir "C:\\Program Files (x86)"', 'git commit -m "fix!"']) {
    assert.equal(isChainedCommand(line), false, line);
  }
  // `$` alone is a variable reference; `$(` runs a command, so it stays on the chain side.
  assert.equal(isChainedCommand('echo $HOME'), false);
  assert.equal(isChainedCommand('echo $(whoami)'), true);
});

test('splitTiers keeps a prefix the user opted into and reports the rest', () => {
  const split = splitTiers(
    ['git status', 'node --version', 'curl -s http://localhost:3000'],
    [],
    ['node --version'],
  );
  assert.deepEqual(split.autoRun, ['git status', 'node --version']);
  assert.deepEqual(split.needsApproval, ['curl -s http://localhost:3000']);
  assert.deepEqual(split.moved, ['curl -s http://localhost:3000']);

  // The opt-in is a prefix, not a program: trusting one line of `node` trusts no other.
  assert.equal(tierForPrefix('node -e process.exit()', ['node --version']), 'needsApproval');
  assert.equal(tierForPrefix('node --version --json', ['node --version']), 'autoRun');
  // Trusting the program itself covers every line that starts with it — a deliberate choice.
  assert.equal(tierForPrefix('curl --version', ['curl']), 'autoRun');
  // Without the opt-in the guarantee for a line that carries its code is unchanged.
  assert.equal(tierForPrefix('node -e process.exit()'), 'needsApproval');
});

test('an interpreter prefix is read by what it runs, not by its program', () => {
  // Pinned: the line names the file, so it runs like the build it belongs to.
  for (const line of [
    'node scripts/build.mjs',
    'node --env-file=.env scripts/seed.mjs',
    'npm run build',
    'npm test',
    'python scripts/report.py',
    'node --version',
  ]) {
    assert.equal(interpreterInvocation(line), 'pinned', line);
    assert.equal(tierForPrefix(line), 'autoRun', line);
  }
  // Inline code: there is no file the policy could have read.
  for (const line of [
    'node -e "process.exit()"',
    'node --eval 1',
    'python -c "print(1)"',
    'python -m venv .venv',
    'node -',
  ]) {
    assert.equal(interpreterInvocation(line), 'inline', line);
    assert.equal(tierForPrefix(line), 'needsApproval', line);
  }
  // An install pulls code from wherever the registry points today.
  assert.equal(interpreterInvocation('npm install left-pad'), 'network');
  assert.equal(tierForPrefix('npm ci'), 'needsApproval');
  // Runners that fetch the code they run never auto-run, whatever the prefix names.
  assert.equal(interpreterInvocation('npx cowsay hi'), 'remote');
  assert.equal(tierForPrefix('npx tsc'), 'needsApproval');
  // A bare interpreter is a REPL; a flag no probe list knows leaves the target unnamed.
  assert.equal(interpreterInvocation('node'), 'unnamed');
  assert.equal(interpreterInvocation('node --inspect-brk'), 'unnamed');
  // A tool that is not an interpreter is decided by its prefix alone.
  assert.equal(interpreterInvocation('git status'), null);
  assert.equal(tierForPrefix('prettier --check .'), 'autoRun');
});
