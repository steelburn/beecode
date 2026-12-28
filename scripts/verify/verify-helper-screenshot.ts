/**
 * Live check of the helper's screenshot command — NOT part of `npm run check`.
 *
 * `node scripts/verify/verify-helper-screenshot.mjs` captures a throwaway Electron window while
 * another one covers it, then checks the refusal for a minimized window.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { HelperClient } from '../../src/service/desktop/helperClient';
import { HelperWindows } from '../../src/service/desktop/helperWindows';

const dir = resolve('.local/dist-test/helper-screenshot');

const APP = `
const { app, BrowserWindow } = require('electron');
app.setPath('userData', ${JSON.stringify(join(dir, 'profile'))});
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.whenReady().then(async () => {
  const open = async (title, color) => {
    const win = new BrowserWindow({ x: 100, y: 100, width: 420, height: 380, title });
    win.setMenu(null);
    await win.loadURL('data:text/html,<title>' + title + '</title><body style="background:' + color + '">' + title);
    return win;
  };
  const target = await open('bee-shot-target', 'rgb(0,128,255)');
  await open('bee-shot-cover', 'rgb(255,0,0)');
  const poll = setInterval(() => {
    if (!require('node:fs').existsSync(${JSON.stringify(join(dir, 'minimize'))})) return;
    clearInterval(poll);
    target.minimize();
  }, 100);
});
`;

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** RGB at the middle of an 8-bit RGB PNG, undoing the per-row filters. */
function centrePixel(png: Buffer): string {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const chunks: Buffer[] = [];
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12) {
    if (png.toString('ascii', at + 4, at + 8) === 'IDAT') chunks.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  }
  const data = inflateSync(Buffer.concat(chunks));
  const stride = width * 3;
  let above = Buffer.alloc(stride);
  for (let y = 0; ; y++) {
    const filter = data[y * (stride + 1)];
    const row = Buffer.from(data.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= 3 ? row[i - 3] : 0;
      const b = above[i];
      const c = i >= 3 ? above[i - 3] : 0;
      const p = a + b - c;
      const paeth =
        Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      row[i] += [0, a, b, (a + b) >> 1, paeth][filter];
    }
    if (y === height >> 1) {
      const x = (width >> 1) * 3;
      return [...row.subarray(x, x + 3)].join(',');
    }
    above = row;
  }
}

async function main(): Promise<void> {
  const exe = resolve('native/desktop-helper/target/release/beecode-desktop-helper.exe');
  if (!existsSync(exe)) throw new Error(`build the helper first: ${exe}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'main.js'), APP);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = spawn(resolve('node_modules/electron/dist/electron.exe'), [join(dir, 'main.js')], { env });
  const client = new HelperClient({ command: exe });
  const windows = new HelperWindows(client);
  const report: Record<string, unknown>[] = [];

  try {
    const find = async (title: string) => (await windows.listWindows()).find((w) => w.title === title)?.handle;
    let target: string | undefined;
    let cover: string | undefined;
    for (let i = 0; i < 40 && !(target && cover); i++) {
      await sleep(250);
      target = await find('bee-shot-target');
      cover = await find('bee-shot-cover');
    }
    if (!target || !cover) throw new Error('the target windows never appeared');
    await sleep(1000);

    for (const run of [1, 2, 3]) {
      const started = Date.now();
      const shot = await windows.screenshot(target);
      const ms = Date.now() - started;
      const png = Buffer.from(shot.png, 'base64');
      writeFileSync(join(dir, 'target.png'), png);
      const ok = png.readUInt32BE(16) === shot.width && png.readUInt32BE(20) === shot.height;
      const colour = centrePixel(png);
      report.push({ name: `capture ${run}`, ok: ok && colour === '0,128,255', colour, ms, size: `${shot.width}x${shot.height}`, bytes: png.length });
    }

    writeFileSync(join(dir, 'minimize'), '');
    await sleep(800);
    const message = await windows.screenshot(target).then(
      () => 'was not refused',
      (error: Error) => error.message,
    );
    report.push({ name: 'minimized is refused', ok: /minimized/.test(message), detail: message });
  } catch (error) {
    report.push({ name: 'run', ok: false, detail: String(error) });
  } finally {
    app.kill();
    client.dispose();
  }

  console.log(JSON.stringify(report, null, 2));
  process.exit(report.some((r) => !r.ok) ? 2 : 0);
}

void main();
