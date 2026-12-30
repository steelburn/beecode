import { createHash } from 'node:crypto';
import { DESKTOP_ACTIONS } from '../../shared/protocol';
import type {
  DesktopAction,
  HousekeepingChange,
  HousekeepingDismissal,
  HousekeepingSignal,
  HousekeepingSuggestion,
  PolicyDocument,
} from '../../shared/protocol';
import { tierForPrefix } from '../../shared/shellPolicy';
import type { HousekeepingDigest } from './collect';

/**
 * Turns signals into the suggestions the panel shows — offline, deterministically.
 *
 * The rule that keeps this safe: `changeFor` copies every value in a change verbatim out of a
 * signal, and a signal's values are copied out of the audit trail. The model later only
 * decides which of these suggestions to front-load and how to word them, so nothing it says
 * can introduce an allow-list entry that no audit line ever justified.
 */

/** How many suggestions the panel is asked to show; the rest are counted, not listed. */
export const MAX_SUGGESTIONS = 8;

export interface BuildInput {
  digest: HousekeepingDigest;
  /** Prior dismissals — twice on the same change and it stays gone. */
  dismissals?: HousekeepingDismissal[];
  /** Ids the user already applied; never offered again. */
  applied?: string[];
  now?: Date;
}

export interface BuildResult {
  suggestions: HousekeepingSuggestion[];
  /** Signals that mapped to a change already applied or dismissed for good. */
  suppressed: number;
  /** Dismissed twice: not proposed, but kept so the panel can offer a way back to it. */
  buried: HousekeepingSuggestion[];
}

interface Candidate {
  suggestion: HousekeepingSuggestion;
  weight: number;
  /** The signals behind the row, so the wording can count the whole family. */
  sources: HousekeepingSignal[];
}

/**
 * One row can be backed by several signals: a family refused twice over and once bare is a
 * `workaround` and a `policy-denied`, and both justify the same entry. The wording counts the
 * family — the sum, not the first bucket that happened to open the row.
 */
function combine(signals: HousekeepingSignal[]): HousekeepingSignal {
  const base = signals[0];
  if (!base || signals.length === 1) return base as HousekeepingSignal;
  const prefix = signals.find((signal) => signal.prefix)?.prefix;
  const refusal =
    signals.find((signal) => signal.refusal === 'prefix')?.refusal ??
    signals.find((signal) => signal.refusal)?.refusal;
  const substitute = signals.find((signal) => signal.substitute)?.substitute;
  const variants = Math.max(...signals.map((signal) => signal.variants ?? 1));
  return {
    ...base,
    // A detour is the stronger evidence, so a family with one is worded as a workaround even
    // when the bucket that opened the row was a bare refusal.
    kind: substitute ? 'workaround' : base.kind,
    count: signals.reduce((total, signal) => total + signal.count, 0),
    sessionCount: Math.max(...signals.map((signal) => signal.sessionCount)),
    firstSeen: signals.reduce((at, signal) => earlier(at, signal.firstSeen), base.firstSeen),
    lastSeen: signals.reduce((at, signal) => later(at, signal.lastSeen), base.lastSeen),
    ...(prefix ? { prefix } : {}),
    ...(refusal ? { refusal } : {}),
    ...(substitute ? { substitute } : {}),
    ...(variants > 1 ? { variants } : {}),
  };
}

