import { spawn, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  CuaDriverOperation,
  CuaDriverOperationResult,
  CuaDriverProgress,
  CuaDriverStatus,
} from '../../shared/protocol';
import { findExecutable } from '../executables';

/**
 * Installing, updating, repairing and removing the external `cua-driver`.
 *
 * The `cua` desktop driver (desktop/cuaDriver.ts) is not code beeCode ships: it starts
 * `cua-driver`, a binary from [trycua/cua](https://github.com/trycua/cua), and speaks MCP to
 * it. That binary has an installer of its own —
 * `curl -fsSL https://cua.ai/driver/install.sh | /bin/bash` on macOS and Linux,
 * `irm https://cua.ai/driver/install.ps1 | iex` on Windows — which downloads the release,
 * keeps the versions side by side under `~/.cua-driver` and retargets a single link, so
 * running it again *is* upstream's upgrade path.
 *
 * This module therefore writes no installer and no uninstaller of its own. It runs upstream's
 * two scripts and reports what the machine has:
 *
 *  - `status()` is offline and free: it looks for the executable the installer leaves in
 *    `cuaInstallDir()` (a GUI session's `PATH` rarely reaches `~/.local/bin`) and asks it for
 *    its version. Settings can render that on every repaint without waiting on the network.
 *  - `install`, `update` and `reinstall` are one operation — re-running the installer — and
 *    differ only in what Settings calls them: the installer is idempotent, downloads only
 *    when the release differs and repairs a half-written install.
 *  - `remove` runs upstream's uninstall script, which also takes the autostart entry and the
 *    skill junctions with it.
 *
 * Both scripts are run non-interactively: `CUA_DRIVER_NO_CONNECT` keeps the installer from
 * wiring the driver into Claude Code, Codex and Cursor, `CUA_DRIVER_NO_TEST` from running the
 * driver's own smoke test, and the Windows uninstaller needs
 * `CUA_DRIVER_RS_UNINSTALL_FORCE` to skip its prompt. Neither one-liner survives that
 * treatment unedited: the Windows installer's `Read-Host` is defused by
 * `cuaWindowsInstallCommand`, the Unix pipeline by `cuaUnixInstallCommand`.
 */

/** The canonical upstream scripts, as the README prints them. */
export const CUA_INSTALL_SCRIPT = 'https://cua.ai/driver/install.sh';
export const CUA_INSTALL_PS1 = 'https://cua.ai/driver/install.ps1';
export const CUA_UNINSTALL_SCRIPT = 'https://cua.ai/driver/uninstall.sh';
export const CUA_UNINSTALL_PS1 = 'https://cua.ai/driver/uninstall.ps1';

/** A download plus an unpack, on a slow line — a minute is nothing, ten is a hung process. */
const OPERATION_TIMEOUT_MS = 10 * 60 * 1000;

/** How many trailing output lines travel back in the result, for an error message. */
const KEPT_LINES = 24;

/**
 * Where the official installer puts the executable on this platform.
 *
 * Windows: `%LOCALAPPDATA%\Programs\Cua\cua-driver\bin` (a junction chain the installer
 * retargets on upgrade, so the path never changes). macOS and Linux: `~/.local/bin`. Both
 * honour `CUA_DRIVER_RS_INSTALL_DIR`, which is checked first — an install pointed elsewhere by
 * hand still has to be found.
 */
export function cuaInstallDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env.CUA_DRIVER_RS_INSTALL_DIR?.trim();
  if (override) return override;
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local');
    return join(local, 'Programs', 'Cua', 'cua-driver', 'bin');
  }
  return join(homedir(), '.local', 'bin');
}

/** The one-liner upstream prints, for the case where beeCode cannot run it itself. */
export function cuaInstallCommand(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32'
    ? `powershell -NoProfile -ExecutionPolicy Bypass -Command "irm ${CUA_INSTALL_PS1} | iex"`
    : `/bin/bash -c "$(curl -fsSL ${CUA_INSTALL_SCRIPT})"`;
}

