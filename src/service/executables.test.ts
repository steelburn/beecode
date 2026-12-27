import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, test } from 'node:test';
import {
  findExecutable,
  hasExecutable,
  osInstallDirs,
  parseAppPaths,
  resetExecutableCache,
  searchDirs,
  spawnSpec,
  splitRegistryPath,
} from './executables';

/**
 * The resolver exists because a packaged app inherits a truncated PATH. These tests pin the
 * two behaviours that used to break: a tool in an explicit extra directory, and a bare name
 * on Windows (PATHEXT) where `spawn('python')` needs `python.exe`.
 */

const tempDirs: string[] = [];
const originalPath = process.env.PATH;

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'beecode-exe-'));
  tempDirs.push(dir);
  return dir;
}

function stub(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', 'utf8');
  // POSIX only runs a file that carries the executable bit; Windows needs no mode.
  if (process.platform !== 'win32') chmodSync(file, 0o755);
  return file;
}

afterEach(() => {
  process.env.PATH = originalPath;
  resetExecutableCache();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('finds an executable in an explicit extra directory', () => {
  const dir = tempDir();
  stub(dir, process.platform === 'win32' ? 'beecode-probe.exe' : 'beecode-probe');
  const found = findExecutable('beecode-probe', { extraDirs: [dir] });
  assert.ok(found, 'the probe in extraDirs is found');
  assert.equal(found?.toLowerCase(), join(dir, process.platform === 'win32' ? 'beecode-probe.exe' : 'beecode-probe').toLowerCase());
});

test('finds an executable through PATH', () => {
  const dir = tempDir();
  stub(dir, process.platform === 'win32' ? 'beecode-path.cmd' : 'beecode-path');
  process.env.PATH = [dir, originalPath ?? ''].join(delimiter);
  resetExecutableCache();
  assert.ok(hasExecutable('beecode-path'));
});

test('ignores directories and unknown names', () => {
  const dir = tempDir();
  mkdirSync(join(dir, 'beecode-dir-only'), { recursive: true });
  assert.equal(findExecutable('beecode-dir-only', { extraDirs: [dir] }), undefined);
  assert.equal(findExecutable('beecode-definitely-not-installed-anywhere'), undefined);
  assert.equal(findExecutable('   '), undefined);
});

test('prefers the Windows shim over an extensionless Unix shim', () => {
  // nvm4w / the node install root ship `npx` (a shell script) beside `npx.cmd`; resolving the
  // bare name made `spawn` fail with ENOENT before the .cmd shim was ever tried.
  const dir = tempDir();
  stub(dir, 'beecode-shim');
  stub(dir, 'beecode-shim.cmd');
  const found = findExecutable('beecode-shim', { extraDirs: [dir] });
  const expected = process.platform === 'win32' ? 'beecode-shim.cmd' : 'beecode-shim';
  assert.equal(found?.toLowerCase(), join(dir, expected).toLowerCase());
});

test('resolves an absolute path when one is passed', () => {
  const dir = tempDir();
  const file = stub(dir, process.platform === 'win32' ? 'beecode-abs.exe' : 'beecode-abs');
  assert.ok(findExecutable(file));
});

test('searchDirs puts extras first and only returns existing OS roots', () => {
  const dir = tempDir();
  const dirs = searchDirs([dir]);
  assert.equal(dirs[0], dir);
  // Dedupe is case-insensitive on Windows, so a root already present from PATH keeps that
  // spelling; the comparison has to follow suit.
  const seen = new Set(dirs.map((dir) => (process.platform === 'win32' ? dir.toLowerCase() : dir)));
  for (const osDir of osInstallDirs()) {
    const key = process.platform === 'win32' ? osDir.toLowerCase() : osDir;
    assert.ok(seen.has(key), `${osDir} is searchable`);
  }
});

test('spawnSpec routes a Windows .cmd shim through cmd.exe', () => {
  const spec = spawnSpec('C:\\Program Files\\nodejs\\npx.cmd', ['-y', 'task-master-ai'], 'win32');
  assert.match(spec.file, /cmd(\.exe)?$/i);
  assert.deepEqual(spec.args.slice(0, 3), ['/d', '/s', '/c']);
  // cmd /s strips the outer pair, leaving the quoted shim path plus its arguments.
  assert.equal(spec.args[3], '""C:\\Program Files\\nodejs\\npx.cmd" -y task-master-ai"');
  assert.equal(spec.windowsVerbatimArguments, true);
});

test('spawnSpec leaves a real executable and a non-Windows command alone', () => {
  assert.deepEqual(spawnSpec('C:\\tools\\node.exe', ['x'], 'win32'), { file: 'C:\\tools\\node.exe', args: ['x'] });
  assert.deepEqual(spawnSpec('/usr/bin/npx', ['x'], 'linux'), { file: '/usr/bin/npx', args: ['x'] });
});
test('splitRegistryPath reads the persisted user PATH and expands %VARS%', () => {
  // The registry stores a `;`-delimited list on every host — Windows data, not a host path.
  const persisted = 'C:\\Tools;%BEECODE_TEST_UV_HOME%;C:\\Program Files\\Git';
  const output = '\r\n    HKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    ' + persisted + '\r\n';
  process.env.BEECODE_TEST_UV_HOME = 'C:\\Users\\me\\AppData\\Local\\hermes\\bin';
  try {
    assert.deepEqual(splitRegistryPath(output), [
      'C:\\Tools',
      'C:\\Users\\me\\AppData\\Local\\hermes\\bin',
      'C:\\Program Files\\Git',
    ]);
  } finally {
    delete process.env.BEECODE_TEST_UV_HOME;
  }
  // Nothing to read is an empty list, never a throw.
  assert.deepEqual(splitRegistryPath(''), []);
  assert.deepEqual(splitRegistryPath('    Other    REG_SZ    x'), []);
});

test('parseAppPaths reads every App Paths key, whatever the default value is called', () => {
  // Windows localizes the default value's name — `(Default)`, `(Standaard)` — so the parser
  // must key on the parentheses rather than on the English word.
  const output = [
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\POWERPNT.EXE',
    '    (Standaard)    REG_SZ    C:\\Program Files\\Microsoft Office\\root\\Office16\\POWERPNT.EXE',
    '',
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe',
    '    (Default)    REG_SZ    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"',
    '    Path    REG_SZ    C:\\Program Files\\Google\\Chrome\\Application',
    '',
  ].join('\r\n');
  assert.deepEqual(parseAppPaths(output), [
    ['powerpnt.exe', 'C:\\Program Files\\Microsoft Office\\root\\Office16\\POWERPNT.EXE'],
    ['chrome.exe', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
  ]);
});

test('parseAppPaths falls back to the Path value when a key has no default value', () => {
  const output = [
    'HKEY_CURRENT_USER\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\bee-tool.exe',
    '    Path    REG_SZ    D:\\Tools\\bee',
  ].join('\r\n');
  // `Path` holds a bare folder, so the parser joins the exe name with the host separator.
  assert.deepEqual(parseAppPaths(output), [['bee-tool.exe', join('D:\\Tools\\bee', 'bee-tool.exe')]]);
});

test('a rule that only names an exe resolves through the App Paths registration', () => {
  if (process.platform !== 'win32') return;
  const file = stub(join(tempDir(), 'Office16'), 'beecode-office-probe.exe');
  const appPaths = new Map([['beecode-office-probe.exe', file]]);
  assert.equal(findExecutable('beecode-office-probe', { appPaths })?.toLowerCase(), file.toLowerCase());
});
