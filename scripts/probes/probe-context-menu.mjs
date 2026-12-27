// Live proof for the double-menu question: does a page that calls `preventDefault()` on
// `contextmenu` stop Electron from emitting `context-menu` on its WebContents? Bundle
// `probe-context-menu.main.ts`, run it in a real Electron main process, and judge the report.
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
  console.error(`[probe-context-menu] no electron binary at ${exe} — run npm install`);
  process.exit(1);
}

const outDir = join(distTestDir, 'probe-context-menu');
const bundle = join(outDir, 'main.cjs');
const workspace = join(distTestDir, 'probe-context-menu-workspace');
const reportPath = join(outDir, 'report.json');
mkdirSync(outDir, { recursive: true });
rmSync(workspace, { recursive: true, force: true });
mkdirSync(workspace, { recursive: true });
rmSync(reportPath, { force: true });

await build({
  entryPoints: [join(root, 'scripts', 'probes', 'probe-context-menu.main.ts')],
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
    `--user-data-dir=${join(distTestDir, 'probe-context-menu-user-data')}`,
    // A window may be shown if the hidden one does not deliver the click, and it must not
    // flash on the user's desktop while it does.
    '--disable-gpu',
  ],
  { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
);
let output = '';
child.stdout.on('data', (chunk) => (output += chunk));
child.stderr.on('data', (chunk) => (output += chunk));

const timer = setTimeout(() => {
  console.error('[probe-context-menu] timed out — killing the run');
  child.kill();
}, 120_000);

const status = await new Promise((resolve) => child.on('exit', resolve));
clearTimeout(timer);

if (!existsSync(reportPath)) {
  console.error(output);
  console.error(`[probe-context-menu] no report written (child exit ${status ?? 'null'})`);
  process.exit(1);
}

const report = JSON.parse(readFileSync(reportPath, 'utf8'));
console.log(JSON.stringify(report, null, 2));

const fired = (name) => report[name]?.fired === true;
// PASS is the answer the dock's right-click menu is designed around: a native menu can be
// added without a page that draws its own ending up with two menus on screen. A FAIL on `own`
// means the host has no way to know the page handled the event (a sandboxed page view has no
// preload to ask), and the menu would have to shrink to the editable/paste rows.
// The menu itself: the rows the host built for each right click, in case order. `own` drew its
// own menu and so got none of ours; the two cases on the re-activated plain tab are what prove
// the link and edit rows. The cdp right click is a *finding* - it arms the same gesture window
// a real one does, which is why the host also gates on the view being the one on screen.
const plainRows = ['Back (off)', 'Forward (off)', 'Reload'];
const editRows = ['Cut', 'Copy', 'Paste', 'Select all', '---', ...plainRows];
const linkRows = ['Open link in new tab', 'Copy link address', '---', ...plainRows];
const expectedMenus = [plainRows, plainRows, editRows, linkRows, plainRows];
const menus = report.menus ?? [];
const menusOk =
  menus.length === expectedMenus.length &&
  expectedMenus.every((rows, index) => JSON.stringify(menus[index]) === JSON.stringify(rows));

const ok =
  !report.error &&
  fired('control') &&
  !fired('own') &&
  report.own?.pageOwnMenuShown === true &&
  fired('ownNoPrevent') &&
  report.editable?.params?.isEditable === true &&
  (report.editable?.params?.selectionText ?? '').length > 0 &&
  (report.link?.params?.linkURL ?? '').length > 0;
  // The menu rows are reported, not judged, here: `probe-page-menu` owns the menu's own pass/fail.

console.log(`[probe-context-menu] control fired: ${fired('control')}`);
console.log(`[probe-context-menu] page prevented default, host event still fired: ${fired('own')} (page drew its own menu: ${report.own?.pageOwnMenuShown === true})`);
console.log(`[probe-context-menu] page left default alone, host event fired: ${fired('ownNoPrevent')}`);
console.log(`[probe-context-menu] a right click arms the user-gesture window: ${report.control?.armedByThisClick === true}`);
console.log(
  `[probe-context-menu] cdp right click — host event fired: ${fired('cdp')}, arms the gesture window: ${report.cdp?.armedByThisClick === true}${report.cdp?.error ? ` (${report.cdp.error})` : ''}`,
);
console.log(`[probe-context-menu] menus built: ${JSON.stringify(menus)} (expected ${JSON.stringify(expectedMenus)}, match ${menusOk})`);
console.log(`[probe-context-menu] ${ok ? 'PASS' : 'FAIL'}`);
process.exit(ok ? 0 : 1);
