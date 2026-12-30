import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { BROWSER_ACTIONS, type BrowserAction } from '../shared/browser';
import {
  DEFAULT_FILESYSTEM_AUTORUN,
  DEFAULT_SHELL_AUTORUN,
  DEFAULT_SHELL_RUNTIMES,
  defaultPolicy,
} from '../shared/defaults';
import type {
  AppRule,
  BrowserPolicy,
  DesktopAction,
  MediaCapability,
  PolicyDocument,
} from '../shared/protocol';
import { autoRunPatternRefusal, autoRunRefusal } from '../shared/fileAutoRun';
import { POLICY_DOCUMENT_VERSION } from '../shared/protocol';
import {
  blockedMatches,
  interpreterInvocation,
  isChainedCommand,
  prefixMatches,
  programOf,
  SHELL_INTERPRETERS,
  splitTiers,
  withDefaultAutoRun,
  type TierSplit,
} from '../shared/shellPolicy';
import { writeJsonFile } from './logger';

/**
 * How many window-title patterns have been compiled, counted for the tests: the point of
 * compiling at load and at set is that the gate can be asked a thousand times about an
 * unchanged policy without this number moving.
 */
export const titlePatternCompiles = { count: 0 };

export interface PolicyDecision {
  allowed: boolean;
  /** Machine-readable reason, surfaced on the approval card and in the audit log. */
  reason: string;
  rule?: AppRule;
  /** True when the tool gate should ask the user instead of executing right away. */
  requiresApproval: boolean;
}

const ALLOW = (rule: AppRule, reason: string, requiresApproval: boolean): PolicyDecision => ({
  allowed: true,
  reason,
  rule,
  requiresApproval,
});
/**
 * Why a command was refused, in words the model can act on.
 *
 * The model sees this text and nothing else, so it has to name what to do instead of just no.
 * The prefix lists are already in `policy.json` and on the Settings panel, so printing them
 * leaks nothing new.
 */
function shellDenial(command: string, cfg: PolicyDocument['shell']): string {
  const permitted =
    `permitted prefixes — run without asking: ${cfg.autoRun.join(', ') || '(none)'}; ` +
    `with approval: ${cfg.needsApproval.join(', ') || '(none)'}`;
  const program = programOf(command);
  if (program === 'cd' || program === 'chdir') {
    return `"${program}" is not a shell prefix here: shell_run has a cwd argument, so run the command itself and pass cwd instead. ${permitted}`;
  }
  // Only reached when no list names the program: an entry in `needsApproval` is allowed above
  // with `requiresApproval: true` (one card), a pinned interpreter prefix is allowed by the
  // interpreter rule, and an entry in `autoRun` is filtered out by `tierForPrefix`. An
  // interpreter that lands here either carries its code on the line or is listed nowhere, so the
  // answer names the ways out: run a script file instead, allow the prefix, or — when the code
  // has to stay on the command line — trust that form under `shell.trustedInline`.
  if (SHELL_INTERPRETERS.includes(program)) {
    return `"${program}" is an interpreter: running a script file through it needs no card, but ` +
      `this line either carries its code on the command line or names a form no list allows. ` +
      `Write the code to a file and run that, or add the prefix in Settings → Permissions → ` +
      `Terminal commands. If the code has to stay on the command line, list that prefix under ` +
      `shell.trustedInline and that form runs unattended — or turn on ` +
      `shell.autoRunInterpreter in Settings → Permissions → Terminal commands to stop ` +
      `asking about every interpreter form (it warns while it is on). ${permitted}`;
  }
  return `command does not start with an allowed prefix. ${permitted}`;
}

const DENY = (reason: string): PolicyDecision => ({ allowed: false, reason, requiresApproval: false });

/** A write the `filesystem.autoRun` tier lets through: allowed, no card, and named. */
const autoRunDecision = (abs: string, glob: string): PolicyDecision => ({
  allowed: true,
  reason: `${abs} matches filesystem.autoRun ("${glob}"), so the write needs no approval card`,
  requiresApproval: false,
});

/** A write the `filesystem.autoRunWorkspace` switch lets through: allowed, no card, and named. */
const autoRunWorkspaceDecision = (abs: string): PolicyDecision => ({
  allowed: true,
  reason: `${abs} is inside the workspace and filesystem.autoRunWorkspace is on, so the write needs no approval card`,
  requiresApproval: false,
});

/** A glob as an anchored regular expression: `**` crosses folders, `*` and `?` do not. */
function globRegExp(glob: string): RegExp {
  let source = '';
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === '*') {
      if (glob[index + 1] === '*') {
        index += 1;
        source += '.*';
      } else {
        source += '[^/]*';
      }
      continue;
    }
    if (char === '?') {
      source += '[^/]';
      continue;
    }
    source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  // `path.relative` compares case-insensitively on Windows, so the glob has to as well.
  return new RegExp(`^${source}$`, process.platform === 'win32' ? 'i' : '');
}

/**
 * Does a workspace-relative path match a `filesystem.autoRun` glob?
 *
 * `a/**` names the folder `a` as well as everything under it, so creating `.beecode/slates`
 * is the same grant as writing a file inside it.
 */
