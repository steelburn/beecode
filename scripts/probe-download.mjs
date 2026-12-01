// Live proof for the dock download path: bundle `probe-download.main.ts`, run it in a real
// Electron main process against a scratch workspace, and print the report it writes.
//
// Same shell quirks as scripts/smoke.mjs: ELECTRON_RUN_AS_NODE turns Electron into Node and
// VS Code's compile cache makes Chromium children abort inside V8.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const exe = join(
  root,
  'node_modules',
  'electron',
  'dist',
  process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron',
);
if (!existsSync(exe)) {
  console.error(`[probe-download] electron not installed at ${exe}`);
  process.exit(1);
}

const outDir = join(root, 'dist-test', 'probe-download');
const bundle = join(outDir, 'main.cjs');
const workspace = join(root, 'dist-test', 'probe-workspace');
const workspaceTwo = join(root, 'dist-test', 'probe-workspace-2');
const reportPath = join(outDir, 'report.json');
mkdirSync(outDir, { recursive: true });
for (const dir of [workspace, workspaceTwo]) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
}
rmSync(reportPath, { force: true });

await build({
  entryPoints: [join(root, 'scripts', 'probe-download.main.ts')],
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
  [bundle, `--workspace=${workspace}`, `--workspace2=${workspaceTwo}`, `--report=${reportPath}`, `--user-data-dir=${join(root, 'dist-test', 'probe-user-data')}`],
  { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
);
let output = '';
child.stdout.on('data', (chunk) => (output += chunk));
child.stderr.on('data', (chunk) => (output += chunk));

const timer = setTimeout(() => {
  console.error('[probe-download] timed out — killing the run');
  child.kill();
}, 120_000);
const status = await new Promise((done) => {
  child.on('error', (error) => {
    console.error(`[probe-download] spawn failed: ${error.message}`);
    done(null);
  });
  child.on('exit', (code) => done(code));
});
clearTimeout(timer);

if (output.trim()) console.log(output.trim());
if (!existsSync(reportPath)) {
  console.error(`[probe-download] no report written (child exit ${status ?? 'null'})`);
  process.exit(1);
}
const report = JSON.parse(readFileSync(reportPath, 'utf8'));
console.log(JSON.stringify(report, null, 2));

const ok =
  !report.error &&
  report.sequential?.downloads?.length === 2 &&
  report.sequential.downloads.every((d) => d.state === 'completed') &&
  new Set(report.sequential.downloads.map((d) => d.path)).size === 2 &&
  report.afterFolder === true &&
  report.withoutWorkspace?.downloads?.length === 1 &&
  report.withoutWorkspace.downloads[0].state !== 'completed' &&
  report.withoutWorkspace.files.length === 0;
console.log(ok ? '[probe-download] PASS' : '[probe-download] FAIL');
process.exit(ok ? 0 : 1);
