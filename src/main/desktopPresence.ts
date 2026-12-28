/**
 * Tracks which sessions are driving the desktop, so the user is told while it happens.
 *
 * Electron-free on purpose: the outline and the tray are passed in, which keeps this testable.
 * The presence starts with a session's first desktop action and lasts until that session stops
 * working — not per action, or the outline would blink between two clicks.
 */
import type { ServiceEvent } from '../shared/protocol';

export interface PresenceView {
  /** Draw or remove the screen-edge outline. */
  outline(visible: boolean): void;
  /** The tray tooltip; `null` restores the idle one. */
  tooltip(message: string | null): void;
  /** A short pop-up from the tray. */
  notify(message: string): void;
}

/** Minimum gap between pop-ups, so a burst of clicks is one message rather than ten. */
export const NOTIFY_GAP_MS = 5000;

const WORKING: ReadonlySet<string> = new Set(['thinking', 'running-tool', 'awaiting-approval']);

export class DesktopPresence {
  private readonly driving = new Set<string>();
  private message = '';
  private notified = '';
  private notifiedAt = -Infinity;
  private pending: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly view: PresenceView,
    private readonly now: () => number = Date.now,
  ) {}

  /** Route one service event; `anyWorking` says whether any session is still busy. */
  handle(event: ServiceEvent | undefined, anyWorking: boolean): void {
    if (event?.type === 'desktop.busy') this.act(event.payload.sessionId, event.payload.message);
    else if (event?.type === 'session.status') {
      this.status(event.payload.sessionId, event.payload.status, anyWorking);
    }
  }

  /** A desktop action is about to run. */
  act(sessionId: string, message: string): void {
    if (this.driving.size === 0) this.view.outline(true);
    this.driving.add(sessionId);
    this.say(message);
  }

  /**
   * A session changed status. `anyWorking` is false once no session at all is working, which
   * also releases a nested run that never reports a status of its own.
   */
  status(sessionId: string, status: string, anyWorking: boolean): void {
    if (this.driving.size === 0) return;
    if (status === 'awaiting-approval' && this.driving.has(sessionId)) {
      this.say('Waiting for your approval');
    }
    if (!WORKING.has(status)) this.driving.delete(sessionId);
    if (!anyWorking) this.driving.clear();
    if (this.driving.size === 0) this.finish('Done with the desktop');
  }

  /** The service went away, or the app is quitting: nothing is driving anything. */
  reset(): void {
    if (this.driving.size === 0) return;
    this.driving.clear();
    this.finish('Stopped using the desktop');
  }

  private say(message: string): void {
    if (message === this.message) return;
    this.message = message;
    this.view.tooltip(message);
    this.cancelPending();
    const wait = this.notifiedAt + NOTIFY_GAP_MS - this.now();
    if (wait <= 0) this.flush();
    else this.pending = setTimeout(() => this.flush(), wait);
  }

  private flush(): void {
    this.pending = null;
    if (this.message === this.notified) return;
    this.notified = this.message;
    this.notifiedAt = this.now();
    this.view.notify(this.message);
  }

  private finish(message: string): void {
    this.cancelPending();
    this.message = '';
    this.notified = '';
    this.notifiedAt = -Infinity;
    this.view.outline(false);
    this.view.tooltip(null);
    this.view.notify(message);
  }

  private cancelPending(): void {
    if (this.pending) clearTimeout(this.pending);
    this.pending = null;
  }
}
