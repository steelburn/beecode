import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { powerShellMessage } from './powershell';

const RECORD = [
  'At C:\\Users\\USER\\AppData\\Local\\Temp\\beecode-x.ps1:285 char:3',
  "+   throw ('no UI Automation tree for window handle ' + $h.ToInt64() + ' ...')",
  '+   ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~',
  '    + CategoryInfo          : OperationStopped: (no UI Automation tree:String) [], RuntimeException',
  '    + FullyQualifiedErrorId : no UI Automation tree',
].join('\r\n');

test('a PowerShell failure keeps the thrown message and drops the position record', () => {
  const stderr = `no UI Automation tree for window handle 2429766: the window is hidden\r\n${RECORD}`;
  assert.equal(powerShellMessage(stderr), 'no UI Automation tree for window handle 2429766: the window is hidden');
});

test('a message that spans lines is kept whole, up to the record', () => {
  const stderr = `first line\r\nsecond line\r\n${RECORD}`;
  assert.equal(powerShellMessage(stderr), 'first line\nsecond line');
});

test('a message PowerShell wrapped at the pipe width is rejoined into one line', () => {
  const stderr = [
    'no UI Automation tree for window handle 5575124: the window is hidden. Call desktop_focus to bring it up, or ',
    'desktop_list_windows if the app has been replaced (waited 2500 ms)',
    ...RECORD.split('\r\n'),
  ].join('\r\n');
  assert.equal(
    powerShellMessage(stderr),
    'no UI Automation tree for window handle 5575124: the window is hidden. Call desktop_focus to bring it up, or desktop_list_windows if the app has been replaced (waited 2500 ms)',
  );
});

test('stderr with no record comes back trimmed', () => {
  assert.equal(powerShellMessage('\r\n  the window handle is no longer valid  \r\n'), 'the window handle is no longer valid');
});

test('empty stderr stays empty so the caller can fall back', () => {
  assert.equal(powerShellMessage('   \r\n  '), '');
});

test('the desktop driver waits for a lazily realised tree in every UIA call', () => {
  // A WinUI window answers with its root only after it has been laid out, so a read that gave up
  // on the first miss failed on a window that was perfectly usable a moment later. All four
  // callers (ui_tree, find, invoke, set_value, read_text) now wait; a bare Get-AutomationRoot
  // inside a script body is the regression this pins.
  const src = readFileSync('src/service/desktop/windowsDriver.ts', 'utf8');
  const waits = src.match(/Wait-AutomationRoot \$h \(Resolve-AppPid \$h\) 2500/g) ?? [];
  assert.ok(waits.length >= 5, `expected the UIA callers to wait, found ${waits.length}`);
  const bare = src.match(/\$root = Get-AutomationRoot \$h/g) ?? [];
  assert.deepEqual(bare, []);
});

test('the no-tree error names the state the window is in', () => {
  const src = readFileSync('src/service/desktop/windowsDriver.ts', 'utf8');
  assert.match(src, /if \(\[BeeNative\]::IsIconic\(\$h\)\) \{ \$state = 'the window is minimized' \}/);
  assert.match(src, /elseif \(-not \[BeeNative\]::IsWindowVisible\(\$h\)\) \{ \$state = 'the window is hidden' \}/);
  assert.doesNotMatch(src, /the window is hidden, minimized or has not been laid out yet/);
});

test('every element- and keyboard-targeted desktop action raises the marker before it acts', () => {
  // A click names a pixel the marker can land on. invoke, set_value, type and hotkey name a
  // control or a window instead — and the marker has to arrive there *before* the action, since
  // a mark drawn after the fact explains nothing.
  const src = readFileSync('src/service/desktop/windowsDriver.ts', 'utf8');
  const cases: Array<[string, string]> = [
    ['invoke', 'click'],
    ['setValue', 'type'],
    ['typeText', 'type'],
    ['sendKeys', 'key'],
  ];
  for (const [method, kind] of cases) {
    const start = src.indexOf(`  async ${method}(`);
    assert.ok(start >= 0, `${method} not found in the driver`);
    const rest = src.slice(start + 1);
    const end = rest.search(/\n {2}(?:async|private|public) /);
    const body = rest.slice(0, end < 0 ? undefined : end);
    const mark = body.indexOf(`await this.markPoint('${kind}'`);
    assert.ok(mark >= 0, `${method} never raises its marker`);
    const acts = ['await runPowerShell(', 'await this.tryReadText(']
      .map((s) => body.indexOf(s))
      .filter((i) => i >= 0);
    assert.ok(acts.length > 0, `${method} no longer acts`);
    assert.ok(mark < Math.min(...acts), `${method} raises its marker after it acts`);
  }
});

test('a marker that cannot be placed never fails the action it announces', () => {
  const src = readFileSync('src/service/desktop/windowsDriver.ts', 'utf8');
  assert.match(src, /if \(!this\.options\.marker\) return;/);
  assert.match(src, /if \(\$pt -eq \$null\) \{ '\{\}' \} else \{ \$pt \| ConvertTo-Json -Compress \}/);
  const point = src.slice(src.indexOf('private async pointScript('));
  assert.match(point.slice(0, 900), /catch \{\r?\n\s+return undefined;/);
});

test('a keystroke is pointed at with UIA frame pixels, not the DPI-virtualised ones', () => {
  // PowerShell is DPI-unaware: [BeeObserve]::Describe answers GetWindowRect in scaled units while
  // UIA answers real pixels. A physical point tested against a scaled frame put the marker on the
  // window's scaled centre and missed the focused control entirely.
  const src = readFileSync('src/service/desktop/windowsDriver.ts', 'utf8');
  const from = src.indexOf('private async keyPoint(');
  const body = src.slice(from, src.indexOf('private async pointScript('));
  assert.ok(from >= 0 && body.length > 180);
  assert.match(body, /\$frame = \$root\.Current\.BoundingRectangle/);
  assert.doesNotMatch(body, /\$st = \[BeeObserve\]::Describe/);
});
