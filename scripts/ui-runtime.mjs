// The submit runtime a live slate ships with: one small browser bundle, built before the
// bundles that carry it.
//
// The runtime is a real module (`src/runtime/uiSubmitRuntime.ts`), not a string constant
// kept in step by hand. This script bundles it as its own IIFE target and registers the
// `ui-runtime:text` specifier that `src/shared/uiRuntimeBundle.ts` imports, so the machine
// output travels through esbuild's `text` loader instead of a template literal (which a
// minified bundle would break, since it contains backticks).
//
// That ordering is why the build has two passes. A watch needs the same edge: the plugin
// hands esbuild the built file as a watch input, so an edit to the runtime rebuilds every
// bundle that embeds, serves or archives it.
import * as esbuild from 'esbuild';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The runtime's source and the file the first pass writes. */
export const uiRuntimeSource = resolve(root, 'src', 'runtime', 'uiSubmitRuntime.ts');
export const uiRuntimeOut = resolve(root, 'dist', 'ui-runtime.js');

const SPECIFIER = /^ui-runtime:text$/;
const NAMESPACE = 'ui-runtime-text';

/** The seventh target: no electron, no node, no write of anything but the one file. */
export const uiRuntimeTarget = {
  entryPoints: [uiRuntimeSource],
  outfile: uiRuntimeOut,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome156',
  minify: true,
  legalComments: 'none',
  logLevel: 'silent',
};

/** First pass of the build: write `dist/ui-runtime.js`. */
export async function buildUiRuntime() {
  await mkdir(dirname(uiRuntimeOut), { recursive: true });
  await esbuild.build(uiRuntimeTarget);
  return uiRuntimeOut;
}

function textPlugin(load) {
  return {
    name: 'ui-runtime-text',
    setup(build) {
      build.onResolve({ filter: SPECIFIER }, () => ({ path: 'ui-runtime:text', namespace: NAMESPACE }));
      build.onLoad({ filter: /.*/, namespace: NAMESPACE }, load);
    },
  };
}

/**
 * The resolver for a build that runs after the first pass: read the file, and declare it a
 * watch input so a runtime edit reaches the bundles that embedded the old text.
 */
export function uiRuntimeTextFromFile(file = uiRuntimeOut) {
  return textPlugin(async () => ({
    contents: await readFile(file, 'utf8'),
    loader: 'text',
    watchFiles: [file],
  }));
}

/**
 * The resolver for a runner with no first pass — the test runner bundles test files on
 * their own. Builds the runtime once, in memory, and hands the same text to every bundle.
 */
export function uiRuntimeTextFromSource() {
  let text = null;
  return textPlugin(async () => {
    if (text === null) {
      const result = await esbuild.build({ ...uiRuntimeTarget, write: false });
      text = result.outputFiles[0].text;
    }
    return { contents: text, loader: 'text' };
  });
}