export function buildSuggestions(input: BuildInput): BuildResult {
  const { digest } = input;
  const dismissals = new Map((input.dismissals ?? []).map((entry) => [entry.id, entry]));
  const applied = new Set(input.applied ?? []);
  const now = input.now ?? new Date();

  const candidates = new Map<string, Candidate>();
  /** Dismissed twice — out of the proposals, but not out of sight. */
  const buriedCandidates = new Map<string, Candidate>();
  let suppressed = 0;

  for (const signal of digest.signals) {
    const change = changeFor(signal);
    // Prose-only signals have no change to identify them by, so they are grouped by what
    // they are about — otherwise "outlook keeps failing" would appear once per call site.
    const id = change ? changeId(change) : `prose:${signal.kind}:${signal.action ?? '-'}:${(signal.target ?? '').toLowerCase()}`;
    if (applied.has(id)) {
      suppressed += 1;
      continue;
    }
    const dismissal = dismissals.get(id);
    // Twice dismissed means the user has decided; a single dismissal is a nudge, and the
    // suggestion comes back marked so they can see it ignored them. A decision is still
    // kept in `buried` rather than dropped: the panel offers a way back and needs the row.
    const decided = !!dismissal && dismissal.count >= 2;
    if (decided) suppressed += 1;
    const bucket = decided ? buriedCandidates : candidates;

    const existing = bucket.get(id);
    if (existing) {
      existing.suggestion.signals.push(signal.id);
      existing.sources.push(signal);
      existing.suggestion.firstSeen = earlier(existing.suggestion.firstSeen, signal.firstSeen);
      existing.suggestion.lastSeen = later(existing.suggestion.lastSeen, signal.lastSeen);
      existing.weight += weightOf(signal, now);
      continue;
    }

    bucket.set(id, {
      suggestion: {
        id,
        signals: [signal.id],
        ...(change ? { change } : {}),
        title: titleFor(signal),
        rationale: rationaleFor(signal),
        firstSeen: signal.firstSeen,
        lastSeen: signal.lastSeen,
        ...(dismissal ? { reappeared: true } : {}),
        written: false,
      },
      weight: weightOf(signal, now),
      sources: [signal],
    });
  }

  // Reword the rows several signals landed on, now that the family is complete.
  for (const candidate of [...candidates.values(), ...buriedCandidates.values()]) {
    if (candidate.sources.length < 2) continue;
    const family = combine(candidate.sources);
    candidate.suggestion.title = titleFor(family);
    candidate.suggestion.rationale = rationaleFor(family);
  }

  // A row that carries a policy edit the user can approve takes a slot before a row that is
  // only context — the point of the panel is the edit, not the diagnosis.
  const actionable = (candidate: Candidate) => (candidate.suggestion.change ? 1 : 0);
  const ranked = [...candidates.values()].sort(
    (a, b) =>
      actionable(b) - actionable(a) ||
      b.weight - a.weight ||
      a.suggestion.id.localeCompare(b.suggestion.id),
  );
  const suggestions = ranked.slice(0, MAX_SUGGESTIONS).map((candidate) => candidate.suggestion);

  // Actionable rows come first, but a page of nothing else would hide the diagnoses — a
  // blocked pattern that keeps being refused is a finding too, so the loudest prose row keeps
  // the last slot instead of being crowded out entirely.
  const prose = ranked.find((candidate) => !candidate.suggestion.change);
  if (prose && suggestions.length === MAX_SUGGESTIONS && suggestions.every((row) => row.change)) {
    suggestions[suggestions.length - 1] = prose.suggestion;
  }

  // Buried rows are ranked the same way, so an undone one is not the last row listed.
  const buried = [...buriedCandidates.values()]
    .sort((a, b) => b.weight - a.weight || a.suggestion.id.localeCompare(b.suggestion.id))
    .slice(0, MAX_SUGGESTIONS)
    .map((candidate) => candidate.suggestion);

  return { suggestions, suppressed, buried };
}

/**
 * How much a signal is worth acting on: how often it happened, in how many sessions, and how
 * recently. A one-off from a month ago sinks below a daily grind from this week.
 */
export function weightOf(signal: HousekeepingSignal, now: Date): number {
  const ageDays = Math.max(0, (now.getTime() - Date.parse(signal.lastSeen || '')) / 86_400_000);
  const reach = 1 + Math.min(signal.sessionCount, 5) * 0.5;
  return (signal.count * reach) / (1 + ageDays / 14);
}

