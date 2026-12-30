import { createHash } from 'node:crypto';
import { defaultPolicy } from '../../shared/defaults';
import type {
  AuditEntry,
  HousekeepingEvidence,
  HousekeepingSessionRow,
  HousekeepingSignal,
  HousekeepingSignalKind,
  PolicyDocument,
  SessionSummary,
} from '../../shared/protocol';

/**
 * Turns the telemetry the app already keeps — the audit trail, the session index and the
 * service log — into `HousekeepingSignal`s.
 *
 * Nothing here guesses and nothing here calls a model: every signal is a count over lines
 * that really exist, and each keeps the lines it was counted from. The model (when there is
 * one) only ranks and rephrases this output, and `rules.ts` maps signals onto the closed set
 * of policy edits — so a hallucinated allow-list entry can never reach `policy.json`.
 *
 * Pure: the caller reads the files and passes them in, which is what makes it testable
 * against fixtures.
 */

/** How far back the audit signals look by default. */
export const DEFAULT_WINDOW_DAYS = 14;

/** A workaround only counts when the substitute came this soon after the refusal… */
const SUBSTITUTE_WINDOW_MS = 5 * 60 * 1000;
/** …and within this many tool calls in the same session. */
const SUBSTITUTE_MAX_STEPS = 3;
/** Evidence lines kept per signal — the panel expands to these. */
const MAX_EVIDENCE = 4;
/** A log line has to repeat this often before it is worth mentioning. */
const LOG_NOISE_MIN = 3;
/** `always-approved` needs this many approvals and zero plain allows to mean "always". */
const ALWAYS_APPROVED_MIN = 3;
/** The same target failing twice is a signal; once is a slip. */
const FAILING_MIN = 2;
/**
 * How often a command family has to be refused before it earns a recommendation. One refusal
 * is a correction — the agent tried, was told no and moved on. A workaround (refusal plus a
 * successful detour) is the costlier evidence, so one pair plus another refusal is enough;
 * a refusal with nothing to fall back on needs three before it reads as a trend.
 */
export const WORKAROUND_MIN = 2;
export const REFUSAL_MIN = 3;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface CollectInput {
  /** Audit entries, any order; the collector sorts and windows them itself. */
  audit: AuditEntry[];
  /** Session summaries (live and persisted, deduped by id). */
  sessions: SessionSummary[];
  /** Transcript size in bytes per session id. */
  sizes?: Record<string, number>;
  /** Raw `service.log` text; empty when unreadable. */
  logText?: string;
  /** The policy as it stands — `stale-allow` is computed against it. */
  policy: PolicyDocument;
  /** Wall clock; injected so tests are deterministic. */
  now?: Date;
  windowDays?: number;
  /** Sessions untouched for this long become archive candidates. */
  archiveAfterDays: number;
  /** Ids the archive must never touch (pinned, streaming, holding an open to-do). */
  protect?: Iterable<string>;
}

export interface HousekeepingDigest {
  windowStart: string;
  windowEnd: string;
  /** Audit lines inside the window — the denominator behind every count. */
  auditEntries: number;
  signals: HousekeepingSignal[];
  /** Sessions past `archiveAfterDays`, most recently used first. */
  archiveCandidates: HousekeepingSessionRow[];
  archiveBytes: number;
}

interface Bucket {
  kind: HousekeepingSignalKind;
  tool?: string;
  action?: string;
  target?: string;
  substitute?: string;
  /** Refusal families: the allow-list prefix that covers every variant of the family. */
  prefix?: string;
  /** Refusal families: why policy refused — see `refusalClass`. */
  refusal?: 'prefix' | 'blocked' | 'other';
  count: number;
  sessions: Set<string>;
  /** Refusal families: the distinct command lines counted into this bucket. */
  variants: Set<string>;
  firstSeen: string;
  lastSeen: string;
  evidence: HousekeepingEvidence[];
}

type Seed = Pick<
  Bucket,
  'kind' | 'tool' | 'action' | 'target' | 'substitute' | 'prefix' | 'refusal'
