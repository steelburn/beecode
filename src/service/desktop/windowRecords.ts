import type { LaunchResult, WindowInfo } from './types';
import { isPlausibleBounds } from './types';
import { PowerShellError } from './powershell';

/**
 * One window record as the PowerShell layer emits it. Everything downstream derives from
 * this shape, so the identity fields and the state flags are always read from the same
 * enumeration — never re-derived per call.
 */
export interface RawWindow {
  handle: string;
  title?: string;
  processId?: number;
  exe?: string;
  className?: string;
  isForeground?: boolean;
  isVisible?: boolean;
  isMinimized?: boolean;
  /** Raw DWMWA_CLOAKED value: 0 visible on this desktop, 1 suspended app, 2 other desktop. */
  cloaked?: number;
  offscreen?: boolean;
  bounds?: { x?: number; y?: number; width?: number; height?: number };
}

/** One record plus the raw shape used by the launch handoff probe. */
export interface RawLaunch {
  spawner?: number;
  spawnerAlive?: boolean;
  /** The window belongs to a process the launcher activated (packaged/MSIX app). */
  activated?: boolean;
  /** Several new windows appeared at once: the launch target is ambiguous. */
  ambiguous?: string[];
  created?: RawWindow | null;
  existing?: RawWindow | null;
}

/**
 * Maps the raw enumeration into the one window shape everything else uses. Identity is
 * copied, never re-derived; implausible geometry is dropped rather than passed on.
 */
export function toWindows(raw: RawWindow[] | RawWindow | undefined | null): WindowInfo[] {
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const windows: WindowInfo[] = [];
  for (const item of list) {
    if (!item || !item.handle) continue;
    const cloaked = Number(item.cloaked ?? 0);
    const box = {
      x: Number(item.bounds?.x ?? 0),
      y: Number(item.bounds?.y ?? 0),
      width: Number(item.bounds?.width ?? 0),
      height: Number(item.bounds?.height ?? 0),
    };
    const bounds = isPlausibleBounds(box) ? box : undefined;
    windows.push({
      handle: String(item.handle),
      title: String(item.title ?? ''),
      processId: Number(item.processId ?? 0),
      exe: item.exe ? String(item.exe) : undefined,
      className: String(item.className ?? ''),
      isForeground: Boolean(item.isForeground),
      isVisible: Boolean(item.isVisible),
      isMinimized: Boolean(item.isMinimized),
      isCloaked: cloaked !== 0,
      isOffscreen: Boolean(item.offscreen) || bounds === undefined,
      virtualDesktop: cloaked === 2 ? 'other' : cloaked !== 0 ? 'unknown' : 'current',
      bounds,
    });
  }
  return windows;
}

/** Turns what a launch observed into the result, or the reason there is no window. */
export function toLaunchResult(parsed: RawLaunch, exeName: string): LaunchResult {
  const created = toWindows(parsed.created ?? undefined)[0];
  const existing = toWindows(parsed.existing ?? undefined)[0];
  const spawner = parsed.spawner;

  if (created) {
    return {
      spawnerProcessId: spawner,
      window: created,
      windowCreated: true,
      tabAdded: false,
      detail: parsed.activated
        ? `${exeName} started (launcher pid ${spawner}); the app activated a separate process (a packaged/MSIX app), and the new window belongs to ${created.exe ?? 'another executable'} (pid ${created.processId}) — not to the launcher, so it was matched by launch time, not by exe name`
        : `${exeName} started (launcher pid ${spawner}); a new window appeared: ${created.title} [${created.handle}] owned by pid ${created.processId}`,
    };
  }
  if (existing) {
    const why = parsed.spawnerAlive
      ? `the launcher (pid ${spawner}) is still running but created no window`
      : `the launcher (pid ${spawner}) exited without creating a window`;
    return {
      spawnerProcessId: spawner,
      window: existing,
      windowCreated: false,
      tabAdded: true,
      detail: `${exeName}: ${why}, so the document went to the running instance — it is a tab in ${existing.title} [${existing.handle}] (pid ${existing.processId}). A tab is not separately addressable: address that window.`,
    };
  }
  if (parsed.ambiguous && parsed.ambiguous.length > 1) {
    throw new PowerShellError(
      `launched ${exeName} (launcher pid ${spawner}) but ${parsed.ambiguous.length} different new windows appeared at once (${parsed.ambiguous.join(', ')}) — refusing to guess which one the launch produced`,
      '',
    );
  }
  throw new PowerShellError(
    `launched ${exeName} (launcher pid ${spawner}) but no window of ${exeName} appeared within 8000ms and no running instance was found — the app may still be starting; check with desktop_list_windows`,
    '',
  );
}
