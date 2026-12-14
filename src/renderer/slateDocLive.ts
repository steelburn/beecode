import type { SlateSummary } from '../shared/protocol';
import {
  SLATE_LIVE_LIMITS,
  type SlateLiveBounds,
  type SlateLiveState,
} from '../shared/slateSandbox';
import type { FileView } from './preview';
import { slateDocFromPath } from './slateDoc';

/**
 * Running a slate from its own document tab.
 *
 * A slate version opens as an ordinary document, and the tab's Preview is the app's *inert*
 * renderer: `sanitizeHtml` strips the scripts, so a page whose markup is a mount point
 * (`<div id="app"></div>`) previews as an empty box. The live host is the only place a
 * slate's own scripts may run, so a slate tab offers the same Run switch its tile in the
 * Slates tab has — next to the body the sandboxed page will cover.
 *
 * Everything here is pure, so the rules for *when* the tab may offer that are testable in
 * node: an html version (nothing else is executable), the Preview view (the Code view has no
 * page to cover), a slate of the session on screen (the store is addressed by session), and a
 * summary that says how far the user has already agreed.
 */

export interface SlateDocLiveTarget {
  /** Discriminates a slate's target from a plain file's. */
  kind: 'slate';
  /** The session the slate belongs to: a tab outlives the session it was opened in. */
  sessionId: string;
  id: string;
  /** The version this tab shows — the live page is per version, so a v2 run is not this tab's. */
  version: number;
  /** What the user already granted: the scripts may run at all. */
  allowed: boolean;
  /** Origins the user allowed it to fetch from; empty means it may reach nothing. */
  origins: readonly string[];
}

/**
 * The live target this tab could run, or undefined when it can run nothing.
 *
 * Undefined is also the answer when the slate has no summary: consent and origins live in the
 * summary, and the host refuses a slate nobody has agreed to, so a tab from another session
 * keeps the inert preview instead of a Run button that could only fail.
 */
export function slateDocLiveTarget(
  path: string,
  view: FileView,
  options: { sessionId: string | undefined; slates: readonly SlateSummary[] },
): SlateDocLiveTarget | undefined {
  if (view !== 'rendered') return undefined;
  const doc = slateDocFromPath(path);
  if (!doc || doc.ext !== 'html') return undefined;
  // A promoted slate is an app of the workspace: it belongs to no session, so any session
  // that can see it may host it. A draft is only hosted in the session that owns its folder.
  if (!options.sessionId) return undefined;
  if (doc.session && doc.session !== options.sessionId) return undefined;
  const summary = options.slates.find((slate) => slate.id === doc.id);
  if (!summary) return undefined;
  return {
    kind: 'slate',
    sessionId: doc.session,
    id: doc.id,
    version: doc.version,
    allowed: summary.live === true,
    origins: summary.origins ?? [],
  };
}

/**
 * A document tab showing a plain workspace HTML file.
 *
 * The same problem as a slate version, without a store behind it: the file's own script builds
 * the page and the inert preview strips it. The target carries the *text* the tab is showing,
 * because the host must serve the page from memory — a `file://` page would reach its whole
 * folder, which is exactly what this sandbox exists to prevent.
 */
export interface FileDocLiveTarget {
  kind: 'file';
  /** The path, kept as a label and as the host state a tab compares itself against. */
  path: string;
  /** The HTML the tab holds, handed to the host for this run. */
  text: string;
  /** Origins granted the last time this file ran, so the bar keeps what the user typed. */
  origins: string[];
}

export type DocLiveTarget = SlateDocLiveTarget | FileDocLiveTarget;

/** Whether a path is a page a browser would run scripts for. */
export function isHtmlLivePath(path: string): boolean {
  return /\.html?$/i.test(path.split(/[\\/]/).pop() ?? '');
}

/**
 * When the live host is offered for a plain file.
 *
 * Deliberately narrow: a slate has its own target, only Preview shows a page (Code shows the
 * source a reader can already read), and an empty or oversized file would only produce a bar
 * whose Run always refuses.
 */
export function fileDocLiveTarget(
  path: string,
  view: FileView,
  text: string | null | undefined,
  options: { binary?: boolean; origins?: readonly string[] } = {},
): FileDocLiveTarget | undefined {
  if (slateDocFromPath(path)) return undefined;
  if (view !== 'rendered') return undefined;
  if (options.binary === true) return undefined;
  if (!isHtmlLivePath(path)) return undefined;
  if (typeof text !== 'string' || text.trim().length === 0) return undefined;
  if (text.length > SLATE_LIVE_LIMITS.textBytes) return undefined;
  return { kind: 'file', path, text, origins: [...(options.origins ?? [])] };
}

/**
 * Whether the live page on screen is *this* tab's.
 *
 * For a slate all three parts are compared — the host runs one page at a time, and a session,
 * slate or version mismatch means the rectangle it is covering belongs to someone else. A file
 * has no session and no version, so its path is the whole answer.
 */
