/**
 * The Electron-free half of the browser sandbox: the scheme allowlists, the partition
 * naming and the per-partition sink table. Kept apart from `session.ts` so the policy
 * itself can be unit-tested under plain node, where importing `electron` fails.
 */
import { createHash } from 'node:crypto';
import { workspaceKey } from './workspaceScope';
import type { BrowserDownloadInfo, BrowserUserAgentPreset } from '../../shared/browser';

/** Schemes a page may load. Everything else is cancelled before it hits the network. */
export const ALLOWED_SCHEME = /^(https?|wss?|data|blob|about):/i;

/**
 * Per-partition options, refreshed on every `browserSession()` call.
 *
 * The listeners themselves are installed once — a Session cannot have two `will-download`
 * handlers — but what they *do* has to come from whoever is using the partition now. Closing
 * over the first caller's options (which is what a `hardened` set did) meant a second host, or
 * a config change landing on the same partition, was silently ignored: its `onDownload` never
 * fired and its `workspace` never decided where a file went.
 */
export class SessionSinks {
  private readonly sinks = new Map<string, BrowserSessionOptions>();

  /** Record the options now in force; true the first time, when listeners must be installed. */
  set(partition: string, options: BrowserSessionOptions): boolean {
    const first = !this.sinks.has(partition);
    this.sinks.set(partition, options);
    return first;
  }

  get(partition: string): BrowserSessionOptions | undefined {
    return this.sinks.get(partition);
  }

  forget(partition: string): void {
    this.sinks.delete(partition);
  }

  clear(): void {
    this.sinks.clear();
  }
}

/** The live sink per partition — read by the listeners, replaced on every call. */
export const sessionSinks = new SessionSinks();

export interface BrowserSessionOptions {
  /** Keep cookies and storage between runs. Default false: an ephemeral session. */
  persistSession: boolean;
  /**
   * Ceiling for one download in megabytes (`config.browser.maxDownloadMb`). Absent or 0 means
   * no ceiling; a page that streams past it is cancelled, its partial file removed, and the
   * attempt reported as refused.
   */
  maxDownloadMb?: number;
  /**
   * Workspace the cookies belong to. Each workspace gets its own partition, so a run in one
   * folder never sees the logins of another: persistence is per workspace, not per app.
   */
  workspace?: string;
  /**
   * User agent the partition presents. `chrome` unless the user kept Electron's own string;
   * the agent may still switch a single tab at runtime (`browser_user_agent`).
   */
  userAgent?: BrowserUserAgentPreset;
  /**
   * Called once per page download. A download is the only way a page writes to the machine,
   * so it is reported rather than performed silently, and the UI/agent can say where the file
   * landed.
   */
  onDownload?: (download: BrowserDownloadInfo) => void;
}

/**
 * Partition name for a workspace: the root is hashed rather than embedded, which keeps the
 * name short and free of path separators and colons. No workspace means the plain default.
 */
export function browserPartition(options: BrowserSessionOptions): string {
  // The same normalizer the tab sets use: a workspace whose path the two disagreed about would
  // hand a tab a cookie jar it does not download into.
  const root = workspaceKey(options.workspace);
  const key = root ? createHash('sha1').update(root).digest('hex').slice(0, 12) : '';
  const name = key ? `beecode-browser-${key}` : 'beecode-browser';
  return options.persistSession ? `persist:${name}` : name;
}

/** Exposed for tests: is this URL something the sandboxed session may request? */
export function isAllowedRequestUrl(url: string): boolean {
  return ALLOWED_SCHEME.test(url);
}

/** Exposed for tests: the scheme check used for top-level navigation. */
export function isAllowedNavigation(url: string): boolean {
  return /^(https?):/i.test(url) || url === 'about:blank';
}
