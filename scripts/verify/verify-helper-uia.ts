/**
 * Live check of the helper's UI Automation commands against a throwaway Electron window, with
 * the PowerShell driver reading the same window for comparison. NOT part of `npm run check`.
 *
 * It types on the real keyboard: `node scripts/verify/verify-helper-uia.mjs`, unattended input off.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { HelperClient } from '../../src/service/desktop/helperClient';
import { HelperUi } from '../../src/service/desktop/helperUi';
import { WindowsDriver } from '../../src/service/desktop/windowsDriver';
import { toWindows, type RawWindow } from '../../src/service/desktop/windowRecords';
import type { UiNode } from '../../src/service/desktop/types';

const dir = resolve('.local/dist-test/helper-uia');
const state = join(dir, 'state.json');
const TITLE = 'bee-uia-target';

const APP = `
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const page = \`<title>${TITLE}</title><body>
<textarea id="t" aria-label="notes" style="width:360px;height:100px">start</textarea><br>
<button id="b">press</button>
<label><input type="checkbox" id="c">agree</label><br>
<input id="i" aria-label="field">
<script>window.log = { clicks: 0 }; b.onclick = () => log.clicks++;</script>\`;
app.setPath('userData', ${JSON.stringify(join(dir, 'profile'))});
app.whenReady().then(async () => {
  const win = new BrowserWindow({ x: 100, y: 100, width: 420, height: 320 });
  win.setMenu(null);
  await win.loadURL('data:text/html,' + encodeURIComponent(page));
  win.focus();
  await win.webContents.executeJavaScript('t.focus(); t.setSelectionRange(5, 5)');
  setInterval(async () => {
    const seen = await win.webContents.executeJavaScript('({ ...log, text: t.value, field: i.value, checked: c.checked })');
    fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(seen));
  }, 100);
});
`;

interface Seen {
  clicks: number;
  text: string;
  field: string;
  checked: boolean;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function read(): Promise<Seen> {
  await sleep(400);
  return JSON.parse(readFileSync(state, 'utf8')) as Seen;
}

const shape = (n: UiNode) =>
  `${n.depth} ${n.controlType} "${n.name}" #${n.automationId} [${[...n.patterns].sort().join(',')}]`;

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
  const list = async () => toWindows(await client.request<RawWindow[]>('list'));
  const ui = new HelperUi(client, async (h) => (await list()).find((w) => w.handle === h));
  const report: Record<string, unknown>[] = [];
  const check = (name: string, ok: boolean, detail: unknown, ms?: number) =>
    report.push({ name, ok, ms, detail });
  const timed = async <T>(work: () => Promise<T>): Promise<[T, number]> => {
    const started = Date.now();
    return [await work(), Date.now() - started];
  };

  try {
    let handle = '';
    for (let i = 0; i < 40 && !(handle && existsSync(state)); i++) {
      await sleep(250);
      handle = (await list()).find((w) => w.title === TITLE)?.handle ?? '';
    }
    if (!handle) throw new Error('the target window never appeared');
    // Chromium builds its tree only once a client has asked for it.
    await ui.uiTree(handle, 24, 400);
    await sleep(1000);

    const [tree, treeMs] = await timed(() => ui.uiTree(handle, 24, 400));
    const find = (type: string, name: string) =>
      tree.nodes.find((n) => n.controlType === type && n.name === name);
    check(
      'tree',
      Boolean(find('Edit', 'notes') && find('Button', 'press') && find('CheckBox', 'agree')),
      `${tree.nodes.length} nodes`,
      treeMs,
    );

    const [old, oldMs] = await timed(() => new WindowsDriver().uiTree(handle, 24, 400));
    const mine = tree.nodes.map(shape);
    const theirs = old.nodes.map(shape);
    const differences = Array.from({ length: Math.max(mine.length, theirs.length) }, (_, i) => i)
      .filter((i) => mine[i] !== theirs[i])
      .map((i) => ({ i, helper: mine[i], powershell: theirs[i] }));
    check('same tree as PowerShell', differences.length === 0, differences.slice(0, 8), oldMs);

    const [pressed, invokeMs] = await timed(() => ui.invoke(handle, { controlType: 'Button', name: 'press' }));
    check('invoke', pressed.ok && (await read()).clicks === 1, pressed.detail, invokeMs);

    const toggled = await ui.invoke(handle, { controlType: 'CheckBox', name: 'agree' });
    check('toggle', toggled.ok && (await read()).checked, toggled.detail);

    const [set, setMs] = await timed(() => ui.setValue(handle, { controlType: 'Edit', name: 'field' }, 'filled ✓'));
    check('setValue', set.ok && (await read()).field === 'filled ✓', set.detail, setMs);

    const missing = await ui.invoke(handle, { name: 'no such thing' });
    check('no match', !missing.ok, missing.detail);

    const [got, readMs] = await timed(() => ui.readText(handle, { controlType: 'Edit', name: 'notes' }));
    check('readText', got.text === 'start', got, readMs);

    const box = find('Edit', 'notes')?.bounds;
    if (!box) throw new Error('the notes box has no bounds');
    // The right end of the first line, so the caret lands after the text.
    await client.request('click', { handle, x: box.x + box.width - 30, y: box.y + 10, travelMs: 0 });
    const [typed, typeMs] = await timed(() => ui.typeText(handle, ' and more'));
    const seen = await read();
    check('typeText verified', Boolean(typed.verified) && seen.text === 'start and more', { typed, text: seen.text }, typeMs);

    const [chord, chordMs] = await timed(() => ui.hotkey(handle, '^a{DEL}'));
    check('hotkey', (await read()).text === '', chord, chordMs);
  } catch (error) {
    check('run', false, (error as Error).message);
  } finally {
    client.dispose();
    app.kill();
  }

  writeFileSync(resolve('.local/dist-test/helper-uia-report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.some((r) => !r.ok) ? 2 : 0);
}

void main();