export function docLiveHoldsLive(
  live: SlateLiveState | undefined,
  target: DocLiveTarget | undefined,
): boolean {
  if (!live || live.visible !== true || !target) return false;
  // A file has no session and no version: the host reports the path it was handed, and a tab
  // showing another file — or the same file after an edit — must not claim the page on screen.
  if (target.kind === 'file') return live.filePath === target.path;
  return (
    live.sessionId === target.sessionId &&
    live.slateId === target.id &&
    live.version === target.version
  );
}

/**
 * Whether the page on screen is the one a slate tile in the gallery started.
 *
 * The tile has no document tab and nothing to compare a version against: it names the slate it
 * ran, and the host answers with the id it is actually showing — one page at a time, so those
 * two together are the whole answer. Kept beside `docLiveHoldsLive` so both surfaces read the
 * same rule about when a page is up.
 */
export function galleryLiveUp(live: SlateLiveState | undefined, slateId: string): boolean {
  return live?.visible === true && live.slateId === slateId;
}

/**
 * Whether the host's last word about *this* tab's page was a refusal.
 *
 * The host runs one page at a time and reports one state, so a failure belongs to a tab only
 * when the identity matches — otherwise every tab would wear the same error.
 */
export function docLiveFailed(
  live: SlateLiveState | undefined,
  target: DocLiveTarget | undefined,
): boolean {
  if (!live || !live.error || live.visible === true || !target) return false;
  if (target.kind === 'file') return live.filePath === target.path;
  return (
    live.sessionId === target.sessionId &&
    live.slateId === target.id &&
    live.version === target.version
  );
}

/**
 * Whether the tab strip has to carry "open in browser" itself.
 *
 * `features.slateLiveByDefault` runs the page the moment the tab paints and hides the live bar
 * out of the way — and the bar is where that button normally lives, so the default setting left
 * a page that was up with no way to reach its own browser. A page that is up is served from a
 * loopback address only the host knows, so the button belongs wherever the automatic mode keeps
 * its controls. A page that is down has nothing to send anywhere: then the bar — or the switch
 * that runs it again — is the only control that makes sense.
 */
export function docLiveStripExternal(
  live: SlateLiveState | undefined,
  target: DocLiveTarget | undefined,
  autoLive: boolean,
): boolean {
  return autoLive && docLiveHoldsLive(live, target);
}

/** The rectangle the host has to cover: a DOM rect in the window pixels the native view uses. */
export function slateLiveBoundsOf(rect: {
  left: number;
  top: number;
  width: number;
  height: number;
}): SlateLiveBounds {
  return {
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

/**
 * The key one tab's live page is remembered under: a second version of the slate is a
 * different page, and two sessions may hold slates of the same id.
 */
export function slateLiveKey(sessionId: string | undefined, id: string, version: number): string {
  return `slate:${sessionId ?? ''}:${id}:v${version}`;
}

/**
 * Which tabs have already started their live page by themselves this run, and which pages
 * the user closed by hand.
 *
 * `features.slateLiveByDefault` runs a page the moment its tab paints, and a repaint happens
 * for every kind of reason — a tab switch, Code ↔ Preview, another slate opening. Two marks
 * keep that from turning into a restart loop, and both are dropped again when the tab closes:
 * open a slate, close it, open it again, and the new tab runs its page the way the first did.
 */
export class AutoLiveGate {
  #started = new Set<string>();
  #stopped = new Set<string>();

  /** The key this target's live page is remembered under. */
  key(target: DocLiveTarget): string {
    return target.kind === 'slate'
      ? slateLiveKey(target.sessionId, target.id, target.version)
      : `file:${target.path}`;
  }

  /**
   * May this tab start its page by itself right now?
   *
   * A page that is up answers no and clears both marks: it is neither owed a start nor
   * refused, so if it leaves the screen later — stopped by the user, lost by the host — the
   * next answer follows that new state instead of this one. That is the whole reason the
   * marks are cleared: keeping a start for ever is what stopped a slate from ever reopening.
   */
  claim(target: DocLiveTarget, up: boolean): boolean {
    const key = this.key(target);
    if (up) {
      this.#started.delete(key);
      this.#stopped.delete(key);
      return false;
    }
    // One start is on its way, or the last one failed and its error is what the bar shows.
    if (this.#started.has(key)) return false;
    // The user closed this page: only the switch opens it again.
    if (this.#stopped.has(key)) return false;
    this.#started.add(key);
    return true;
  }

  /** The user closed this page by hand: a repaint must not put it back. */
  stop(target: DocLiveTarget): void {
    this.#stopped.add(this.key(target));
  }

  /** The switch was clicked: the refusal is withdrawn and the page may start again. */
  resume(target: DocLiveTarget): void {
    const key = this.key(target);
    this.#started.delete(key);
    this.#stopped.delete(key);
  }

  /** A tab closed: forget what it decided, so the same page opened again starts as before. */
  release(path: string): void {
    const slate = slateDocFromPath(path);
    const key = slate
      ? slateLiveKey(slate.session, slate.id, slate.version)
      : `file:${path}`;
    this.#started.delete(key);
    this.#stopped.delete(key);
  }
}

/** One origin per line or comma-separated — whoever types it should not have to care. */
export function parseSlateOrigins(value: string): string[] {
  return value
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}
