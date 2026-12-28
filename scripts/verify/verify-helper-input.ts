/**
 * Live check of the helper's input commands — NOT part of `npm run check`.
 *
 * It moves the real mouse and types on the real keyboard, so run it on an attended desktop and
 * leave it alone: `node scripts/verify/verify-helper-input.mjs`. The target is a throwaway
 * Electron window that records what actually reaches it.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { HelperClient } from '../../src/service/desktop/helperClient';
import { HelperInput } from '../../src/service/desktop/helperInput';

const dir = resolve('.local/dist-test/helper-input');
const state = join(dir, 'state.json');
const TITLE = 'bee-input-target';

const APP = `
const { app, BrowserWindow, screen } = require('electron');
const fs = require('fs');
const page = \`<title>${TITLE}</title><body style="margin:0">
<textarea id="t" style="position:absolute;left:20px;top:20px;width:360px;height:120px"></textarea>
<button id="b" style="position:absolute;left:20px;top:160px;width:120px;height:40px">press</button>
<div id="d" style="position:absolute;left:20px;top:220px;width:360px;height:100px;background:#ddd"></div>
<script>
  window.log = { clicks: 0, drag: [] };
  let down = false;
  b.onclick = () => log.clicks++;
  t.onkeydown = (e) => { if (e.key === 'Tab') { e.preventDefault(); document.execCommand('insertText', false, String.fromCharCode(9)); } };
  d.onmousedown = (e) => { down = true; log.drag = [['down', e.clientX, e.clientY]]; };
  onmousemove = (e) => { if (down) log.drag.push(['move', e.clientX, e.clientY]); };
  onmouseup = (e) => { if (down) log.drag.push(['up', e.clientX, e.clientY]); down = false; };
</script>\`;
app.setPath('userData', ${JSON.stringify(join(dir, 'profile'))});
app.whenReady().then(async () => {
  const win = new BrowserWindow({ x: 100, y: 100, width: 420, height: 380, useContentSize: true });
  win.setMenu(null);
  await win.loadURL('data:text/html,' + encodeURIComponent(page));
  win.focus();
  setInterval(async () => {
    const seen = await win.webContents.executeJavaScript('({ ...log, text: t.value })');
    const origin = win.getContentBounds();
    const at = (x, y) => screen.dipToScreenPoint({ x: origin.x + x, y: origin.y + y });
    fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify({
      ...seen,
      text: seen.text,
      points: { box: at(200, 80), button: at(80, 180), from: at(60, 270), to: at(340, 270) },
    }));
  }, 100);
});
`;

interface Seen {
  clicks: number;
  text: string;
  drag: [string, number, number][];
  points: Record<'box' | 'button' | 'from' | 'to', { x: number; y: number }>;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function read(): Promise<Seen> {
  await sleep(400);
  return JSON.parse(readFileSync(state, 'utf8')) as Seen;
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
  const input = new HelperInput(client, 250);
  const report: Record<string, unknown>[] = [];
  const check = (name: string, ok: boolean, detail: unknown, ms?: number) =>
    report.push({ name, ok, ms, detail });
  const timed = async <T>(work: () => Promise<T>): Promise<number> => {
    const started = Date.now();
    await work();
    return Date.now() - started;
  };
  const refused = async (name: string, expected: RegExp, work: () => Promise<unknown>) => {
    const message = await work().then(
      () => 'was not refused',
      (error: Error) => error.message,
    );
    check(name, expected.test(message), message);
  };

  try {
    let handle = '';
    for (let i = 0; i < 40 && !(handle && existsSync(state)); i++) {
      await sleep(250);
      const windows = await client.request<{ handle: string; title: string }[]>('list');
      handle = windows.find((w) => w.title === TITLE)?.handle ?? '';
    }
    if (!handle) throw new Error('the target window never appeared');
    let seen = await read();
    const { box, button, from, to } = seen.points;

    let ms = await timed(() => input.click(handle, button.x, button.y));
    seen = await read();
    check('click', seen.clicks === 1, seen.clicks, ms);

    ms = await timed(() => input.drag(handle, from, to));
    seen = await read();
    const path = seen.drag;
    const last = path[path.length - 1];
    check(
      'drag',
      path[0]?.[0] === 'down' && last?.[0] === 'up' && Math.abs(last[1] - 340) <= 2 && path.length > 5,
      { events: path.length, first: path[0], last },
      ms,
    );

    await input.click(handle, box.x, box.y);
    const text = 'Hi {there} +^%~() é 漢 😀\nsecond\tline';
    ms = await timed(() => input.typeText(handle, text));
    seen = await read();
    check('type text', seen.text === text, seen.text, ms);

    ms = await timed(() => input.sendKeys(handle, '^a{DEL}'));
    seen = await read();
    check('select all and delete', seen.text === '', seen.text, ms);

    await input.sendKeys(handle, '+(ab)c{X 3}{+}{}}~1');
    seen = await read();
    check('chords', seen.text === 'ABcXXX+}\n1', seen.text);

    await refused('bad chord sends nothing', /Unsupported key chord/, () => input.sendKeys(handle, 'z{NOPE}'));
    await refused('point outside the window', /outside the window frame/, () => input.click(handle, 5, 5));
    check('nothing typed by refusals', (await read()).text === seen.text, seen.text);

    await client.request('window', { handle });
  } catch (error) {
    check('run', false, String(error));
  } finally {
    app.kill();
    client.dispose();
  }

  writeFileSync(join(dir, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.some((r) => !r.ok) ? 2 : 0);
}

void main();
