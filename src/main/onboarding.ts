/**
 * Remembers that first-run setup already happened.
 *
 * The wizard itself is a renderer surface; the only fact that has to outlive the window is
 * that the user saw it and made the decisions it asks for. That is one small JSON file under
 * the beeCode home — deliberately not part of `config.json`, because the user edits that file
 * by hand and a missing flag must not read as "never set up".
 *
 * The state file is written whole at each transition instead of being merged, so a truncated
 * or hand-edited file can only ever say "not complete" and the wizard simply opens again.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ONBOARDING_STATE_DEFAULT, parseOnboardingState, type OnboardingState } from '../shared/onboarding';

export interface OnboardingOptions {
  /** Where the flag lives — under the beeCode home, next to the other UI state. */
  statePath: string;
  /** The app version running now, recorded with the completion. */
  currentVersion: string;
  /**
   * Runs that must not interrupt the user (the offline smoke gate) set this: the wizard is
   * reported as already done, so an automated run never lands on a modal. Nothing is written,
   * because those runs use a throwaway profile.
   */
  quiet?: boolean;
}

export class Onboarding {
  readonly #options: Required<Omit<OnboardingOptions, 'quiet'>> & { quiet: boolean };

  constructor(options: OnboardingOptions) {
    this.#options = { quiet: false, ...options };
  }

  /** What the renderer reads on start to decide whether to open the wizard. */
  async state(): Promise<OnboardingState> {
    const stored = await this.#read();
    return this.#options.quiet ? { ...stored, complete: true } : stored;
  }

  /** The user walked to the last page and pressed the button: setup is done. */
  async complete(): Promise<OnboardingState> {
    return this.#record({ skipped: false });
  }

  /**
   * The user closed the wizard. Treated as "do not ask again" — nagging on every launch is
   * what makes a wizard hateful — but recorded as skipped, so Settings can say so.
   */
  async skip(): Promise<OnboardingState> {
    return this.#record({ skipped: true });
  }

  /** Settings → "Run setup again": the next launch shows the wizard from the top. */
  async reset(): Promise<OnboardingState> {
    if (this.#options.quiet) return { ...ONBOARDING_STATE_DEFAULT };
    await this.#write(ONBOARDING_STATE_DEFAULT);
    return { ...ONBOARDING_STATE_DEFAULT };
  }

  async #record(options: { skipped: boolean }): Promise<OnboardingState> {
    const state: OnboardingState = {
      complete: true,
      completedAt: new Date().toISOString(),
      version: this.#options.currentVersion,
    };
    if (options.skipped) state.skipped = true;
    if (this.#options.quiet) return state;
    await this.#write(state);
    return state;
  }

  async #read(): Promise<OnboardingState> {
    try {
      const text = await readFile(this.#options.statePath, 'utf8');
      return parseOnboardingState(JSON.parse(text));
    } catch {
      // No file yet (a genuinely first run), or one that is not JSON: both mean "not set up".
      return { ...ONBOARDING_STATE_DEFAULT };
    }
  }

  async #write(state: OnboardingState): Promise<void> {
    const { statePath } = this.#options;
    await mkdir(dirname(statePath), { recursive: true });
    // Write-then-rename, so a crash mid-write cannot leave a half file that reads as complete.
    const temp = `${statePath}.tmp`;
    await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    await rename(temp, statePath);
  }
}
