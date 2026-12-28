/**
 * Whether the hosted page's submit runtime may be served.
 *
 * The runtime is one file behind one name on the slate's own origin, and only the page that
 * declared a form has anything to run — so the path stays dead for every other slate, and
 * dead for anything but a GET. Nothing here is about Electron, so the rule lives where it
 * can be read and tested on its own.
 */

export interface SlateRuntimeHost {
  sessionId: string;
  id: string;
  /** The form the page declared; absent means it never asked for the runtime. */
  submit?: unknown;
}

export function slateRuntimeAllowed(
  target: { sessionId: string; id: string },
  method: string,
  hosted: SlateRuntimeHost | null,
): boolean {
  return (
    method === 'GET' &&
    hosted !== null &&
    target.sessionId === hosted.sessionId &&
    target.id === hosted.id &&
    Boolean(hosted.submit)
  );
}
