import type { SessionStatus } from '../shared/protocol';
import { SIGN_IN_REQUIRED } from '../shared/schedule';

/** The two moments worth interrupting someone for, once they are already looking elsewhere. */
export interface RunNotice {
  title: string;
  body: string;
}

export interface RunNotifierDeps {
  /** True while beeCode is behind another window, minimized, or folded into the tray. */
  isBackground: () => boolean;
  /** Raise the notice through the OS. */
  show: (notice: RunNotice) => void;
}

/** The statuses that mean a turn is under way. */
const BUSY: readonly SessionStatus[] = ['thinking', 'running-tool', 'awaiting-approval'];

export function isBusy(status: SessionStatus): boolean {
  return BUSY.includes(status);
}

/**
 * The notice one status change earns, if any.
 *
 * Both notifiable states need a run that was actually going: a session already waiting for
 * approval has not moved, and a session seen for the first time (no previous status) is the app
 * starting up — neither is news.
 */
export function runNotice(previous: SessionStatus | undefined, next: SessionStatus): RunNotice | undefined {
  if (next === 'awaiting-approval' && previous !== 'awaiting-approval') {
    return {
      title: 'beeCode is waiting for you',
      body: 'A run needs your approval before it can continue.',
    };
  }
  if (next === 'idle' && previous !== undefined && isBusy(previous)) {
    return {
      title: 'beeCode is done',
      body: 'The run finished and beeCode is ready for your next instruction.',
    };
  }
  return undefined;
}

/**
 * Watches session statuses and turns the transitions that mean "your move" into notices.
 *
 * Nothing is raised while the window has the user's attention — the app already says what it is
 * doing in the corner of the screen they are looking at.
 */
export class RunNotifier {
  private readonly statuses = new Map<string, SessionStatus>();

  constructor(private readonly deps: RunNotifierDeps) {}

  /** Feed one status change; the notice, if any, goes to the OS right here. */
  observe(sessionId: string, status: SessionStatus): void {
    const previous = this.statuses.get(sessionId);
    this.statuses.set(sessionId, status);
    if (previous === status) return;
    if (!this.deps.isBackground()) return;
    const notice = runNotice(previous, status);
    if (notice) this.deps.show(notice);
  }

  private readonly signInReported = new Set<string>();

  /**
   * A scheduled run that found itself signed out. Raised even when the window is in front:
   * nothing else will say that the schedule is no longer doing its work.
   */
  observeReply(id: string, role: string, text: string): void {
    // An entry can be sent again as it settles; say it once.
    if (this.signInReported.has(id)) return;
    const reply = text.trimStart();
    if (role !== 'assistant' || !reply.startsWith(SIGN_IN_REQUIRED)) return;
    this.signInReported.add(id);
    const site = reply.slice(SIGN_IN_REQUIRED.length).split('\n')[0].replace(/^[\s:-]+/, '');
    this.deps.show({
      title: 'beeCode: sign-in needed',
      body: site.slice(0, 120) || 'A scheduled run stopped at a sign-in page.',
    });
  }

  /** A deleted session should not carry a stale status into its next life. */
  forget(sessionId: string): void {
    this.statuses.delete(sessionId);
  }
}
