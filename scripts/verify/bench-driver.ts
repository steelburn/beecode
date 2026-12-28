/**
 * Live timing of each desktop action — NOT part of `npm run check`.
 *
 * Times the Windows driver alone (no model, no service) against Calculator, so the same run
 * can be repeated after the driver changes. Run it on an attended desktop:
 * `node scripts/verify/bench-driver.mjs`. The first sample of each action is reported apart,
 * because it includes whatever the driver has to start.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { WindowsDriver } from '../../src/service/desktop/windowsDriver';
import type { UiNode, WindowInfo } from '../../src/service/desktop/types';

const RUNS = 6;
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Timing {
  firstMs?: number;
  medianMs?: number;
  minMs?: number;
  maxMs?: number;
  error?: string;
}

const report: Record<string, Timing> = {};

async function time(name: string, action: () => Promise<unknown>): Promise<void> {
  const samples: number[] = [];
  try {
    for (let i = 0; i < RUNS; i += 1) {
      const start = performance.now();
      await action();
      samples.push(Math.round(performance.now() - start));
      await delay(150);
    }
  } catch (err) {
    report[name] = { error: (err as Error).message };
    return;
  }
  const [firstMs, ...rest] = samples;
  rest.sort((a, b) => a - b);
  report[name] = { firstMs, medianMs: rest[Math.floor(rest.length / 2)], minMs: rest[0], maxMs: rest[rest.length - 1] };
}

async function main(): Promise<void> {
  const driver = new WindowsDriver();
  const findCalc = async (): Promise<WindowInfo | undefined> =>
    (await driver.listWindows()).find((w) => /calculatorapp\.exe|calc\.exe/i.test(w.exe ?? '') || /^calculator$/i.test(w.title));

  // The run ends by closing Calculator, so it must not be one the user already had open.
  if (await findCalc()) throw new Error('close Calculator first');
  await driver.launch('C:\\Windows\\System32\\calc.exe', []);
  let calc: WindowInfo | undefined;
  for (let i = 0; i < 16 && !calc; i += 1) {
    await delay(500);
    calc = await findCalc();
  }
  if (!calc) throw new Error('Calculator did not appear');
  const handle = calc.handle;

  try {
    await delay(1000);
    await time('listWindows', () => driver.listWindows());
    await time('foregroundWindow', () => driver.foregroundWindow());
    await time('resolveWindow', () => driver.resolveWindow(handle));
    await time('activate', () => driver.activate(handle));
    await time('uiTree', () => driver.uiTree(handle, 8, 400));
    await time('readText', () => driver.readText(handle));
    await time('invoke', () => driver.invoke(handle, { automationId: 'num1Button' }));

    const nodes: UiNode[] = (await driver.uiTree(handle, 8, 400)).nodes;
    const bounds = nodes.find((n) => n.automationId === 'clearButton' || n.automationId === 'clearEntryButton')?.bounds;
    if (bounds) {
      const x = Math.round(bounds.x + bounds.width / 2);
      const y = Math.round(bounds.y + bounds.height / 2);
      await time('click', () => driver.click(handle, x, y));
    } else {
      report.click = { error: 'no clear button bounds' };
    }

    await time('typeText', () => driver.typeText(handle, '1234'));
    await time('sendKeys', () => driver.sendKeys(handle, '{ESC}'));
    await time('screenshot', () => driver.screenshot(handle));
  } finally {
    await driver.close(handle);
  }

  mkdirSync('.local/dist-test', { recursive: true });
  writeFileSync('.local/dist-test/bench-driver-report.json', JSON.stringify(report, null, 2));
  console.table(report);
}

void main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