>;

export function collectDigest(input: CollectInput): HousekeepingDigest {
  const now = input.now ?? new Date();
  const windowDays = input.windowDays ?? DEFAULT_WINDOW_DAYS;
  const windowEnd = now.toISOString();
  const windowStart = new Date(now.getTime() - windowDays * DAY_MS).toISOString();

  const inWindow = input.audit
    .filter((entry) => typeof entry.at === 'string' && entry.at >= windowStart && entry.at <= windowEnd)
    .sort((a, b) => a.at.localeCompare(b.at));

  const buckets = new Map<string, Bucket>();

  collectRefusals(inWindow, buckets);
  collectFailures(inWindow, buckets);
  collectAlwaysApproved(inWindow, buckets);
  collectStaleAllow(inWindow, input.policy, buckets, windowStart, windowEnd);
  collectLogNoise(input.logText ?? '', buckets, windowStart, windowEnd);
  applyRefusalThreshold(buckets);

  const signals = [...buckets.values()].filter(worthSaying).map(toSignal).sort(byWeight);
  const { rows, bytes } = inventory(input, now);

  return {
    windowStart,
    windowEnd,
    auditEntries: inWindow.length,
    signals,
    archiveCandidates: rows,
    archiveBytes: bytes,
  };
}

/* ------------------------------------------------------------------ signals */

/**
 * The heart of it: a refusal the agent then worked around.
 *
 * A `denied` line followed — same session, within a few calls — by a *successful* different
 * tool is the agent paying the policy tax. That pair is the evidence for "add this to the
 * allow-list". A refusal with nothing to fall back on is only friction: `policy-denied`.
 */
function collectRefusals(entries: AuditEntry[], buckets: Map<string, Bucket>): void {
  const bySession = new Map<string, AuditEntry[]>();
  for (const entry of entries) {
    if (entry.outcome !== 'denied') continue;
    if (!entry.sessionId) {
      // Nothing to pair against: still a refusal worth counting, never a workaround.
      noteEntry(buckets, seedOf('policy-denied', entry), entry);
      continue;
    }
    const list = bySession.get(entry.sessionId) ?? [];
    list.push(entry);
    bySession.set(entry.sessionId, list);
  }
  if (!bySession.size) return;

  const perSession = new Map<string, AuditEntry[]>();
  for (const entry of entries) {
    if (!entry.sessionId) continue;
    const list = perSession.get(entry.sessionId) ?? [];
    list.push(entry);
    perSession.set(entry.sessionId, list);
  }

  for (const [sessionId, denials] of bySession) {
    const timeline = perSession.get(sessionId) ?? [];
    for (const denial of denials) {
      const at = timeline.indexOf(denial);
      const substitute = at < 0 ? undefined : findSubstitute(timeline, at);
      if (substitute) {
        noteEntry(
          buckets,
          refusalSeedOf('workaround', denial, substitute.tool ?? substitute.action),
          denial,
          substitute,
        );
      } else {
        noteEntry(buckets, refusalSeedOf('policy-denied', denial), denial);
      }
    }
  }
}

/** The first successful call after `index` that plainly did the same job another way. */
function findSubstitute(timeline: AuditEntry[], index: number): AuditEntry | undefined {
  const denial = timeline[index];
  if (!denial) return undefined;
  const started = Date.parse(denial.at);
  for (let step = 1; step <= SUBSTITUTE_MAX_STEPS; step += 1) {
    const next = timeline[index + step];
    if (!next) break;
    if (Date.parse(next.at) - started > SUBSTITUTE_WINDOW_MS) break;
    if (next.outcome !== 'allowed' && next.outcome !== 'approved') continue;
    if (next.tool && denial.tool && next.tool === denial.tool) continue;
    if (next.action === denial.action) continue;
    return next;
  }
  return undefined;
}

