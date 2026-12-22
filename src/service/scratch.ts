/**
 * The workspace scratch folder — where throwaway output goes.
 *
 * A session works in the user's own directory, and an agent left to its own devices drops
 * probe scripts, logs, screenshots and extracted archives beside the user's source: after a
 * few sessions the workspace root reads as a list of half-finished scripts. Everything
 * disposable therefore goes under `<cwd>/.beecode/tmp/`, next to the app's other
 * workspace-owned state (slates, apps, exports, skills) and covered by the same
 * `.beecode/.gitignore`, so nothing left behind can turn up in the user's next commit.
 */
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Workspace-relative, for the system prompt: what the agent is told to use. */
export const SCRATCH_RELATIVE = '.beecode/tmp';

/** `<cwd>/.beecode` — the app's own directory inside a user workspace. */
export function workspaceStateDir(cwd: string): string {
  return join(cwd, '.beecode');
}

/** `<cwd>/.beecode/tmp` — regenerable scratch, safe to delete at any time. */
export function scratchDir(cwd: string): string {
  return join(workspaceStateDir(cwd), 'tmp');
}

/**
 * Keep `.beecode/` out of git. Notes, scratch and slate state are local working data; none
 * of it should appear in the user's next commit. A `.gitignore` the user wrote is never
 * touched — their rules win even when that means the folder stays visible.
 */
export async function ensureStateIgnored(cwd: string): Promise<void> {
  const dir = workspaceStateDir(cwd);
  const file = join(dir, '.gitignore');
  try {
    await stat(file);
    return;
  } catch {
    // absent — write the `*` rule below
  }
  await mkdir(dir, { recursive: true }).catch(() => undefined);
  await writeFile(file, '*\n', 'utf8').catch(() => undefined);
}

/**
 * Create the scratch folder in `cwd` and make sure `.beecode/` is git-ignored.
 *
 * Best-effort: a read-only or missing workspace must not fail the call that triggered it
 * (choosing a workspace, starting a session). The prompt names the folder regardless, and
 * the file tools create it on first write if this call could not.
 */
export async function ensureScratchDir(cwd: string): Promise<void> {
  if (!cwd) return;
  await mkdir(scratchDir(cwd), { recursive: true }).catch(() => undefined);
  await ensureStateIgnored(cwd);
}
