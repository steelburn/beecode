/**
 * The pure rules behind the two-tier shell gate.
 *
 * `PolicyEngine.evaluateShell`, `migratePolicy`, the housekeeping suggestions and the settings
 * form all answer the same two questions, so they answer them here and nowhere else:
 *
 *   1. Is this command line a single command?       -> `isChainedCommand`
 *   2. May this prefix run without a human present? -> `tierForPrefix`
 *
 * Nothing in here touches the filesystem, the process or the policy document.
 */

/** `autoRun` prefixes run without a prompt; `needsApproval` ones always raise a card. */
export type ShellTier = 'autoRun' | 'needsApproval';

/**
 * Programs whose invocation means "run this code", not "run this tool".
 *
 * An `autoRun` entry naming one of these is the whole hole the two-tier split closes: `node`
 * in `autoRun` is `node -e <anything>` with nobody watching. `tierForPrefix` therefore puts
 * them in `needsApproval`, the migration moves them there, and the settings form refuses to
 * save them in `autoRun`.
 */
export const SHELL_INTERPRETERS: readonly string[] = [
  'node',
  'nodejs',
  'npm',
  'npx',
  'yarn',
  'pnpm',
  'bun',
  'deno',
  'python',
  'python3',
  'py',
  'pip',
  'pip3',
  'pipx',
  'uv',
  'conda',
  'ruby',
  'perl',
  'php',
  'lua',
  'rscript',
  'java',
  'javac',
  'dotnet',
  'csc',
  'powershell',
  'pwsh',
  'cmd',
  'bash',
  'sh',
  'zsh',
  'dash',
  'wsl',
  'eval',
];

/**
 * Programs that reach the network or write outside the workspace.
 *
 * Allowed when the user approves the call, never on its own: what `curl -s <url> | …` does
 * depends on the network, not on the prefix the policy matched.
 */
export const SHELL_OUTSIDE_REACH: readonly string[] = [
  'curl',
  'wget',
  'gh',
  'ffmpeg',
  'ffprobe',
  'ssh',
  'scp',
  'sftp',
  'rsync',
  'invoke-webrequest',
  'invoke-restmethod',
  'certutil',
  'bitsadmin',
];

/**
 * Characters that turn a command line into more than one command, or move its output.
 *
 * These, and only these, are a chain: a line that uses one of them can no longer be judged by
 * its first token, so it goes to the user as an approval card instead of running unattended.
 *
 * `shell_run` hands the whole line to `cmd.exe` (`/d /s /c "…"`, windowsVerbatimArguments) or
 * to `/bin/sh -c`, so every metacharacter in it is interpreted: `&`, `&&`, `||`, `|`, `<`, `>`
 * chain or redirect, and POSIX adds `;`, backticks and `$( )`. `^`, `%VAR%`, `!VAR!` and
 * parentheses are interpreted too, but they expand, escape or group — they never turn one command
 * into two, so they do not decide the tier (see `EXPANSION_CHARACTERS`).
 *
 * Quotes do NOT save the line, and rejecting them anyway is deliberate: cmd.exe does not
 * honour double quotes around `&` in every position, so `echo "a & b"` still runs `b`. The
 * tempting "fix" — parse the quoting and reason about it — is exactly what turns a boundary
 * into a filter, because a parser that is 99% right is a bypass. Do not soften this.
 */
// The same characters, spelled out for the settings panel so the line a user reads under the
// auto-run list is generated from the rule instead of being a copy that can drift away from it.
export const CHAIN_CHARACTERS: readonly string[] = ['&', '|', '<', '>', ';', '`'];

/**
 * Metacharacters that expand a variable, escape the next character or group words.
 *
 * They make a line harder to read, not into two commands, so they never decide a tier on their
 * own: `git log --format=%H`, `dir "C:\Program Files (x86)"` and `git commit -m "fix!"` are one
 * command each and stay eligible for the run-without-asking list. `$` alone is a variable
 * reference, as in `echo $HOME`; `$( )` runs a command and is checked as a chain instead.
 */
