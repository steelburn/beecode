/**
 * Probe (run by `scripts/probes/probe-desktop-marker-actions.mjs`): do the desktop actions that
 * target a *control* rather than a point raise the AI marker at that control?
 *
 * desktop_click and desktop_drag name a pixel, so the marker has a place to land. invoke,
 * set_value, type and hotkey name an element or a window instead — and the marker still has to
 * say where the agent is about to act, before it acts. This probe drives the real HelperDriver
 * at a WinForms form (a text box and a button) with the marker callback replaced by a recorder,
 * and asks of every action: did a marker appear, carrying that action's own glyph, on the control
 * it acted on? A selector that matches nothing must leave no mark and still fail as it always did.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HelperDriver } from '../../src/service/desktop/helperDriver';
import type { WindowBounds } from '../../src/service/desktop/types';

const TITLE = 'beeCode marker actions';
const BUTTON = 'Apply';
const EDIT = 'Note';

interface Mark {
  step: string;
  kind: string;
  x: number;
  y: number;
}

interface Report {
  ok: boolean;
  marks: Mark[];
  targets: { button?: WindowBounds; edit?: WindowBounds; frame?: WindowBounds };
  checks: Record<string, boolean>;
  detail: string[];
}

/** The form: a text box and a button, logging what is done to them. */
function harnessScript(logPath: string): string {
  return `Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -Namespace ProbeMarker -Name W -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, System.UIntPtr extra);
'@
$log = '${logPath.replace(/'/g, "''")}'
$form = New-Object System.Windows.Forms.Form
$form.Text = '${TITLE}'
$form.ClientSize = New-Object System.Drawing.Size(460, 240)
$form.StartPosition = 'CenterScreen'
$edit = New-Object System.Windows.Forms.TextBox
$edit.Name = '${EDIT}'
$edit.AccessibleName = '${EDIT}'
$edit.Location = New-Object System.Drawing.Point(40, 40)
$edit.Width = 360
$btn = New-Object System.Windows.Forms.Button
$btn.Name = '${BUTTON}'
$btn.AccessibleName = '${BUTTON}'
$btn.Text = '${BUTTON}'
$btn.Location = New-Object System.Drawing.Point(40, 110)
$btn.Size = New-Object System.Drawing.Size(120, 40)
$btn.Add_Click({ Add-Content -Path $log -Value 'click' })
$edit.Add_TextChanged({ Add-Content -Path $log -Value 'text' })
$form.Controls.Add($edit)
$form.Controls.Add($btn)
$form.Add_Shown({
  Add-Content -Path $log -Value ('ready ' + $form.Handle.ToInt64())
  for ($i = 0; $i -lt 300; $i++) {
    # This form was started by a background process, so it claims the foreground the way a user
    # would: an Alt tap first is what lets SetForegroundWindow be honoured.
    try {
      if ([ProbeMarker.W]::GetForegroundWindow() -ne $form.Handle) {
        [ProbeMarker.W]::keybd_event(0x12, 0, 0, [System.UIntPtr]::Zero)
        [ProbeMarker.W]::keybd_event(0x12, 0, 2, [System.UIntPtr]::Zero)
        [void][ProbeMarker.W]::SetForegroundWindow($form.Handle)
      }
    } catch {
      Add-Content -Path $log -Value ('err ' + $_.Exception.Message)
    }
    [System.Windows.Forms.Application]::DoEvents()
    Start-Sleep -Milliseconds 100
  }
  $form.Close()
})
[void]$form.ShowDialog()
`;
}

const centre = (b: WindowBounds) => ({ x: b.x + Math.floor(b.width / 2), y: b.y + Math.floor(b.height / 2) });
const near = (p: { x: number; y: number }, b: WindowBounds) => {
  const c = centre(b);
  return Math.abs(p.x - c.x) <= 3 && Math.abs(p.y - c.y) <= 3;
};
const inside = (p: { x: number; y: number }, b: WindowBounds) =>
  p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height;

