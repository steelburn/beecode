// Live proof for browser-tab hibernation: bundle `probe-hibernate.main.ts`, run it in a real
// Electron main process against a scratch workspace, and judge the report it writes.
//
// Same shell quirks as scripts/smoke.mjs: ELECTRON_RUN_AS_NODE turns Electron into Node and
// VS Code's compile cache makes Chromium children abort inside V8.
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
  console.error(`[probe-hibernate] electron not installed at ${exe}`);
  process.exit(1);
}

const outDir = join(distTestDir, 'probe-hibernate');
const bundle = join(outDir, 'main.cjs');
const workspace = join(distTestDir, 'probe-hibernate-workspace');
const reportPath = join(outDir, 'report.json');
mkdirSync(outDir, { recursive: true });
rmSync(workspace, { recursive: true, force: true });
mkdirSync(workspace, { recursive: true });
rmSync(reportPath, { force: true });

await build({
  entryPoints: [join(root, 'scripts', 'probes', 'probe-hibernate.main.ts')],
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
  [
    bundle,
    `--workspace=${workspace}`,
    `--report=${reportPath}`,
    `--user-data-dir=${join(distTestDir, 'probe-hibernate-user-data')}`,
  ],
  { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
);
let output = '';
child.stdout.on('data', (chunk) => (output += chunk));
child.stderr.on('data', (chunk) => (output += chunk));

// The flush waits out a 20 s quiet window and retries every 5 s, so this run is slow by design.
const timer = setTimeout(() => {
  console.error('[probe-hibernate] timed out — killing the run');
  child.kill();
}, 180_000);
const status = await new Promise((done) => {
  child.on('error', (error) => {
    console.error(`[probe-hibernate] spawn failed: ${error.message}`);
    done(null);
  });
  child.on('exit', (code) => done(code));
});
clearTimeout(timer);

if (output.trim()) console.log(output.trim());
if (!existsSync(reportPath)) {
  console.error(`[probe-hibernate] no report written (child exit ${status ?? 'null'})`);
  process.exit(1);
}
const report = JSON.parse(readFileSync(reportPath, 'utf8'));
console.log(JSON.stringify(report, null, 2));

const ok =
  !report.error &&
  report.open?.ok === true &&
  report.open?.tabs === 1 &&
  // Nothing on disk while the tab is live.
  report.recordsAfterOpen === 0 &&
  // Switching workspaces leaves no live page behind...
  report.tabsOnBeta === 0 &&
  // ...but was deferred rather than lost: the record appears on a later retry.
  report.recordsImmediately === 0 &&
  report.flushed === true &&
  report.recordsAfterFlush === 1 &&
  // Back in the workspace the tab is listed from the record, not as a live page.
  Array.isArray(report.parked) &&
  report.parked.length === 1 &&
  report.parked[0]?.hibernated === true &&
  // ...and the first call that needs it rebuilds the page.
  report.revived?.ok === true &&
  report.revived?.hibernated === false &&
  report.revived?.title === 'Hibernate Fixture' &&
  report.revived?.url?.includes('/page') === true &&
  report.tabsOnBetaAfterRoundTrip === 0;

console.log(ok ? '[probe-hibernate] PASS' : '[probe-hibernate] FAIL');
process.exit(ok ? 0 : 1);
