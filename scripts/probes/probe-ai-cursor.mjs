// Live proof for the per-action AI cursor: bundle `probe-ai-cursor.main.ts`, run it in a real
// Electron main process, and judge the report — each of the five browser actions has to display
// its own glyph, in its own accent, on the point it hits, with the others hidden. The sixth glyph
// (drag) has no browser action behind it — a drag is a desktop gesture — so the probe shows it the
// way the page itself does and reads it back the same way.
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
  console.error(`[probe-ai-cursor] no electron binary at ${exe} — run npm install first`);
  process.exit(1);
}

const bundle = join(distTestDir, 'probe-ai-cursor.main.cjs');
const reportPath = join(distTestDir, 'probe-ai-cursor.json');
const workspace = join(distTestDir, 'probe-ai-cursor-workspace');
mkdirSync(distTestDir, { recursive: true });
rmSync(reportPath, { force: true });

await build({
  entryPoints: [join(root, 'scripts/probes/probe-ai-cursor.main.ts')],
  bundle: true,
  outfile: bundle,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  logLevel: 'warning',
});
rmSync(workspace, { recursive: true, force: true });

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
    // Outside distTestDir on purpose: `npm test` wipes that tree, and a leftover Electron
    // profile inside it makes the wipe fail with EBUSY.
    `--user-data-dir=${join(root, '.local', 'probe-ai-cursor-user-data')}`,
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
  console.error(`[probe-ai-cursor] no report (exit ${code})`);
  console.error(output.trim());
  process.exitCode = 1;
} else if (report.error) {
  console.error(`[probe-ai-cursor] probe threw: ${report.error}`);
  process.exitCode = 1;
} else {
  console.log('[probe-ai-cursor] per action: displayed glyph, accent and where it landed');
  for (const result of report.results ?? []) {
    const landed = result.landedAt ? `${result.landedAt.x},${result.landedAt.y}` : 'none';
    console.log(
      `  ${result.kind.padEnd(6)} ${result.ok ? 'ok  ' : 'FAIL'} shown=[${result.displayed.join(',')}] ` +
        `accent=${result.accent} aim=${result.aimedAt} @ ${result.point.x},${result.point.y} landed=${landed}`,
    );
    if (!result.ok) {
      console.log(`         actionOk=${result.actionOk} painted=${JSON.stringify(result.glyphAccents)} pulse=${result.ripplePulsing}`);
      console.log(`         overlays=${result.overlays} pointerStyle=${JSON.stringify(result.pointerStyleAttribute)}`);
    }
  }

  const ok = (report.results ?? []).length === 6 && report.results.every((result) => result.ok);
  console.log(`[probe-ai-cursor] ${ok ? 'PASS' : 'FAIL'}`);
  process.exitCode = ok ? 0 : 1;
}
