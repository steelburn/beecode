/**
 * Which live page the host has on its way, and on whose behalf.
 *
 * Chromium aborts a navigation the app itself replaces, so the abandoned `loadURL` rejects
 * with ERR_ABORTED — the newer request taking over, not a failure of the page the user asked
 * for. Telling those apart means knowing which ask is the newest; and a second ask for the
 * page already on its way has to join that navigation rather than replace it. Neither is
 * about Electron, so both live here where they can be tested on their own.
 */
export class LiveNavigation {
  private seq = 0;
  private current: string | null = null;

  /** The address on its way, or null when nothing is being loaded. */
  get pending(): string | null {
    return this.current;
  }

  /**
   * Claim the navigation to `url` for this ask.
   *
   * Answers the ask's number, or null when that page is already on its way. A joined ask
   * takes no number of its own: the navigation it joined stays the current one, and only
   * that navigation can end it and free the address.
   */
  begin(url: string): number | null {
    if (this.current === url) return null;
    this.current = url;
    return ++this.seq;
  }

  /** Whether the ask numbered `seq` is still the one being waited on. */
  isCurrent(seq: number): boolean {
    return this.seq === seq;
  }

  /** The navigation ended — arrived or failed: the address may be asked for again. */
  settle(seq: number, url: string): void {
    if (this.seq === seq && this.current === url) this.current = null;
  }

  /** Nothing is waited on any more: a newer page was asked for, or the page was put away. */
  abandon(): void {
    this.seq += 1;
    this.current = null;
  }
}
