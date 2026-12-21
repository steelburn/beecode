import { existsSync, readFileSync, statSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import path from 'node:path';
import type { AttachmentImport, CopyIntoWorkspaceResult } from '../shared/bridge';
import { absoluteInRoot, splitReadable } from '../shared/attachmentPaths';

/** Knobs for `copyIntoWorkspace`; the defaults are what a drop wants. */
export interface CopyIntoWorkspaceOptions {
  /**
   * An identical file already in the target is used instead of writing `report (2).txt`
   * beside it. The composer asks for this — the same handout is attached turn after
   * turn — while a drop keeps the copy the user asked for.
   */
  reuseIdentical?: boolean;
}

/**
 * Copy paths dropped onto the window into the workspace.
 *
 * Everything happens in the main process — the renderer has no file-system access — and
 * the copy is best effort: one unreadable path must not lose the rest of the drop. The
 * destination always stays inside the workspace, and an existing file is never
 * overwritten: the name is suffixed ` (2)` instead, which is what a drop implies.
 */
export async function copyIntoWorkspace(
  paths: string[],
  workspace: string,
  targetDir?: string,
  options: CopyIntoWorkspaceOptions = {},
): Promise<CopyIntoWorkspaceResult> {
  const result: CopyIntoWorkspaceResult = { copied: [], skipped: [], errors: [] };
  if (!workspace.trim()) {
    for (const candidate of paths) {
      result.errors.push({ path: candidate, error: 'no workspace folder is set' });
    }
    return result;
  }

  const rootDir = path.resolve(workspace.trim());
  const target = resolveTarget(rootDir, targetDir);

  for (const candidate of paths) {
    const from = path.resolve(candidate);
    try {
      if (!existsSync(from)) {
        result.errors.push({ path: from, error: 'no such file or folder' });
        continue;
      }
      // Dropping a file back onto the folder it already lives in is a no-op, not a copy.
      if (isInside(from, target)) {
        result.skipped.push(from);
        continue;
      }
      const { to, reused } = destinationFor(target, from, options.reuseIdentical === true);
      if (!reused) await cp(from, to, { recursive: true, force: false, errorOnExist: false });
      // `reused` only when it is true: the plain `{ from, to }` shape is what callers
      // (and the drop tests) compare against.
      result.copied.push({ from, to: path.relative(rootDir, to), ...(reused ? { reused: true } : {}) });
    } catch (error) {
      result.errors.push({ path: from, error: (error as Error).message });
    }
  }
  return result;
}

/**
 * The drop target, clamped to the workspace: the explorer may hand over a stale path and
 * the renderer is never trusted to name a destination, so anything outside falls back to
 * the workspace root.
 */
function resolveTarget(rootDir: string, targetDir?: string): string {
  if (!targetDir?.trim()) return rootDir;
  const candidate = path.resolve(rootDir, targetDir);
  return isInside(candidate, rootDir) ? candidate : rootDir;
}

/** Windows compares paths case-insensitively, POSIX does not. */
function normalize(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInside(candidate: string, parent: string): boolean {
  const child = normalize(candidate);
  const base = normalize(parent);
  if (child === base) return true;
  return child.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`);
}

/**
 * Where `source` goes: the free name under `target`, or — when the caller allows it — a
 * byte-identical file that is already there, so a repeated attach stays one file.
 * `report.txt` → `report (2).txt` → `report (3).txt`, …
 */
function destinationFor(
  target: string,
  source: string,
  reuseIdentical: boolean,
): { to: string; reused: boolean } {
  const candidate = path.join(target, path.basename(source));
  const dir = path.dirname(candidate);
  const ext = path.extname(candidate);
  const base = path.basename(candidate, ext);
  for (let n = 1; n < 1000; n += 1) {
    const next = n === 1 ? candidate : path.join(dir, `${base} (${n})${ext}`);
    if (!existsSync(next)) return { to: next, reused: false };
    if (reuseIdentical && sameContents(source, next)) return { to: next, reused: true };
  }
  // Nothing free: return the original, where `cp` fails loudly instead of clobbering.
  return { to: candidate, reused: false };
}

/** True when both paths are files holding the same bytes. Folders are never "identical". */
function sameContents(a: string, b: string): boolean {
  try {
    const left = statSync(a);
    const right = statSync(b);
    if (!left.isFile() || !right.isFile() || left.size !== right.size) return false;
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

/**
 * Turn picked or dropped paths into the attachments a prompt can carry.
 *
 * The agent may only read inside the workspace, the session folder and the knowledge
 * shelves, so a file attached from anywhere else is refused by policy — an error card
 * the model then has to explain and heal. Copying it in here means the turn opens with
 * the file in reach instead. Paths that are already readable are handed back untouched,
 * and a path the copy could not help with is still attached, with the reason in
 * `problems` so the composer can say what may go wrong.
 */
export async function importAttachments(
  paths: string[],
  workspace: string,
  readableRoots: string[] = [],
): Promise<AttachmentImport> {
  const roots = [workspace, ...readableRoots];
  const { outside } = splitReadable(paths, roots);
  if (!outside.length) return { attachments: [...paths], copied: [], problems: [] };

  const copy = await copyIntoWorkspace(outside, workspace, undefined, { reuseIdentical: true });
  const landed = new Map<string, { to: string; reused: boolean }>();
  for (const entry of copy.copied) {
    landed.set(entry.from, {
      to: absoluteInRoot(workspace, entry.to),
      reused: entry.reused === true,
    });
  }

  const attachments = paths.map((path) => landed.get(resolveKey(path))?.to ?? path);
  const copied = [...landed.entries()].map(([from, entry]) => ({ from, ...entry }));
  const problems = copy.errors.map((error) => ({ path: error.path, error: error.error }));
  return { attachments, copied, problems };
}

/** The key `copyIntoWorkspace` reports its sources under, so a result maps back to its input. */
function resolveKey(candidate: string): string {
  return path.resolve(candidate);
}
