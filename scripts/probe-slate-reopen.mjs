// Live proof for a live slate page coming back after it was put away: bundle
// `probe-slate-reopen.main.ts`, run it in a real Electron main process and judge the report.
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
  console.error(`[probe-slate-reopen] electron not installed at ${exe}`);
  process.exit(1);
}

const outDir = join(root, 'dist-test', 'probe-slate-reopen');
const bundle = join(outDir, 'main.cjs');
const reportPath = join(outDir, 'report.json');
mkdirSync(outDir, { recursive: true });
rmSync(reportPath, { force: true });

await build({
  entryPoints: [join(root, 'scripts', 'probe-slate-reopen.main.ts')],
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

const userData = join(root, 'dist-test', 'probe-slate-reopen-user-data');
rmSync(userData, { recursive: true, force: true });

const child = spawn(exe, [bundle, `--report=${reportPath}`, `--user-data-dir=${userData}`], {
  cwd: root,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let output = '';
child.stdout.on('data', (chunk) => (output += chunk));
child.stderr.on('data', (chunk) => (output += chunk));

const timer = setTimeout(() => {
  console.error('[probe-slate-reopen] timed out');
  try {
    child.kill();
  } catch {
    // already gone
  }
}, 90_000);

child.on('exit', () => {
  clearTimeout(timer);
  if (!existsSync(reportPath)) {
    console.error(`[probe-slate-reopen] no report\n${output}`);
    process.exit(1);
  }
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  if (report.error) {
    console.error(`[probe-slate-reopen] probe failed: ${report.error}\n${output}`);
    process.exit(1);
  }
  const load = (key) => report[key] ?? { state: {}, attached: {}, page: {} };
  const shows = ['first', 'second', 'third'].map((key) => {
    const step = load(key);
    return `${key}: visible=${step.state?.visible} attached=${step.attached?.attached} error="${step.state?.error ?? ''}" heading="${step.page?.heading ?? ''}"`;
  });
  for (const line of shows) console.log(`[probe-slate-reopen] ${line}`);
  for (const key of ['afterCovered', 'afterRealBounds']) {
    const step = load(key);
    console.log(
      `[probe-slate-reopen] ${key}: visible=${step.state?.visible} attached=${step.attached?.attached} covered=${step.attached?.covered}`,
    );
  }
  console.log(`[probe-slate-reopen] afterCoughed: covered=${report.afterCoughed?.attached?.covered}`);
  const ok =
    report.first?.state?.visible === true &&
    report.first?.attached?.attached === true &&
    report.first?.page?.heading === 'live-ran' &&
    report.afterHide?.state?.visible === false &&
    report.afterHide?.attached?.attached === false &&
    report.second?.state?.visible === true &&
    report.second?.attached?.attached === true &&
    report.second?.page?.heading === 'live-ran' &&
    report.third?.state?.visible === true &&
    report.third?.attached?.attached === true &&
    report.third?.page?.heading === 'live-ran' &&
    report.afterCovered?.attached?.attached === true &&
    report.afterRealBounds?.attached?.attached === true;
  console.log(ok ? '[probe-slate-reopen] PASS' : '[probe-slate-reopen] FAIL');
  process.exit(ok ? 0 : 1);
});
