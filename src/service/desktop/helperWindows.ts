import { basename } from 'node:path';
import type { HelperClient } from './helperClient';
import { clampSize, type LaunchResult, type ScreenshotResult, type WindowInfo } from './types';
import { toLaunchResult, toWindows, type RawLaunch, type RawWindow } from './windowRecords';

const LAUNCH_WAIT_MS = 8000;
const POLL_MS = 250;
/** A launcher can exit before the window it asked for exists (explorer.exe with a folder). */
const HANDOFF_GRACE_MS = 2000;
/** How long a new window may stay cloaked (splash) before it is reported as it is. */
const UNCLOAK_WAIT_MS = 3000;

interface ProcessState {
  alive: boolean;
  /** Unix milliseconds; absent when the process cannot be queried. */
  startedAt?: number | null;
}

/** The window operations of `DesktopDriver`, served by the resident helper. */
export class HelperWindows {
  constructor(private readonly helper: Pick<HelperClient, 'request'>) {}

  async listWindows(): Promise<WindowInfo[]> {
    return toWindows(await this.helper.request<RawWindow[]>('list'));
  }

  async foregroundWindow(): Promise<WindowInfo | undefined> {
    return toWindows(await this.helper.request<RawWindow[]>('foreground'))[0];
  }

  async resolveWindow(handle: string): Promise<WindowInfo | undefined> {
    const h = checked(handle);
    const window = toWindows(await this.helper.request<RawWindow[]>('window', { handle: h }))[0];
    return window && window.handle === h ? window : undefined;
  }

  async activate(handle: string): Promise<WindowInfo> {
    const h = checked(handle);
    const window = toWindows(await this.helper.request<RawWindow[]>('activate', { handle: h }))[0];
    if (!window) throw new Error(`window ${h} disappeared while it was being activated`);
    return window;
  }

  async close(handle: string): Promise<void> {
    await this.helper.request('close', { handle: checked(handle) });
  }

  async resize(handle: string, width: number, height: number): Promise<{ width: number; height: number }> {
    return this.helper.request('resize', { handle: checked(handle), ...clampSize(width, height) });
  }

  /** The window's own pixels; the helper refuses, naming the reason, when it cannot show them. */
  async screenshot(handle: string): Promise<ScreenshotResult> {
    const h = checked(handle);
    const shot = await this.helper.request<{ png: string; width: number; height: number }>('screenshot', {
      handle: h,
    });
    return { ...shot, source: 'window', handle: h };
  }

  async launch(exePath: string, args: string[], cwd?: string): Promise<LaunchResult> {
    const exeName = basename(exePath).toLowerCase();
    const list = () => this.helper.request<RawWindow[]>('list');
    const state = (processId: number) => this.helper.request<ProcessState>('process', { processId });
    const exeOf = (w: RawWindow) => String(w.exe ?? '').toLowerCase();

    const before = new Set((await list()).map((w) => w.handle));
    const startedAt = Date.now();
    const { processId: spawner } = await this.helper.request<{ processId: number }>('spawn', {
      file: exePath,
      args,
      cwd,
    });

    let created: RawWindow | undefined;
    let existing: RawWindow | undefined;
    let ambiguous: string[] | undefined;
    let activated = false;
    let spawnerAlive = true;
    let exitedAt: number | undefined;
    while (Date.now() - startedAt < LAUNCH_WAIT_MS) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      const now = await list();
      // A packaged app's window is cloaked while it starts and cannot be activated yet.
      const settled = (w: RawWindow) => !w.cloaked || Date.now() - startedAt > UNCLOAK_WAIT_MS;
      const fresh = now.filter(
        (w) => !before.has(w.handle) && (exeOf(w) === exeName || w.processId === spawner) && settled(w),
      );
      if (fresh.length) {
        created = fresh.find((w) => w.isVisible) ?? fresh[0];
        break;
      }
      // A packaged (UWP/MSIX) app is started by a launcher that hands activation to another
      // process (calc.exe -> CalculatorApp.exe), so neither pid nor exe name matches. A new
      // visible window whose process started with this launch is evidence; several such
      // processes are left unresolved rather than guessed between.
      const young: RawWindow[] = [];
      for (const w of now) {
        if (before.has(w.handle) || !w.isVisible || !settled(w) || !exeOf(w) || exeOf(w) === exeName) continue;
        const process = await state(Number(w.processId));
        if (process.startedAt != null && process.startedAt >= startedAt - 2000) young.push(w);
      }
      const youngPids = new Set(young.map((w) => w.processId));
      if (youngPids.size === 1) {
        created = young.find((w) => w.isForeground) ?? young[0];
        activated = true;
        break;
      }
      if (youngPids.size > 1) {
        ambiguous = [...new Set(young.map((w) => `${w.exe} (pid ${w.processId})`))].sort();
      }

      const mine = now.filter((w) => exeOf(w) === exeName);
      existing = mine.find((w) => w.isForeground) ?? existing ?? mine[0];
      spawnerAlive = (await state(spawner)).alive;
      // A launcher that handed off to a running instance exits at once. Once it has, and its
      // window has had time to appear, stop waiting for one.
      if (!spawnerAlive) exitedAt ??= Date.now();
      if (exitedAt !== undefined && existing && Date.now() - exitedAt >= HANDOFF_GRACE_MS) break;
    }

    const observed: RawLaunch = { spawner, spawnerAlive, activated, ambiguous, created, existing };
    return toLaunchResult(observed, exeName);
  }
}

function checked(handle: string): string {
  if (!/^\d+$/.test(String(handle))) {
    throw new Error(
      `invalid window handle: ${handle} — it is not from the Windows driver (the desktop driver may have been switched). Call desktop_list_windows and use a new handle.`,
    );
  }
  return handle;
}
