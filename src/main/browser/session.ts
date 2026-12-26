/**
 * Sandboxing for the internal browser.
 *
 * The agent drives a real web page, so the interesting question is not "can the page run
 * script" but "what can the page reach from inside beeCode". The answer must be: the
 * network, and nothing else. That is what this module pins down, once per session:
 *
 *   - a dedicated partition (in-memory unless the user opted into persistence), so the
 *     agent never shares cookies with the user's own browsing and forgets the run;
 *   - every permission request denied — camera, microphone, geolocation, notifications,
 *     clipboard, MIDI, serial, HID, fullscreen — regardless of what the page asks;
 *   - downloads confined to `<workspace>/Downloads`: a page may hand the user a file, but
 *     only into the folder the user already let beeCode write to;
 *   - non-web schemes blocked at the network layer (`file:`, `chrome:`, custom protocol
 *     handlers installed by other apps), so a `file:///C:/...` URL cannot become an
 *     arbitrary-file-read primitive;
 *   - popups and `window.open` denied in the host, which keeps a tab where the agent put it.
 *
 * Node integration is off and the view is sandboxed at construction (see `host.ts`); that
 * combination is what makes "the page cannot touch the OS" true rather than aspirational.
 */
import { unlinkSync } from 'node:fs';
import { app, session, type Session } from 'electron';
import { downloadCapBytes, downloadCapReason, exceedsDownloadCap, reserveDownloadPath } from './downloads';
import {
  ALLOWED_SCHEME,
  browserPartition,
  sessionSinks,
  type BrowserSessionOptions,
} from './sessionPolicy';
import { browserUserAgent, type BrowserDownloadInfo, type BrowserUserAgentPreset } from '../../shared/browser';

// Re-exported so callers keep importing the policy from `./session`.
export * from './sessionPolicy';

export function browserSession(options: BrowserSessionOptions): Session {
  const partition = browserPartition(options);
  const ses = session.fromPartition(partition);
  // Kept outside `harden` on purpose: hardening is once per partition, but the UA follows the
  // config and the agent's per-tab switches, so it is re-applied on every call.
  ses.setUserAgent(browserUserAgent(options.userAgent ?? 'chrome', app.userAgentFallback));
  // The listeners go on once per partition; the options they read are refreshed every call,
  // so a second host — or a config change that lands on the same partition — still reports.
  if (sessionSinks.set(partition, options)) harden(ses, partition);
  return ses;
}

function harden(ses: Session, partition: string): void {
  // Deny everything, silently: answering "no" is the whole policy, and the agent cannot
  // grant permissions on the user's behalf because there is no UI path to do so.
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);

  // A download is a file write performed by a page, so it is the one place the sandbox lets
  // something out: it lands in `<workspace>/Downloads` and nowhere else. Without a workspace
  // there is no folder the user agreed to write into, so the download is dropped.
  ses.on('will-download', (event, item) => {
    const filename = item.getFilename();
    const options = sessionSinks.get(partition);
    if (!options) {
      // No live browser host owns this partition, so nobody would ever be told where the file
      // went — which is reason enough not to write it.
      event.preventDefault();
      return;
    }
    let target: string | undefined;
    let reason: string | undefined;
    try {
      target = reserveDownloadPath(options.workspace, filename);
      if (!target) reason = 'no workspace';
    } catch (error) {
      // Not the same thing as "no workspace": the folder exists but the write was refused.
      reason = `write failed (${(error as Error).message})`;
    }
    if (!target) {
      event.preventDefault();
      options.onDownload?.({ filename, state: 'refused', reason, at: new Date().toISOString() });
      return;
    }
    item.setSavePath(target);

    const cap = downloadCapBytes(options.maxDownloadMb);
    // One attempt is reported once: whichever of the ceiling check and the done event fires
    // first owns the report, and the loser stays quiet.
    let reported = false;
    const report = (info: BrowserDownloadInfo): void => {
      if (reported) return;
      reported = true;
      // Read the sink again rather than reusing `options`: the host that started the download
      // may have been replaced while the bytes were in flight.
      sessionSinks.get(partition)?.onDownload?.(info);
    };

    item.on('updated', (_updatedEvent, state) => {
      if (state !== 'progressing' || !exceedsDownloadCap(item.getReceivedBytes(), cap)) return;
      // Cancel first, delete second: the ceiling is a promise about the disk, so the part
      // already streamed goes away instead of being left as a half-written file.
      item.cancel();
      try {
        unlinkSync(target);
      } catch {
        /* the cancel took the partial file with it, which is the outcome we wanted */
      }
      report({ filename, state: 'refused', reason: downloadCapReason(cap), at: new Date().toISOString() });
    });

    item.once('done', (_doneEvent, state) => {
      report({
        filename,
        // A path only means something when bytes actually landed: a cancelled or interrupted
        // download has no file the agent or the user could open.
        ...(state === 'completed' ? { path: target } : {}),
        state,
        at: new Date().toISOString(),
      });
    });
  });

  ses.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !ALLOWED_SCHEME.test(details.url) });
  });

  ses.setSpellCheckerEnabled(false);
}

/**
 * Forget everything this browser session learned: cookies, local storage, caches, and any
 * connection still open.
 *
 * `closeAllConnections` matters as much as the storage: a page holding an EventSource or a
 * websocket would otherwise keep its identity after the cookie jar was emptied. Called by the
 * dock's clear control and by the agent's `browser_clear`.
 */
export async function clearBrowserData(options: BrowserSessionOptions): Promise<void> {
  // Deliberately not `browserSession()`: that would register this caller as the partition's
  // sink, and there is no host behind it to report a download to.
  const ses = session.fromPartition(browserPartition(options));
  await ses.clearStorageData();
  await ses.clearCache();
  await ses.clearAuthCache().catch(() => undefined);
  await ses.closeAllConnections();
}
