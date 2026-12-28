/**
 * Probe (run by `scripts/probes/probe-desktop-drag.mjs`): does one desktop drag reach a real
 * window as a stroke, or as a row of dots?
 *
 * The subject is a WinForms form that logs every mouse message it receives and paints each
 * move as a line, so the same gesture is judged twice — from the events (one press, many
 * moves with the button held, one release, the moves heading for the target) and from the
 * pixels the form actually painted. A model that walks a path by clicking produces neither:
 * each click is its own press and release at one point, which is what a canvas renders as
 * dots, so a spray of down/up pairs is exactly what this probe fails on.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HelperDriver } from '../../src/service/desktop/helperDriver';

/** Runs a script for the pixel check; encoded so no quoting can mangle it. */
function runPowerShell(script: string): string {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded];
  return execFileSync('powershell.exe', args, { encoding: 'utf8', windowsHide: true });
}

const TITLE = 'beeCode drag target';
const CLIENT_FROM = { x: 80, y: 120 };
const CLIENT_TO = { x: 520, y: 360 };
const SAMPLES = 60;
/**
 * Windows coalesces mouse moves, so the vertices the form paints are not exactly the points
 * the driver sent: the polyline rounds a pixel or two off the ideal line. Sample an ink
 * neighbourhood rather than one exact pixel, otherwise a perfectly good stroke scores as
 * missed pixels. The control line sits 60 px away, far outside this box.
 */
const INK_RADIUS = 2;
const CONTROL_OFFSET = 60;
/**
 * The driver sends one step every 6 px, but Windows coalesces mouse moves: of 84 sent steps
 * only ~13 arrive as WM_MOUSEMOVE. Requiring 20 *delivered* moves therefore fails a gesture
 * that truly travelled — the sent step count (drag.steps) is the measure of the travel, and
 * the delivered stream only has to be more than a jump (three or more, still monotonic).
 */
const MIN_DELIVERED_MOVES = 3;

interface Line {
  at: number;
  kind: string;
  x: number;
  y: number;
}

/** The form the drag is aimed at: logs every mouse message and paints what it is told. */
function harnessScript(logPath: string): string {
  return `Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -Namespace Harness -Name W -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, System.UIntPtr extra);
'@
$w = New-Object System.IO.StreamWriter('${logPath}', $false)
$w.AutoFlush = $true
$script:segs = New-Object System.Collections.ArrayList
$script:down = $false
$script:last = $null
$form = New-Object System.Windows.Forms.Form
$form.Text = '${TITLE}'
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point(420, 180)
$form.ClientSize = New-Object System.Drawing.Size(760, 520)
$form.BackColor = [System.Drawing.Color]::White
$form.TopMost = $true
$form.Add_Shown({
  $o = $form.PointToScreen([System.Drawing.Point]::Empty)
  $w.WriteLine("origin $($o.X) $($o.Y)")
  # A subject app the user is working in already has the foreground; this one was started by a
  # background process, so it claims the foreground itself — an Alt tap is what lets a process
  # call SetForegroundWindow — and keeps pumping messages so the form stays responsive while
  # the probe drives it.
  for ($i = 0; $i -lt 200; $i++) {
    try {
      if ([Harness.W]::GetForegroundWindow() -ne $form.Handle) {
        [Harness.W]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
        [Harness.W]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
        $ok = [Harness.W]::SetForegroundWindow($form.Handle)
        if ($i -lt 3) { $w.WriteLine("claim $i $ok") }
      }
    } catch {
      $w.WriteLine("claim failed: $($_.Exception.Message)")
      break
    }
    [System.Windows.Forms.Application]::DoEvents()
    Start-Sleep -Milliseconds 150
  }
  $form.Close()
})
$form.Add_Paint({
  param($s, $e)
  foreach ($sg in $script:segs) { $e.Graphics.DrawLine([System.Drawing.Pens]::Black, $sg[0], $sg[1]) }
})
$form.Add_MouseDown({
  param($s, $e)
  $script:down = $true
  $script:last = $e.Location
  $w.WriteLine("down $($e.X) $($e.Y)")
})
$form.Add_MouseMove({
  param($s, $e)
  if ($script:down -and $script:last) {
    [void]$script:segs.Add(@($script:last, $e.Location))
    $w.WriteLine("move $($e.X) $($e.Y)")
    $form.Invalidate()
  } else {
    $w.WriteLine("hover $($e.X) $($e.Y)")
  }
  $script:last = $e.Location
})
$form.Add_MouseUp({
  param($s, $e)
  if ($script:down -and $script:last) {
    [void]$script:segs.Add(@($script:last, $e.Location))
    $form.Invalidate()
  }
  $script:down = $false
  $w.WriteLine("up $($e.X) $($e.Y)")
})
[void]$form.ShowDialog()
$w.Close()
`;
}

