// Live proof for the desktop error message: bundle `probe-desktop-error.main.ts` and run it under
// plain node — it needs no Electron, only PowerShell and the real driver — then judge the report:
// a window without an automation tree fails with one clean line that names its state (hidden,
// minimized, gone), points at the tool that fixes it, and still invokes a window that works.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { distTestDir, root } from '../paths.mjs';

const bundle = join(distTestDir, 'probe-desktop-error.main.cjs');
const reportPath = join(distTestDir, 'probe-desktop-error.json');
mkdirSync(distTestDir, { recursive: true });
rmSync(reportPath, { force: true });

await build({
  entryPoints: [join(root, 'scripts/probes/probe-desktop-error.main.ts')],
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
  console.error(`[probe-desktop-error] no report (exit ${code})`);
  console.error(output.trim());
  process.exitCode = 1;
} else if (!report.ok) {
  for (const [name, result] of Object.entries(report.messages ?? {})) {
    console.log(`[probe-desktop-error] ${name}: ${(result.detail ?? '').split('\n')[0]}`);
  }
  console.log(`[probe-desktop-error] checks ${JSON.stringify(report.checks)}`);
  if (output.trim()) console.log(output.trim());
  console.log('[probe-desktop-error] FAIL');
  process.exitCode = 1;
} else {
  for (const [name, result] of Object.entries(report.messages ?? {})) {
    console.log(`[probe-desktop-error] ${name} (${result.ms} ms): ${result.detail.split('\n')[0]}`);
  }
  console.log(`[probe-desktop-error] checks ${JSON.stringify(report.checks)}`);
  console.log('[probe-desktop-error] PASS');
  process.exitCode = 0;
}
