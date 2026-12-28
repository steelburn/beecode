/**
 * The file a widget that collects input is served — and archived — with.
 *
 * It sits next to the page, so the document that needs it asks for it by this name and a
 * host serves it as `script-src 'self'` rather than inlining a script into markup the
 * model wrote.
 */
export const UI_RUNTIME_FILE = 'ui-runtime.js';

/**
 * The version of the runtime this build bundles.
 *
 * A version that carries a submission schema is stamped with it when it is written, which
 * is what lets a build refuse to recompile a page made by a newer runtime, and what keeps
 * a version's schema judged as it was written rather than as the current runtime derives
 * it.
 */
export const UI_RUNTIME_VERSION = 1;

/**
 * The version's stamped runtime, if it is one this build can regenerate.
 *
 * A page made by a newer runtime may use a field or an endpoint this build does not know,
 * so its source is not recompiled here: the stored bytes stand.
 */
export function recompilableRuntime(stamped: number | undefined): boolean {
  if (stamped === undefined) return true;
  return stamped <= UI_RUNTIME_VERSION;
}
