import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  CUA_INSTALL_PS1,
  CUA_INSTALL_SCRIPT,
  CUA_UNINSTALL_PS1,
  CUA_UNINSTALL_SCRIPT,
  CuaRuntime,
  cuaInstallCommand,
  cuaInstallDir,
  parseVersion,
  type CommandSpec,
  type CuaRuntimeOptions,
} from './cuaRuntime';

/**
 * The driver is an external binary: nothing here spawns a real installer. The `run`, `locate`
 * and `version` seams stand in for the machine, so the tests are about the decisions —
 * which command an operation maps to, and what counts as success afterwards.
 */

/** A machine that has no cua-driver, with the platform pinned. */
function empty(platform: NodeJS.Platform, extra: CuaRuntimeOptions = {}): CuaRuntime {
  return new CuaRuntime({ platform, env: {}, locate: () => undefined, version: () => undefined, ...extra });
}

test('cuaInstallDir follows the installer and the override', () => {
  assert.equal(cuaInstallDir('linux', {}), join(homedir(), '.local', 'bin'));
  assert.equal(cuaInstallDir('darwin', {}), join(homedir(), '.local', 'bin'));
  assert.equal(
    cuaInstallDir('win32', { LOCALAPPDATA: join('C:', 'Users', 'x', 'AppData', 'Local') }),
    join('C:', 'Users', 'x', 'AppData', 'Local', 'Programs', 'Cua', 'cua-driver', 'bin'),
  );
  assert.equal(cuaInstallDir('linux', { CUA_DRIVER_RS_INSTALL_DIR: '/opt/cua' }), '/opt/cua');
});

