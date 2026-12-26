// Live proof for the marker on element-targeted desktop actions: bundle
// `probe-desktop-marker-actions.main.ts` and run it under plain node — it needs no Electron, only
// PowerShell and the real driver — then judge the report: invoke, set_value, type and hotkey each
// raise a marker at the control they act on, with their own glyph, and a selector that matches
// nothing leaves no mark and still fails the way it always did.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { root, distTestDir } from '../paths.mjs';

const bundle = join(distTestDir, 'probe-desktop-marker-actions.main.cjs');
const reportPath = join(distTestDir, 'probe-desktop-marker-actions.json');
mkdirSync(distTestDir, { recursive: true });
rmSync(reportPath, { force: true });

await build({
  entryPoints: [join(root, 'scripts/probes/probe-desktop-marker-actions.main.ts')],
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
  console.error(`[probe-desktop-marker-actions] no report (exit ${code})`);
  console.error(output.trim());
  process.exitCode = 1;
} else {
  const marks = report.marks ?? [];
  console.log(`[probe-desktop-marker-actions] ${marks.length} mark(s):`);
  for (const mark of marks) console.log(`  ${mark.step}: ${mark.kind} at ${mark.x},${mark.y}`);
  console.log(`  targets ${JSON.stringify(report.targets)}`);
  console.log(`  checks ${JSON.stringify(report.checks)}`);
  if (!report.ok) for (const line of report.detail ?? []) console.log(`  ${line}`);
  console.log(`[probe-desktop-marker-actions] ${report.ok ? 'PASS' : 'FAIL'}`);
  process.exitCode = report.ok ? 0 : 1;
}
