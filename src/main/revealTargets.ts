import { join } from 'node:path';
import { beeCodeHome, paths } from '../shared/tools';
import { isInsideWorkspace } from './terminal';

/**
 * The folders the file manager may be pointed at.
 *
 * The live workspace covers everything the renderer browses. User-scope memory notes live
 * under `BEECODE_HOME` on purpose — they belong to every workspace, so they cannot sit in
 * one — and the Memory panel's "show the notes folder" was refused as outside the
 * workspace. The memory folder is therefore added as a second, fixed root computed here
 * and never taken from the path the renderer sends, so a stale renderer still cannot turn
 * `beecode:reveal-path` into an arbitrary file-manager launch.
 */
export function revealRoots(workspace: string): string[] {
  const memory = join(beeCodeHome(), 'memory');
  // The Media tab reveals clips out of `<home>/media`, which sits beside the memory notes
  // rather than in the workspace. Same rule as above: a fixed root computed here, never one
  // the renderer named.
  const media = paths().media;
  return workspace ? [workspace, memory, media] : [memory, media];
}

/** True when `target` sits in one of the roots the host is willing to reveal. */
export function mayReveal(target: string, roots: readonly string[]): boolean {
  return roots.some((root) => isInsideWorkspace(root, target));
}
