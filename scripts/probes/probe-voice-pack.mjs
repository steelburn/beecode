// Live proof for the voice pack: bundle `probe-voice-pack.main.ts`, run it in a real Electron main
// process — it boots the REAL app itself, twice, with TTS on and off — and judge the report.
//
// Needs the pack actually installed in ~/.beecode/toolchain (npm run media:fetch); the probe
// junctions it into a scratch home and never writes the user's config. `--engine=piper` proves
// the file-per-voice engine instead of the kokoro pack (its voices must be on disk too).
//
// Same shell quirks as scripts/smoke.mjs: ELECTRON_RUN_AS_NODE turns Electron into Node and
// VS Code's compile cache makes Chromium children abort inside V8.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { root, distTestDir } from '../paths.mjs';

/** Which engine the probe proves: the kokoro pack, or piper's file-per-voice set. */
const engine =
  process.argv.find((a) => a.startsWith('--engine='))?.slice('--engine='.length) === 'piper'
    ? 'piper'
    : 'kokoro';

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
  console.error(`[probe-voice-pack] electron not installed at ${exe}`);
  process.exit(1);
}

const outDir = join(distTestDir, 'probe-voice-pack');
const bundle = join(outDir, 'main.cjs');
const reportPath = join(outDir, 'report.json');
mkdirSync(outDir, { recursive: true });
rmSync(reportPath, { force: true });

await build({
  entryPoints: [join(root, 'scripts', 'probes', 'probe-voice-pack.main.ts')],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  logLevel: 'silent',
});

const env = { ...process.env };
for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'ELECTRON_ENABLE_LOGGING']) {
  delete env[key];
}

const child = spawn(exe, [bundle, `--report=${reportPath}`, `--engine=${engine}`, `--user-data-dir=${join(outDir, 'driver-user-data')}`], {
  cwd: root,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let output = '';
child.stdout.on('data', (chunk) => (output += chunk));
child.stderr.on('data', (chunk) => (output += chunk));

// Two app boots plus real synthesis: minutes, not seconds.
const timer = setTimeout(() => {
  console.error('[probe-voice-pack] timed out — killing the run');
  child.kill();
}, 420_000);
const status = await new Promise((done) => {
  child.on('exit', (code, signal) => done({ code, signal }));
});
clearTimeout(timer);

if (!existsSync(reportPath)) {
  console.error(output);
  console.error('[probe-voice-pack] no report was written');
  console.log('[probe-voice-pack] FAIL');
  process.exit(1);
}

const report = JSON.parse(readFileSync(reportPath, 'utf8'));
if (report.error) {
  console.error(output);
  console.error(`[probe-voice-pack] the probe failed: ${report.error}`);
  console.log('[probe-voice-pack] FAIL');
  process.exit(1);
}

const voices = report.pack?.voices ?? [];
const takes = report.takes ?? [];
// Piper writes 22.05 kHz files and the kokoro pack speaks at 24 kHz, so the rate is the
// engine's own — checking one against the other only ever proved which engine ran.
const SPEECH_RATE = engine === 'piper' ? 22050 : 24000;
const soundIsReal =
  takes.length === 3 &&
  takes.every((t) => t.seconds > 1 && t.bits === 16 && t.rate === SPEECH_RATE && t.played);
// The control (one voice, twice) has to be tighter than the pair of different voices, or the
// measurement says nothing about the voice.
const separates = (c) => Math.abs(c.rmsPercent) < 8 && Math.abs(c.zcrPercent) < 8;
const differs = (c) => Math.abs(c.rmsPercent) > 15 || Math.abs(c.zcrPercent) > 10;

const checks = {
  'the pack is reported': report.pack?.engine === engine && voices.length > 1,
  'the default is one of the voices': voices.includes(report.pack?.defaultVoice),
  'the composer offers every pack voice': voices.every((v) =>
    (report.composer?.pickerOptions ?? []).some((o) => o.value === v),
  ),
  'the composer offers the voice popup, and the picker and Hear button in it':
    report.composer?.menuButtonVisible && report.composer?.pickerVisible && report.composer?.hearVisible,
  [`Hear produced real ${SPEECH_RATE / 1000} kHz audio, three times`]: soundIsReal,
  'the same voice twice measures the same': separates(report.compare.control),
  'two voices measure differently': differs(report.compare.voices),
  'Settings lists a Hear button per pack voice':
    report.settings?.rows === voices.length && report.settings?.heard === voices.length,
  'a Settings Hear button speaks': (report.settings?.clip?.seconds ?? 0) > 1,
  'TTS off reports no pack': report.negative?.tts === false && report.negative?.pack == null,
  'TTS off offers nothing':
    report.negative?.menuButtonVisible === false &&
    report.negative?.pickerVisible === false &&
    report.negative?.hearVisible === false,
};

console.log(
  `[probe-voice-pack] pack: ${report.pack?.engine} · ${voices.length} voices · default ${report.pack?.defaultVoice}`,
);
for (const take of takes) {
  console.log(
    `[probe-voice-pack] ${take.label} ${take.voice}: ${take.seconds}s rms=${take.rms} zcr=${take.zcr} played=${take.played}`,
  );
}
console.log(
  `[probe-voice-pack] control ${JSON.stringify(report.compare.control)} vs voices ${JSON.stringify(report.compare.voices)}`,
);
console.log(`[probe-voice-pack] settings: ${report.settings?.rows} rows, ${report.settings?.heard} Hear buttons`);
console.log(`[probe-voice-pack] report: ${reportPath}`);

let ok = true;
for (const [label, pass] of Object.entries(checks)) {
  if (!pass) ok = false;
  console.log(`[probe-voice-pack] ${pass ? 'ok  ' : 'FAIL'} ${label}`);
}
console.log(ok ? '[probe-voice-pack] PASS' : '[probe-voice-pack] FAIL');
process.exit(ok ? 0 : 1);
