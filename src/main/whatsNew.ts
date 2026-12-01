/**
 * "What's new" after an install or an update.
 *
 * The changelog ships next to the bundles, so the main process already knows what changed in
 * the build that is running; the only state it needs is *which version the user last saw*.
 * That is one field in a small JSON file under the beeCode home, and it is what turns "here is
 * the whole log" into "here is what you missed since the version you were running".
 *
 * Two extremes are deliberate: a first install shows the section for the running version only
 * (there is no "since"), and a quiet run — the offline smoke gate — shows nothing at all and
 * still does not advance the stored version.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  changesSince,
  parseChangelog,
  type ChangelogEntry,
  type WhatsNewView,
} from '../shared/changelog';

export interface WhatsNewOptions {
  /** The bundled CHANGELOG.md. */
  changelogPath: string;
  /** Where the acknowledged version is remembered; other keys in the file are preserved. */
  statePath: string;
  /** The version actually running — `app.getVersion()`, not the newest published one. */
  currentVersion: string;
  /** Runs that must not interrupt the user (the offline smoke gate) set this. */
  quiet?: boolean;
}

/** The state file's own name for the field; kept separate from the config the user can edit. */
const SEEN_KEY = 'changelogSeenVersion';

export class WhatsNew {
  readonly #options: Required<Omit<WhatsNewOptions, 'quiet'>> & { quiet: boolean };
  #entries: ChangelogEntry[] | null = null;

  constructor(options: WhatsNewOptions) {
    this.#options = { quiet: false, ...options };
  }

  /**
   * What the dialog should show. `show` stays true until the version is acknowledged, so a
   * second window (or a reload) asks the same question and gets the same answer.
   */
  async view(): Promise<WhatsNewView> {
    const all = await this.#changelog();
    const previousVersion = await this.#readSeen();
    const entries = changesSince(all, previousVersion, this.#options.currentVersion);
    const show =
      !this.#options.quiet &&
      all.length > 0 &&
      previousVersion !== this.#options.currentVersion;
    return { currentVersion: this.#options.currentVersion, previousVersion, entries, all, show };
  }

  /**
   * Remember that this build's changes have been shown. The renderer may name the version it
   * showed; anything but the running one is refused, so a stale renderer cannot mask the next
   * release's notes.
   */
  async acknowledge(version?: string): Promise<{ ok: boolean }> {
    if (version !== undefined && version !== this.#options.currentVersion) return { ok: false };
    try {
      const state = await this.#readState();
      state[SEEN_KEY] = this.#options.currentVersion;
      await mkdir(dirname(this.#options.statePath), { recursive: true });
      await writeFile(this.#options.statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  /** Parsed once per run: the file cannot change while the app is running. */
  async #changelog(): Promise<ChangelogEntry[]> {
    if (this.#entries) return this.#entries;
    try {
      this.#entries = parseChangelog(await readFile(this.#options.changelogPath, 'utf8'));
    } catch {
      // A dev tree without a build, or a package that lost the file: nothing to announce.
      this.#entries = [];
    }
    return this.#entries;
  }

  async #readSeen(): Promise<string | null> {
    const state = await this.#readState();
    const seen = state[SEEN_KEY];
    return typeof seen === 'string' && seen.length > 0 ? seen : null;
  }

  /** A missing or unreadable state file is simply "nothing seen yet". */
  async #readState(): Promise<Record<string, unknown>> {
    try {
      const raw: unknown = JSON.parse(await readFile(this.#options.statePath, 'utf8'));
      return raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
}
