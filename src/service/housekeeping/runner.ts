import { join } from 'node:path';
import type {
  AuditEntry,
  HousekeepingConfig,
  HousekeepingDismissal,
  HousekeepingReport,
  HousekeepingState,
  HousekeepingSuggestion,
  PolicyDocument,
  SessionSummary,
} from '../../shared/protocol';
import { paths } from '../../shared/tools';
import { readJsonFile, writeJsonFile, type Logger } from '../logger';
import { collectDigest, DEFAULT_WINDOW_DAYS, type HousekeepingDigest } from './collect';
import { buildSuggestions } from './rules';

/**
 * The housekeeping runner: the app's own janitor, and the only thing that runs without the
 * user asking.
 *
 * It is deliberately *not* a user schedule. Its prompt is fixed and its output has to parse,
 * so it lives beside the Scheduler rather than inside it, and it owns one small state file
 * (`<home>/housekeeping.json`) holding the last report, the cursor and the dismissal memory.
 *
 * A pass is cheap before it ever reaches a model: if the audit trail has not moved and no
 * session has gone stale, the pass ends without a report. When it does run, the deterministic
 * digest and the deterministic suggestions are produced first — the model is asked only to
 * reorder a few rows and rewrite a few sentences, and anything it returns that is not a
 * suggestion id from the input is dropped.
 */

const FILE_VERSION = 1;
/** How soon after a fresh install the first pass happens (the panel would be empty otherwise). */
const FIRST_RUN_DELAY_MS = 5 * 60 * 1000;
/** A note longer than this is not a sentence any more, so it is not shown as one. */
const MAX_NOTE_CHARS = 280;

interface StateFile {
  version: number;
  state: HousekeepingState;
}

/** `<home>/housekeeping.json`: what the runner last concluded, and what the user decided. */
export class HousekeepingStore {
  private cache?: HousekeepingState;

  constructor(private readonly file = join(paths().home, 'housekeeping.json')) {}

  async read(): Promise<HousekeepingState> {
    if (this.cache) return this.cache;
    const loaded = await readJsonFile<StateFile>(this.file, { version: FILE_VERSION, state: emptyState() });
    const state = loaded?.state ?? emptyState();
    this.cache = {
      ...state,
      dismissals: Array.isArray(state.dismissals) ? state.dismissals : [],
      applied: Array.isArray(state.applied) ? state.applied : [],
    };
    return this.cache;
  }

  async write(state: HousekeepingState): Promise<HousekeepingState> {
    this.cache = state;
    await writeJsonFile(this.file, { version: FILE_VERSION, state });
    return state;
  }

  /** Drop the cached copy — the panel reading after an external edit sees the file. */
  forget(): void {
    this.cache = undefined;
  }
}

function emptyState(): HousekeepingState {
  return { dismissals: [], applied: [] };
}

export interface HousekeepingFeed {
  audit: AuditEntry[];
  sessions: SessionSummary[];
  sizes?: Record<string, number>;
  logText?: string;
  policy: PolicyDocument;
}

export interface HousekeepingRunnerDeps {
  store: HousekeepingStore;
  /** Read live on every tick, so a cadence change applies without a restart. */
  config: () => HousekeepingConfig;
  log: Logger;
  /** Reads the telemetry for one pass. */
  feed: () => Promise<HousekeepingFeed>;
  /** Ids the archive must never touch (pinned, streaming, holding an open plan). */
  protect: () => Promise<string[]> | string[];
  /** True while a session streams — a due pass waits for a quiet moment. */
  busy: () => boolean;
  /** One-shot completion for the phrasing pass; absent means the run is local-only. */
  complete?: (system: string, user: string) => Promise<string | undefined>;
  /** The session this pass is recorded under; absent when one could not be started. */
  startSession?: (pass: { digest: HousekeepingDigest; suggestions: HousekeepingSuggestion[] }) => Promise<string | undefined>;
  /** Push the state to the panel. */
  notify: (state: HousekeepingState) => void;
  now?: () => Date;
  /** How often the timer wakes. The cadence itself is `intervalHours`. */
  tickMs?: number;
}

export class HousekeepingRunner {
  private timer?: NodeJS.Timeout;
  private running = false;
  /** Set by stop(): a pass that has not started yet must not start. */
  private stopped = false;
  /** Passes in flight, so stop() can wait for their last write instead of racing it. */
  private readonly pending = new Set<Promise<unknown>>();