export const EXPANSION_CHARACTERS: readonly string[] = ['%', '!', '^', '(', ')', '$'];

const CHAIN_CHARS = new RegExp(`[${CHAIN_CHARACTERS.join('')}\\r\\n]`);
const COMMAND_SUBSTITUTION = /\$\(/;

/**
 * True when the line is more than one command, or moves its output.
 *
 * Such a line never runs unattended: `evaluateShell` answers with one approval card that shows
 * the whole line, so the user approves the commands together or not at all.
 */
export function isChainedCommand(command: string): boolean {
  return CHAIN_CHARS.test(command) || COMMAND_SUBSTITUTION.test(command);
}

/**
 * The program a prefix (or a command line) starts with: first token, without quotes, without a
 * leading directory and without a Windows interpreter extension.
 */
export function programOf(command: string): string {
  const leading = /^(?:"([^"]+)"|(\S+))/.exec(command.trim());
  const token = leading?.[1] ?? leading?.[2] ?? '';
  return token
    .replace(/^.*[\\/]/, '')
    .replace(/\.(exe|cmd|bat|com|ps1|py)$/i, '')
    .toLowerCase();
}

/**
 * Which tier a prefix belongs to, whether a user wrote it by hand or an older build wrote it
 * into the single `allowedCommands` list. An entry we cannot classify does not run unattended.
 *
 * `trusted` is the deliberate opt-in (`shell.trustedAutoRun`): a prefix it covers is exempt from
 * the guarantee, so a user who has decided that `node --version` may run unattended gets that
 * exactly and nothing wider. The list is written by hand in `policy.json` or in the settings
 * panel, never by the model, so no session can talk it into existence.
 */
export function tierForPrefix(prefix: string, trusted: readonly string[] = []): ShellTier {
  const program = programOf(prefix);
  if (!program) return 'needsApproval';
  if (isTrustedPrefix(prefix, trusted)) return 'autoRun';
  if (SHELL_INTERPRETERS.includes(program) || SHELL_OUTSIDE_REACH.includes(program)) {
    return 'needsApproval';
  }
  return 'autoRun';
}

/**
 * True when one of the hand-written opt-in entries covers this prefix. Matching is the same
 * token-wise prefix match the gate uses, so trusting `node` also trusts `node --version` while
 * trusting `node --version` trusts nothing else.
 */
export function isTrustedPrefix(prefix: string, trusted: readonly string[] = []): boolean {
  return trusted.some((entry) => prefixMatches(prefix, entry));
}

/** The result of sorting a list of prefixes into the two tiers. */
export interface TierSplit {
  autoRun: string[];
  needsApproval: string[];
  /** Entries that came from the first list but cannot run unattended — what the warning names. */
  moved: string[];
}

/**
 * Sorts prefixes into the two tiers.
 *
 * `prefixes` are the ones the user wrote (or a previous build wrote into the single
 * `allowedCommands` list); `keep` are prefixes that already belong to the asking tier and stay
 * there whatever `tierForPrefix` says. Nothing is ever dropped: a prefix that cannot run
 * unattended moves to `needsApproval` and is reported in `moved`, so the load can say so.
 *
 * `trusted` is the user's deliberate opt-in (`shell.trustedAutoRun`): a prefix it covers is not
 * demoted and is not reported in `moved`. The guarantee is a default, not a cage.
 */
