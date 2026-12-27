/**
 * A pasted skill install line, in the shape the gallery pages print it:
 *
 *   npx skills add owner/repo@slug
 *   npx -y skills add https://github.com/owner/repo --skill slug
 *   npx skills add owner/repo/tree/main/skills/foo
 *
 * The Skills card takes this in the same box as a `SKILL.md` URL, so the parsing stays pure
 * and shared: the renderer uses it to label what it read, the service to resolve the repo to
 * the file it actually installs.
 */

/** What an install line names. `repo` is the only part every accepted form carries. */
export interface SkillInstallCommand {
  /** `owner/repo` on GitHub, as the line spells it. */
  repo: string;
  /** The skill the line pins — `@slug` or `--skill slug` — when it pins one. */
  skill?: string;
  /** The folder inside the repo, when the target is a `…/tree/<branch>/<path>` URL. */
  path?: string;
}

/** Flags that consume the next token as their value, so it is never read as the target. */
const VALUE_FLAGS = new Set([
  '--skill',
  '-s',
  '--agent',
  '-a',
  '--target',
  '-t',
  '--dir',
  '-d',
  '--branch',
  '-b',
]);

/** Runners an install line may be printed with. `npx` is the canonical one. */
const RUNNERS = new Set(['npx', 'bunx', 'pnpm', 'npm', 'yarn', 'dlx', 'exec']);

const GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);

/**
 * Read a pasted install line. `undefined` means the text is not one, which is the signal to
 * treat it as a plain URL instead.
 */
export function parseSkillInstallCommand(text: string): SkillInstallCommand | undefined {
  const tokens = tokenize(stripPrompt(text));
  const add = tokens.findIndex(
    (token, index) => token.toLowerCase() === 'skills' && (tokens[index + 1] ?? '').toLowerCase() === 'add',
  );
  if (add < 0) return undefined;
  const runner = tokens.slice(0, add).some((token) => RUNNERS.has(token.toLowerCase().replace(/\.cmd$/i, '')));
  if (!runner) return undefined;

  let skill: string | undefined;
  let target: string | undefined;
  for (let index = add + 2; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (!token.startsWith('-')) {
      if (!target) target = token;
      continue;
    }
    const [flag, inline] = splitFlag(token);
    if (!VALUE_FLAGS.has(flag.toLowerCase())) continue;
    const value = inline ?? tokens[++index];
    if (flag.toLowerCase() === '--skill' || flag.toLowerCase() === '-s') skill = value;
  }
  if (!target) return undefined;

  // `owner/repo@slug` pins the skill the way `--skill slug` does; the flag wins when both appear.
  const at = target.lastIndexOf('@');
  if (at > 0) {
    skill = skill ?? (target.slice(at + 1) || undefined);
    target = target.slice(0, at);
  }

  const parsed = parseTarget(target);
  if (!parsed) return undefined;
  return {
    repo: parsed.repo,
    ...(skill ? { skill } : {}),
    ...(parsed.path ? { path: parsed.path } : {}),
  };
}

/** `--skill=foo` as `['--skill', 'foo']`, `-s foo` as `['-s', undefined]`. */
function splitFlag(token: string): [string, string | undefined] {
  const eq = token.indexOf('=');
  return eq < 0 ? [token, undefined] : [token.slice(0, eq), token.slice(eq + 1)];
}

/** One GitHub target, bare or as a URL, mapped to its repo plus any folder the link names. */
function parseTarget(target: string): { repo: string; path?: string } | undefined {
  const trimmed = target
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  const segments = targetSegments(trimmed);
  if (!segments) return undefined;
  const [owner, name, ...rest] = segments;
  if (!owner || !name) return undefined;
  const repo = `${owner}/${name}`;
  if (rest.length === 0) return { repo };
  // `…/tree/<branch>/<folder>` and `…/blob/<branch>/<folder>/SKILL.md` both name the folder the
  // skill lives in — the part a plain `<slug>/SKILL.md` guess gets wrong.
  if (rest[0] === 'tree' || rest[0] === 'blob') {
    const folder = rest[0] === 'blob' ? rest.slice(2, -1) : rest.slice(2);
    return folder.length ? withPath(repo, folder) : { repo };
  }
  return withPath(repo, rest);
}

function withPath(repo: string, folder: string[]): { repo: string; path?: string } {
  const path = folder.join('/');
  return path && folder.every((segment) => /^[A-Za-z0-9_.-]+$/.test(segment) && segment !== '.' && segment !== '..')
    ? { repo, path }
    : { repo };
}

/** `owner/repo[/…]` or a GitHub URL → its path segments, or `undefined` for anything else. */
function targetSegments(trimmed: string): string[] | undefined {
  const looksLikeUrl = /^(?:https?:\/\/)?(?:www\.)?github\.com\//i.test(trimmed);
  if (!looksLikeUrl && !/^https?:\/\//i.test(trimmed)) {
    const segments = trimmed.split('/');
    return segments.length >= 2 && segments.every(isSegment) ? segments : undefined;
  }
  let url: URL;
  try {
    url = new URL(trimmed.replace(/^(?!https?:)/i, 'https://'));
  } catch {
    return undefined;
  }
  if (!GITHUB_HOSTS.has(url.hostname.toLowerCase())) return undefined;
  const segments = url.pathname.split('/').filter(Boolean);
  return segments.length >= 2 && segments.every(isSegment) ? segments : undefined;
}

function isSegment(segment: string): boolean {
  return /^[A-Za-z0-9_.-]+$/.test(segment) && segment !== '.' && segment !== '..';
}

/** Shell tokens, quotes honoured — a path with a space stays one token. */
function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) tokens.push(match[1] ?? match[2] ?? match[3]!);
  return tokens;
}

/** Strip a copied prompt marker (`$`, `>`, `PS>`) and any wrapping backticks or quotes. */
function stripPrompt(text: string): string {
  let out = text.trim();
  out = out.replace(/^(?:PS\s*[A-Za-z]:\\[^>]*>|\$|>|#)\s+/i, '');
  const wrapped = /^(`+|```[a-z]*\n?)([\s\S]*?)\1$/i.exec(out);
  if (wrapped) out = wrapped[2]!.trim();
  return out.replace(/^(["'])([\s\S]*)\1$/, '$2').trim();
}
