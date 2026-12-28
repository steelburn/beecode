// Test runner: bundles each *.test.ts with esbuild (so the source stays extensionless
// ESM/TS) into CJS and runs the bundle with node:test. No test dependencies.
import * as esbuild from 'esbuild';
import { readdir, rm } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { join, relative, resolve } from 'node:path';
import { root, distTestDir } from './paths.mjs';
import { uiRuntimeTextFromSource } from './ui-runtime.mjs';

const outDir = distTestDir;
const only = process.argv.slice(2).filter((a) => !a.startsWith('-'));

/**
 * node:sqlite — which slateServe.test.ts imports directly — only loads behind
 * --experimental-sqlite on Node 22.5…23.3, and needs no flag from 23.4 on. Ask the runtime
 * instead of hardcoding a version table: a Node with no node:sqlite at all (before 22.5)
 * then gets no flag, so the run fails with the real error instead of a bad option.
 */
const sqliteFlags = (() => {
  const probe = (flags) =>
    spawnSync(process.execPath, [...flags, '-e', "require('node:sqlite')"], { stdio: 'ignore' }).status === 0;
  if (probe([])) return [];
  return probe(['--experimental-sqlite']) ? ['--experimental-sqlite'] : [];
})();

async function findTests(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.local') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await findTests(full)));
    else if (/\.test\.ts$/.test(entry.name)) found.push(full);
  }
  return found;
}

const all = await findTests(resolve(root, 'src'));
const selected = only.length ? all.filter((f) => only.some((o) => f.includes(o))) : all;

if (!selected.length) {
  console.error(`[test] no test files matched ${only.join(', ') || 'src/'}`);
  process.exit(1);
}

await rm(outDir, { recursive: true, force: true });

/** Built once per run, in memory: the runtime text every test bundle shares. */
const uiRuntimeText = uiRuntimeTextFromSource();

const outputs = [];
try {
  // A few bundles in flight at once: esbuild keeps one process per build, so the whole suite
  // used to spend well over a minute just waiting for them one after another.
  const inFlight = [];
  for (const file of selected) {
    const outfile = join(outDir, relative(resolve(root, 'src'), file).replace(/\\/g, '/').replace(/\.ts$/, '.cjs'));
    outputs.push(outfile);
    inFlight.push(
      esbuild
        .build({
          entryPoints: [file],
          outfile,
          bundle: true,
          platform: 'node',
          format: 'cjs',
          target: 'node24',
          sourcemap: 'inline',
          logLevel: 'warning',
          // A test that reaches the submit runtime gets the bundled bytes, as the app does.
          plugins: [uiRuntimeText],
        })
        .then(() => console.log(`[test] bundled ${relative(root, file)}`)),
    );
    if (inFlight.length >= 8) await Promise.all(inFlight.splice(0));
  }
  await Promise.all(inFlight);
} catch (err) {
  console.error('[test] bundling failed:', err);
  process.exit(1);
}

console.log(`[test] running ${outputs.length} test file(s)`);
const nodeArgs = [...sqliteFlags, '--disable-warning=ExperimentalWarning', '--test', ...outputs];
const child = spawn(process.execPath, nodeArgs, {
  stdio: 'inherit',
  cwd: root,
});
child.on('error', (err) => {
  console.error('[test] failed to start node --test:', err);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  console.log(`[test] node --test exited with ${code ?? signal}`);
  process.exit(code ?? 1);
});
