import { execFile } from 'node:child_process';

/** The part of a `ChildProcess` this module needs; anything `spawn()` returns satisfies it. */
export interface ProcessHandle {
  readonly pid?: number;
  kill(signal?: NodeJS.Signals | number): boolean;
}

/** How long the cleanup itself may take. It runs on a timeout path and must not hang there. */
const TASK_KILL_TIMEOUT_MS = 3_000;

/**
 * Kill a spawned shell *and the processes it started*.
 *
 * `child.kill()` reaches the shell only. On Windows `cmd.exe` is just the wrapper, so a
 * `python` script that started `node`, an `npm install` postinstall script or any other
 * long-running grandchild survives the kill, keeps the stdout pipe open and stays orphaned
 * on the machine. POSIX `kill(pid)` likewise signals the shell and not its process group.
 *
 * So Windows asks `taskkill /T` to walk the tree by parent pid, and POSIX kills the whole
 * process group with a negative pid — which only reaches the grandchildren because the
 * shell is spawned `detached` and therefore leads a group of its own. `child.kill()` is the
 * fallback on both, i.e. exactly the behaviour we always had, used when the tree kill cannot
 * be attempted or reports failure.
 *
 * Never rejects and always settles: a failed `taskkill` (the commonest cause is that the
 * process is already gone, which it reports as a non-zero exit) is not something the caller
 * can act on, and the built-in timeout keeps a wedged cleanup from hanging the timeout path.
 */
export function killProcessTree(child: ProcessHandle): Promise<void> {
  const pid = child.pid;

  if (process.platform !== 'win32') {
    if (!pid) {
      child.kill('SIGKILL');
      return Promise.resolve();
    }
    try {
      // Negative pid = the process group the detached shell leads, so its children go too.
      process.kill(-pid, 'SIGKILL');
      return Promise.resolve();
    } catch {
      // ESRCH — the group is already gone, or the child never led one. Shell alone, then.
      child.kill('SIGKILL');
      return Promise.resolve();
    }
  }

  if (!pid) {
    child.kill();
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    execFile(
      'taskkill',
      ['/PID', String(pid), '/T', '/F'],
      { windowsHide: true, timeout: TASK_KILL_TIMEOUT_MS },
      (error) => {
        if (error) child.kill();
        resolve();
      },
    );
  });
}