  constructor(private readonly deps: HousekeepingRunnerDeps) {}

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    const every = this.deps.tickMs ?? 60_000;
    this.timer = setInterval(() => void this.tick(), every);
    // A watcher on the timer must never keep the process alive on its own.
    this.timer.unref?.();
    void this.track(this.tick());
  }

  /**
   * Stop the timer and wait for the pass already in flight.
   *
   * A pass writes into the app home (the report, its fingerprint and the actor session's
   * transcript). A write that lands after shutdown has returned lands in a folder the
   * caller may already be removing, so shutdown awaits this rather than firing it off.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await Promise.all([...this.pending].map((work) => work.catch(() => undefined)));
  }

  /** Remember a pass so stop() can wait for it. */
  private track<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work);
    const forget = (): void => {
      this.pending.delete(work);
    };
    void work.then(forget, forget);
    return work;
  }

  /** The timer's entry point: decide whether a pass is due, and run it if it is. */
  async tick(): Promise<void> {
    if (this.stopped || this.running) return;
    const config = this.deps.config();
    if (!config.enabled) return;

    const state = await this.deps.store.read();
    const now = this.now();
    const next = state.nextRunAt ? Date.parse(state.nextRunAt) : undefined;

    if (next === undefined) {
      // First ever tick: schedule the first pass a few minutes out rather than firing in the
      // middle of start-up.
      await this.deps.store.write({
        ...state,
        nextRunAt: new Date(now.getTime() + FIRST_RUN_DELAY_MS).toISOString(),
      });
      return;
    }
    if (now.getTime() < next) return;
    // A due pass waits for the user's session to finish: housekeeping never competes.
    if (config.runWhenIdle && this.deps.busy()) {
      this.deps.log.debug('housekeeping: due but a session is streaming, waiting');
      return;
    }
    await this.run('timer');
  }

  /**
   * One pass, now. Returns the state the panel should render — and the same state the store
   * holds, so a manual "Run now" and a timer run are indistinguishable afterwards.
   */
  async run(reason: 'timer' | 'manual' = 'manual'): Promise<HousekeepingState> {
    return this.track(this.passOnce(reason));
  }

  /** The body of a pass. Tracked by `run`, so `stop()` can wait for it. */
  private async passOnce(reason: 'timer' | 'manual'): Promise<HousekeepingState> {
    if (this.running) return this.deps.store.read();
    this.running = true;
    try {
      return await this.pass(reason);
    } catch (error) {
      this.deps.log.warn(`housekeeping: pass failed: ${(error as Error).message}`);
      const state = await this.deps.store.read();
      const next = this.nextRunAt(this.now(), this.deps.config());
      const failed = await this.deps.store.write({ ...state, nextRunAt: next });
      this.deps.notify(failed);
      return failed;
    } finally {
      this.running = false;
    }
  }

  private async pass(reason: 'timer' | 'manual'): Promise<HousekeepingState> {
    const now = this.now();
    const config = this.deps.config();
    const state = await this.deps.store.read();
    const feed = await this.deps.feed();
    const protect = await this.deps.protect();

    const digest = collectDigest({
      audit: feed.audit,
      sessions: feed.sessions,
      ...(feed.sizes ? { sizes: feed.sizes } : {}),
      ...(feed.logText ? { logText: feed.logText } : {}),
      policy: feed.policy,
      now,
      windowDays: DEFAULT_WINDOW_DAYS,
      archiveAfterDays: config.archiveAfterDays,
      protect,
    });

    // The gate that makes a wake-up free: the timer only re-reports when the telemetry it
    // would report on has actually moved — a new audit line, a new signal, a new stale
    // session. Nothing moved means no report and, more importantly, no model call.
    const nothingNew =
      reason === 'timer' &&
      !!state.report &&
      newestAudit(feed.audit) === (state.cursor ?? '') &&
      fingerprintOf(digest) === fingerprintOfReport(state.report);

    if (nothingNew) {
      this.deps.log.debug('housekeeping: nothing new since the last pass');
      const quiet = await this.deps.store.write({
        ...state,
        lastRunAt: now.toISOString(),
        nextRunAt: this.nextRunAt(now, config),
      });
      this.deps.notify(quiet);
      return quiet;
    }

    const built = buildSuggestions({
      digest,
      dismissals: state.dismissals,
      applied: state.applied,
      now,
    });
    const suggestions = built.suggestions;

    let localOnly = true;
    let note: string | undefined;
    if (config.useModel && this.deps.complete && suggestions.length) {
      const phrased = await this.phrase(digest, suggestions);
      if (phrased) {
        localOnly = false;
      } else {
        note = 'The model gave no usable answer, so the rules wrote this report.';
      }
    } else if (!config.useModel) {
      note = 'Local-only mode: the rules wrote this report, nothing left the machine.';
    }

    const sessionId = await this.deps.startSession?.({ digest, suggestions }).catch((error) => {
      this.deps.log.warn(`housekeeping: could not start its session: ${(error as Error).message}`);
      return undefined;
    });

    const report: HousekeepingReport = {
      ranAt: now.toISOString(),
      windowStart: digest.windowStart,
      windowEnd: digest.windowEnd,
      auditEntries: digest.auditEntries,
      signals: digest.signals,
      suggestions,
      // What the user already applied stays on the report, so the panel can show the outcome
      // of the last decision instead of silently forgetting it.
      applied: state.report?.applied ?? [],
      buried: built.buried,
      archiveCandidates: digest.archiveCandidates,
      archiveBytes: digest.archiveBytes,
      localOnly,
      ...(sessionId ? { sessionId } : {}),
      ...(note ? { note } : {}),
    };

    const written = await this.deps.store.write({
      ...state,
      lastRunAt: report.ranAt,
      nextRunAt: this.nextRunAt(now, config),
      cursor: newestAudit(feed.audit),
      report,
    });
    this.deps.notify(written);
    this.deps.log.info(
      `housekeeping: ${suggestions.length} suggestion(s), ${digest.archiveCandidates.length} archive candidate(s)` +
        `, ${digest.signals.length} signal(s) scanned from ${digest.auditEntries} audit line(s) locally`,
    );
    return written;
  }

  /**
   * The one model call. It may reorder the suggestions and rewrite their wording; it may not
   * add one, change one, or name anything that was not in the digest — the ids it echoes back
   * are matched against the suggestions we already built.
   */
  private async phrase(
    digest: HousekeepingDigest,
    suggestions: HousekeepingSuggestion[],
  ): Promise<boolean> {
    const prompt = buildPhrasePrompt(digest, suggestions);
    let raw: string | undefined;
    this.deps.log.debug(
      `housekeeping: asking the model to phrase ${suggestions.length} suggestion(s)` +
        ` in ${prompt.user.length} chars of digest`,
    );
    try {
      raw = await this.deps.complete?.(prompt.system, prompt.user);
    } catch (error) {
      this.deps.log.warn(`housekeeping: phrasing failed: ${(error as Error).message}`);
      return false;
    }
    if (!raw || !raw.trim()) {
      this.deps.log.warn('housekeeping: the model returned an empty reply; keeping the rule wording');
      return false;
    }
    const parsed = parsePhrase(raw);
    if (!parsed) {
      this.deps.log.warn('housekeeping: the model reply did not parse; keeping the rule wording');
      return false;
    }

    const byId = new Map(suggestions.map((suggestion) => [suggestion.id, suggestion]));
    for (const [id, note] of Object.entries(parsed.notes)) {
      const suggestion = byId.get(id);
      if (!suggestion) continue;
      const text = note.replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE_CHARS);
      if (!text) continue;
      suggestion.rationale = text;
      suggestion.written = true;
    }
    if (parsed.order.length) {
      const rank = new Map(parsed.order.map((id, index) => [id, index]));
      suggestions.sort((a, b) => {
        const left = rank.get(a.id) ?? parsed.order.length;
        const right = rank.get(b.id) ?? parsed.order.length;
        return left - right;
      });
    }
    return suggestions.some((suggestion) => suggestion.written);
  }

  /** Remember a dismissal; twice on the same suggestion and it stops coming back. */
  async dismiss(id: string): Promise<HousekeepingState> {
    const state = await this.deps.store.read();
    const at = this.now().toISOString();
    const dismissals: HousekeepingDismissal[] = state.dismissals.some((entry) => entry.id === id)
      ? state.dismissals.map((entry) =>
          entry.id === id ? { ...entry, at, count: entry.count + 1 } : entry,
        )
      : [...state.dismissals, { id, at, count: 1 }];
    const count = (state.dismissals.find((entry) => entry.id === id)?.count ?? 0) + 1;
    // A second dismissal buries the row: it leaves the proposals but stays on the report,
    // so the panel can offer a way back instead of losing it out of sight.
    const dropped = state.report?.suggestions.find((s) => s.id === id);
    const report = state.report
      ? {
          ...state.report,
          suggestions: state.report.suggestions.filter((s) => s.id !== id),
          ...(count >= 2 && dropped
            ? { buried: [...(state.report.buried ?? []).filter((s) => s.id !== id), dropped] }
            : {}),
        }
      : undefined;
    const next = await this.deps.store.write({
      ...state,
      dismissals,
      ...(report ? { report } : {}),
    });
    this.deps.notify(next);
    return next;
  }

  /**
   * Undo a dismissal: the count goes back to zero and a buried row returns to the list it
   * was taken out of. Nothing is re-derived — the report already holds the row.
   */
  async undismiss(id: string): Promise<HousekeepingState> {
    const state = await this.deps.store.read();
    const dismissals = state.dismissals.filter((entry) => entry.id !== id);
    const back = state.report?.buried?.find((s) => s.id === id);
    let report: HousekeepingReport | undefined;
    if (state.report) {
      const suggestions = [...state.report.suggestions];
      if (back) {
        // The warning was about the dismissal, and that is gone now.
        const restored = { ...back };
        delete restored.reappeared;
        // Back where the pass would have ranked it: actionable rows first, newest first.
        const at = suggestions.findIndex(
          (s) => !!s.change !== !!restored.change || s.lastSeen < restored.lastSeen,
        );
        suggestions.splice(at < 0 ? suggestions.length : at, 0, restored);
      }
      report = {
        ...state.report,
        suggestions,
        buried: (state.report.buried ?? []).filter((s) => s.id !== id),
      };
    }
    const next = await this.deps.store.write({
      ...state,
      dismissals,
      ...(report ? { report } : {}),
    });
    this.deps.notify(next);
    return next;
  }

  /** Record that a suggestion's change went in, so no later pass raises it again. */
  async markApplied(id: string): Promise<HousekeepingState> {
    const state = await this.deps.store.read();
    const suggestion = state.report?.suggestions.find((entry) => entry.id === id);
    const applied = state.applied.includes(id) ? state.applied : [...state.applied, id];
    const report = state.report
      ? {
          ...state.report,
          suggestions: state.report.suggestions.filter((entry) => entry.id !== id),
          applied: suggestion ? [...state.report.applied, suggestion] : state.report.applied,
        }
      : undefined;
    const next = await this.deps.store.write({
      ...state,
      applied,
      // A change the user made also clears their earlier dismissal of it.
      dismissals: state.dismissals.filter((entry) => entry.id !== id),
      ...(report ? { report } : {}),
    });
    this.deps.notify(next);
    return next;
  }

  private nextRunAt(now: Date, config: HousekeepingConfig): string {
    const hours = Math.max(1, config.intervalHours);
    return new Date(now.getTime() + hours * 3_600_000).toISOString();
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }
}