/**
 * The macOS/Linux installer command, for the `bash -c` beeCode starts with no stdin and no
 * TTY.
 *
 * Upstream's one-liner — `curl … | /bin/bash` — is right in a terminal and wrong here:
 *
 *  - a connection that drops mid-download leaves bash executing a half-written script: the
 *    install stops somewhere in the middle and still exits 0, because a truncated script is
 *    a run of complete-looking lines;
 *  - an empty 200 response does the same, only instantly;
 *  - the script's stdin *is* the pipe, so a `read` in it swallows the rest of the script text
 *    instead of waiting for an answer — the Unix twin of the `Read-Host` that `-NonInteractive`
 *    turned into a hard error on Windows, only silent.
 *
 * Fetching to a temp file first answers all three: nothing runs until the whole script is on
 * disk, a download that fails or comes back empty is reported as a failure, and the script
 * inherits `/dev/null` as stdin — so a prompt fails loudly instead of eating the installer.
 */
export function cuaUnixInstallCommand(url: string): string {
  return [
    'f=$(mktemp "${TMPDIR:-/tmp}/cua-driver.XXXXXX") || exit 1',
    'trap \'rm -f "$f"\' EXIT',
    `curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 30 -o "$f" ${url} || exit 1`,
    `[ -s "$f" ] || { echo "the installer came back empty: ${url}" >&2; exit 1; }`,
    '/bin/bash "$f" </dev/null',
  ].join('\n');
}

/** `bash` arguments for the macOS/Linux installer. */
function unixInstallerArgs(url: string): string[] {
  return ['-c', cuaUnixInstallCommand(url)];
}

/** One shell command beeCode starts and paints into the progress lines. */
export interface CommandSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * Everything this module touches outside itself, so a test can stand in for the network and
 * the filesystem — the same seam `CuaDriverOptions.client` opens for the adapter.
 */
export interface CuaRuntimeOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** The executable answering for `cua-driver`; `undefined` when there is none. */
  locate?: (installDir: string) => string | undefined;
  /** The version an executable reports, `undefined` when it will not say. */
  version?: (executable: string) => string | undefined;
  /** Runs one installer command to completion, reporting its output line by line. */
  run?: (spec: CommandSpec, onLine: (line: string) => void) => Promise<number>;
}

export class CuaRuntime {
  private running?: CuaDriverOperation;

  constructor(private readonly options: CuaRuntimeOptions = {}) {}

  private get platform(): NodeJS.Platform {
    return this.options.platform ?? process.platform;
  }

  private get installDir(): string {
    return cuaInstallDir(this.platform, this.options.env ?? process.env);
  }

  /** The executable to start for `cua`: an absolute path, or the bare name as a last resort. */
  command(): string {
    return this.executable() ?? 'cua-driver';
  }

  /** The `cua-driver` on this machine, or `undefined` when there is none. */
  executable(): string | undefined {
    if (this.options.locate) return this.options.locate(this.installDir);
    // The installer's own directory is searched explicitly: the `PATH` a desktop session
    // handed the app predates the install, so `~/.local/bin` is often not in it.
    return findExecutable('cua-driver', { extraDirs: [this.installDir] });
  }

