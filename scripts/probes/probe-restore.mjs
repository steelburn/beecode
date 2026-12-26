// Live proof that a restart restores a workspace's browser tabs — and only up to `maxTabs`.
//
// Bundles `probe-restore.main.ts`, runs it in a real Electron main process against a scratch
// workspace, and judges the report it writes. Same shell quirks as scripts/smoke.mjs:
// ELECTRON_RUN_AS_NODE turns Electron into Node, and VS Code's compile cache makes Chromium
// children abort inside V8.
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
  process.platform === 'win32'
    ? 'electron.exe'
    : process.platform === 'darwin'
      ? 'Electron.app/Contents/MacOS/Electron'
      : 'electron',
);
if (!existsSync(exe)) {
  console.error(`[probe-restore] electron not installed at ${exe}`);
  process.exit(1);
}

const outDir = join(distTestDir, 'probe-restore');
const bundle = join(outDir, 'main.cjs');
const workspace = join(distTestDir, 'probe-restore-workspace');
const reportPath = join(outDir, 'report.json');
const userData = join(distTestDir, 'probe-restore-user-data');

mkdirSync(outDir, { recursive: true });
rmSync(workspace, { recursive: true, force: true });
mkdirSync(workspace, { recursive: true });
// The store lives under userData: a leftover from an earlier run would change every count.
rmSync(userData, { recursive: true, force: true });
rmSync(reportPath, { force: true });

await build({
  entryPoints: [join(root, 'scripts', 'probes', 'probe-restore.main.ts')],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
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

const child = spawn(
  exe,
  [bundle, `--workspace=${workspace}`, `--report=${reportPath}`, `--user-data-dir=${userData}`],
  { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
);
let output = '';
child.stdout.on('data', (chunk) => (output += chunk));
child.stderr.on('data', (chunk) => (output += chunk));

const timer = setTimeout(() => {
  console.error('[probe-restore] timed out — killing the run');
  child.kill();
}, 120_000);
const status = await new Promise((done) => child.on('close', (code) => done(code)));
clearTimeout(timer);

if (!existsSync(reportPath)) {
  console.error(`[probe-restore] no report (exit ${status})\n${output}`);
  process.exit(1);
}
const report = JSON.parse(readFileSync(reportPath, 'utf8'));
console.log(JSON.stringify(report, null, 2));

const restoredUrls = Array.isArray(report.restoredUrls) ? report.restoredUrls : [];
const ok =
  report.error === undefined &&
  // Six live tabs in the first run, all six parked by the quit.
  report.tabsOnFirstRun === 6 &&
  report.recordsWhileRunning === 0 &&
  report.recordsAfterQuit === 6 &&
  // The restart brings them back on the first read, capped at the four the config allows.
  report.tabsOnRestart === 4 &&
  report.restoredParked === 4 &&
  report.overflowed === false &&
  restoredUrls.every((url) => String(url).startsWith('http://127.0.0.1:')) &&
  // And opening a tab afterwards still leaves the set inside the cap.
  report.tabsAfterOpen === 4 &&
  report.recordsAfterSecondQuit >= 4 &&
  // A workspace with a tab already open when its records are read: adoption fills the three
  // free slots, not four, so the set stays inside the cap instead of coming back at five.
  report.tabsAfterOpenBeforeRead === 4 &&
  report.parkedAfterOpenBeforeRead === 3 &&
  report.beforeReadOverflowed === false;

console.log(ok ? '[probe-restore] PASS' : '[probe-restore] FAIL');
process.exit(ok ? 0 : 1);
