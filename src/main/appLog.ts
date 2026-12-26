/**
 * The main process's stdout *is* the app log: `.local/logs/app-out.log` for a local run (see
 * scripts/paths.mjs) and the terminal otherwise. Tailing it was guesswork without timestamps, so
 * every line it writes now starts with `[<ISO>]` — the same bracketed shape the service logger
 * puts in its own file (src/service/logger.ts), so the two halves of a run line up.
 *
 * Stamping happens once, on `console`, instead of at each call site: main, the browser host, the
 * service supervisor and the native stage all log, and a single unstamped line is worse than none
 * — a reader cannot tell whether it lost its time or is merely out of order.
 */

export type LogTarget = {
  log(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug?(...args: unknown[]): void;
};

const METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;

/** `[2024-05-06T09:08:07.123Z]` */
export function stamp(at: Date = new Date()): string {
  return `[${at.toISOString()}]`;
}

const STAMPED = /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\]$/;

/** Targets already wrapped, so a double install (or a re-import) cannot date a line twice. */
const wrapped = new WeakSet<object>();

export function installLogTimestamps(target: LogTarget = console as unknown as LogTarget): void {
  if (wrapped.has(target)) return;
  wrapped.add(target);
  const methods = target as unknown as Record<string, ((...args: unknown[]) => void) | undefined>;
  for (const name of METHODS) {
    const original = methods[name];
    if (typeof original !== 'function') continue;
    methods[name] = (...args: unknown[]) => {
      // `console.log()` with nothing in it stays the blank marker it was in the log.
      if (args.length === 0) {
        original.apply(target, args);
        return;
      }
      const head = args[0];
      if (typeof head === 'string') {
        // The stamp goes INTO the first argument, not in front of it: Node only substitutes a
        // printf format string when it is argument 0, so a separate leading stamp would turn
        // `console.log('%s', value)` into `[stamp] %s value` instead of `[stamp] value`.
        // A line that already carries a stamp is forwarded verbatim rather than dated twice.
        if (STAMPED.test(head)) {
          original.apply(target, args);
          return;
        }
        original.apply(target, [`${stamp()} ${head}`, ...args.slice(1)]);
        return;
      }
      // No format string to protect (Node never substitutes a non-string first argument), so a
      // leading stamp argument leaves the value to be inspected exactly as the caller passed it.
      original.apply(target, [stamp(), ...args]);
    };
  }
}