/**
 * What the panel row would look like, as a string: the signals with their counts plus the
 * sessions on offer. Idle days and byte totals are deliberately left out — they move every
 * day without anything having happened, which would defeat the gate.
 */
function fingerprintOf(digest: HousekeepingDigest): string {
  return [
    digest.signals.map((signal) => `${signal.id}:${signal.count}`).join(','),
    digest.archiveCandidates.map((row) => row.id).join(','),
  ].join('|');
}

function fingerprintOfReport(report: HousekeepingReport): string {
  return [
    report.signals.map((signal) => `${signal.id}:${signal.count}`).join(','),
    report.archiveCandidates.map((row) => row.id).join(','),
  ].join('|');
}

/** The newest audit timestamp, or '' when there is nothing at all. */
function newestAudit(audit: AuditEntry[]): string {
  let newest = '';
  for (const entry of audit) if (entry.at > newest) newest = entry.at;
  return newest;
}

/* ------------------------------------------------------------------ prompting */

/**
 * The prompt is a JSON digest of what the collector found, plus the suggestions the rules
 * built from it. Everything sensitive (commands, paths, hosts) is in there because it *is*
 * the point — which is why local-only mode is the switch that keeps this off the network.
 */
/** How much of a raw command/target the model gets to see: enough to recognise it, not all of it. */
export const PROMPT_TEXT_CHARS = 150;
/** Ceiling on the user prompt. The digest is already bounded; this makes it a guarantee. */
export const PROMPT_MAX_CHARS = 6000;
/** How many signals ride along as ranking context. */
export const PROMPT_SIGNAL_SLICE = 24;