async function waitForHandle(logPath: string, deadline: number): Promise<string> {
  while (Date.now() < deadline) {
    try {
      const line = readFileSync(logPath, 'utf8')
        .split(/\r?\n/)
        .find((l) => l.startsWith('ready '));
      if (line) return line.slice('ready '.length).trim();
    } catch {
      /* the file is not there yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('the harness window never announced its handle');
}

async function main(): Promise<void> {
  const reportArg = process.argv.find((a) => a.startsWith('--report='));
  const reportPath = reportArg ? reportArg.slice('--report='.length) : join(process.cwd(), 'marker-actions-report.json');
  const work = mkdtempSync(join(tmpdir(), 'beecode-probe-marker-actions-'));
  const logPath = join(work, 'form.log');
  const scriptPath = join(work, 'form.ps1');
  writeFileSync(scriptPath, harnessScript(logPath), 'utf8');

  const report: Report = { ok: false, marks: [], targets: {}, checks: {}, detail: [] };
  // No `windowsHide`: it hands the child SW_HIDE at startup, and a WinForms form shown from that
  // process is created hidden — then UIA has no tree to read and no marker has anywhere to land.
  const form = spawn(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
    { detached: false, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let formErr = '';
  let disposeDriver = (): void => undefined;
  form.stderr.on('data', (chunk) => (formErr += chunk));

  try {
    const handle = await waitForHandle(logPath, Date.now() + 40_000);
    report.detail.push(`handle ${handle}`);

    let step = '';
    const marks: Mark[] = [];
    const driver = new HelperDriver({
      marker: async (point, _holdMs, kind) => {
        marks.push({ step, kind: String(kind), x: point.x, y: point.y });
      },
    });

    disposeDriver = () => driver.dispose();
    await driver.activate(handle);
    await new Promise((r) => setTimeout(r, 600));
    const all = await driver.listWindows();
    const dipFrame = all.find((w) => w.handle === handle)?.bounds;
    report.detail.push(`windows ${all.length} total`);
    report.detail.push(`by handle ${JSON.stringify(all.filter((w) => w.handle === handle))}`);
    report.detail.push(`by title ${JSON.stringify(all.filter((w) => w.title.includes(TITLE)))}`);
    report.detail.push(`titles ${JSON.stringify(all.slice(0, 12).map((w) => w.title))}`);
    const tree = await driver.uiTree(handle, 8, 400);
    report.detail.push(`nodes ${JSON.stringify(tree.nodes)}`);
    const buttonNode = tree.nodes.find((n) => n.name === BUTTON);
    const editNode = tree.nodes.find((n) => n.name === EDIT) ?? tree.nodes.find((n) => n.className.includes('EDIT'));
    const button = buttonNode?.bounds;
    const edit = editNode?.bounds;
    const frame = tree.window.bounds;
    report.targets = { button, edit, frame };
    if (!button || !edit || !frame || !editNode) {
      throw new Error('the harness form lost its button, its text box or its frame');
    }

    const editSelector = { automationId: editNode.automationId };

    const run = async (name: string, fn: () => Promise<unknown>): Promise<Mark[]> => {
      step = name;
      const from = marks.length;
      await fn();
      return marks.slice(from);
    };

    const invokeMarks = await run('invoke', () => driver.invoke(handle, { name: BUTTON }));
    report.checks.invokeAtButton = invokeMarks.length === 1 && invokeMarks[0].kind === 'click' && near(invokeMarks[0], button);

    const setMarks = await run('setValue', () => driver.setValue(handle, editSelector, 'marker'));
    report.checks.setValueAtEdit = setMarks.length === 1 && setMarks[0].kind === 'type' && near(setMarks[0], edit);

    // Typing goes wherever focus is, so put focus in the text box: a real click, converted out of
    // the physical pixels UIA reports into the scaled ones a click takes.
    const scale = frame.width / (dipFrame?.width ?? frame.width);
    const editDip = {
      x: Math.round(dipFrame!.x + (edit.x + edit.width / 2 - frame.x) / scale),
      y: Math.round(dipFrame!.y + (edit.y + edit.height / 2 - frame.y) / scale),
    };
    step = 'setup';
    await driver.click(handle, editDip.x, editDip.y);
    await new Promise((r) => setTimeout(r, 400));
    const typeMarks = await run('typeText', () => driver.typeText(handle, 'abc'));
    report.checks.typeTextAtFocus =
      typeMarks.length === 1 && typeMarks[0].kind === 'type' && inside(typeMarks[0], edit);

    const keyMarks = await run('sendKeys', () => driver.sendKeys(handle, '{TAB}'));
    report.checks.sendKeysInWindow = keyMarks.length === 1 && keyMarks[0].kind === 'key' && inside(keyMarks[0], frame);

    let miss: { ok: boolean; detail: string } | undefined;
    const missMarks = await run('invoke-miss', async () => {
      miss = await driver.invoke(handle, { name: 'No Such Control' });
    });
    report.checks.missLeavesNoMark = missMarks.length === 0;
    report.checks.missStillFails = miss?.ok === false && /no element matched/.test(miss.detail);

    for (const mark of marks) report.marks.push(mark);
    report.ok = Object.values(report.checks).every(Boolean);
    report.detail.push(`marks ${JSON.stringify(marks)}`);
    report.detail.push(`miss result: ${JSON.stringify(miss)}`);
  } catch (err) {
    report.detail.push(err instanceof Error ? err.stack ?? err.message : String(err));
    report.detail.push(`form stderr: ${formErr.trim()}`);
    try {
      report.detail.push(`form log: ${JSON.stringify(readFileSync(logPath, 'utf8'))}`);
    } catch {
      /* no log yet */
    }
  } finally {
    disposeDriver();
    try {
      process.kill(form.pid as number);
    } catch {
      /* already gone */
    }
    await new Promise((r) => setTimeout(r, 300));
    rmSync(work, { recursive: true, force: true });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify(report.checks));
  if (!report.ok) process.exitCode = 1;
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
