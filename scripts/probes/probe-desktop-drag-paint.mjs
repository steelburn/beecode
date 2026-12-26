// Live proof for the drag glyph against the real Paint: bundle `probe-desktop-drag-paint.main.ts`,
// run it in a real Electron main process — it activates the Paint window it finds, drags across
// the canvas through the app's own WindowsDriver + DesktopMarker — and judge the report: the
// marker showed the drag glyph in its own colour, and the canvas gained ink along the line.
//
// Paint must be open and blank (`start mspaint`). `--dry=1` prints the window and the two points
// without dragging, which is what to run when the ribbon geometry has shifted.
//
// Same shell quirks as scripts/smoke.mjs: ELECTRON_RUN_AS_NODE turns Electron into Node and
// VS Code's compile cache makes Chromium children abort inside V8.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { root, distTestDir } from '../paths.mjs';

const dry = process.argv.includes('--dry');
const clickOnly = process.argv.includes('--click');
const noMarker = process.argv.includes('--nomarker');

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
  console.error(`[probe-desktop-drag-paint] no electron binary at ${exe} — run npm install first`);
  process.exit(1);
}

const bundle = join(distTestDir, 'probe-desktop-drag-paint.main.cjs');
const reportPath = join(distTestDir, 'probe-desktop-drag-paint.json');
mkdirSync(distTestDir, { recursive: true });
rmSync(reportPath, { force: true });

await build({
  entryPoints: [join(root, 'scripts/probes/probe-desktop-drag-paint.main.ts')],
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
    `--report=${reportPath}`,
    // Outside distTestDir: `npm test` wipes that tree and a live Electron profile inside it
    // makes the wipe fail with EBUSY.
    `--user-data-dir=${join(root, '.local', 'probe-desktop-drag-paint-user-data')}`,
    '--disable-gpu',
    ...(dry ? ['--dry'] : []),
    ...(clickOnly ? ['--click'] : []),
    ...(noMarker ? ['--nomarker'] : []),
  ],
  { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
);
let output = '';
child.stdout.on('data', (chunk) => (output += chunk));
child.stderr.on('data', (chunk) => (output += chunk));

const code = await new Promise((resolve) => child.on('exit', resolve));
const report = existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, 'utf8')) : null;

if (!report) {
  console.error(`[probe-desktop-drag-paint] no report (exit ${code})`);
  console.error(output.trim());
  process.exitCode = 1;
} else if (report.error) {
  console.error(`[probe-desktop-drag-paint] probe threw: ${report.error}`);
  process.exitCode = 1;
} else if (report.dry) {
  const b = report.paint.bounds;
  console.log(`[probe-desktop-drag-paint] paint "${report.paint.title}" ${b.x},${b.y} ${b.width}x${b.height}`);
  console.log(`[probe-desktop-drag-paint] drag ${report.from.x},${report.from.y} -> ${report.to.x},${report.to.y}`);
  console.log(`  expected kind ${report.expected.kind} in ${report.expected.accent}`);
  console.log('[probe-desktop-drag-paint] dry run');
} else {
  const stroke = report.stroke;
  console.log(
    `[probe-desktop-drag-paint] paint "${report.paint.title}" — ` +
      `${clickOnly ? 'click' : 'drag'} ${report.from.x},${report.from.y}` +
      `${clickOnly ? '' : ` -> ${report.to.x},${report.to.y}`}`,
  );
  console.log(
    `  marker samples=${report.marker.samples} kinds=${report.marker.kinds.join(',') || 'none'} ` +
      `glyphs=${report.marker.glyphs.join('+') || 'none'} accents=${report.marker.accents.join(',') || 'none'} ` +
      `boxes=${report.marker.boxes} travelled=${report.marker.travelSpan}px`,
  );
  console.log(
    `  ink onLine=${stroke.onLine}/${stroke.samples} control=${stroke.offLine}/${stroke.samples} ` +
      `box=±${stroke.inkRadius}px controlOffset=${stroke.controlOffset}`,
  );
  if (report.saw) {
    console.log(
      `  capture ${report.saw.capture.width}x${report.saw.capture.height} of ` +
        `${report.saw.capture.phys.width}x${report.saw.capture.phys.height} at ` +
        `${report.saw.capture.phys.x},${report.saw.capture.phys.y}`,
    );
    console.log(
      `  ink before ${JSON.stringify(report.saw.inkBefore)} after ${JSON.stringify(report.saw.inkAfter)}`,
    );
    for (const d of report.displays ?? []) {
      console.log(
        `  display ${d.id} dip ${d.bounds.x},${d.bounds.y} ${d.bounds.width}x${d.bounds.height} ` +
          `x${d.scaleFactor} phys ${d.phys.x},${d.phys.y} ${d.phys.width}x${d.phys.height}`,
      );
    }
  }
  if (report.drag.error) console.log(`  drag error: ${report.drag.error}`);
  console.log(`  checks ${JSON.stringify(report.checks)}`);
  console.log(`[probe-desktop-drag-paint] ${report.ok ? 'PASS' : 'FAIL'}`);
  process.exitCode = report.ok ? 0 : 1;
}