// Ordered: the "name: value" shapes first, so `Authorization: Bearer …` collapses to one mask
// instead of being half-replaced by the bare-token patterns below.
const SECRET_TEXT: Array<[RegExp, string]> = [
  [
    /(\b(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|authorization|credential)\b\s*[=:]\s*)(?:(?:Bearer|Basic|Token)\s+)?("[^"]*"|'[^']*'|[^\s,;"']+)/gi,
    '$1***',
  ],
  [/\bsk-[A-Za-z0-9_-]{12,}/g, 'sk-***'],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, 'gh-***'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, 'xox-***'],
  [/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA***'],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/-]{12,}/gi, '$1***'],
];

/**
 * One raw string as the model sees it: secret-shaped text masked, whitespace flattened, length
 * clipped. The audit trail holds whole command lines — some with a key inside — and the model
 * only needs enough to recognise the command, never the whole line.
 */
export function clipForPrompt(text: string | undefined | null, max = PROMPT_TEXT_CHARS): string | null {
  if (!text) return null;
  let out = String(text);
  for (const [pattern, replacement] of SECRET_TEXT) out = out.replace(pattern, replacement);
  out = out.replace(/\s+/g, ' ').trim();
  return out.length > max ? out.slice(0, max - 1) + '…' : out;
}