/** The policy edit a signal justifies, or `undefined` for a signal that is prose only. */
export function changeFor(signal: HousekeepingSignal): HousekeepingChange | undefined {
  const target = signal.target ?? '';
  if (!target) return undefined;
  switch (signal.kind) {
    case 'always-approved':
      if (signal.action === 'shell') return { kind: 'allow-command', command: target };
      if (signal.action === 'browser') return hostChange('allow-host', target);
      // Approving the same app every time is the definition of "stop asking me about this".
      return { kind: 'auto-approve-app', app: target };
    case 'workaround':
      if (signal.action === 'shell') return allowCommandFor(signal);
      if (signal.action === 'browser') return hostChange('allow-host', target);
      if (isDesktopAction(signal.action)) return { kind: 'allow-app-action', app: target, action: signal.action };
      return undefined;
    case 'stale-allow':
      if (signal.action === 'shell') return { kind: 'remove-command', command: target };
      if (signal.action === 'desktop') return { kind: 'remove-app-rule', app: target };
      if (signal.action === 'browser') return { kind: 'remove-host', host: target };
      return undefined;
    case 'policy-denied':
      // A refusal with nothing to fall back on names what is missing just as plainly as a
      // workaround does — provided an allow entry is what is missing, which is what
      // `refusal === 'prefix'` says outright. A blocked pattern is not repairable this way.
      return allowCommandFor(signal);
    default:
      // `failing-target` and `log-noise` are worth telling the user about, but there is no
      // policy edit that would fix them — the panel explains instead.
      return undefined;
  }
}

/**
 * The allow entry a refusal family justifies. Policy matches `allowedCommands` with
 * `startsWith`, so a family's prefix (`curl `) is a wildcard: one approval covers every
 * variant that was refused, instead of the exact line that happened to be denied today and
 * would have to be approved again tomorrow. A blocked-pattern refusal gets nothing — the
 * guard fires before the allow-list, so an entry could not help.
 */
function allowCommandFor(signal: HousekeepingSignal): HousekeepingChange | undefined {
  if (signal.action !== 'shell' || signal.refusal !== 'prefix' || !signal.prefix) return undefined;
  return { kind: 'allow-command', command: signal.prefix };
}

function hostChange(
  kind: 'allow-host',
  target: string,
): HousekeepingChange | undefined {
  const host = hostOf(target);
  return host ? { kind, host } : undefined;
}

