/**
 * `ui-runtime:text` is not a file on disk: it is the bundled submit runtime as text.
 *
 * `scripts/ui-runtime.mjs` builds `src/runtime/uiSubmitRuntime.ts` into one minified
 * IIFE and registers an esbuild resolver for this specifier, so the bundles that embed,
 * serve and archive the runtime read machine output through the `text` loader instead of
 * a string constant someone has to keep in step with the source.
 */
declare module 'ui-runtime:text' {
  const text: string;
  export default text;
}
