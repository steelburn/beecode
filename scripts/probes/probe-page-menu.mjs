// Live proof of the dock page's right-click menu: a right click inside the attached page builds
// the rows `pageMenu.ts` describes, and a tab that is not the view on screen builds none even
// though the page still sees the click. Bundle `probe-page-menu.main.ts`, run it in a real
// Electron main process, and judge the report.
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
  console.error(`[probe-page-menu] no electron binary at ${exe} - run npm install`);
  process.exit(1);
}

const outDir = join(distTestDir, 'probe-page-menu');
const bundle = join(outDir, 'main.cjs');
const workspace = join(distTestDir, 'probe-page-menu-workspace');
const reportPath = join(outDir, 'report.json');
mkdirSync(outDir, { recursive: true });
rmSync(workspace, { recursive: true, force: true });
mkdirSync(workspace, { recursive: true });
rmSync(reportPath, { force: true });

await build({
  entryPoints: [join(root, 'scripts', 'probes', 'probe-page-menu.main.ts')],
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
    `--user-data-dir=${join(distTestDir, 'probe-page-menu-user-data')}`,
    '--disable-gpu',
  ],
  { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
);
let output = '';
child.stdout.on('data', (chunk) => (output += chunk));
child.stderr.on('data', (chunk) => (output += chunk));

const timer = setTimeout(() => {
  console.error('[probe-page-menu] timed out - killing the run');
  child.kill();
}, 120_000);

const status = await new Promise((resolve) => child.on('exit', resolve));
clearTimeout(timer);

if (!existsSync(reportPath)) {
  console.error(output);
  console.error(`[probe-page-menu] no report written (child exit ${status ?? 'null'})`);
  process.exit(1);
}

const report = JSON.parse(readFileSync(reportPath, 'utf8'));
console.log(JSON.stringify(report, null, 2));

const plainRows = ['Back (off)', 'Forward (off)', 'Reload'];
const expected = [
  { name: 'plain', rows: plainRows },
  { name: 'link', rows: ['Open link in new tab', 'Copy link address', '---', ...plainRows] },
  { name: 'field', rows: ['Cut', 'Copy', 'Paste', 'Select all', '---', ...plainRows] },
  // Parked: the tab is not the view on screen, so the host stays out of it - while the page
  // still saw the click, which is what tells this apart from "the click never arrived".
  // (A page that draws its own menu is `probe-context-menu`'s case: Electron never asks here.)
  { name: 'parked', rows: [], sawClick: true },
];

const cases = report.cases ?? [];
const ok =
  !report.error &&
  expected.every((want, index) => {
    const got = cases[index];
    if (!got || got.name !== want.name) return false;
    if (JSON.stringify(got.rows) !== JSON.stringify(want.rows)) return false;
    return want.sawClick ? got.pageSawContextmenu === true : true;
  }) &&
  cases.length === expected.length;

for (const want of expected) {
  const got = cases.find((entry) => entry.name === want.name);
  console.log(
    `[probe-page-menu] ${want.name}: ${got ? JSON.stringify(got.rows) : 'missing'}${
      got?.pageSawContextmenu ? ' (the page saw the click)' : ''
    }${got?.error ? ` error: ${got.error}` : ''}`,
  );
}
console.log(
  `[probe-page-menu] parked tab saw the click: ${cases.find((entry) => entry.name === 'parked')?.pageSawContextmenu === true}`,
);
console.log(`[probe-page-menu] ${ok ? 'PASS' : 'FAIL'}`);
process.exit(ok ? 0 : 1);
