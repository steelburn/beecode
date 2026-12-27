import { isInsideFolder } from '../../shared/insideFolder';

/**
 * The workspace a session is filed under.
 *
 * The rail rolls the history up by workspace, so a session has to name exactly one folder —
 * the one it belongs to. The session's working directory may move inside that folder (a
 * subfolder the user works in), and then the workspace stays put; but the folder picker can
 * move a session *out* of it, and then the old workspace no longer owns the session. Keeping
 * it would file the conversation under a folder it no longer works in while its header
 * shows the new path, so the folder it now works in becomes its workspace instead.
 *
 * Both arguments are optional on purpose: a stored record may predate the split between
 * workspace and working directory, and a session the app started itself may have neither.
 */
export function sessionWorkspace(
  workspace: string | undefined,
  cwd: string | undefined,
): string | undefined {
  const owned = workspace?.trim() ?? '';
  const dir = cwd?.trim() ?? '';
  if (!dir) return owned || undefined;
  if (!owned) return dir;
  return isInsideFolder(owned, dir) ? owned : dir;
}