function globMatches(pattern: string, relPath: string): boolean {
  const glob = pattern.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const path = relPath.replace(/\\/g, '/');
  if (glob.endsWith('/**') && globMatches(glob.slice(0, -3), path)) return true;
  return globRegExp(glob).test(path);
}

/**
 * The realpath of a target, or of its nearest existing ancestor with the missing tail put
 * back — so a file that does not exist yet still resolves through the links above it.
 */
function realPathOf(target: string): string {
  const tail: string[] = [];
  let current = resolve(target);
  for (;;) {
    try {
      return join(realpathSync(current), ...tail);
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(target);
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * The workspace-relative path a write resolves to, or undefined when it resolves outside the
 * root.
 *
 * Both sides go through realpath: a symlink or junction inside `.beecode/tmp` that points out
 * of the workspace resolves to where it really leads, so the pattern match never sees the
 * name the link was called by.
 */
function workspaceRelativeTo(root: string, target: string): string | undefined {
  const rel = relative(realPathOf(root), realPathOf(target));
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return rel.split(sep).join('/');
}

/**
 * The `filesystem.autoRun` glob a write target matches, or undefined.
 *
 * This is the resolved-path match the whole tier rests on: resolve against the root, follow
 * symlinks, make the path relative to the root, and only then match a pattern. A pattern
 * `autoRunPatternRefusal` rejects is skipped rather than trusted.
 */
function autoRunGlobFor(
  patterns: readonly string[],
  roots: readonly string[],
  target: string,
): string | undefined {
  const usable = patterns.filter((pattern) => !autoRunPatternRefusal(pattern));
  if (!usable.length) return undefined;
  for (const root of roots) {
    const rel = workspaceRelativeTo(root, target);
    if (!rel) continue;
    const hit = usable.find((pattern) => globMatches(pattern, rel));
    if (hit) return hit.trim();
  }
  return undefined;
}

/**
 * Widens a stored policy to the actions the current build grants by default.
 *
 * This is what `POLICY_DOCUMENT_VERSION` is for: a user who allowed Calculator before
 * `desktop_click` and `desktop_resize` existed would otherwise sit on a policy that silently
 * denies them. Only rules that still describe a curated app (same id *and* a shared exe) are
 * widened, and only by actions the curated rule itself grants — a hand-edited or repointed
 * rule is left exactly as the user wrote it.
 */
/**
 * Adds the runtimes the current build grants to a stored shell allow-list.
 *
 * A union of the *version-4 additions* only: re-seeding the whole default list would undo a
 * prefix the user removed on purpose, while adding nothing keeps denying the interpreter
 * beeCode installs into its own resources folder.
 */
function withDefaultRuntimes(commands: string[]): string[] {
  const present = new Set(commands.map((command) => command.trim().toLowerCase()));
  const added = DEFAULT_SHELL_RUNTIMES.filter((name) => !present.has(name));
  return added.length ? [...commands, ...added] : commands;
}

/** The single prefix list a policy written before version 6 carried, if there is one. */
function legacyCommands(shell: PolicyDocument['shell']): string[] {
  const legacy = (shell as { allowedCommands?: unknown }).allowedCommands;
  return Array.isArray(legacy) ? legacy.filter((entry): entry is string => typeof entry === 'string') : [];
}

/**
 * Rebuild a shell block from a tier split.
 *
 * Field by field on purpose: a spread would carry a legacy `allowedCommands` along forever, and
 * the next reader would have to work out which of the two lists is the real one.
 */
function withTiers(
  shell: PolicyDocument['shell'],
  split: TierSplit,
  warn?: (line: string) => void,
): PolicyDocument['shell'] {
  if (split.moved.length) {
    warn?.(
      `shell policy: moved ${split.moved.map((prefix) => `"${prefix}"`).join(', ')} to the approval tier — ` +
        'a prefix that can run code or reach the network is never run without a human. ' +
        'If you meant one of them to run unattended, list it under shell.trustedAutoRun as well',
    );
  }
  return {
    enabled: shell.enabled,
    autoRun: split.autoRun,
    needsApproval: split.needsApproval,
    trustedAutoRun: shell.trustedAutoRun ?? [],
    trustedInline: shell.trustedInline ?? [],
    autoRunInterpreter: shell.autoRunInterpreter === true,
    blocked: shell.blocked ?? [],
  };
}

/**
 * The filesystem half of a migration: the default `autoRun` globs, added where missing.
 *
 * The same shape as `withDefaultRuntimes` for the shell list. A policy already at the
 * current version never reaches this, so a user who emptied the list keeps it empty.
 */
function withDefaultFileAutoRun(
  filesystem: PolicyDocument['filesystem'] | undefined,
): PolicyDocument['filesystem'] {
  // Merged over the defaults the way the browser and media blocks are: a document written
  // before the block existed gets `writable` / `workspaceOnly` too, not just the glob list.
  const base = { ...defaultPolicy().filesystem, ...(filesystem ?? {}) };
  const stored = Array.isArray(base.autoRun) ? base.autoRun : [];
  const present = new Set(stored.map((pattern) => pattern.trim().toLowerCase()));
  const added = DEFAULT_FILESYSTEM_AUTORUN.filter((pattern) => !present.has(pattern.toLowerCase()));
  return { ...base, autoRun: [...stored, ...added] };
}

export function migratePolicy(
  parsed: PolicyDocument,
  warn?: (line: string) => void,
): PolicyDocument {
  const from = parsed.version ?? 1;
  if (from >= POLICY_DOCUMENT_VERSION) return parsed;
  const curated = new Map(defaultPolicy().allowedApps.map((rule) => [rule.id, rule]));
  const allowedApps = parsed.allowedApps.map((rule) => {
    const base = curated.get(rule.id);
    if (!base) return rule;
    const exe = (rule.exe ?? []).map((name) => name.toLowerCase());
    if (!base.exe.some((name) => exe.includes(name.toLowerCase()))) return rule;
    const missing = base.actions.filter((action) => !rule.actions.includes(action));
    if (!missing.length) return rule;
    return { ...rule, actions: [...rule.actions, ...missing] };
  });
  // A policy written before the internal browser existed has no `browser` block: fill
  // it from the defaults rather than leaving every `browser_*` call to crash on undefined.
  const browser = { ...defaultPolicy().browser, ...(parsed.browser ?? {}) };
  // Same for the media tier added in version 7: a document written before it gets the starter
  // set, so the local presets behave on an old `policy.json` the way they do on a fresh one.
  const media = { ...defaultPolicy().media, ...(parsed.media ?? {}) };
  // POLICY_DOCUMENT_VERSION 6: one prefix list became two tiers.
  const shell = parsed.shell
    ? withTiers(parsed.shell, migrateShellTiers(parsed.shell, warn), warn)
    : parsed.shell;
  const filesystem = withDefaultFileAutoRun(parsed.filesystem);
  return {
    ...parsed,
    version: POLICY_DOCUMENT_VERSION,
    allowedApps,
    browser,
    media,
    shell,
    filesystem,
  };
}

/**
 * The shell half of a migration: total, and forward only.
 *
 * Two shapes arrive here.
 *
 *   - A policy from before version 6 carries one `allowedCommands` list and no tiers. It
 *     is classified by `splitTiers`, which puts every entry in exactly one tier — an
 *     interpreter or a program outside reach goes to `needsApproval`, everything else to
 *     `autoRun` — and drops none of them.
 *   - A tiered policy from version 6 or 7 already has both lists. They are kept as the user
 *     left them: `splitTiers` is handed nothing to classify, so nothing is re-tiered and
 *     nothing is lost by being read back in.
 *
 * Both then get the seeded read-only entries added back where they are missing, which is
 * safe only because `migratePolicy` returns early for a policy already at the current
 * version: a user who emptied `autoRun` on purpose keeps it empty on the next start. This
 * is also the repair path for the 0.4.8 migration, which classified an empty legacy list
 * and so kept the stored `autoRun` out of the rebuilt shell block entirely.
 */
function migrateShellTiers(shell: PolicyDocument['shell'], warn?: (line: string) => void): TierSplit {
  const legacy = legacyCommands(shell);
  const storedAutoRun = shell.autoRun ?? [];
  const storedNeedsApproval = shell.needsApproval ?? [];
  const split = legacy.length
    ? splitTiers(legacy, [])
    : { autoRun: [...storedAutoRun], needsApproval: [...storedNeedsApproval], moved: [] };
  // A legacy policy has no asking tier to preserve; a tiered one keeps exactly the entries
  // the user left there, with the default runtimes unioned in as they always were.
  const needsApproval = withDefaultRuntimes(
    legacy.length ? split.needsApproval : [...storedNeedsApproval],
  );
  // A read-only default the user has deliberately put behind a card stays behind it: seeding
  // it into autoRun as well would leave one prefix in both tiers.
  const askFirst = new Set(needsApproval.map((entry) => entry.trim().toLowerCase()));
  const seedable = DEFAULT_SHELL_AUTORUN.filter((entry) => !askFirst.has(entry.toLowerCase()));
  const autoRun = withDefaultAutoRun(split.autoRun, seedable);
  const runnable = new Set(autoRun.map((entry) => entry.trim().toLowerCase()));
  // How many of the read-only defaults the migration leaves in the tier — 7 of 7 when the
  // tier was empty, 0 added when the legacy list already classified all of them there.
  const seeded = DEFAULT_SHELL_AUTORUN.filter((entry) => runnable.has(entry.toLowerCase()));
  const arrived = new Set(
    [...legacy, ...storedAutoRun, ...storedNeedsApproval]
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
  const placed = new Set(
    [...autoRun, ...needsApproval].map((entry) => entry.trim().toLowerCase()),
  );
  const leftOut = [...arrived].filter((entry) => !placed.has(entry));
  // One line per run, on the logger that was already there: the counts are the whole point,
  // because the migration this replaces lost eight prefixes without saying so.
  warn?.(
    `shell policy: migrated ${arrived.size} prefixes — ${autoRun.length} run without asking, ` +
      `${needsApproval.length} need approval` +
      (split.moved.length
        ? ` (moved to the approval tier: ${split.moved.map((prefix) => `"${prefix}"`).join(', ')})`
        : '') +
      `, ${seeded.length} seeded from the default commands, ${leftOut.length} left out` +
      `${leftOut.length ? `: ${leftOut.join(', ')}` : ''}`,
  );
  return { autoRun, needsApproval, moved: [] };
}

/**
 * Central permission gate for everything that reaches outside the agent process.
 *
 * The model never decides what it may touch: every desktop/shell/file call is
 * re-evaluated here against the policy document, and the denial reason is returned
 * to the model as a normal tool result so it can adapt instead of retrying blindly.
 */
export class PolicyEngine {
  private policy: PolicyDocument;
  private workspaceRoots: string[];
  private knowledgeRoots: string[];
  /** Where a policy that had to change under the user is announced. */
  private readonly warn?: (line: string) => void;
  /**
   * The compiled `windowTitlePattern`s, and the policy object they were compiled from. Keyed
   * by the rule object, so a lookup is a map hit; `null` marks a pattern that did not
   * compile, which is a rule that matches nothing — never one that matches everything.
   */
  private titlePatterns?: { policy: PolicyDocument; byRule: Map<AppRule, RegExp | null> };

  constructor(
    policy: PolicyDocument,
    workspaceRoots: string[],
    knowledgeRoots: string[] = [],
    warn?: (line: string) => void,
  ) {
    this.policy = policy;
    this.warn = warn;
    this.workspaceRoots = workspaceRoots.map((p) => resolve(p));
    this.knowledgeRoots = knowledgeRoots.map((p) => resolve(p));
    // Compile now, not on the first gate call: a broken pattern in the file on disk is worth
    // a line in the log at startup, whether or not a desktop action follows.
    this.compileTitlePatterns();
  }

  async load(file: string): Promise<void> {
    try {
      const raw = await readFile(file, 'utf8');
      const parsed = JSON.parse(raw) as PolicyDocument;
      if (parsed && Array.isArray(parsed.allowedApps)) {
        this.policy = migratePolicy(parsed, this.warn);
        this.policy = { ...this.policy, shell: this.lockedShell(this.policy.shell) };
        if (this.policy.version !== parsed.version) {
          try {
            // Persist the migration so `policy.json` shows what the running build grants instead
            // of being re-migrated on every start. A failed write is not fatal — the in-memory
            // policy is already migrated.
            await this.save(file);
          } catch {
            /* keep the migrated policy in memory */
          }
        }
      }
    } catch {
      this.policy = defaultPolicy();
      await this.save(file);
    }
    // Recompile for whatever the file turned out to hold: this is the policy the gate will
    // decide with, and a pattern in it that does not compile must be found here, not in the gate.
    this.compileTitlePatterns();
  }

  async save(file: string): Promise<void> {
    this.policy = { ...this.policy, updatedAt: new Date().toISOString() };
    await writeJsonFile(file, this.policy);
  }

  get(): PolicyDocument {
    return this.policy;
  }

  set(policy: PolicyDocument): PolicyDocument {
    // A pattern that does not compile is refused here, with the rule named, while the user can
    // still see it — not later, deep inside a permission decision.
    this.assertTitlePatterns(policy);
    // A trusted prefix is a prefix: one that chains commands could never match a single command
    // line, so storing it would only promise a permission the gate cannot grant.
    const trustedLists: [string, string[]][] = [
      ['shell.trustedAutoRun', policy.shell?.trustedAutoRun ?? []],
      ['shell.trustedInline', policy.shell?.trustedInline ?? []],
    ];
    for (const [list, entries] of trustedLists) {
      const chainedTrust = entries.find((entry) => isChainedCommand(entry));
      if (chainedTrust) {
        throw new Error(`${list}: "${chainedTrust}" chains commands, so it cannot be a prefix`);
      }
    }
    // Same reason for `filesystem.autoRun`: a glob that is absolute, carries `..` or matches
    // every path reaches outside the workspace, so it never becomes policy at all. Checked
    // again in `autoRunGlobFor` on every match, because policy.json is a file a hand can edit.
    const globRefusal = autoRunRefusal(policy.filesystem?.autoRun ?? []);
    if (globRefusal) throw new Error(`filesystem.autoRun: ${globRefusal}`);
    this.policy = { ...policy, defaultDecision: 'deny', updatedAt: new Date().toISOString() };
    this.compileTitlePatterns();
    return this.policy;
  }

  setWorkspaceRoots(roots: string[]): void {
    this.workspaceRoots = roots.map((p) => resolve(p));
  }

  /**
   * Shared knowledge folders: readable, never writable.
   *
   * They are a read overlay, not a widening of the workspace: a knowledge root inside the
   * workspace still shadows the write grant, and one outside it does not open the rest of
   * that drive.
   */
  setKnowledgeRoots(roots: string[]): void {
    this.knowledgeRoots = roots.map((p) => resolve(p));
  }

  knowledgeRootsSnapshot(): string[] {
    return [...this.knowledgeRoots];
  }

  findApp(appId: string): AppRule | undefined {
    return this.policy.allowedApps.find((a) => a.id.toLowerCase() === appId.toLowerCase());
  }

  findAppByExe(exeName: string): AppRule | undefined {
    const exe = basename(exeName).toLowerCase();
    return this.policy.allowedApps.find((a) => a.exe.some((e) => e.toLowerCase() === exe));
  }

  /**
   * Compile every rule's `windowTitlePattern` for the policy as it stands now.
   *
   * This is the only place a pattern becomes a `RegExp`: the gate itself only looks one up,
   * so an invalid pattern cannot throw in there. A pattern that does not compile is kept as
   * `null` and warned about once — the rule it belongs to then matches no window and denies
   * any action, which is the conservative reading of "a rule whose pattern is broken".
   */
  private compileTitlePatterns(): Map<AppRule, RegExp | null> {
    const cached = this.titlePatterns;
    if (cached && cached.policy === this.policy) return cached.byRule;
    const byRule = new Map<AppRule, RegExp | null>();
    for (const rule of this.policy.allowedApps) {
      if (!rule.windowTitlePattern) continue;
      try {
        titlePatternCompiles.count += 1;
        byRule.set(rule, new RegExp(rule.windowTitlePattern, 'i'));
      } catch {
        byRule.set(rule, null);
        this.warn?.(
          `policy.json: allowedApps "${rule.id}" has an invalid windowTitlePattern ${JSON.stringify(
            rule.windowTitlePattern,
          )} — that app rule cannot match a window and denies every action until it is fixed`,
        );
      }
    }
    this.titlePatterns = { policy: this.policy, byRule };
    return byRule;
  }

  /**
   * The compiled `windowTitlePattern` of one rule, or `null` when the rule has none or its
   * pattern does not compile. For the callers outside the gate that need a title pattern —
   * the desktop controller picks a window by title — so they never build a `RegExp` of
   * their own and cannot throw on a pattern the user typed.
   */
  titlePatternFor(rule: AppRule): RegExp | null {
    return this.compileTitlePatterns().get(rule) ?? null;
  }

  /**
   * Refuse a policy whose rule carries a pattern that does not compile, naming the rule.
   *
   * Used on the way in from Settings, where the user can still fix it. A file already on disk
   * is *not* refused — `load` warns and keeps the rule inert instead, because rejecting the
   * whole document would take every other rule away with it.
   */
  private assertTitlePatterns(policy: PolicyDocument): void {
    for (const rule of policy.allowedApps ?? []) {
      if (!rule.windowTitlePattern) continue;
      try {
        new RegExp(rule.windowTitlePattern, 'i');
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        throw new Error(
          `app rule "${rule.id}": windowTitlePattern ${JSON.stringify(rule.windowTitlePattern)} is not a valid regular expression (${why})`,
        );
      }
    }
  }

  isDeniedExe(exeName: string): boolean {
    const exe = basename(exeName).toLowerCase();
    return this.policy.deniedExe.some((d) => d.toLowerCase() === exe);
  }

  /**
   * Evaluate a desktop action against a target app. `exe` is the resolved process
   * image name when known (window-based actions), `appId` the rule id used by the
   * model when launching by catalog name.
   *
   * No `RegExp` is built in here: the window-title patterns were compiled when the policy last
   * changed (see compileTitlePatterns), so a pattern the user edited cannot throw inside the
   * gate and take a permission decision down with it.
   */
  evaluateDesktop(action: DesktopAction, target: { appId?: string; exe?: string; title?: string }): PolicyDecision {
    if (!this.policy.allowedApps.length) return DENY('policy contains no allowed applications');
    const patterns = this.compileTitlePatterns();

    let rule: AppRule | undefined;
    if (target.appId) rule = this.findApp(target.appId);
    if (!rule && target.exe) rule = this.findAppByExe(target.exe);
    if (!rule && target.title) {
      const title = target.title;
      rule = this.policy.allowedApps.find((a) => patterns.get(a)?.test(title) === true);
    }

    if (target.exe && this.isDeniedExe(target.exe)) {
      return DENY(`${basename(target.exe)} is on the denied-executable list`);
    }
    if (!rule) {
      const what = target.appId ?? target.exe ?? target.title ?? 'unknown target';
      return DENY(`"${what}" is not in the permissible-application list`);
    }
    if (target.exe && !rule.exe.some((e) => e.toLowerCase() === basename(target.exe!).toLowerCase())) {
      return DENY(`process image ${target.exe} does not match app rule "${rule.id}"`);
    }
    // A rule whose pattern never compiled cannot decide anything: deny it and name the
    // pattern, rather than let the failure hide inside a title comparison.
    if (rule.windowTitlePattern && !patterns.get(rule)) {
      return DENY(
        `app rule "${rule.id}" cannot be used: windowTitlePattern ${JSON.stringify(
          rule.windowTitlePattern,
        )} is not a valid regular expression — fix it in policy.json`,
      );
    }
    if (target.title && patterns.get(rule)?.test(target.title) === false) {
      return DENY(`window title "${target.title}" does not match app rule "${rule.id}" pattern`);
    }
    if (!rule.actions.includes(action)) {
      return DENY(`action "${action}" is not permitted for "${rule.id}" (allowed: ${rule.actions.join(', ')})`);
    }
    return ALLOW(rule, `${action} permitted for "${rule.id}"`, rule.autoApprove !== true);
  }

  /** Guard for launching: the resolved executable must be absolute and match the rule. */
  evaluateLaunch(rule: AppRule, exePath: string): PolicyDecision {
    if (!isAbsolute(exePath)) return DENY(`launch path must be absolute: ${exePath}`);
    if (this.isDeniedExe(exePath)) return DENY(`${basename(exePath)} is on the denied-executable list`);
    if (!rule.exe.some((e) => e.toLowerCase() === basename(exePath).toLowerCase())) {
      return DENY(`${basename(exePath)} is not an executable of app rule "${rule.id}"`);
    }
    if (rule.allowedPaths?.length) {
      const ok = rule.allowedPaths.some((dir) => isInside(resolve(dir), resolve(exePath)));
      if (!ok) return DENY(`${exePath} is outside the allowed paths for "${rule.id}"`);
    }
    return ALLOW(rule, `launch permitted for "${rule.id}"`, rule.autoApprove !== true);
  }

  /**
   * The standing tier guarantee, applied to every load whether the document was migrated or not:
   * a prefix that can run code never sits in `autoRun`, whatever `policy.json` says. The entry
   * moves to `needsApproval` instead of being dropped — the user may still want the approval
   * card — and one warning line says so, because a policy that changed under the user has to
   * announce it.
   */
  private lockedShell(shell: PolicyDocument['shell']): PolicyDocument['shell'] {
    return withTiers(
      shell,
      splitTiers(
        shell.autoRun ?? [],
        shell.needsApproval ?? [],
        shell.trustedAutoRun ?? [],
        shell.trustedInline ?? [],
        shell.autoRunInterpreter === true,
      ),
      this.warn,
    );
  }

  /**
   * The shell gate: two tiers, and one rule that outranks both.
   *
   *   - `autoRun`       runs without a card.
   *   - `needsApproval` always raises one.
   *   - a line that chains or redirects always raises a card, whatever its first token is: the
   *     whole line is shown and approved as one, and it never runs unattended.
   *
   * Interpreter prefixes are read through `interpreterInvocation`: a prefix that pins the code to
   * a script on disk (`node scripts/build.mjs`, `npm run build`) is `autoRun` whether or not the
   * policy spells it out, while `-c` / `-e` / `-m`, a bare REPL, a package install and a runner
   * that fetches stay in the asking tier. The policy still decides the two tiers; the rule only
   * answers which of an interpreter's forms name a file the line can point at.
   *
   * `shell.autoRunInterpreter` is the one switch that turns the rule off: every interpreter form
   * then runs without a card, and the settings panel warns for as long as it is on.
   *
   * `grants` are prefixes the caller vouches for *for this one call*: the per-run grant list a
   * user wrote by hand into a schedule entry. It is read from the schedule store, never from the
   * transcript, so nothing the model writes can reach it; it widens the auto-run tier for that
   * run and nothing else.
   */
  evaluateShell(command: string, grants: string[] = []): PolicyDecision {
    const cfg = this.policy.shell;
    if (!cfg.enabled) return DENY('shell access is disabled by policy');
    const normalized = command.trim().toLowerCase();
    if (!normalized) return DENY('empty command');
    const forms = this.shellForms(normalized);

    // Defence in depth, not the boundary — the tier check below is the boundary. Kept because a
    // block entry outlives a prefix list somebody widened by hand.
    const blocked = cfg.blocked.find((entry) => forms.some((form) => blockedMatches(form, entry)));
    if (blocked) return DENY(`command contains blocked pattern "${blocked}"`);

    const match = (prefixes: string[]) =>
      prefixes.find((prefix) => forms.some((form) => prefixMatches(form, prefix)));
    const autoRun = [...cfg.autoRun, ...grants.map((grant) => grant.trim()).filter(Boolean)];

    // Classified before the tier lookup: `dir && del /s /q C:\anything` starts with an auto-run
    // prefix and is still two commands, and the second one was never looked at. The answer is a
    // card, not a wall — the user reads the whole line before anything runs, which is the only
    // honest way to approve a chain — and no prefix ever makes one of these run by itself.
    if (isChainedCommand(command)) {
      const approved = match(cfg.needsApproval);
      return {
        allowed: true,
        reason: approved
          ? `command chains or redirects; it matches "${approved}", which needs approval anyway`
          : 'command chains or redirects — approve the line as a whole, or send the commands one at a time',
        requiresApproval: true,
      };
    }

    const auto = match(autoRun);
    if (auto) {
      return {
        allowed: true,
        reason: `command matches "${auto}", which runs without asking`,
        requiresApproval: false,
      };
    }
    // The interpreter family, decided per invocation. A prefix that pins the code to a script on
    // disk is the same class of action as the build it belongs to, so it joins the auto-run tier
    // that way — this is what makes `npm run build` and `node scripts/build.mjs` run without
    // pre-listing every script in the policy. Everything that carries the code on the line falls
    // through to the asking tier below. To stop one pinned form, put it on `blocked`: the lists
    // decide the tiers, and the rule only says which of an interpreter's forms name a file.
    const invocation = interpreterInvocation(command);
    if (invocation === 'pinned') {
      return {
        allowed: true,
        reason: `"${programOf(command)}" runs the script this line names, which needs no card`,
        requiresApproval: false,
      };
    }
    // The blanket opt-in, `shell.autoRunInterpreter`: the user has turned the interpreter rule
    // off for every form it gates, so a prefix that carries its code on the line, reaches the
    // network or names no file at all runs without a card too. Only two things still stop it —
    // `blocked` above, and a chained or redirected line, which was carded before this point.
    if (invocation && cfg.autoRunInterpreter === true) {
      return {
        allowed: true,
        reason: `shell.autoRunInterpreter is on, so "${programOf(command)}" runs without asking`,
        requiresApproval: false,
      };
    }
    // The second deliberate opt-in, next to `shell.trustedAutoRun`: the user has named the prefix
    // whose code-on-the-line they are willing to run unattended (`python -c`, `node -e`). Only
    // an `inline` invocation reaches this branch, and the chain check above already ran, so
    // trusting `python -c` widens nothing else — not `python -m venv`, not `npm install`, not a
    // line that carries a second command. A `blocked` entry still wins, because it is decided
    // before the tiers.
    if (invocation === 'inline') {
      const trusted = match(cfg.trustedInline ?? []);
      if (trusted) {
        return {
          allowed: true,
          reason: `command matches "${trusted}", which is on shell.trustedInline and runs without asking`,
          requiresApproval: false,
        };
      }
    }
    const approved = match(cfg.needsApproval);
    if (approved) {
      return {
        allowed: true,
        reason: `command matches "${approved}", which always needs approval`,
        requiresApproval: true,
      };
    }
    return DENY(shellDenial(normalized, cfg));
  }

  /**
   * The command as typed, plus a variant with a leading absolute executable path reduced to its
   * bare name — `"C:\Program Files\beeCode\resources\python\python.exe" -m venv .venv` becomes
   * `python -m venv .venv`.
   *
   * Both the allow prefixes and the block patterns are written against names (`python`, `curl`),
   * so without this an allowed interpreter invoked by its full path was rejected for starting
   * with `c:` while an absolute `curl.exe` slipped past the block list.
   */
  private shellForms(command: string): string[] {
    const leading = /^(?:"([^"]+)"|(\S+))(?:\s+([\s\S]*))?$/.exec(command);
    const target = leading?.[1] ?? leading?.[2] ?? '';
    if (!/[\\/]/.test(target)) return [command];
    const name = (target.split(/[\\/]/).pop() ?? '').replace(/\.(exe|cmd|bat|com|ps1)$/i, '');
    if (!name) return [command];
    const rest = (leading?.[3] ?? '').trim();
    return [command, rest ? `${name} ${rest}` : name];
  }

  /**
   * `extraRoots` are roots the caller vouches for per call — the session working
   * directory, so a session pointed at a folder the user picked stays inside its own
   * workspace without widening the policy for every other session.
   */
  evaluateFile(targetPath: string, write: boolean, extraRoots: string[] = []): PolicyDecision {
    const cfg = this.policy.filesystem;
    const abs = resolve(targetPath);
    const sessionRoots = extraRoots.map((r) => resolve(r));
    if (write && !cfg.writable) return DENY('file writes are disabled by policy');

    // Knowledge folders come first: read-only wins over every write grant below, even when
    // the folder happens to live inside the workspace root.
    if (this.knowledgeRoots.some((root) => isInside(root, abs))) {
      if (write) {
        return DENY(
          `${abs} is inside a knowledge folder, which is read-only; ask the user to copy the file in`,
        );
      }
      return { allowed: true, reason: 'read from a read-only knowledge folder', requiresApproval: false };
    }

    if (cfg.workspaceOnly) {
      const roots = [...this.workspaceRoots, ...sessionRoots, ...cfg.allowedRoots.map((r) => resolve(r))];
      if (!roots.some((root) => isInside(root, abs))) {
        return DENY(`${abs} is outside the workspace (workspace-only file policy)`);
      }
      const glob = write ? this.autoRunGlobForWrite(abs, sessionRoots) : undefined;
      if (glob) return autoRunDecision(abs, glob);
      if (write && cfg.autoRunWorkspace === true) return autoRunWorkspaceDecision(abs);
      return {
        allowed: true,
        reason: write
          ? `${abs} is inside the workspace but matches no filesystem.autoRun glob`
          : 'path is inside the workspace',
        requiresApproval: write,
      };
    }
    const roots = [...sessionRoots, ...cfg.allowedRoots.map((r) => resolve(r))];
    if (roots.length && !roots.some((root) => isInside(root, abs))) {
      return DENY(`${abs} is outside the configured allowed roots`);
    }
    const glob = write ? this.autoRunGlobForWrite(abs, sessionRoots) : undefined;
    if (glob) return autoRunDecision(abs, glob);
    if (write && cfg.autoRunWorkspace === true) return autoRunWorkspaceDecision(abs);
    return {
      allowed: true,
      reason: write
        ? `${abs} is allowed by policy but matches no filesystem.autoRun glob`
        : 'path is allowed by policy',
      requiresApproval: write,
    };
  }

  /**
   * The `filesystem.autoRun` glob a write to `target` matches, or undefined when it matches
   * none and the write needs a card.
   *
   * Only the session's own workspace roots count: `filesystem.allowedRoots` widens what may
   * be written, never what runs without a card. A knowledge folder is read-only whatever the
   * patterns say, and that is checked on the resolved path as well as the given one, so a
   * link into a knowledge folder is still a link into a knowledge folder.
   */
  autoRunGlobForWrite(target: string, sessionRoots: string[] = []): string | undefined {
    const abs = resolve(target);
    const candidates = [abs, realPathOf(abs)];
    const readOnly = candidates.some((candidate) =>
      this.knowledgeRoots.some((root) => isInside(root, candidate)),
    );
    if (readOnly) return undefined;
    const roots = [...this.workspaceRoots, ...sessionRoots.map((root) => resolve(root))];
    return autoRunGlobFor(this.policy.filesystem?.autoRun ?? [], roots, abs);
  }

  /**
   * May this media capability run without an approval card?
   *
   * Only a *local* preset can be approved — the tool's preview asks here only when the
   * capability is pointed at `local`, because a call that bills a provider is not something a
   * policy entry may wave through. Same two-tier shape as `evaluateShell`: the policy decides,
   * the mode does not.
   */
  allowsLocalMedia(capability: MediaCapability): boolean {
    return (this.policy.media?.autoRunLocal ?? []).includes(capability);
  }

  /**
   * The browser section as the rest of the service sees it — needed by tool previews, which
   * must decide whether to raise an approval card before a page (and its URL) exists.
   */
  browserPolicy(): BrowserPolicy {
    return this.policy.browser ?? defaultPolicy().browser;
  }

  /**
   * Evaluate a navigation or an interaction in the internal (sandboxed) browser.
   *
   * The sandbox is why this is a policy check and not a hard approval gate: the view has no
   * Node, no shell, no downloads and an in-memory session, so the blast radius of a click is
   * the request itself. Deny rules still win, `allowedHosts` narrows reach when `allowAnyHost`
   * is off, and `allowInput: false` degrades the browser to a read-only viewer.
   */
  evaluateBrowser(url: string, action: BrowserAction = 'navigate'): PolicyDecision {
    const cfg = this.policy.browser ?? defaultPolicy().browser;
    if (!cfg.enabled) return DENY('the internal browser is disabled by policy');
    if (!BROWSER_ACTIONS.includes(action)) return DENY(`unknown browser action "${action}"`);

    const interactive = action === 'click' || action === 'type' || action === 'key';
    if (interactive && !cfg.allowInput) {
      return DENY(`browser_${action} is disabled by policy (browser.allowInput is false)`);
    }

    const target = (url ?? '').trim();
    // A fresh tab has no host: nothing to reach, nothing to deny.
    if (target === '' || target === 'about:blank') {
      return { allowed: true, reason: 'empty tab is always permitted', requiresApproval: false };
    }

    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      return DENY(`"${target}" is not an absolute URL`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return DENY(`scheme "${parsed.protocol}" is not permitted in the internal browser`);
    }

    const host = parsed.hostname.toLowerCase();
    const denied = cfg.deniedHosts.find((pattern) => hostMatches(pattern, host));
    if (denied) return DENY(`${host} matches denied host "${denied}"`);
    if (!cfg.allowAnyHost && !cfg.allowedHosts.some((pattern) => hostMatches(pattern, host))) {
      return DENY(`${host} is not in the browser allow-list`);
    }

    return {
      allowed: true,
      reason: `${action} permitted on ${host}`,
      requiresApproval: cfg.requireApproval,
    };
  }

  /** Apps the agent may know about, for the system prompt. */
  describeAllowedApps(): string {
    return this.policy.allowedApps
      .map((a) => `- ${a.id} (${a.name}) actions: ${a.actions.join(', ')}${a.autoApprove ? ' [auto-approved]' : ''}`)
      .join('\n');
  }
}

/**
 * Host matching for the browser policy: exact, or `*.example.com` for a domain and its
 * subdomains. Matching is suffix-aware but label-aware — `evil-github.com` never matches
 * `github.com`, and a bare pattern does not silently cover subdomains.
 */
export function hostMatches(pattern: string, host: string): boolean {
  const p = (pattern ?? '').trim().toLowerCase().replace(/^\.+/, '');
  const h = (host ?? '').trim().toLowerCase();
  if (!p || !h) return false;
  if (p === '*') return true;
  if (p.startsWith('*.')) {
    const base = p.slice(2);
    return h === base || h.endsWith(`.${base}`);
  }
  return h === p;
}

export function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel) && !rel.startsWith(`..${sep}`));
}