/** The same target failing over and over: a bad path, a missing exe, an unreachable host. */
function collectFailures(entries: AuditEntry[], buckets: Map<string, Bucket>): void {
  for (const entry of entries) {
    if (entry.outcome !== 'failed') continue;
    noteEntry(buckets, seedOf('failing-target', entry), entry);
  }
}

/**
 * `approved` every single time and never `allowed`: the user is confirming the same thing on
 * autopilot, which is what an allow-list entry (or an auto-approve) is for.
 */
function collectAlwaysApproved(entries: AuditEntry[], buckets: Map<string, Bucket>): void {
  interface Slot {
    seed: Seed;
    approvals: AuditEntry[];
    allowed: number;
  }
  const slots = new Map<string, Slot>();
  for (const entry of entries) {
    if (entry.outcome !== 'approved' && entry.outcome !== 'allowed') continue;
    const target = entry.app ?? entry.target;
    if (!target) continue;
    const key = `${entry.tool ?? ''}|${entry.action}|${target}`;
    const slot = slots.get(key) ?? {
      seed: { kind: 'always-approved', ...(entry.tool ? { tool: entry.tool } : {}), action: entry.action, target },
      approvals: [],
      allowed: 0,
    };
    if (entry.outcome === 'approved') slot.approvals.push(entry);
    else slot.allowed += 1;
    slots.set(key, slot);
  }
  for (const slot of slots.values()) {
    if (slot.allowed > 0 || slot.approvals.length < ALWAYS_APPROVED_MIN) continue;
    for (const entry of slot.approvals) noteEntry(buckets, slot.seed, entry);
  }
}

/**
 * The removal half: an allow-list entry nobody used in the window. That is permission the
 * user granted once and no longer needs, so the suggestion is to take it back. The entries
 * the shipped policy brings along are skipped — "you never used the notepad we offered" is
 * not a finding, and a report full of them is a report nobody reads.
 */
function collectStaleAllow(
  entries: AuditEntry[],
  policy: PolicyDocument,
  buckets: Map<string, Bucket>,
  windowStart: string,
  windowEnd: string,
): void {
  const defaults = defaultPolicy();
  // Both tiers: a shipped prefix the user never used is not a finding either way.
  const shippedCommands = new Set([...defaults.shell.autoRun, ...defaults.shell.needsApproval]);
  const shippedApps = new Set(defaults.allowedApps.map((rule) => rule.id));
  const shippedHosts = new Set(defaults.browser.allowedHosts);

  for (const command of [...policy.shell.autoRun, ...policy.shell.needsApproval]) {
    if (shippedCommands.has(command)) continue;
    const head = command.trim().toLowerCase().split(/\s+/)[0] ?? '';
    if (!head) continue;
    const used = entries.some(
      (entry) => entry.action === 'shell' && (entry.target ?? '').trim().toLowerCase().startsWith(head),
    );
    if (used) continue;
    noteIdle(buckets, { kind: 'stale-allow', action: 'shell', target: command }, windowStart, windowEnd);
  }

  for (const rule of policy.allowedApps) {
    if (shippedApps.has(rule.id)) continue;
    const used = entries.some((entry) => entry.app === rule.id || entry.target === rule.id);
    if (used) continue;
    noteIdle(buckets, { kind: 'stale-allow', action: 'desktop', target: rule.id }, windowStart, windowEnd);
  }

  for (const host of policy.browser.allowedHosts) {
    if (shippedHosts.has(host)) continue;
    const bare = host.replace(/^\*\./, '').toLowerCase();
    const used = entries.some(
      (entry) => entry.action === 'browser' && (entry.target ?? '').toLowerCase().includes(bare),
    );
    if (used) continue;
    noteIdle(buckets, { kind: 'stale-allow', action: 'browser', target: host }, windowStart, windowEnd);
  }
}

