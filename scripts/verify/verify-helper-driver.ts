/**
 * Live check of the assembled helper driver against Calculator, with the PowerShell driver
 * reading the same window for comparison. Opens its own Calculator window and closes it.
 */
import { HelperDriver } from '../../src/service/desktop/helperDriver';
import { WindowsDriver } from '../../src/service/desktop/windowsDriver';
import type { DesktopDriver } from '../../src/service/desktop/types';

async function attempt(label: string, run: () => Promise<unknown>): Promise<void> {
  const started = Date.now();
  try {
    const result = await run();
    console.log(`${label}: ${Date.now() - started} ms ${JSON.stringify(result)}`);
  } catch (error) {
    console.log(`${label}: ${Date.now() - started} ms FAILED ${(error as Error).message}`);
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  let marks = 0;
  const helper = new HelperDriver({ marker: async () => void (marks += 1) });
  const powershell = new WindowsDriver();
  const launched = await helper.launch('C:\\Windows\\System32\\calc.exe', []);
  const handle = launched.window?.handle;
  if (!handle) throw new Error(`Calculator did not open: ${JSON.stringify(launched)}`);
  try {
    await helper.activate(handle);
    for (const id of ['num7Button', 'plusButton', 'num5Button', 'equalButton']) {
      await attempt(`invoke ${id}`, () => helper.invoke(handle, { automationId: id }));
    }
    const drivers: DesktopDriver[] = [helper, powershell];
    for (const driver of drivers) {
      await attempt(`${driver.name} display`, () => driver.readText(handle, { automationId: 'CalculatorResults' }));
      await attempt(`${driver.name} window text`, () => driver.readText(handle));
    }
    await attempt('keys Escape', () => helper.sendKeys(handle, '{ESC}'));
    await attempt('display after Escape', () => helper.readText(handle, { automationId: 'CalculatorResults' }));
    console.log(`marks drawn: ${marks}`);
  } finally {
    await helper.close(handle);
    await helper.dispose();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
