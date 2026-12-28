// Prototype of the external-browser sign-in handoff: bundle `probe-signin.main.ts`, run it in
// a real Electron main process, print the report. Opens and closes Chrome/Edge windows with
// throwaway profiles. Same environment scrubbing as the other probes.
//
// To try a real sign-in yourself:
//   node scripts/probes/probe-signin.mjs --url=https://site.example/login [--browser=chrome|edge] [--domain=a.com,b.com]
// Add --keep to store the login, then run with --reopen later, and --forget to delete it.
// Sign in, close every window of that browser, check the beeCode window, then close it.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { root, distTestDir } from '../paths.mjs';

const exe = join(
  root,
  'node_modules',
  'electron',
  'dist',
  process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron',
);
if (!existsSync(exe)) {
  console.error(`[probe-signin] electron not installed at ${exe}`);
  process.exit(1);
}

const outDir = join(distTestDir, 'probe-signin');
const bundle = join(outDir, 'main.cjs');
const reportPath = join(outDir, 'report.json');
mkdirSync(outDir, { recursive: true });
rmSync(reportPath, { force: true });

await build({
  entryPoints: [join(root, 'scripts', 'probes', 'probe-signin.main.ts')],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  external: ['electron'],
  logLevel: 'warning',
});

const env = { ...process.env };
for (const key of [
  'ELECTRON_RUN_AS_NODE',
  'VSCODE_NODE_COMPILE_CACHE_ROOT',
  'VSCODE_NODE_COMPILE_CACHE_KIND',
  'CHROME_CRASHPAD_PIPE_NAME',
  'ELECTRON_NO_ATTACH_CONSOLE',
]) {
  delete env[key];
}

const userData = join(outDir, 'user-data');
if (process.argv.length === 3 && process.argv[2] === '--forget') {
  rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  rmSync(join(outDir, 'kept.json'), { force: true });
  console.log('[probe-signin] kept login deleted');
  process.exit(0);
}

const manualArgs = process.argv.slice(2).filter((value) => /^(--(url|browser|domain)=|--(keep|reopen)$)/.test(value));
const manual = manualArgs.some((value) => value === '--reopen' || value.startsWith('--url='));
if (process.argv.length > 2 && (!manual || manualArgs.length !== process.argv.length - 2)) {
  console.error('[probe-signin] usage: [--url=<login page> [--browser=chrome|edge] [--domain=a.com,b.com] [--keep]] | --reopen | --forget');
  process.exit(1);
}

const child = spawn(
  exe,
  [bundle, `--report=${reportPath}`, `--profiles=${join(outDir, 'profiles')}`, `--user-data-dir=${userData}`, ...manualArgs],
  { cwd: root, env, stdio: ['ignore', 'inherit', 'inherit'] },
);
const timer = setTimeout(() => {
  console.error('[probe-signin] timed out — killing the run');
  child.kill();
}, manual ? 1_800_000 : 420_000);
// Ctrl+C must still reach the cleanup below: the profiles can hold a real login.
process.on('SIGINT', () => child.kill());
const status = await new Promise((done) => child.on('exit', done));
clearTimeout(timer);
try {
  rmSync(join(outDir, 'profiles'), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
} catch {
  console.error(`[probe-signin] could not delete ${join(outDir, 'profiles')} — close the browser and delete it by hand`);
}

if (!existsSync(reportPath)) {
  console.error(`[probe-signin] no report written (child exit ${status ?? 'null'})`);
  process.exit(1);
}
console.log(readFileSync(reportPath, 'utf8'));