function readLog(logPath: string): { origin?: { x: number; y: number }; lines: Line[] } {
  if (!existsSync(logPath)) return { lines: [] };
  const lines: Line[] = [];
  let origin: { x: number; y: number } | undefined;
  for (const raw of readFileSync(logPath, 'utf8').split(/\r?\n/)) {
    const parts = raw.trim().split(/\s+/);
    if (parts[0] === 'origin') origin = { x: Number(parts[1]), y: Number(parts[2]) };
    else if (parts.length === 3) lines.push({ kind: parts[0], x: Number(parts[1]), y: Number(parts[2]), at: lines.length });
  }
  return { origin, lines };
}

async function waitForWindow(driver: HelperDriver, deadline: number): Promise<string | undefined> {
  while (Date.now() < deadline) {
    const w = (await driver.listWindows()).find((win) => win.title.includes(TITLE));
    if (w) return w.handle;
    await new Promise((r) => setTimeout(r, 400));
  }
  return undefined;
}

async function main(): Promise<void> {
  const reportArg = process.argv.find((a) => a.startsWith('--report='));
  const reportPath = reportArg ? reportArg.slice('--report='.length) : join(process.cwd(), 'drag-report.json');
  const dir = dirname(reportPath);
  const logPath = join(dir, 'drag-harness.log');
  const pngPath = join(dir, 'drag-shot.png');
  const harnessPath = join(dir, 'drag-harness.ps1');
  for (const stale of [logPath, pngPath]) {
    try {
      rmSync(stale, { force: true });
    } catch {
      /* a harness from an earlier run still holds it; its log is overwritten anyway */
    }
  }
  writeFileSync(harnessPath, harnessScript(logPath), 'utf8');

  const harness = spawn(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', harnessPath],
    { detached: false, stdio: 'ignore' },
  );

  const driver = new HelperDriver();
  const report: Record<string, unknown> = { ok: false };
  try {
    const handle = await waitForWindow(driver, Date.now() + 20_000);
    if (!handle) throw new Error('the harness window never appeared');
    // The form reports its client origin once it is on screen, so the drag can be placed in
    // the form's own pixels without guessing at the window frame.
    let origin = readLog(logPath).origin;
    for (let i = 0; !origin && i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      origin = readLog(logPath).origin;
    }
    if (!origin) throw new Error('the harness never reported its client origin');

    // Activation first: the harness is started by a background process, so Windows does not
    // let it take the foreground by itself and the drag guard would refuse the first click.
    await driver.activate(handle);
    await new Promise((r) => setTimeout(r, 400));

    const from = { x: origin.x + CLIENT_FROM.x, y: origin.y + CLIENT_FROM.y };
    const to = { x: origin.x + CLIENT_TO.x, y: origin.y + CLIENT_TO.y };
    const drag = await driver.drag(handle, from, to);
    await new Promise((r) => setTimeout(r, 400));

    const { lines } = readLog(logPath);
    const downs = lines.filter((l) => l.kind === 'down');
    const ups = lines.filter((l) => l.kind === 'up');
    const moves = lines.filter((l) => l.kind === 'move');
    const hovers = lines.filter((l) => l.kind === 'hover');

    // One press that holds through the whole crossing: that is the difference between a
    // stroke and a row of clicks, and it is readable without looking at a single pixel.
    const pressOrder = downs.length === 1 && ups.length === 1 && moves.length > 0;
    const downAt = pressOrder ? lines.indexOf(downs[0]) : -1;
    const upAt = pressOrder ? lines.indexOf(ups[0]) : -1;
    const insideOnePress =
      pressOrder && downAt < lines.indexOf(moves[0]) && upAt > lines.indexOf(moves[moves.length - 1]);

    // Progress along the requested direction must never go backwards: a stroke, not a scribble.
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length = Math.hypot(dx, dy) || 1;
    let previous = -Infinity;
    let monotonic = true;
    for (const m of moves) {
      const progress = ((origin.x + m.x - from.x) * dx + (origin.y + m.y - from.y) * dy) / length;
      if (progress < previous - 1) monotonic = false;
      previous = progress;
    }
    const last = moves[moves.length - 1];
    const arrived = last ? Math.hypot(origin.x + last.x - to.x, origin.y + last.y - to.y) : Infinity;

    report.drag = drag;
    report.events = {
      down: downs.length,
      up: ups.length,
      move: moves.length,
      hover: hovers.length,
      insideOnePress,
      monotonic,
      arrivedWithinPx: Number(arrived.toFixed(1)),
    };

    // Pixels: the form painted the stroke into its own surface, so the screenshot must show a
    // dark run along the line and nothing along a parallel control line 60 px above it. Each
    // sample asks whether ink exists within INK_RADIUS px, because the delivered moves are the
    // coalesced subset the driver sent and the painted polyline need not pass through the
    // exact ideal sample point.
    const shot = await driver.screenshot(handle);
    writeFileSync(pngPath, Buffer.from(shot.png, 'base64'));
    const window = (await driver.listWindows()).find((w) => w.handle === handle);
    const bnds = window?.bounds ?? { x: 0, y: 0 };
    const sx = (x: number) => Math.round(origin.x - bnds.x + x);
    const sy = (y: number) => Math.round(origin.y - bnds.y + y);
    const raw = runPowerShell(`
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap('${pngPath.replace(/'/g, "''")}')
function Test-Ink([int]$qx, [int]$qy) {
  for ($dx = -${INK_RADIUS}; $dx -le ${INK_RADIUS}; $dx++) {
    for ($dy = -${INK_RADIUS}; $dy -le ${INK_RADIUS}; $dy++) {
      $px = $qx + $dx; $py = $qy + $dy
      if ($px -lt 0 -or $py -lt 0 -or $px -ge $bmp.Width -or $py -ge $bmp.Height) { continue }
      $c = $bmp.GetPixel($px, $py)
      if (($c.R + $c.G + $c.B) -lt 380) { return $true }
    }
  }
  return $false
}
$on = 0; $off = 0
for ($i = 0; $i -lt ${SAMPLES}; $i++) {
  $t = $i / ${SAMPLES - 1}
  $x = [int][Math]::Round(${sx(CLIENT_FROM.x)} + (${sx(CLIENT_TO.x)} - ${sx(CLIENT_FROM.x)}) * $t)
  $y = [int][Math]::Round(${sy(CLIENT_FROM.y)} + (${sy(CLIENT_TO.y)} - ${sy(CLIENT_FROM.y)}) * $t)
  if (Test-Ink $x $y) { $on++ }
  if (Test-Ink $x ([Math]::Max(0, $y - ${CONTROL_OFFSET}))) { $off++ }
}
$size = @{ width = $bmp.Width; height = $bmp.Height }
$bmp.Dispose()
ConvertTo-Json -InputObject @{ on = $on; off = $off; samples = ${SAMPLES}; radius = ${INK_RADIUS}; width = $size.width; height = $size.height } -Compress
`);
    const pixels = JSON.parse(raw.trim().split(/\r?\n/).pop() ?? '{}') as {
      on: number;
      off: number;
      samples: number;
      radius: number;
      width: number;
      height: number;
    };
    report.pixels = pixels;

    const strokePainted = pixels.on / pixels.samples >= 0.9;
    const controlClean = pixels.off / pixels.samples <= 0.1;
    const travelDelivered = moves.length >= MIN_DELIVERED_MOVES;
    report.checks = {
      insideOnePress,
      monotonic,
      arrived: arrived <= 3,
      travelDelivered,
      strokePainted,
      controlClean,
    };
    report.ok =
      insideOnePress &&
      monotonic &&
      arrived <= 3 &&
      travelDelivered &&
      strokePainted &&
      controlClean &&
      drag.steps >= 20;
  } catch (err) {
    report.error = err instanceof Error ? err.message : String(err);
  } finally {
    driver.dispose();
    try {
      harness.kill();
    } catch {
      /* already gone */
    }
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
