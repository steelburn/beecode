/**
 * Probe (run by `scripts/probes/probe-desktop-error.mjs`): what is the agent told when a desktop
 * window has no automation tree?
 *
 * The audit log kept the answer one agent got: a PowerShell position record, a temp `.ps1` path
 * and a CategoryInfo block, under a message that hedged between hidden, minimized and not laid
 * out — three states with three different fixes. This probe drives the real HelperDriver at a
 * hidden window, a minimized one, one that is gone and one that still works, and judges what
 * came back: one line, the state named, and the tool that fixes it.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ElementSelector } from '../../src/service/desktop/types';
import { HelperDriver } from '../../src/service/desktop/helperDriver';

const SELECTOR: ElementSelector = { name: 'Apply', controlType: 'Button' };
/** The UIA callers wait 2500 ms for a lazily realised tree; the probe wants to see that wait. */
const WAIT_MS = 2500;
/** The record PowerShell prints under a thrown message — none of it belongs in a tool result. */
const RECORD = /At C:|\.ps1:|CategoryInfo|FullyQualifiedErrorId|\+   ~~~/;

/** WinForms: a hidden form, a minimized form, and one that is closed so its handle goes stale. */
function formHarness(logPath: string): string {
  return `Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -Namespace Probe -Name W -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
'@
$log = '${logPath.replace(/'/g, "''")}'
function Note([string]$line) { Add-Content -Path $log -Value $line -Encoding UTF8 }

$hidden = New-Object System.Windows.Forms.Form
$hidden.Text = 'beecode error probe (hidden)'
$hidden.ShowInTaskbar = $false
$hidden.StartPosition = 'Manual'
$hidden.Location = New-Object System.Drawing.Point(-2400, -2400)
$null = $hidden.Handle
Note ('hidden=' + $hidden.Handle.ToInt64())

$min = New-Object System.Windows.Forms.Form
$min.Text = 'beecode error probe (minimized)'
$min.ShowInTaskbar = $false
$min.StartPosition = 'Manual'
$min.Location = New-Object System.Drawing.Point(-2400, -2400)
$min.Show()
[System.Windows.Forms.Application]::DoEvents()
[void][Probe.W]::ShowWindow($min.Handle, 6)
Start-Sleep -Milliseconds 300
Note ('minimized=' + $min.Handle.ToInt64())

$gone = New-Object System.Windows.Forms.Form
$gone.Text = 'beecode error probe (gone)'
$gone.ShowInTaskbar = $false
$gone.StartPosition = 'Manual'
$gone.Location = New-Object System.Drawing.Point(-2400, -2400)
$gone.Show()
[System.Windows.Forms.Application]::DoEvents()
$goneHandle = $gone.Handle.ToInt64()
$gone.Close()
$gone.Dispose()
Note ('gone=' + $goneHandle)

while ($true) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 120 }
`;
}

/** WPF: a window whose button is a real UIA Button with an InvokePattern, on its own dispatcher. */
function wpfHarness(logPath: string): string {
  return `Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase
$log = '${logPath.replace(/'/g, "''")}'
function Note([string]$line) { Add-Content -Path $log -Value $line -Encoding UTF8 }

$window = New-Object System.Windows.Window
$window.Title = 'beecode error probe (live)'
$window.Width = 320
$window.Height = 200
$window.Left = -2400
$window.Top = -2400
$window.ShowInTaskbar = $false
$button = New-Object System.Windows.Controls.Button
$button.Content = 'Apply'
$button.Width = 120
$button.Height = 40
$button.Add_Click({ Note 'clicked' })
$window.Content = $button
$window.Show()
$handle = ([System.Windows.Interop.WindowInteropHelper]::new($window)).Handle
Note ('live=' + $handle.ToInt64())
[System.Windows.Threading.Dispatcher]::Run()
`;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForHandles(logs: string[], names: string[], timeoutMs: number): Promise<Record<string, string>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found: Record<string, string> = {};
    for (const log of logs) {
      if (!existsSync(log)) continue;
      for (const line of readFileSync(log, 'utf8').split(/\r?\n/)) {
        const at = line.indexOf('=');
        if (at > 0) found[line.slice(0, at).trim()] = line.slice(at + 1).trim();
      }
    }
    if (names.every((name) => found[name])) return found;
    await sleep(200);
  }
  throw new Error(`the harnesses never reported ${names.join(', ')}`);
}

