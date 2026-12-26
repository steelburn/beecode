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
