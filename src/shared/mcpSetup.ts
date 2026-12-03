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
export function describeServer(server: McpServerConfig): string {
  if (server.transport === 'http') return server.url ?? '(no url)';
  return [server.command ?? '(no command)', ...(server.args ?? [])].join(' ');
}
