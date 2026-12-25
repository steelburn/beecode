/**
 * Which tab set a workspace owns.
 *
 * Tabs are grouped by *workspace*, not by window or by session: the workspace is what decides
 * the cookie partition (`session.ts`) and the download folder (`<workspace>/Downloads`), so a
 * tab opened from a session can only ever reach the files and the logins of the workspace that
 * session works in.
 *
 * Every comparison goes through `workspaceKey`, because `D:\work\site`, `D:/work/site` and
 * `D:/work/site/` are one workspace and must not become three partitions — or three tab sets.
 * The empty string is the deliberate key of a workspace-less app (first-run setup): those tabs
 * form one unowned set, which is how the browser behaved before workspaces existed.
 */

/** Case-fold path keys on the platforms whose file systems do. */
const CASE_INSENSITIVE = process.platform !== 'linux';

/**
 * A Windows drive mounted into WSL (`/mnt/d/...`). `process.platform` is `linux` there, but the
 * mount is a DrvFs share, and DrvFs is case-insensitive — so `/mnt/d/Work` and `/mnt/d/work` are
 * one folder and must be one workspace.
 */
export function isWslDriveMount(root?: string | null): boolean {
  return /^\/mnt\/[a-z]\//i.test((root ?? '').trim().replace(/\\/g, '/'));
}

/**
 * `caseInsensitive` defaults to what the host's file system does: the platform's default, or
 * case-folding for a WSL drive mount whatever the platform reports.
 */
export function workspaceKey(root?: string | null, caseInsensitive?: boolean): string {
  const raw = (root ?? '').trim();
  if (!raw) return '';
  let key = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  // A drive root ("D:") or a POSIX root ("/") has no separator to strip — strip one slash only so
  // "/" survives as "/" instead of collapsing to "" (which would mean "no workspace").
  if (!key) key = '/';
  const fold = caseInsensitive ?? (CASE_INSENSITIVE || isWslDriveMount(key));
  return fold ? key.toLowerCase() : key;
}

/**
 * Name of a workspace for the UI: its last path segment, never the whole path.
 *
 * Every parked tab set gets one entry in the strip, and `D:\Development\client-app` would
 * crowd out the tabs that entry exists to lead back to.
 */
export function workspaceLabel(root?: string | null): string {
  const key = workspaceKey(root, false).replace(/\\/g, '/');
  if (!key || key === '/') return key;
  const parts = key.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? key;
}
