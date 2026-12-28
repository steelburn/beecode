/**
 * Live check of the helper's `launch` — NOT part of `npm run check`.
 *
 * Covers arguments, working directory and hand-off to an already running instance. Run it on
 * an attended desktop: `node scripts/verify/verify-helper-launch.mjs`. Everything it opens
 * comes from a scratch folder under `.local/dist-test` and is closed again.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { HelperClient } from '../../src/service/desktop/helperClient';
import { HelperWindows } from '../../src/service/desktop/helperWindows';
import type { LaunchResult } from '../../src/service/desktop/types';

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
// A space in every path, so quoting is exercised all the way through.
const scratch = resolve('.local/dist-test/launch check');
const tag = `bc${Date.now()}`;

const client = new HelperClient({
  command: resolve('native/desktop-helper/target/release/beecode-desktop-helper.exe'),
});
const windows = new HelperWindows(client);
const report: Record<string, unknown> = {};
let failed = false;

function check(name: string, ok: boolean, detail: unknown): void {
  report[name] = { ok, detail };
  if (!ok) failed = true;
}

async function attempt(exe: string, args: string[], cwd?: string) {
  const start = performance.now();
  let result: LaunchResult | undefined;
  let error: string | undefined;
  try {
    result = await windows.launch(exe, args, cwd);
  } catch (err) {
    error = (err as Error).message;
  }
  return { ms: Math.round(performance.now() - start), result, error };
}

async function readJson(path: string): Promise<any> {
  for (let i = 0; i < 40; i += 1) {
    if (existsSync(path)) {
      try {
        return JSON.parse(readFileSync(path, 'utf8'));
      } catch {
        // half written
      }
    }
    await delay(100);
  }
  return undefined;
}

async function closeTitled(title: string): Promise<void> {
  for (const w of await windows.listWindows()) {
    if (w.title.includes(title)) await windows.close(w.handle);
  }
}

async function argumentsAndCwd(): Promise<void> {
  const out = join(scratch, 'argv.json');
  const probe = join(scratch, 'argv probe.js');
  writeFileSync(
    probe,
    `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));
setTimeout(() => {}, 4000);`,
  );
  const sent = ['plain', 'two words', '', 'say "hi"', 'trailing\\', 'C:\\Program Files\\', 'a\\"b', 'ünï ✓', '%PATH%', 'a&b|c'];
  const run = await attempt(process.execPath, [probe, ...sent], scratch);
  const got = await readJson(out);
  check('arguments', JSON.stringify(got?.args) === JSON.stringify(sent), { sent, got: got?.args });
  check('cwd', got?.cwd?.toLowerCase() === scratch.toLowerCase(), got?.cwd);
  report.consoleLaunch = run;
}

async function singleInstance(): Promise<void> {
  const app = join(scratch, 'single instance app');
  const log = join(app, 'instances.json');
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: tag, main: 'main.js' }));
  writeFileSync(
    join(app, 'main.js'),
    `const { app, BrowserWindow } = require('electron');
const fs = require('fs');
app.setPath('userData', ${JSON.stringify(join(app, 'profile'))});
if (!app.requestSingleInstanceLock()) app.quit();
else {
  let win, handoffs = 0;
  const save = () => fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ handoffs, argv: process.argv }));
  app.on('second-instance', () => { handoffs += 1; save(); if (win.isMinimized()) win.restore(); win.focus(); });
  app.whenReady().then(() => {
    win = new BrowserWindow({ width: 500, height: 300, title: '${tag}' });
    win.loadURL('data:text/html,<title>${tag}</title>');
    save();
  });
  setTimeout(() => app.quit(), 60000);
}`,
  );
  const electron = resolve('node_modules/electron/dist/electron.exe');

  const first = await attempt(electron, [app]);
  await delay(500);
  check('singleInstance.first', !!first.result?.window?.title.includes(tag), first);

  const second = await attempt(electron, [app]);
  const state = await readJson(log);
  check('singleInstance.handoff', state?.handoffs === 1 && !!second.result?.window?.title.includes(tag), {
    ...second,
    appSawHandoffs: state?.handoffs,
  });

  await closeTitled(tag);
}

async function explorer(): Promise<void> {
  const folder = join(scratch, `${tag} folder`);
  mkdirSync(folder, { recursive: true });
  const exe = join(process.env.SystemRoot ?? 'C:\\Windows', 'explorer.exe');
  const first = await attempt(exe, [folder]);
  // Read the title again in case the folder was still loading when the window was reported.
  await delay(1000);
  const loaded = (await windows.listWindows()).find((w) => w.handle === first.result?.window?.handle);
  check('explorer.first', !!loaded?.title.includes(tag), { ...first, titleAfterLoad: loaded?.title });
  const second = await attempt(exe, [folder]);
  check('explorer.handoff', !!second.result?.window?.title.includes(tag), second);
  await delay(3000);
  await closeTitled(tag);
}

async function calculator(): Promise<void> {
  const isCalc = (w: { title: string }) => /calculator/i.test(w.title);
  if ((await windows.listWindows()).some(isCalc)) {
    report.calculator = 'skipped: Calculator is already open';
    return;
  }
  const exe = 'C:\\Windows\\System32\\calc.exe';
  const first = await attempt(exe, []);
  check('calculator.first', !!first.result?.window && isCalc(first.result.window), first);
  await delay(1000);
  const second = await attempt(exe, []);
  check('calculator.again', !!second.result?.window && isCalc(second.result.window), second);
  await closeTitled('Calculator');
}

async function main(): Promise<void> {
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  try {
    for (const scenario of [argumentsAndCwd, singleInstance, explorer, calculator]) {
      try {
        await scenario();
      } catch (err) {
        check(scenario.name, false, (err as Error).message);
      }
    }
  } finally {
    client.dispose();
  }
  writeFileSync('.local/dist-test/verify-helper-launch-report.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exit(failed ? 2 : 0);
}

void main();
