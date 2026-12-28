import runtimeText from 'ui-runtime:text';

/**
 * The bundled submit runtime as text.
 *
 * Kept out of `uiRuntime.ts` so the constants stay cheap: the renderer needs the file name
 * to write a document, but only the code that serves or archives a page needs the bytes.
 * The text is machine output — `scripts/build.mjs` bundles `src/runtime/uiSubmitRuntime.ts`
 * into one minified IIFE and this specifier reads it through esbuild's `text` loader.
 */
export const UI_RUNTIME_TEXT: string = runtimeText;