/** The same warning over and over in `service.log`: noise the user may want to silence. */
function collectLogNoise(
  logText: string,
  buckets: Map<string, Bucket>,
  windowStart: string,
  windowEnd: string,
): void {
  if (!logText) return;
  for (const raw of logText.split(/\r?\n/)) {
    const match = /^\[([^\]]+)\]\s+(warn|error)\s+(.*)$/.exec(raw.trim());
    if (!match) continue;
    const [, at, level, message] = match;
    const target = normalizeMessage(message ?? '');
    if (!target) continue;
    noteIdle(
      buckets,
      { kind: 'log-noise', action: level, target },
      at ?? windowStart,
      windowEnd,
      at ?? windowStart,
    );
  }
}

/** Mask the parts of a log line that differ every time, so repeats group together. */
export function normalizeMessage(message: string): string {
  return message
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, '<time>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/0x[0-9a-f]+/gi, '<hex>')
    .replace(/\b\d+\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/* ---------------------------------------------------------------- inventory */

function inventory(input: CollectInput, now: Date): { rows: HousekeepingSessionRow[]; bytes: number } {
  const protect = new Set(input.protect ?? []);
  const rows: HousekeepingSessionRow[] = [];
  for (const session of input.sessions) {
    if (protect.has(session.id)) continue;
    // `openedAt` is the honest "the user still cares" signal; a transcript written before the
    // field existed falls back to its last write.
    const last = session.openedAt ?? session.updatedAt;
    const idleDays = Math.floor((now.getTime() - Date.parse(last)) / DAY_MS);
    if (!Number.isFinite(idleDays) || idleDays < input.archiveAfterDays) continue;
    rows.push({
      id: session.id,
      title: session.title,
      ...(session.workspace ? { workspace: session.workspace } : {}),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      ...(session.openedAt ? { openedAt: session.openedAt } : {}),
      idleDays,
      messages: session.messageCount,
      bytes: input.sizes?.[session.id] ?? 0,
    });
  }
  rows.sort((a, b) => a.idleDays - b.idleDays || a.title.localeCompare(b.title));
  return { rows, bytes: rows.reduce((total, row) => total + (row.bytes ?? 0), 0) };
}

/**
 * Sum a refusal family over its workaround and no-fallback buckets and drop the families
 * below the threshold: a single refusal is a correction, not a recommendation.
 */
function applyRefusalThreshold(buckets: Map<string, Bucket>): void {
  const families = new Map<string, { total: number; workedAround: boolean }>();
  const isRefusal = (bucket: Bucket) =>
    bucket.kind === 'workaround' || bucket.kind === 'policy-denied';
  for (const bucket of buckets.values()) {
    if (!isRefusal(bucket) || !bucket.target) continue;
    const family = families.get(bucket.target) ?? { total: 0, workedAround: false };
    family.total += bucket.count;
    if (bucket.kind === 'workaround') family.workedAround = true;
    families.set(bucket.target, family);
  }
  for (const [key, bucket] of [...buckets]) {
    if (!isRefusal(bucket)) continue;
    const family = bucket.target ? families.get(bucket.target) : undefined;
    const min = family?.workedAround ? WORKAROUND_MIN : REFUSAL_MIN;
    if ((family?.total ?? 0) >= min) continue;
    buckets.delete(key);
  }
}

/**
 * Drop the signals a repetition threshold was set for — one failed call or one warning line
 * is noise, and a report that lists every single one is a report nobody reads.
 */
function worthSaying(bucket: Bucket): boolean {
  if (bucket.kind === 'log-noise') return bucket.count >= LOG_NOISE_MIN;
  if (bucket.kind === 'failing-target') return bucket.count >= FAILING_MIN;
  return true;
}

/* ------------------------------------------------------------------ plumbing */

/** Count one audit line into its bucket. */
function noteEntry(buckets: Map<string, Bucket>, seed: Seed, ...entries: AuditEntry[]): void {
  let bucket = buckets.get(bucketKey(seed));
  if (!bucket) {
    bucket = {
      ...seed,
      count: 0,
      sessions: new Set(),
      variants: new Set(),
      firstSeen: '',
      lastSeen: '',
      evidence: [],
    };
    buckets.set(bucketKey(seed), bucket);
  }
  bucket.count += 1;
  // A family counts the *different* commands it covers, and only the denied one counts: the
  // substitute is the detour, not the thing that was refused.
  const primary = entries[0];
  if (primary?.target && (bucket.kind === 'workaround' || bucket.kind === 'policy-denied')) {
    bucket.variants.add(primary.target);
  }
  for (const entry of entries) {
    if (entry.sessionId) bucket.sessions.add(entry.sessionId);
    if (!bucket.firstSeen || entry.at < bucket.firstSeen) bucket.firstSeen = entry.at;
    if (!bucket.lastSeen || entry.at > bucket.lastSeen) bucket.lastSeen = entry.at;
    if (bucket.evidence.length < MAX_EVIDENCE) bucket.evidence.push(evidenceOf(entry));
  }
}

/**
 * Count something the audit trail cannot timestamp on its own (a stale allow entry, a log
 * line that repeated in a window): the span is the window it was observed in.
 */
function noteIdle(
  buckets: Map<string, Bucket>,
  seed: Seed,
  firstSeen: string,
  lastSeen: string,
  at?: string,
): void {
  let bucket = buckets.get(bucketKey(seed));
  if (!bucket) {
    bucket = {
      ...seed,
      count: 0,
      sessions: new Set(),
      variants: new Set(),
      firstSeen,
      lastSeen,
      evidence: [],
    };
    buckets.set(bucketKey(seed), bucket);
  }
  bucket.count += 1;
  if (firstSeen && firstSeen < bucket.firstSeen) bucket.firstSeen = firstSeen;
  if (lastSeen && lastSeen > bucket.lastSeen) bucket.lastSeen = lastSeen;
  if (at && bucket.evidence.length < MAX_EVIDENCE) {
    bucket.evidence.push({
      at,
      ...(seed.action ? { action: seed.action } : {}),
      ...(seed.target ? { target: seed.target } : {}),
      outcome: 'failed',
    });
  }
}

/**
 * The program a shell command starts with, normalised so that `"C:\\…\\curl.exe" -sL`,
 * `curl -sL` and `CURL -I` are one family. Undefined when the line does not start with a
 * plain program name, which leaves that refusal on its exact target as before.
 */
export function commandRoot(target: string): string | undefined {
  const match = /^(?:"([^"]+)"|(\S+))/.exec(target.trim());
  const token = (match?.[1] ?? match?.[2] ?? '').split(/[\\/]/).pop() ?? '';
  const root = token.toLowerCase().replace(/\.(exe|cmd|bat|com)$/i, '');
  return /^[a-z0-9_][a-z0-9_.-]*$/.test(root) ? root : undefined;
}

/**
 * Why the policy refused, read off the reason it wrote into the audit line. Only a prefix
 * refusal can be repaired by an allow-list entry — a blocked pattern stays blocked whatever
 * the list says, so recommending an entry for it would be advice that cannot work.
 */
export function refusalClass(detail: string | undefined): 'prefix' | 'blocked' | 'other' {
  const text = (detail ?? '').toLowerCase();
  if (text.includes('does not start with an allowed prefix')) return 'prefix';
  if (text.includes('blocked pattern')) return 'blocked';
  return 'other';
}

/**
 * A refusal is counted per *command family*, never per audit line: asking for `curl -sL …`
 * and later `curl -I …` is the same permission asked twice, while the audit trail spells the
 * two as unrelated strings. The family is the program the line starts with, and the change it
 * supports is that program as a prefix — a wildcard entry, so one approval covers every later
 * invocation instead of the single line that happened to be refused today.
 */
function refusalSeedOf(kind: HousekeepingSignalKind, denial: AuditEntry, substitute?: string): Seed {
  const target = denial.app ?? denial.target;
  const root = denial.action === 'shell' && target ? commandRoot(target) : undefined;
  return {
    kind,
    ...(denial.tool ? { tool: denial.tool } : {}),
    ...(denial.action ? { action: denial.action } : {}),
    ...(target ? { target: root ?? target } : {}),
    ...(substitute ? { substitute } : {}),
    ...(root ? { prefix: `${root} `, refusal: refusalClass(denial.detail) } : {}),
  };
}

function bucketKey(seed: Seed): string {
  return [seed.kind, seed.tool ?? '', seed.action ?? '', seed.target ?? '', seed.substitute ?? ''].join('\u0000');
}

function evidenceOf(entry: AuditEntry): HousekeepingEvidence {
  return {
    at: entry.at,
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    ...(entry.tool ? { tool: entry.tool } : {}),
    ...(entry.action ? { action: entry.action } : {}),
    ...(entry.app ? { app: entry.app } : {}),
    ...(entry.target ? { target: entry.target } : {}),
    outcome: entry.outcome,
    ...(entry.detail ? { detail: entry.detail } : {}),
  };
}

function seedOf(kind: HousekeepingSignalKind, entry: AuditEntry, substitute?: string): Seed {
  const target = entry.app ?? entry.target;
  return {
    kind,
    ...(entry.tool ? { tool: entry.tool } : {}),
    action: entry.action,
    ...(target ? { target } : {}),
    ...(substitute ? { substitute } : {}),
  };
}

function toSignal(bucket: Bucket): HousekeepingSignal {
  return {
    id: signalId(bucket),
    kind: bucket.kind,
    summary: signalSummary(bucket),
    count: bucket.count,
    sessionCount: bucket.sessions.size,
    firstSeen: bucket.firstSeen,
    lastSeen: bucket.lastSeen,
    ...(bucket.tool ? { tool: bucket.tool } : {}),
    ...(bucket.action ? { action: bucket.action } : {}),
    ...(bucket.target ? { target: bucket.target } : {}),
    ...(bucket.substitute ? { substitute: bucket.substitute } : {}),
    ...(bucket.prefix ? { prefix: bucket.prefix } : {}),
    ...(bucket.refusal ? { refusal: bucket.refusal } : {}),
    ...(bucket.variants.size > 1 ? { variants: bucket.variants.size } : {}),
    evidence: bucket.evidence,
  };
}

/** Stable across runs for the same (kind, tool, action, target, substitute). */
function signalId(bucket: Bucket): string {
  return createHash('sha1')
    .update([bucket.kind, bucket.tool ?? '', bucket.action ?? '', bucket.target ?? '', bucket.substitute ?? ''].join('|'))
    .digest('hex')
    .slice(0, 10);
}

/** Loudest first, ties broken stably so a rerun over the same data lists the same order. */
function byWeight(a: HousekeepingSignal, b: HousekeepingSignal): number {
  return (
    b.count - a.count ||
    a.kind.localeCompare(b.kind) ||
    a.target?.localeCompare(b.target ?? '') ||
    a.id.localeCompare(b.id)
  );
}

/** The deterministic sentence; the model may rephrase it, the panel shows it as-is offline. */
function signalSummary(bucket: Bucket): string {
  const target = bucket.target ? ` \`${clip(bucket.target)}\`` : '';
  const of = bucket.variants.size > 1 ? ` (${bucket.variants.size} different commands)` : '';
  switch (bucket.kind) {
    case 'workaround':
      return `${bucket.count}× refused${target}${of}, then worked around with ${bucket.substitute ?? 'another tool'}`;
    case 'policy-denied':
      return bucket.refusal === 'blocked'
        ? `${bucket.count}× refused${target}${of}: on the blocked-pattern list`
        : `${bucket.count}× refused${target}${of} with nothing to fall back on`;
    case 'failing-target':
      return `${bucket.count}× failed${target}`;
    case 'always-approved':
      return `${bucket.count}× approved${target} without a single standing allow`;
    case 'stale-allow':
      return `allowed${target} but not used once in the window`;
    case 'log-noise':
      return `${bucket.count}× ${bucket.action ?? 'warn'}: ${clip(bucket.target ?? '')}`;
    default:
      return `${bucket.count}× ${bucket.kind}`;
  }
}

function clip(text: string, max = 90): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
