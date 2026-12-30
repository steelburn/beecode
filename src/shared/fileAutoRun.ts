/**
 * The pure rules behind `filesystem.autoRun`: a list of workspace-relative globs whose writes
 * run without an approval card.
 *
 * The settings panel refuses a glob with the same two functions the service saves with, so the
 * words match wherever it is checked. Nothing here touches the filesystem — the resolved-path
 * match that actually decides a write lives in `PolicyEngine.autoRunGlobForWrite`, because
 * that one has to follow symlinks and know the workspace roots.
 */

/**
 * Why a `filesystem.autoRun` pattern cannot be stored, or undefined when it is usable.
 *
 * The list grants card-free writes inside the session workspace and nothing more, so a
 * pattern that could reach outside it — absolute, or carrying a `..` segment — or one that
 * would match every path (`**`) is refused. Checked where the policy is saved and again on
 * every match, because `policy.json` is a file a user can also edit by hand.
 */
export function autoRunPatternRefusal(pattern: string): string | undefined {
  const trimmed = pattern.trim();
  if (!trimmed) return 'a filesystem.autoRun pattern cannot be empty';
  // A drive letter, a leading slash or a UNC prefix: none of them is relative to the workspace.
  if (/^[a-zA-Z]:/.test(trimmed) || /^[\\/]/.test(trimmed)) {
    return `"${trimmed}" is an absolute path — a filesystem.autoRun pattern is relative to the project folder`;
  }
  if (trimmed.split(/[\\/]/).includes('..')) {
    return `"${trimmed}" contains ".." — a filesystem.autoRun pattern cannot reach outside the project folder`;
  }
  if (!trimmed.replace(/[*?]/g, '').replace(/[\\/]/g, '').trim()) {
    return `"${trimmed}" would match every file in the project folder`;
  }
  return undefined;
}

/** The first pattern `autoRunRefusal` cannot accept, in words the panel can show. */
export function autoRunRefusal(patterns: readonly string[]): string | undefined {
  for (const pattern of patterns) {
    const refused = autoRunPatternRefusal(pattern);
    if (refused) return refused;
  }
  return undefined;
}
