// Live proof for the desktop AI marker: bundle `probe-desktop-marker.main.ts`, run it in a real
// Electron main process, and judge the window report — centred on the point, always on top,
// unfocusable, reused, and gone again on its own.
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
  console.error(`[probe-desktop-marker] no electron binary at ${exe} — run npm install first`);
  process.exit(1);
}

const bundle = join(distTestDir, 'probe-desktop-marker.main.cjs');
const reportPath = join(distTestDir, 'probe-desktop-marker.json');
const workspace = join(distTestDir, 'probe-desktop-marker-workspace');
mkdirSync(distTestDir, { recursive: true });
rmSync(reportPath, { force: true });

await build({
  entryPoints: [join(root, 'scripts/probes/probe-desktop-marker.main.ts')],
  bundle: true,
  outfile: bundle,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  logLevel: 'warning',
});

const env = { ...process.env };
for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE']) {
  delete env[key];
}

const child = spawn(
  exe,
  [
    bundle,
    `--workspace=${workspace}`,
    `--report=${reportPath}`,
    // Outside distTestDir: `npm test` wipes that tree and a live Electron profile inside it
    // makes the wipe fail with EBUSY.
    `--user-data-dir=${join(root, '.local', 'probe-desktop-marker-user-data')}`,
    '--disable-gpu',
  ],
  { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
);
let output = '';
child.stdout.on('data', (chunk) => (output += chunk));
child.stderr.on('data', (chunk) => (output += chunk));

const code = await new Promise((resolve) => child.on('exit', resolve));
const report = existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, 'utf8')) : null;

if (!report) {
  console.error(`[probe-desktop-marker] no report (exit ${code})`);
  console.error(output.trim());
  process.exitCode = 1;
} else if (report.error) {
  console.error(`[probe-desktop-marker] probe threw: ${report.error}`);
  process.exitCode = 1;
} else {
  const first = report.first;
  console.log(
    `[probe-desktop-marker] display scale ${report.display?.scaleFactor}; ` +
      `first marker at ${first?.point.x},${first?.point.y} bounds ${JSON.stringify(first?.bounds)}`,
  );
  console.log(
    `  centred=${first?.centred} visible=${first?.visibleWhileUp} alwaysOnTop=${first?.alwaysOnTop} ` +
      `focusable=${first?.focusable} reusedWindow=${report.reusedWindow} moved=${report.second?.moved}`,
  );
  console.log(
    `  hiddenAfterTimeout=${report.hiddenAfterTimeout} hiddenAfterSecond=${report.hiddenAfterSecond} ` +
      `disposed=${report.disposed}`,
  );
  const travel = report.travel;
  console.log(
    `  travel ${travel?.origin.x},${travel?.origin.y} -> ${travel?.target.x},${travel?.target.y} ` +
      `startedAtOrigin=${travel?.startedAtOrigin} startedAway=${travel?.startedAway} ` +
      `boxes=${travel?.boxes} backedUp=${travel?.backedUp} landed=${travel?.landed} ` +
      `arrival=${travel?.arrivalGlyphs.join('+') || 'none'} in ${travel?.arrivalAccent}`,
  );
  const drawn = Object.entries(report.glyphs ?? {})
    .map(([kind, seen]) => `${kind}:${seen.glyphs.join('+') || 'none'}${seen.accent === seen.expected ? '' : '!'}`)
    .join(' ');
  console.log(`  shaped=${report.shaped} glyphs ${drawn}`);
  console.log(`[probe-desktop-marker] ${report.ok ? 'PASS' : 'FAIL'}`);
  process.exitCode = report.ok ? 0 : 1;
}