  private detectVersion(executable: string): string | undefined {
    if (this.options.version) return this.options.version(executable);
    const probe = spawnSync(executable, ['--version'], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
    });
    if (probe.error) return undefined;
    return parseVersion(`${probe.stdout ?? ''}\n${probe.stderr ?? ''}`);
  }

  /** Whether the installer can be run here — `bash` and `curl` already fail loudly if not. */
  private canManage(): boolean {
    if (this.platform === 'win32') return Boolean(findExecutable('powershell'));
    return Boolean(findExecutable('bash') && findExecutable('curl'));
  }

  /** What this machine has, without touching the network. */
  status(): CuaDriverStatus {
    const executable = this.executable();
    const version = executable ? this.detectVersion(executable) : undefined;
    const status: CuaDriverStatus = {
      installed: Boolean(executable),
      canManage: this.canManage(),
      busy: Boolean(this.running),
      installDir: this.installDir,
      installCommand: cuaInstallCommand(this.platform),
      summary: '',
    };
    if (executable) status.path = executable;
    if (version) status.version = version;
    if (this.running) status.running = this.running;
    status.summary = summarize(status);
    return status;
  }

  /**
   * Run one operation. Progress arrives line by line; the result carries the status the
   * machine has afterwards, so Settings never has to guess what the run did.
   */
  async operate(
    operation: CuaDriverOperation,
    onProgress: (progress: CuaDriverProgress) => void,
  ): Promise<CuaDriverOperationResult> {
    if (this.running) {
      return {
        operation,
        ok: false,
        status: this.status(),
        error: `already ${this.running} — wait for it to finish`,
      };
    }
    const spec = this.specFor(operation);
    if (!spec) {
      return {
        operation,
        ok: false,
        status: this.status(),
        error: `no installer to run for ${operation} on ${this.platform}`,
      };
    }
    this.running = operation;
    const lines: string[] = [];
    const onLine = (raw: string) => {
      const line = raw.trim();
      if (!line) return;
      lines.push(line);
      if (lines.length > KEPT_LINES) lines.shift();
      onProgress({ operation, line: line.slice(0, 400) });
    };
    let code = -1;
    try {
      code = await (this.options.run ?? runCommand)(spec, onLine);
    } catch (error) {
      onLine(`could not start the installer: ${(error as Error).message}`);
    } finally {
      this.running = undefined;
    }
    const status = this.status();
    const result: CuaDriverOperationResult = {
      operation,
      ok: code === 0 && matches(operation, status),
      status,
      output: [...lines],
    };
    if (!result.ok) result.error = failure(operation, code, status, lines);
    return result;
  }

  /** The command behind each operation, or `undefined` when this platform has none. */
  private specFor(operation: CuaDriverOperation): CommandSpec | undefined {
    const windows = this.platform === 'win32';
    // Same two switches on both platforms: the installers read them as flags or as env vars,
    // and env vars are what a piped `irm | iex` run can carry.
    const env: Record<string, string> = { CUA_DRIVER_NO_CONNECT: '1', CUA_DRIVER_NO_TEST: '1' };
    if (operation === 'remove') {
      return windows
        ? {
            command: 'powershell.exe',
            args: [
              '-NoProfile',
              '-NonInteractive',
              '-ExecutionPolicy',
              'Bypass',
              '-Command',
              `irm ${CUA_UNINSTALL_PS1} | iex`,
            ],
            // The Windows uninstaller prompts unless told not to; `iex` cannot take a switch.
            env: { ...env, CUA_DRIVER_RS_UNINSTALL_FORCE: '1' },
          }
        : {
            command: '/bin/bash',
            args: unixInstallerArgs(CUA_UNINSTALL_SCRIPT),
            // Same switch as on Windows: nothing may wait for an answer nobody can type.
            env: { ...env, CUA_DRIVER_RS_UNINSTALL_FORCE: '1' },
          };
    }
    // install, update and reinstall are the same run: the installer is idempotent and only
    // fetches a release it does not already have.
    return windows
      ? {
          command: 'powershell.exe',
          args: [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            cuaWindowsInstallCommand(),
          ],
          env,
        }
      : {
          command: '/bin/bash',
          args: unixInstallerArgs(CUA_INSTALL_SCRIPT),
          env,
        };
  }
}

/**
 * The Windows installer as beeCode runs it — upstream's one-liner with the stale-daemon
 * question removed.
 *
 * `install.ps1` repairs a wedged daemon through `Repair-CuaDriverStaleDaemon`, which asks
 * `Read-Host` before it self-elevates via UAC to kill the High-IL process holding the dead
 * pipe. Upstream added an `-AutoConfirm` switch for exactly this case ("skip the y/n prompt
 * (CI / automated runs) — UAC still prompts for elevation itself") and then never passes
 * it. Because the installer runs under `$ErrorActionPreference = 'Stop'`, a `Read-Host`
 * under `-NonInteractive` throws and takes the whole run down with it, so an install,
 * update, reinstall or repair on a machine whose daemon is wedged never got past its first
 * step. The switch is spliced into that one call site instead: the UAC dialog — the part a
 * person has to answer — still appears, while the y/n question no console can answer is
 * gone. A script that already passes it, or renames the helper, is left untouched.
 */
