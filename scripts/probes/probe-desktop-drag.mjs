// Live proof for the desktop drag: bundle `probe-desktop-drag.main.ts` and run it under plain
// node — it needs no Electron, only PowerShell and the real driver — then judge the report:
// one press held across the whole travel, moves heading for the target, and a dark run painted
// along the line where a row of clicks would have left dots.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { root, distTestDir } from '../paths.mjs';

const bundle = join(distTestDir, 'probe-desktop-drag.main.cjs');
const reportPath = join(distTestDir, 'probe-desktop-drag.json');
mkdirSync(distTestDir, { recursive: true });
rmSync(reportPath, { force: true });

await build({
  entryPoints: [join(root, 'scripts/probes/probe-desktop-drag.main.ts')],
  bundle: true,
  outfile: bundle,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  logLevel: 'warning',
});

const child = spawn(process.execPath, [bundle, `--report=${reportPath}`], {
  cwd: root,
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let output = '';
child.stdout.on('data', (chunk) => (output += chunk));
child.stderr.on('data', (chunk) => (output += chunk));

const code = await new Promise((resolve) => child.on('exit', resolve));
const report = existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, 'utf8')) : null;

if (!report) {
  console.error(`[probe-desktop-drag] no report (exit ${code})`);
  console.error(output.trim());
  process.exitCode = 1;
} else if (report.error) {
  console.error(`[probe-desktop-drag] probe threw: ${report.error}`);
  process.exitCode = 1;
} else {
  const e = report.events ?? {};
  const p = report.pixels ?? {};
  console.log(
    `[probe-desktop-drag] drag ${report.drag?.from?.x},${report.drag?.from?.y} → ` +
      `${report.drag?.to?.x},${report.drag?.to?.y} in ${report.drag?.steps} steps`,
  );
  console.log(
    `  events down=${e.down} move=${e.move} up=${e.up} hover=${e.hover} ` +
      `insideOnePress=${e.insideOnePress} monotonic=${e.monotonic} arrivedWithin=${e.arrivedWithinPx}px`,
  );
  console.log(
    `  pixels onLine=${p.on}/${p.samples} control=${p.off}/${p.samples} inkBox=±${p.radius}px`,
  );
  console.log(`  checks ${JSON.stringify(report.checks)}`);
  console.log(`[probe-desktop-drag] ${report.ok ? 'PASS' : 'FAIL'}`);
  process.exitCode = report.ok ? 0 : 1;
}
