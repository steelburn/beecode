// Live proof for the tab-strip ✕ on the browser tab: hibernate vs. close, the records they leave
// behind, and the tab a session is still working in.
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
  console.error(`[probe-close-browser] electron not installed at ${exe}`);
  process.exit(1);
}

const outDir = join(distTestDir, 'probe-close-browser');
const bundle = join(outDir, 'main.cjs');
const workspace = join(distTestDir, 'probe-close-browser-workspace');
const userData = join(distTestDir, 'probe-close-browser-user-data');
const reportPath = join(outDir, 'report.json');
mkdirSync(outDir, { recursive: true });
rmSync(workspace, { recursive: true, force: true });
// A profile left by an earlier run would have its own records under `browser-tabs/`.
rmSync(userData, { recursive: true, force: true });
mkdirSync(workspace, { recursive: true });
rmSync(reportPath, { force: true });

await build({
  entryPoints: [join(root, 'scripts', 'probes', 'probe-close-browser.main.ts')],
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

// Three flushes, each a scroll round trip, plus a retry that waits HIBERNATE_RETRY_MS (5 s).
const timer = setTimeout(() => {
  console.error('[probe-close-browser] timed out — killing the run');
  child.kill();
}, 120_000);
const status = await new Promise((done) => {
  child.on('error', (error) => {
    console.error(`[probe-close-browser] spawn failed: ${error.message}`);
    done(null);
  });
  child.on('exit', (code) => done(code));
});
clearTimeout(timer);

if (output.trim()) console.log(output.trim());
if (!existsSync(reportPath)) {
  console.error(`[probe-close-browser] no report written (child exit ${status ?? 'null'})`);
  process.exit(1);
}
const report = JSON.parse(readFileSync(reportPath, 'utf8'));
console.log(JSON.stringify(report, null, 2));

const ok =
  !report.error &&
  report.tabsBeforeClose === 3 &&
  // Hibernate: the dock is gone, every tab asleep, one record each on disk.
  report.afterHibernate?.visible === false &&
  report.afterHibernate?.tabs === 3 &&
  report.afterHibernate?.hibernated === 3 &&
  report.afterHibernate?.records === 3 &&
  // Reopening shows the same three tabs — not a home tab on top — and wakes exactly one,
  // whose record goes away as its page comes back.
  report.afterReopen?.visible === true &&
  report.afterReopen?.tabs === 3 &&
  report.afterReopen?.awake === 1 &&
  report.afterReopen?.asleep === 2 &&
  report.afterReopen?.records === 2 &&
  // Close: nothing left, on screen or on disk.
  report.afterClose?.visible === false &&
  report.afterClose?.tabs === 0 &&
  report.afterClose?.records === 0 &&
  // The session still working in the tab holds the flush back...
  report.busyDeferred?.visible === false &&
  report.busyDeferred?.tabs === 1 &&
  report.busyDeferred?.hibernated === 0 &&
  report.busyDeferred?.records === 0 &&
  // ...and the retry finishes it once the session lets go.
  report.busyThenFlushed?.hibernated === 1 &&
  report.busyThenFlushed?.records === 1;

console.log(ok ? '[probe-close-browser] PASS' : '[probe-close-browser] FAIL');
process.exit(ok ? 0 : 1);
