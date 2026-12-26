// Live proof for the dock's user-gesture popup passthrough: bundle `probe-popup.main.ts`, run it
// in a real Electron main process against a scratch workspace, and judge the report it writes.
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
  process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron',
);
if (!existsSync(exe)) {
  console.error(`[probe-popup] electron not installed at ${exe}`);
  process.exit(1);
}

const outDir = join(distTestDir, 'probe-popup');
const bundle = join(outDir, 'main.cjs');
const workspace = join(distTestDir, 'probe-popup-workspace');
const reportPath = join(outDir, 'report.json');
mkdirSync(outDir, { recursive: true });
rmSync(workspace, { recursive: true, force: true });
mkdirSync(workspace, { recursive: true });
rmSync(reportPath, { force: true });

await build({
  entryPoints: [join(root, 'scripts', 'probes', 'probe-popup.main.ts')],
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
    `--user-data-dir=${join(distTestDir, 'probe-popup-user-data')}`,
  ],
  { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
);
let output = '';
child.stdout.on('data', (chunk) => (output += chunk));
child.stderr.on('data', (chunk) => (output += chunk));

const timer = setTimeout(() => {
  console.error('[probe-popup] timed out — killing the run');
  child.kill();
}, 150_000);
const status = await new Promise((done) => {
  child.on('error', (error) => {
    console.error(`[probe-popup] spawn failed: ${error.message}`);
    done(null);
  });
  child.on('exit', (code) => done(code));
});
clearTimeout(timer);

if (output.trim()) console.log(output.trim());
if (!existsSync(reportPath)) {
  console.error(`[probe-popup] no report written (child exit ${status ?? 'null'})`);
  process.exit(1);
}
const report = JSON.parse(readFileSync(reportPath, 'utf8'));
console.log(JSON.stringify(report, null, 2));

const gestureFiles = (report.gesture?.newFiles ?? []).map((file) => file.name);
const ok =
  !report.error &&
  report.gesture?.clickOk === true &&
  report.gesture?.downloaded === true &&
  report.gesture?.download?.state === 'completed' &&
  gestureFiles.length === 1 &&
  gestureFiles[0] === 'cv1.txt' &&
  report.gesture?.windowsAfter === report.baselineWindows &&
  report.slowDownload?.clickOk === true &&
  report.slowDownload?.popupAppeared === true &&
  report.slowDownload?.aliveMidTransfer === true &&
  report.slowDownload?.download?.state === 'completed' &&
  (report.slowDownload?.newFiles ?? [])[0]?.name === 'slow.bin' &&
  (report.slowDownload?.newFiles ?? [])[0]?.bytes === 20_480 &&
  report.slowDownload?.windowsAfter === report.baselineWindows &&
  (report.plainPopup?.newFiles ?? []).length === 0 &&
  report.plainPopup?.windowsAfter === report.baselineWindows &&
  (report.noGesture?.newFiles ?? []).length === 0 &&
  report.noGesture?.windowsAfter === report.baselineWindows &&
  // Real input on the view makes the page's window request open a tab of our own.
  report.userClick?.armInput === true &&
  report.userClick?.openedAsTab === true &&
  report.userClick?.tabsAfter === (report.userClick?.tabsBefore ?? -1) + 1 &&
  /\/plain$/.test(report.userClick?.activeUrl ?? '') &&
  // …and the same page with no input stays blocked.
  report.scriptOnly?.tabsAfter === report.scriptOnly?.tabsBefore;
console.log(ok ? '[probe-popup] PASS' : '[probe-popup] FAIL');
process.exit(ok ? 0 : 1);
