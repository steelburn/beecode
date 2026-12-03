/**
 * Pure helpers behind the MCP setup wizard.
 *
 * Adding a server used to be one click and then silence: the definition was saved, the child
 * failed to start, and all the user saw was "installed". These helpers are what turn that into a
 * review step (which command will run, which credentials are still page placeholders) and a
 * verification step (what the server answered, or why it never did).
 */
import type { McpServerConfig, McpVerifyResult } from './protocol';

/** A page placeholder stands where a real credential has to go. */
const PLACEHOLDER =
  /^(?:<[^>]*>|\[[^\]]*\]|\$\{?[A-Z0-9_]+\}?|(?:your|my)[-_. ]\w*|x{3,}|\.{3,}|-+|\?+|changeme|replace[-_ ]?me|todo|paste[-_ ].*|token|api[-_ ]?key|secret|password)$/i;

/** True for an empty value or one the gallery page left as a stand-in (`<YOUR_TOKEN>`). */
export function isPlaceholderEnvValue(value: string | undefined): boolean {
  const text = (value ?? '').trim();
  return !text || PLACEHOLDER.test(text);
}

/** Env keys whose value is missing or still a placeholder — only the user can supply these. */
export function unresolvedEnvKeys(env: Record<string, string> | undefined): string[] {
  if (!env) return [];
  return Object.keys(env).filter((key) => isPlaceholderEnvValue(env[key]));
}

/** `Filesystem Server` → `filesystem-server`; the config keys every server by this name. */
export function serverNameFrom(value: string): string {
  const name = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return name || 'mcp-server';
}

/**
 * The most useful name a command line offers: the script, else the package, else the command.
 * `npx -y @modelcontextprotocol/server-filesystem D:\\data` → `server-filesystem`.
 */
export function serverNameFromCommand(command: string | undefined, args: string[] | undefined): string {
  const candidates = [...(args ?? [])].reverse().filter((arg) => arg && !arg.startsWith('-'));
  // A package name says more than the data path that usually follows it.
  const pkg = candidates.find((arg) => /^@?[\w.-]+\/[\w.-]+(?:@[\w.^~-]+)?$/.test(arg));
  if (pkg) {
    const leaf = pkg.split('/').pop() ?? pkg;
    return serverNameFrom(leaf.replace(/@[\w.^~-]*$/, ''));
  }
  const plain = candidates.find((arg) => !/[\\/]/.test(arg));
  if (plain) return serverNameFrom(plain.replace(/@[\w.^~-]*$/, ''));
  const script = candidates.find((arg) => /[\\/]/.test(arg));
  if (script) {
    const base = script.split(/[\\/]/).pop() ?? '';
    const stripped = base.replace(/\.(?:c|m)?js$|\.exe$|\.cmd$|\.bat$|\.py$/i, '');
    if (stripped) return serverNameFrom(stripped);
  }
  return serverNameFrom(command ?? 'mcp-server');
}

/** `filesystem` → `filesystem-2` when that name is already taken, so an install never clobbers. */
export function uniqueServerName(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

/** The one line under the wizard's result, keyed off what the child actually said. */
export function verifyAdvice(result: McpVerifyResult): string {
  if (result.ok) {
    const count = result.tools.length;
    return `${result.serverName || result.name} connected — ${count} tool${count === 1 ? '' : 's'}`;
  }
  const said = [result.error ?? '', ...result.stderr].join('\n');
  // A server that starts and then dies on an argument says so itself: mcp-server-git prints
  // "path/to/git/repo does not exist" and exits. That is the page placeholder, not a mystery.
  if (/does not exist|no such (?:file|directory)|not a directory/i.test(said)) {
    return 'an argument names a path that does not exist — a gallery page prints a stand-in like `path/to/repo` there, so review the command and put the real path in';
  }
  if (/ENOENT|not recognized|no such file|cannot find/i.test(said)) {
    return 'the command could not be started — install it, or put an absolute path in the definition';
  }
  if (/EACCES|EPERM|permission denied/i.test(said)) {
    return 'the command is there but this user is not allowed to run it';
  }
  if (/\b(?:401|403)\b|unauthoris|unauthoriz|forbidden|invalid (?:token|key)|api key|authenticat/i.test(said)) {
    return 'the server rejected its credentials — fill in the environment values and verify again';
  }
  if (/\b[A-Za-z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD)\b[^\n]{0,40}(?:not set|missing|required|empty|invalid)/i.test(said)) {
    return 'the definition names a credential that has no value yet — fill it in and verify again';
  }
  if (/timed? ?out|ETIMEDOUT|never answered|did not answer/i.test(said)) {
    return 'the server never answered the handshake — a first `npx` run has to download the package, so retry in a moment';
  }
  if (/exited|spawn|code \d|null\)/i.test(said)) {
    return 'the server exited before the handshake — the lines below are its own explanation';
  }
  return 'the server did not complete the MCP handshake — the lines below are what it printed';
}

/** What the review step shows as the command line that will actually run. */
/** A path segment a page uses as a stand-in: `path/to/repo`, `/Users/you/project`. */
const STRONG_PLACEHOLDER_ARG =
  /(?:^|[\\/])(?:path|to)[\\/]|(?:^|[\\/])(?:your|you)[\\/]|^(?:your|my)[-_ .]|changeme|replace[-_ ]?me|placeholder/i;
/** Weaker: a generic trailing segment that is a real folder for some users (`./repo`). */
const WEAK_PLACEHOLDER_ARG =
  /(?:^|[\\/])(?:repo|repository|project|folder|dir|directory|data)[\\/]?$/i;
/** The whole argument is one wrapped stand-in: `<YOUR_DIR>`, `${REPO}`, `...`. */
const WRAPPED_PLACEHOLDER_ARG = /^(?:<[^>]*>|\[[^\]]*\]|\$\{[^}]*\}|\$[A-Z0-9_]+|x{3,}|\.{3,})$/i;

/**
 * An argument the gallery page left as a stand-in for a value the user has to supply.
 *
 * `mcp-server-git --repository path/to/git/repo` starts, prints that literal path and exits — the
 * definition is then saved and looks installed. The review step asks for these before anything is
 * written, which is the only place the value can still be supplied.
 */
export interface PlaceholderArg {
  /** Position in the argument list, so the wizard edits the right one. */
  index: number;
  value: string;
  /** `strong` is certainly a stand-in and blocks the install; `weak` only prompts. */
  strong: boolean;
}

/** The arguments a page left as stand-ins, in list order. */
export function placeholderArgs(args: string[] | undefined): PlaceholderArg[] {
  const found: PlaceholderArg[] = [];
  (args ?? []).forEach((raw, index) => {
    const value = raw.trim();
    if (!value) return;
    if (WRAPPED_PLACEHOLDER_ARG.test(value) || STRONG_PLACEHOLDER_ARG.test(value)) {
      found.push({ index, value, strong: true });
    } else if (WEAK_PLACEHOLDER_ARG.test(value)) {
      found.push({ index, value, strong: false });
    }
  });
  return found;
}

/** The list with the user's edits applied — exactly what the install sends. */
export function applyArgEdits(args: string[] | undefined, edits: Record<number, string>): string[] {
  return (args ?? []).map((value, index) => (index in edits ? edits[index] : value));
}

export function describeServer(server: McpServerConfig): string {
  if (server.transport === 'http') return server.url ?? '(no url)';
  return [server.command ?? '(no command)', ...(server.args ?? [])].join(' ');
}