test('cuaInstallCommand is the one-liner upstream prints', () => {
  assert.equal(
    cuaInstallCommand('win32'),
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "irm ${CUA_INSTALL_PS1} | iex"`,
  );
  assert.equal(cuaInstallCommand('linux'), `/bin/bash -c "$(curl -fsSL ${CUA_INSTALL_SCRIPT})"`);
});

test('parseVersion reads the semver out of --version', () => {
  assert.equal(parseVersion('cua-driver 0.28.4'), '0.28.4');
  assert.equal(parseVersion('cua-driver 0.28.4-rc.1 (a1b2c3d)'), '0.28.4-rc.1');
  assert.equal(parseVersion('cua-driver v1.0.0+deadbeef'), '1.0.0+deadbeef');
  assert.equal(parseVersion('cua-driver unknown'), undefined);
  assert.equal(parseVersion(''), undefined);
});

test('status reports a missing binary without running anything', () => {
  const status = empty('linux').status();
  assert.equal(status.installed, false);
  assert.equal(status.path, undefined);
  assert.equal(status.version, undefined);
  assert.equal(status.busy, false);
  assert.equal(status.running, undefined);
  assert.equal(status.installDir, join(homedir(), '.local', 'bin'));
  assert.equal(status.installCommand, cuaInstallCommand('linux'));
  assert.match(status.summary, /^Not installed/);
});

test('status reports the binary, its version and where it sits', () => {
  const status = new CuaRuntime({
    platform: 'linux',
    env: {},
    locate: () => '/home/x/.local/bin/cua-driver',
    version: () => '0.28.4',
  }).status();
  assert.equal(status.installed, true);
  assert.equal(status.path, '/home/x/.local/bin/cua-driver');
  assert.equal(status.version, '0.28.4');
  assert.equal(status.summary, 'Installed — version 0.28.4 at /home/x/.local/bin/cua-driver');
});

test('an installed binary that will not report a version still reads well', () => {
  const status = new CuaRuntime({
    platform: 'linux',
    env: {},
    locate: () => '/home/x/.local/bin/cua-driver',
    version: () => undefined,
  }).status();
  assert.equal(status.installed, true);
  assert.equal(status.version, undefined);
  assert.equal(status.summary, 'Installed — version unknown at /home/x/.local/bin/cua-driver');
});

test('install runs upstream\'s PowerShell installer on Windows', async () => {
  const seen: CommandSpec[] = [];
  const runtime = new CuaRuntime({
    platform: 'win32',
    env: {},
    locate: () => 'C:\\Users\\x\\AppData\\Local\\Programs\\Cua\\cua-driver\\bin\\cua-driver.exe',
    version: () => '0.28.4',
    run: async (spec) => {
      seen.push(spec);
      return 0;
    },
  });

  const result = await runtime.operate('install', () => {});

  assert.equal(seen.length, 1);
  assert.equal(seen[0].command, 'powershell.exe');
  assert.equal(seen[0].args.at(-1), `irm ${CUA_INSTALL_PS1} | iex`);
  assert.deepEqual(seen[0].env, { CUA_DRIVER_NO_CONNECT: '1', CUA_DRIVER_NO_TEST: '1' });
  assert.equal(result.ok, true);
});

test('install runs upstream\'s shell installer elsewhere', async () => {
  const seen: CommandSpec[] = [];
  const runtime = new CuaRuntime({
    platform: 'darwin',
    env: {},
    locate: () => '/Users/x/.local/bin/cua-driver',
    version: () => '0.28.4',
    run: async (spec) => {
      seen.push(spec);
      return 0;
    },
  });

  await runtime.operate('install', () => {});

  assert.equal(seen[0].command, '/bin/bash');
  assert.deepEqual(seen[0].args, ['-o', 'pipefail', '-c', `curl -fsSL ${CUA_INSTALL_SCRIPT} | /bin/bash`]);
});

test('remove runs the uninstaller with the force switch', async () => {
  const seen: CommandSpec[] = [];
  const windows = new CuaRuntime({
    platform: 'win32',
    env: {},
    locate: () => undefined,
    run: async (spec) => {
      seen.push(spec);
      return 0;
    },
  });
  await windows.operate('remove', () => {});

  const linux = new CuaRuntime({
    platform: 'linux',
    env: {},
    locate: () => undefined,
    run: async (spec) => {
      seen.push(spec);
      return 0;
    },
  });
  await linux.operate('remove', () => {});

  assert.equal(seen[0].args.at(-1), `irm ${CUA_UNINSTALL_PS1} | iex`);
  assert.equal(seen[0].env.CUA_DRIVER_RS_UNINSTALL_FORCE, '1');
  assert.deepEqual(seen[1].args, ['-o', 'pipefail', '-c', `curl -fsSL ${CUA_UNINSTALL_SCRIPT} | /bin/bash`]);
  assert.equal(seen[1].env.CUA_DRIVER_RS_UNINSTALL_FORCE, '1');
  assert.equal(seen[1].env.CUA_DRIVER_NO_TEST, '1');
});

test('an install that leaves no binary behind is a failure', async () => {
  const runtime = empty('linux', { run: async () => 0 });
  const result = await runtime.operate('install', () => {});

  assert.equal(result.ok, false);
  assert.equal(result.status.installed, false);
  assert.equal(result.error, 'the installer exited with 0 and no cua-driver is on this machine yet');
});

test('an installer exiting non-zero is a failure even when the binary is there', async () => {
  const runtime = new CuaRuntime({
    platform: 'linux',
    env: {},
    locate: () => '/usr/local/bin/cua-driver',
    version: () => '0.28.4',
    run: async () => 1,
  });
  const result = await runtime.operate('update', () => {});

  assert.equal(result.ok, false);
  assert.equal(result.status.installed, true);
  assert.equal(result.error, 'the installer exited with 1');
});

test('a failed download fails update and reinstall even with the old binary in place', async () => {
  // `curl` never reaching the network leaves the shell reading an empty stdin, which exits 0
  // — while the previous release still sits at the install path, so a status check afterwards
  // cannot tell the failed download from a finished update. Only `pipefail` makes the pipeline
  // report curl's own exit code. 22 is curl's "the requested URL returned an error".
  const seen: CommandSpec[] = [];
  const runtime = new CuaRuntime({
    platform: 'linux',
    env: {},
    locate: () => '/usr/local/bin/cua-driver',
    version: () => '0.28.4',
    run: async (spec) => {
      seen.push(spec);
      assert.ok(spec.args.includes('pipefail'), 'the Unix pipeline must run under pipefail');
      return 22;
    },
  });

  const update = await runtime.operate('update', () => {});
  const reinstall = await runtime.operate('reinstall', () => {});

  for (const result of [update, reinstall]) {
    assert.equal(result.ok, false);
    assert.equal(result.status.installed, true);
    assert.equal(result.error, 'the installer exited with 22');
  }
  assert.equal(seen.length, 2);
});

test('a remove that leaves the binary behind is a failure', async () => {
  const runtime = new CuaRuntime({
    platform: 'linux',
    env: {},
    locate: () => '/usr/local/bin/cua-driver',
    version: () => '0.28.4',
    run: async () => 0,
  });
  const result = await runtime.operate('remove', () => {});

  assert.equal(result.ok, false);
  assert.equal(result.status.installed, true);
  assert.match(result.error ?? '', /still there/);
});

test('a remove is only ok once the binary is gone', async () => {
  let present: string | undefined = '/usr/local/bin/cua-driver';
  const runtime = new CuaRuntime({
    platform: 'linux',
    env: {},
    locate: () => present,
    version: () => '0.28.4',
    run: async () => {
      present = undefined;
      return 0;
    },
  });
  const result = await runtime.operate('remove', () => {});

  assert.equal(result.ok, true);
  assert.equal(result.status.installed, false);
  assert.equal(result.error, undefined);
});

test('installer output is streamed line by line, trimmed, blanks dropped', async () => {
  const runtime = new CuaRuntime({
    platform: 'linux',
    env: {},
    locate: () => '/usr/local/bin/cua-driver',
    version: () => '0.28.4',
    run: async (_spec, onLine) => {
      onLine('  downloading cua-driver 0.28.4  ');
      onLine('   ');
      onLine('done');
      return 0;
    },
  });

  const lines: string[] = [];
  const result = await runtime.operate('reinstall', (progress) => {
    assert.equal(progress.operation, 'reinstall');
    lines.push(progress.line);
  });

  assert.deepEqual(lines, ['downloading cua-driver 0.28.4', 'done']);
  assert.deepEqual(result.output, ['downloading cua-driver 0.28.4', 'done']);
});

test('a second operation is refused while one is running', async () => {
  let release: (code: number) => void = () => {};
  const runtime = new CuaRuntime({
    platform: 'linux',
    env: {},
    locate: () => '/usr/local/bin/cua-driver',
    version: () => '0.28.4',
    run: () => new Promise<number>((resolve) => (release = resolve)),
  });

  const first = runtime.operate('install', () => {});
  const second = await runtime.operate('remove', () => {});

  assert.equal(second.ok, false);
  assert.equal(second.error, 'already install — wait for it to finish');
  assert.equal(runtime.status().busy, true);
  assert.equal(runtime.status().running, 'install');

  release(0);
  assert.equal((await first).ok, true);
  assert.equal(runtime.status().busy, false);
  assert.equal(runtime.status().running, undefined);
});

test('install, update and reinstall all run the same installer', async () => {
  const seen: CommandSpec[] = [];
  const runtime = new CuaRuntime({
    platform: 'linux',
    env: {},
    locate: () => '/usr/local/bin/cua-driver',
    version: () => '0.28.4',
    run: async (spec) => {
      seen.push(spec);
      return 0;
    },
  });

  for (const operation of ['install', 'update', 'reinstall'] as const) {
    assert.equal((await runtime.operate(operation, () => {})).ok, true);
  }

  assert.equal(seen.length, 3);
  assert.deepEqual(seen[1], seen[0]);
  assert.deepEqual(seen[2], seen[0]);
});

test('an installer that cannot be started is reported, not thrown', async () => {
  const runtime = empty('linux', {
    run: async () => {
      throw new Error('spawn /bin/bash ENOENT');
    },
  });

  const lines: string[] = [];
  const result = await runtime.operate('install', (progress) => lines.push(progress.line));

  assert.equal(result.ok, false);
  assert.match(lines.join('\n'), /could not start the installer: spawn \/bin\/bash ENOENT/);
  assert.equal(runtime.status().busy, false);
});
