/**
 * Page-load bookkeeping: is a load in flight, did it fail, and when is the page quiet again.
 *
 * This replaces the poll-and-sleep it used to be — `while (loading) await delay(100)` followed
 * by a flat 200 ms "for luck". Both were guesses: a fast page paid the guess in latency, a slow
 * one lost the race and produced a snapshot of a half-built DOM. Everything needed is an event
 * the host already receives (`did-start-loading`, `did-stop-loading`, `did-fail-load`), so this
 * module is only the state machine that turns them into something awaitable.
 *
 * Kept free of `electron` imports so the state machine itself can be tested.
 */

/** Resolves after `ms`. The browser is a UI, so a couple of small waits are part of the contract. */
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface LoadState {
  loading: boolean;
  /** Main-frame failure of the last load; absent once a load starts again. */
  error?: string;
}

export interface LoadWaitOptions {
  /** Give up after this long and hand back what is there. */
  timeoutMs?: number;
  /** How long an idle tab gets to *start* loading before we assume the click was not a nav. */
  graceMs?: number;
  /** Extra wait after the load stops, for subresources that land just behind the main frame. */
  quietMs?: number;
}

/** How a navigation that started by click may behave: generous, but never unbounded. */
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_GRACE_MS = 80;

let quietMsSetting = 0;

/** Read by the host: the quiet window, kept here so the timeout constants live in one place. */
export function setQuietWindow(ms: number): void {
  quietMsSetting = Math.max(0, Math.round(ms));
}

export function quietWindow(): number {
  return quietMsSetting;
}

/** `did-fail-load`'s pair of values as one line a model and a reader can both use. */
export function loadErrorText(errorCode: number, errorDescription: string): string {
  const known: Record<number, string> = {
    [-2]: 'load failed',
    [-6]: 'file not found',
    [-7]: 'the server took too long to answer (timed out)',
    [-21]: 'the network connection was interrupted',
    [-100]: 'the connection was closed',
    [-101]: 'the connection was reset',
    [-102]: 'the server refused the connection',
    [-105]: 'the site could not be found (DNS lookup failed)',
    [-106]: 'you are offline',
    [-108]: 'the server could not be reached',
    [-118]: 'the connection timed out',
    [-201]: 'the site presented an unmatched or invalid certificate',
    [-379]: 'the page failed to load',
  };
  const plain = known[errorCode];
  const raw = errorDescription?.trim();
  if (plain && raw) return `${plain} (${raw})`;
  if (plain) return plain;
  return raw ? `${raw} (code ${errorCode})` : `load failed (code ${errorCode})`;
}

/**
 * The load state of one tab.
 *
 * The host feeds it events; the action code awaits `settled()`. Nothing here polls: a waiter
 * is woken by the event that answers it, or by the timeout.
 */
export class LoadWatch {
  private loading = false;
  private error?: string;
  private readonly waiters = new Set<() => void>();

  /** `did-start-loading`. A new load clears the previous failure: this is a different attempt. */
  start(): void {
    this.loading = true;
    this.error = undefined;
    this.notify();
  }

  /** `did-stop-loading`. Also fires after a failure — the error is the failure's, not this call's. */
  stop(): void {
    this.loading = false;
    this.notify();
  }

  /** `did-fail-load` for the main frame, already filtered to real failures. */
  fail(description: string): void {
    this.loading = false;
    this.error = description;
    this.notify();
  }

  get state(): LoadState {
    return { loading: this.loading, ...(this.error ? { error: this.error } : {}) };
  }

  /**
   * Resolve when the page is quiet again.
   *
   * A click that navigates has not started loading yet when the action returns, so an idle tab
   * gets `graceMs` to commit before we decide there is nothing to wait for. After that it is the
   * real event: `stop()` wakes every waiter instantly, and only `timeoutMs` bounds a page that
   * never stops (a long poll, an iframe that hangs).
   */
  async settled(options: LoadWaitOptions = {}): Promise<LoadState> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const quietMs = options.quietMs ?? quietMsSetting;
    if (!this.loading) {
      const started = await this.waitUntil(() => this.loading, options.graceMs ?? DEFAULT_GRACE_MS);
      if (!started) return this.state;
      // Fall through with whatever is left of the budget.
    }
    await this.waitUntil(() => !this.loading, timeoutMs);
    if (quietMs > 0 && !this.loading) await delay(quietMs);
    return this.state;
  }

  /** True when the tab is loading right now — used to pick "stop" over "reload" in the dock. */
  get busy(): boolean {
    return this.loading;
  }

  private notify(): void {
    for (const waiter of [...this.waiters]) waiter();
  }

  private waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
    if (predicate()) return Promise.resolve(true);
    if (timeoutMs <= 0) return Promise.resolve(predicate());
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve(value);
      };
      const check = (): void => {
        if (predicate()) finish(true);
      };
      const timer = setTimeout(() => finish(predicate()), timeoutMs);
      // Deliberately NOT unref'd: someone is awaiting this promise, so the timer is the only
      // thing that can answer them. An unref'd timer lets a busyless process exit with the wait
      // still pending — a headless run (or a unit test) sees that as a hang.
      this.waiters.add(check);
    });
  }

  /** Drop every waiter (tab closed mid-load). */
  dispose(): void {
    this.waiters.clear();
  }
}
