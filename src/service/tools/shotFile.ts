/**
 * Keeping a screenshot on disk.
 *
 * `desktop_screenshot` and `browser_screenshot` already attach the pixels to the
 * conversation so the model can look at a window or a page. This module is the other half
 * of "take a screenshot": it writes a real PNG, so the shot outlives the turn, the user can
 * open it, and a later call can point at a path instead of capturing the same thing twice.
 *
 * The default home is beeCode's own `screenshots/` folder, which stays writable even under
 * a workspace-only policy because it is beeCode's state. An explicit `save` target is
 * resolved against the session working directory and then checked against the file policy —
 * the same rules the `file_*` tools obey — and refused rather than silently redirected.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { paths } from '../../shared/tools';
import type { PolicyEngine } from '../policy';

/** The folder screenshots land in when the caller does not name a target. */
export function screenshotsDir(): string {
  return paths().screenshots;
}

export type ShotSource = 'desktop' | 'browser';

export interface ShotTarget {
  /** The `save` argument: a file (`shot.png`) or a folder to drop the shot into. */
  save?: string;
  /** Session working directory — a relative target resolves against it. */
  cwd: string;
  source: ShotSource;
  /** App name, window or page title: part of the generated file name. */
  label?: string;
  /** Injectable clock so tests get stable names. */
  now?: Date;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** `2026-05-12-153000` — sorts chronologically and is legal on Windows (no colons). */
function stamp(now: Date): string {
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

function slug(text: string | undefined, fallback: string): string {
  const cleaned = (text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return cleaned || fallback;
}

/** `2026-05-12-153000-desktop-notepad.png`. */
export function shotFileName(target: ShotTarget): string {
  return `${stamp(target.now ?? new Date())}-${slug(target.source, 'shot')}-${slug(target.label, 'screen')}.png`;
}

/**
 * Where the shot will land, absolute. Pure — the approval preview calls it too.
 *
 * A `save` that names a file (`shot.png`, `docs/page.png`) is used as given; anything else
 * (`shots`, `shots/`, `C:\shots`) is the folder the generated name is dropped into.
 */
export function shotPath(target: ShotTarget): string {
  const requested = target.save?.trim();
  if (!requested) return join(screenshotsDir(), shotFileName(target));
  const abs = resolve(target.cwd, requested);
  const folder = requested.endsWith('/') || requested.endsWith('\\') || extname(abs) === '';
  return folder ? join(abs, shotFileName(target)) : abs;
}

/** A target plus the policy inputs needed to judge it. */
export interface ShotGate extends ShotTarget {
  /** The engine to ask before writing. Omitted only by tests. */
  policy?: PolicyEngine;
  /** Roots the caller vouches for (the session workspace). */
  workspaceRoots?: string[];
}

export interface ShotWrite extends ShotGate {
  /** PNG payload: raw base64, or a `data:image/png;base64,...` URL. */
  data: string;
}

export interface ShotVerdict {
  path: string;
  allowed: boolean;
  requiresApproval: boolean;
  reason: string;
}

/**
 * Ask the file policy about the file this shot would create.
 *
 * The screenshots folder is passed as an extra root, so a workspace-only policy still lets
 * beeCode keep its own shots and only has a say over targets outside it.
 */
export function shotVerdict(write: ShotGate): ShotVerdict {
  const path = shotPath(write);
  // A shot beeCode keeps for itself needs no permission: that folder is beeCode state, the
  // same shelf the audit log and sessions live on, not the user's documents.
  if (!write.save?.trim()) {
    return { path, allowed: true, requiresApproval: false, reason: 'in the beeCode screenshots folder' };
  }
  if (!write.policy) return { path, allowed: true, requiresApproval: false, reason: '' };
  const decision = write.policy.evaluateFile(path, true, [...(write.workspaceRoots ?? []), screenshotsDir()]);
  return { path, allowed: decision.allowed, requiresApproval: decision.requiresApproval, reason: decision.reason };
}

/** Strip a `data:` prefix; the browser host hands its shots over as data URLs. */
function decode(data: string): Buffer {
  const comma = data.startsWith('data:') ? data.indexOf(',') : -1;
  const body = comma >= 0 ? data.slice(comma + 1) : data;
  return Buffer.from(body, 'base64');
}

export type ShotSaved = { ok: true; path: string; bytes: number } | { ok: false; error: string };

/**
 * Write the PNG. A refusal or an I/O error is reported, never thrown: the capture itself
 * already worked, and the caller decides what to do with a shot it could not keep.
 */
export async function saveShot(write: ShotWrite): Promise<ShotSaved> {
  const verdict = shotVerdict(write);
  if (!verdict.allowed) return { ok: false, error: `cannot save to ${verdict.path}: ${verdict.reason}` };
  const png = decode(write.data);
  if (!png.length) return { ok: false, error: 'the capture contained no pixels to save' };
  try {
    await mkdir(dirname(verdict.path), { recursive: true });
    await writeFile(verdict.path, png);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `could not write ${verdict.path}: ${reason}` };
  }
  return { ok: true, path: verdict.path, bytes: png.length };
}

/** The `save` argument, shared by both screenshot tools so they describe it identically. */
export const SAVE_SCHEMA = {
  type: 'string',
  description:
    'Where to keep the PNG. A path ending in .png is used as the file, anything else is treated as a folder and a ' +
    "timestamped name is generated inside it (relative paths resolve against the session folder). Defaults to beeCode's own screenshots folder.",
} as const;