export function buildPhrasePrompt(
  digest: HousekeepingDigest,
  suggestions: HousekeepingSuggestion[],
): { system: string; user: string } {
  const system = [
    'You are beeCode\'s housekeeping analyst. A local rule engine examined the app\'s audit',
    'trail and produced the suggestions below. Each one already carries the exact policy edit',
    'it proposes, copied from the audit lines.',
    '',
    'Your job: rank the suggestions by how much trouble the evidence says they cause, and',
    'rewrite each rationale as one or two plain sentences in the second person, naming the',
    'concrete counts. Do not propose a suggestion that is not in the list. Do not change a',
    'change payload. Do not invent commands, apps, hosts or paths.',
    '',
    'Answer with JSON only, no prose, no code fence:',
    '{"order": ["<suggestion id>", ...], "notes": {"<suggestion id>": "<rewritten rationale>"}}',
  ].join('\n');

  const payload: { window: unknown; suggestions: unknown[]; signals: unknown[] } = {
    window: {
      start: digest.windowStart,
      end: digest.windowEnd,
      // The count of audit lines the rules looked at locally — no line itself is ever sent.
      scannedAuditLines: digest.auditEntries,
    },
    suggestions: suggestions.map((suggestion) => ({
      id: suggestion.id,
      title: clipForPrompt(suggestion.title, 120),
      rationale: clipForPrompt(suggestion.rationale, 240),
      // The exact edit stays local — the model ranks and rewords, it never echoes a change.
      changeKind: suggestion.change?.kind ?? null,
      signals: suggestion.signals,
    })),
    signals: [],
  };

  // The signals that back a suggestion go in first, so the budget can never squeeze out the
  // evidence behind the recommendation; the rest are context and fill what room is left.
  const backing = new Set(suggestions.flatMap((suggestion) => suggestion.signals));
  const ordered = [...digest.signals].sort(
    (a, b) => Number(backing.has(b.id)) - Number(backing.has(a.id)),
  );

  // Signals ride along only while the whole prompt still fits under the ceiling. The real
  // serialization is measured after each push, so indentation and separators count too.
  for (const signal of ordered.slice(0, PROMPT_SIGNAL_SLICE)) {
    payload.signals.push({
      id: signal.id,
      kind: signal.kind,
      count: signal.count,
      sessions: signal.sessionCount,
      target: clipForPrompt(signal.target),
      substitute: clipForPrompt(signal.substitute),
      firstSeen: signal.firstSeen,
      lastSeen: signal.lastSeen,
    });
    if (JSON.stringify(payload, null, 2).length > PROMPT_MAX_CHARS) {
      payload.signals.pop();
      break;
    }
  }

  return { system, user: JSON.stringify(payload, null, 2) };
}

export interface PhraseResult {
  /** Suggestion ids in the order the model wants them shown. */
  order: string[];
  /** Suggestion id → rewritten rationale. */
  notes: Record<string, string>;
}

/**
 * Parse the model's answer defensively: a code fence, leading prose or a truncated reply all
 * read as "no answer" rather than as an error, and only string values survive.
 */
export function parsePhrase(raw: string | undefined): PhraseResult | undefined {
  if (!raw) return undefined;
  const text = raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;

  const record = parsed as { order?: unknown; notes?: unknown };
  const order = Array.isArray(record.order)
    ? record.order.filter((id): id is string => typeof id === 'string')
    : [];
  const notes: Record<string, string> = {};
  if (record.notes && typeof record.notes === 'object') {
    for (const [id, note] of Object.entries(record.notes as Record<string, unknown>)) {
      if (typeof note === 'string' && note.trim()) notes[id] = note;
    }
  }
  if (!order.length && !Object.keys(notes).length) return undefined;
  return { order, notes };
}
