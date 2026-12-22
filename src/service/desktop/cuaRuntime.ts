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
 * `curl -fsSL https://cua.ai/driver/install.sh | /bin/bash` on macOS and Linux (started under
 * `pipefail`, so a download that fails fails the command),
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
 * `CUA_DRIVER_RS_UNINSTALL_FORCE` to skip its prompt.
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
 * `bash` arguments for the macOS/Linux download-and-run pipeline, with `pipefail` on.
 *
 * Without it a pipeline reports the exit status of its last command — the shell fed an empty
 * stdin, which is 0 — so a curl that never reached the network would look like a finished run.
 * The status check afterwards cannot tell that apart from "the binary was already there",
 * which is how a failed update used to read as a success.
 */
function unixInstallerArgs(url: string): string[] {
  return ['-o', 'pipefail', '-c', `curl -fsSL ${url} | /bin/bash`];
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
    if (!result.ok) result.error = failure(operation, code, status);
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
            `irm ${CUA_INSTALL_PS1} | iex`,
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
): string {
  if (operation === 'remove') {
    return status.installed
      ? `the uninstaller finished (exit ${code}) but ${status.path} is still there`
      : `the uninstaller exited with ${code}`;
  }
  return status.installed
    ? `the installer exited with ${code}`
    : `the installer exited with ${code} and no cua-driver is on this machine yet`;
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