export function cuaWindowsInstallCommand(): string {
  return [
    `$s = (Invoke-WebRequest -UseBasicParsing '${CUA_INSTALL_PS1}').Content`,
    `$s = $s -replace '(?m)(?<!function\\s)(Repair-CuaDriverStaleDaemon)(?=[ \\t]*\\r?$)', '$1 -AutoConfirm'`,
    'Invoke-Expression $s',
  ].join('; ');
}

/** The first semver in `cua-driver --version` output, which may also carry a commit. */
export function parseVersion(text: string): string | undefined {
  const match = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(text);
  return match ? match[1] : undefined;
}

/** Whether the machine ended up in the state the operation promised. */
function matches(operation: CuaDriverOperation, status: CuaDriverStatus): boolean {
  return operation === 'remove' ? !status.installed : status.installed;
}

function summarize(status: CuaDriverStatus): string {
  if (!status.installed) {
    return status.canManage
      ? 'Not installed — Install downloads the official release and puts it on the PATH.'
      : `Not installed. This machine has no bash/curl (or PowerShell) to run the installer: ${status.installCommand}`;
  }
  const where = status.path ? ` at ${status.path}` : '';
  const version = status.version ? `version ${status.version}` : 'version unknown';
  return `Installed — ${version}${where}`;
}

function failure(
  operation: CuaDriverOperation,
  code: number,
  status: CuaDriverStatus,
  output: string[],
): string {
  if (operation === 'remove') {
    const message = status.installed
      ? `the uninstaller finished (exit ${code}) but ${status.path} is still there`
      : `the uninstaller exited with ${code}`;
    return `${message}${sudoHint(output)}`;
  }
  return status.installed
    ? `the installer exited with ${code}`
    : `the installer exited with ${code} and no cua-driver is on this machine yet`;
}

/**
 * The one step on macOS/Linux that wants a password: the uninstaller deletes
 * `/Applications/CuaDriver.app` with `sudo` when the bundle a previous GUI install left
 * behind is not the user's to remove. Under beeCode there is no TTY to ask on, so sudo
 * gives up, the script's `set -e` drops everything after it and Settings is left with an
 * exit code and a half-removed driver. Say what it wanted and how to get past it.
 */
function sudoHint(output: string[]): string {
  const blocked = output.some((line) =>
    /sudo:.*(terminal is required|password is required|no tty present)/.test(line),
  );
  if (!blocked) return '';
  return (
    ' — removing the CuaDriver app bundle in /Applications needs admin, and sudo cannot ask' +
    ' for a password here: delete it in a terminal (sudo rm -rf /Applications/CuaDriver.app' +
    ' /Applications/CuaDriverRs.app) and remove again'
  );
}

/**
 * Spawn one command, split its output into lines and resolve with the exit code.
 *
 * Both installers print a step per line and take minutes; holding it all until the end would
 * leave Settings blank and a failure with no trace of where it stopped.
 */
export function runCommand(
  spec: CommandSpec,
  onLine: (line: string) => void,
  timeoutMs = OPERATION_TIMEOUT_MS,
): Promise<number> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(code);
    };
    const child = spawn(spec.command, spec.args, {
      env: { ...process.env, ...spec.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      onLine(`timed out after ${Math.round(timeoutMs / 1000)}s`);
      child.kill();
      settle(-1);
    }, timeoutMs);
    let tail = '';
    const pump = (chunk: Buffer) => {
      tail += chunk.toString('utf8');
      const lines = tail.split(/\r?\n/);
      tail = lines.pop() ?? '';
      for (const line of lines) onLine(line);
    };
    child.stdout?.on('data', pump);
    child.stderr?.on('data', pump);
    child.on('error', (error) => {
      onLine(`could not start ${spec.command}: ${error.message}`);
      settle(-1);
    });
    child.on('close', (code) => {
      if (tail.trim()) onLine(tail);
      settle(code ?? -1);
    });
  });
}