export function splitTiers(
  prefixes: readonly string[],
  keep: readonly string[] = [],
  trusted: readonly string[] = [],
): TierSplit {
  const autoRun: string[] = [];
  const needsApproval: string[] = [];
  const moved: string[] = [];
  const kept = new Set(keep.map((entry) => entry.trim().toLowerCase()).filter(Boolean));
  const seen = new Set<string>();
  for (const raw of [...prefixes, ...keep]) {
    const prefix = raw.trim();
    const key = prefix.toLowerCase();
    if (!prefix || seen.has(key)) continue;
    seen.add(key);
    if (tierForPrefix(prefix, trusted) === 'autoRun') {
      autoRun.push(prefix);
      continue;
    }
    needsApproval.push(prefix);
    if (!kept.has(key)) moved.push(prefix);
  }
  // That loop is a partition: every distinct prefix is appended to exactly one of the two
  // arrays, and `seen` is the identity of the inputs. This sweep is the assertion of the
  // invariant — a prefix that somehow reached neither array is pulled back into
  // `needsApproval` here instead of vanishing from the policy. Nothing is ever dropped,
  // and no prefix is ever in both tiers.
  const placed = new Set([...autoRun, ...needsApproval].map((entry) => entry.toLowerCase()));
  if (placed.size !== seen.size) {
    for (const raw of [...prefixes, ...keep]) {
      const prefix = raw.trim();
      const key = prefix.toLowerCase();
      if (!prefix || !seen.has(key) || placed.has(key)) continue;
      placed.add(key);
      needsApproval.push(prefix);
      if (!kept.has(key)) moved.push(prefix);
    }
  }
  return { autoRun, needsApproval, moved };
}

/**
 * A prefix list with the default read-only entries added back where they are missing.
 *
 * Shared by `migratePolicy` (a policy written by an older build gets the seeded entries
 * again) and by the **Restore the default read-only commands** action in Settings →
 * Permissions, so both put back exactly the same list. Entries the user added are kept,
 * nothing is removed, and the asking tier is not touched. `defaults` is a parameter so
 * that this module stays free of imports.
 */
export function withDefaultAutoRun(
  commands: readonly string[],
  defaults: readonly string[],
): string[] {
  const present = new Set(
    commands.map((entry) => entry.trim().toLowerCase()).filter(Boolean),
  );
  const added = defaults.filter((entry) => !present.has(entry.toLowerCase()));
  return added.length ? [...commands, ...added] : [...commands];
}

/**
 * Token-wise prefix match: `git status` matches `git status` and `git status --short`, never
 * `git statusx` — the character after the prefix has to be a token boundary.
 */
export function prefixMatches(form: string, prefix: string): boolean {
  const wanted = squash(prefix);
  if (!wanted) return false;
  const text = squash(form);
  if (!text.startsWith(wanted)) return false;
  return text.length === wanted.length || text[wanted.length] === ' ';
}

/**
 * Does a block-list entry hit this form?
 *
 * The block list is defence in depth, not the boundary — the tier check is the boundary. It is
 * kept because a block entry outlives a prefix list somebody widened by hand. Matched against
 * the raw text and against the token-wise form, so `rm -r -f` is caught by the `rm -rf` entry:
 * flag clusters are expanded into single-letter tokens before the comparison.
 */
export function blockedMatches(form: string, entry: string): boolean {
  // The entry keeps its own trailing space: `format ` is spelled that way on purpose, so that it
  // catches `format c:` and not `git log --format=%H`. Trimming the entry to compare it would
  // quietly widen the block list to every `--format=` on earth and refuse a read-only command.
  const pinned = entry.trimStart().toLowerCase().replace(/\s+/g, ' ');
  const wanted = pinned.trim();
  if (!wanted) return false;
  const text = squash(form);
  if (text.includes(pinned)) return true;
  return containsRun(expandFlags(text.split(' ')), expandFlags(wanted.split(' ')));
}

function squash(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

function expandFlags(tokens: string[]): string[] {
  return tokens.flatMap((token) =>
    /^-[a-z]{2,}$/.test(token) ? token.slice(1).split('').map((letter) => `-${letter}`) : [token],
  );
}

function containsRun(have: string[], want: string[]): boolean {
  if (!want.length || want.length > have.length) return false;
  for (let start = 0; start <= have.length - want.length; start += 1) {
    if (want.every((token, offset) => have[start + offset] === token)) return true;
  }
  return false;
}