export function hostOf(target: string): string | undefined {
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    return url.hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

function isDesktopAction(action: string | undefined): action is DesktopAction {
  return !!action && (DESKTOP_ACTIONS as string[]).includes(action);
}

/** Stable across runs: the same change always carries the same id, which is the key
 * dismissals and the applied list are recorded under. */
export function changeId(change: HousekeepingChange): string {
  const stable = Object.keys(change)
    .sort()
    .map((key) => `${key}=${String((change as unknown as Record<string, unknown>)[key])}`)
    .join('&');
  return createHash('sha1').update(stable).digest('hex').slice(0, 12);
}

/** The deterministic headline; the model may reword it, the offline run shows it as-is. */
function titleFor(signal: HousekeepingSignal): string {
  const target = clip(signal.target ?? '');
  switch (signal.kind) {
    case 'workaround':
      return signal.prefix
        ? `Allow any ${target} command — refused ${signal.count}×`
        : `Allow ${target} instead of working around it`;
    case 'always-approved':
      return `Stop asking about ${target}`;
    case 'stale-allow':
      return `Remove the unused allow for ${target}`;
    case 'policy-denied':
      if (signal.refusal === 'prefix') return `Allow any ${target} command — refused ${signal.count}×`;
      if (signal.refusal === 'blocked') return `${target} is blocked by policy — refused ${signal.count}×`;
      return `${target} was refused ${signal.count}×`;
    case 'failing-target':
      return `${target} keeps failing`;
    case 'log-noise':
      return `Repeated ${signal.action ?? 'warning'}: ${target}`;
    default:
      return target || signal.kind;
  }
}

function rationaleFor(signal: HousekeepingSignal): string {
  const sessions = signal.sessionCount;
  const where = sessions > 1 ? ` across ${sessions} sessions` : '';
  switch (signal.kind) {
    case 'workaround':
      return (
        `${signal.count}× the request was refused${where} and the agent fell back to ` +
        `${signal.substitute ?? 'another tool'}. Allowing it removes the detour.` +
        entryNote(signal)
      );
    case 'always-approved':
      return `You approved this ${signal.count}×${where} and never once had it standing — an allow removes the prompt.`;
    case 'stale-allow':
      return 'Nothing in the audit trail used this in the window, so it is permission you no longer need.';
    case 'policy-denied':
      return (
        `${signal.count}× refused${where} with nothing to fall back on — no allow-list entry ` +
        `covers it.${blockedNote(signal)}${entryNote(signal)}`
      );
    case 'failing-target':
      return `${signal.count}× failed${where}: the target is wrong, missing or unreachable.`;
    case 'log-noise':
      return `The same line repeated ${signal.count}× in the service log.`;
    default:
      return `${signal.count}×${where}.`;
  }
}

/**
 * Roots whose prefix entry grants arbitrary code rather than one command. The panel says so
 * out loud: a wildcard is what the user asked for, but they should see how wide it is.
 */
const BROAD_ROOTS = new Set([
  'node',
  'deno',
  'bun',
  'python',
  'python3',
  'py',
  'powershell',
  'pwsh',
  'cmd',
  'bash',
  'sh',
  'wsl',
  'cscript',
  'wscript',
  'mshta',
  'rundll32',
  'regsvr32',
  'certutil',
]);

/** What the entry actually grants — so a wildcard is never mistaken for the refused line. */
function entryNote(signal: HousekeepingSignal): string {
  // Only a prefix refusal is given an entry, so only that one explains what the entry grants.
  if (!signal.prefix || signal.refusal !== 'prefix') return '';
  const root = signal.prefix.trim();
  const variants =
    signal.variants && signal.variants > 1
      ? ` (${signal.variants} different commands were refused)`
      : '';
  const broad = BROAD_ROOTS.has(root.toLowerCase())
    ? ` Note that ${root} runs arbitrary commands, so this is a broad grant.`
    : '';
  return (
    ` The entry is the prefix \`${signal.prefix}\`, so it covers any ${root} command rather` +
    ` than the single line that was refused${variants} — the blocked-pattern list still ` +
    `applies.${broad}`
  );
}

/** A blocked pattern is a guard, not a gap: no allow entry can lift it, so say so. */
function blockedNote(signal: HousekeepingSignal): string {
  if (signal.refusal !== 'blocked') return '';
  return (
    ' It is on the blocked-pattern list, which fires before the allow-list is consulted, so no ' +
    'allow entry can lift it — this one is a deliberate guard.'
  );
}

function clip(text: string, max = 60): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function earlier(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  return a < b ? a : b;
}

function later(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

/* -------------------------------------------------------------- applying it */

export interface ApplyResult {
  policy: PolicyDocument;
  /** False when the policy already said this — a double click must not duplicate an entry. */
  changed: boolean;
  /** One line for the audit trail saying what was actually done. */
  summary: string;
}

/**
 * Apply one suggestion's change to a policy document. Pure: the caller persists the result
 * through the same path the Settings page uses, so the edit lands in the audit trail as a
 * policy change and can never bypass the policy store.
 *
 * Every branch is additive-or-removal of a value that came out of a signal — nothing here
 * invents an app rule, an executable or a path.
 */
export function applyChange(policy: PolicyDocument, change: HousekeepingChange): ApplyResult {
  switch (change.kind) {
    case 'allow-command': {
      // The tier comes from the classifier, not from the suggestion: however often the user
      // approved `node`, a prefix that can run code is never granted run-without-asking.
      const tier = tierForPrefix(
        change.command,
        policy.shell.trustedAutoRun ?? [],
        policy.shell.trustedInline ?? [],
        policy.shell.autoRunInterpreter === true,
      );
      const commands = policy.shell[tier];
      if (commands.some((entry) => sameText(entry, change.command))) return unchanged(policy, change);
      return {
        policy: { ...policy, shell: { ...policy.shell, [tier]: [...commands, change.command] } },
        changed: true,
        summary:
          tier === 'autoRun'
            ? `added \`${change.command}\` to the run-without-asking list`
            : `added \`${change.command}\` to the approval list`,
      };
    }
    case 'allow-host': {
      const hosts = policy.browser.allowedHosts;
      if (hosts.some((entry) => entry.toLowerCase() === change.host.toLowerCase())) {
        return unchanged(policy, change);
      }
      return {
        policy: { ...policy, browser: { ...policy.browser, allowedHosts: [...hosts, change.host] } },
        changed: true,
        summary: `allowed the browser host \`${change.host}\``,
      };
    }
    case 'allow-app-action': {
      const rule = policy.allowedApps.find((entry) => entry.id === change.app);
      if (!rule) return unchanged(policy, change);
      if (rule.actions.includes(change.action)) return unchanged(policy, change);
      return {
        policy: {
          ...policy,
          allowedApps: policy.allowedApps.map((entry) =>
            entry.id === change.app ? { ...entry, actions: [...entry.actions, change.action] } : entry,
          ),
        },
        changed: true,
        summary: `allowed \`${change.action}\` on \`${change.app}\``,
      };
    }
    case 'auto-approve-app': {
      const rule = policy.allowedApps.find((entry) => entry.id === change.app);
      if (!rule || rule.autoApprove === true) return unchanged(policy, change);
      return {
        policy: {
          ...policy,
          allowedApps: policy.allowedApps.map((entry) =>
            entry.id === change.app ? { ...entry, autoApprove: true } : entry,
          ),
        },
        changed: true,
        summary: `stopped asking for approval on \`${change.app}\``,
      };
    }
    case 'remove-command': {
      // Both tiers: a prefix the user wants gone goes, whichever list it sits in.
      const autoRun = policy.shell.autoRun.filter((entry) => !sameText(entry, change.command));
      const needsApproval = policy.shell.needsApproval.filter((entry) => !sameText(entry, change.command));
      if (
        autoRun.length === policy.shell.autoRun.length &&
        needsApproval.length === policy.shell.needsApproval.length
      ) {
        return unchanged(policy, change);
      }
      return {
        policy: { ...policy, shell: { ...policy.shell, autoRun, needsApproval } },
        changed: true,
        summary: `removed \`${change.command}\` from the shell allow-list`,
      };
    }
    case 'remove-app-rule': {
      const kept = policy.allowedApps.filter((entry) => entry.id !== change.app);
      if (kept.length === policy.allowedApps.length) return unchanged(policy, change);
      return {
        policy: { ...policy, allowedApps: kept },
        changed: true,
        summary: `removed the app rule \`${change.app}\``,
      };
    }
    case 'remove-host': {
      const kept = policy.browser.allowedHosts.filter(
        (entry) => entry.toLowerCase() !== change.host.toLowerCase(),
      );
      if (kept.length === policy.browser.allowedHosts.length) return unchanged(policy, change);
      return {
        policy: { ...policy, browser: { ...policy.browser, allowedHosts: kept } },
        changed: true,
        summary: `removed the browser host \`${change.host}\``,
      };
    }
    default:
      return unchanged(policy, change);
  }
}

function unchanged(policy: PolicyDocument, change: HousekeepingChange): ApplyResult {
  return { policy, changed: false, summary: `no change needed for \`${change.kind}\`` };
}

/** Compare allow-list entries ignoring case and stray whitespace: `magick` and `magick ` are one entry. */
function sameText(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}