interface Attempt {
  ok: boolean;
  detail: string;
  ms: number;
}

async function attempt(driver: HelperDriver, handle: string, selector: ElementSelector): Promise<Attempt> {
  const started = Date.now();
  try {
    const out = await driver.invoke(handle, selector);
    return { ok: out.ok, detail: out.detail, ms: Date.now() - started };
  } catch (err) {
    return { ok: false, detail: (err as Error).message, ms: Date.now() - started };
  }
}

async function main(): Promise<void> {
  const reportArg = process.argv.find((a) => a.startsWith('--report='));
  const reportPath = reportArg ? reportArg.slice('--report='.length) : '';
  const report: Record<string, unknown> = { checks: {} };
  const write = () => {
    if (reportPath) writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  };
  write();

  const work = mkdtempSync(join(tmpdir(), 'beecode-probe-error-'));
  const formLog = join(work, 'forms.log');
  const wpfLog = join(work, 'wpf.log');
  const formScript = join(work, 'forms.ps1');
  const wpfScript = join(work, 'wpf.ps1');
  writeFileSync(formScript, formHarness(formLog), 'utf8');
  writeFileSync(wpfScript, wpfHarness(wpfLog), 'utf8');
  const launch = (script: string, sta: boolean) =>
    spawn('powershell.exe', [...(sta ? ['-Sta'] : []), '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
      stdio: 'ignore',
      windowsHide: true,
    });
  const forms = launch(formScript, false);
  const wpf = launch(wpfScript, true);

  try {
    const handles = await waitForHandles([formLog, wpfLog], ['hidden', 'minimized', 'gone', 'live'], 40_000);
    report.handles = handles;
    const driver = new HelperDriver();

    const hidden = await attempt(driver, handles.hidden, SELECTOR);
    const minimized = await attempt(driver, handles.minimized, SELECTOR);
    const gone = await attempt(driver, handles.gone, SELECTOR);
    const live = await attempt(driver, handles.live, SELECTOR);
    await sleep(500);
    const wpfText = existsSync(wpfLog) ? readFileSync(wpfLog, 'utf8') : '';

    report.messages = { hidden, minimized, gone, live };
    report.checks = {
      hiddenNamed: /no UI Automation tree for window handle \d+: the window is hidden\./.test(hidden.detail),
      minimizedNamed: /no UI Automation tree for window handle \d+: the window is minimized\./.test(minimized.detail),
      goneNamed: /window handle \d+ is no longer valid: that window is gone/.test(gone.detail),
      oneLine: [hidden, minimized, gone].every((a) => !RECORD.test(a.detail) && !/\n/.test(a.detail)),
      hintedFocus: /desktop_focus/.test(hidden.detail) && /desktop_focus/.test(minimized.detail),
      hintedList: /desktop_list_windows/.test(gone.detail),
      noHedge: [hidden, minimized, gone].every((a) => !/hidden, minimized/.test(a.detail)),
      waited: hidden.ms >= WAIT_MS - 100 && minimized.ms >= WAIT_MS - 100,
      waitedBounded: hidden.ms < 15_000 && minimized.ms < 15_000,
      liveInvoked: live.ok === true,
      liveFast: live.ms < WAIT_MS,
      liveClicked: /clicked/.test(wpfText),
    };
    report.ok = Object.values(report.checks as Record<string, boolean>).every(Boolean);
    write();
    driver.dispose();
  } finally {
    forms.kill();
    wpf.kill();
    await sleep(300);
    rmSync(work, { recursive: true, force: true });
  }
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
