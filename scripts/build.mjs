// beeCode build: the app bundles (main, preload, service, help mcp, live host, renderer),
// the slate submit runtime and static assets.
// No runtime dependencies — everything the app executes is either bundled or a Node builtin.
import * as esbuild from 'esbuild';
import { cp, mkdir, readdir, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildUiRuntime, uiRuntimeTarget, uiRuntimeTextFromFile } from './ui-runtime.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(root, 'dist');
const watch = process.argv.includes('--watch');
// Production packaging passes --no-maps. A bundle map carries sourcesContent, i.e. the
// complete TypeScript source with every comment, and electron-builder packs the maps into
// app.asar (~6.5 MB of it). The default build keeps them: a stack thrown from src/ then
// still points at a real file and line.
const maps = !process.argv.includes('--no-maps');

/** @type {import('esbuild').BuildOptions} */
const common = {
  bundle: true,
  sourcemap: maps,
  logLevel: 'info',
  target: 'node24',
  external: ['electron'],
  define: {
    'process.env.NODE_ENV': watch ? '"development"' : '"production"',
  },
};

/** @type {import('esbuild').BuildOptions[]} */
const targets = [
  { ...common, entryPoints: [resolve(root, 'src/main/main.ts')], outfile: resolve(out, 'main.js'), platform: 'node', format: 'cjs' },
  // The smoke gate is its own bundle: main.js requires it by path only under --smoke, so
  // the harness (probe strings, fixtures, assertions) is not part of the app's main bundle.
  { ...common, entryPoints: [resolve(root, 'src/main/smoke.ts')], outfile: resolve(out, 'smoke.js'), platform: 'node', format: 'cjs' },
  { ...common, entryPoints: [resolve(root, 'src/preload/preload.ts')], outfile: resolve(out, 'preload.js'), platform: 'node', format: 'cjs' },
  { ...common, entryPoints: [resolve(root, 'src/service/index.ts')], outfile: resolve(out, 'service.js'), platform: 'node', format: 'cjs' },
  {
    // The help MCP server is its own process, spawned by whichever client wants the manual.
    // No Electron, no runtime dependencies: one file beside the bundles.
    ...common,
    entryPoints: [resolve(root, 'src/helpmcp/server.ts')],
    outfile: resolve(out, 'help-mcp.js'),
    platform: 'node',
    format: 'cjs',
    external: [],
  },
  {
    // The two helpers a *host* needs, as plain ESM: publish the slate CSP, validate the
    // post. Neither imports Electron, so this bundle also runs under a bare Node server.
    ...common,
    entryPoints: [resolve(root, 'src/shared/slateSubmit.ts'), resolve(root, 'src/shared/slateSandbox.ts')],
    outdir: resolve(out, 'host'),
    platform: 'node',
    format: 'esm',
    outExtension: { '.js': '.mjs' },
    external: [],
  },
  {
    ...common,
    entryPoints: [resolve(root, 'src/renderer/main.ts')],
    outfile: resolve(out, 'renderer', 'renderer.js'),
    platform: 'browser',
    format: 'iife',
    target: 'chrome156',
    external: [],
    define: {},
  },
];

/**
 * Every app bundle resolves `ui-runtime:text` to the pass-one output — one resolver, so
 * the same resolver also gives a watch build the file edge it needs to rebuild on an edit.
 */
const bundles = targets.map((target) => ({ ...target, plugins: [uiRuntimeTextFromFile()] }));

/**
 * A build without maps must also drop the previous build's maps: esbuild writes them but
 * never deletes, so a dist/main.js.map left by a dev run would still be packed.
 */
async function removeStaleMaps(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = resolve(dir, entry.name);
    if (entry.isDirectory()) await removeStaleMaps(p);
    else if (entry.name.endsWith('.map')) await rm(p, { force: true });
  }
}

async function copyAssets() {
  await mkdir(out, { recursive: true });
  await cp(resolve(root, 'src/renderer'), resolve(out, 'renderer'), {
    recursive: true,
    filter: (src) => !src.endsWith('.ts'),
  });
  // The changelog ships with the app: the "What's new" dialog reads it from next to the
  // bundles, and electron-builder already packs dist/**, so this is its only copy step.
  await cp(resolve(root, 'CHANGELOG.md'), resolve(out, 'CHANGELOG.md'));
}

await rm(out, { recursive: true, force: true });
// Pass one: the submit runtime, because the bundles below import it as text.
await buildUiRuntime();

if (watch) {
  // The runtime keeps its own context, so editing it rewrites dist/ui-runtime.js and the
  // bundles that read the file rebuild from there.
  const runtime = await esbuild.context(uiRuntimeTarget);
  await runtime.watch();
  const contexts = await Promise.all(bundles.map((t) => esbuild.context(t)));
  await Promise.all(contexts.map((c) => c.watch()));
  await copyAssets();
  console.log('[build] watching — edit, then relaunch Electron');
} else {
  await Promise.all(bundles.map((t) => esbuild.build(t)));
  if (!maps) await removeStaleMaps(out);
  await copyAssets();
  console.log(`[build] dist/ ready (${maps ? 'with' : 'without'} source maps)`);
}
