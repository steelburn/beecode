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

/**
 * The command a failed *start* names, when the start itself is what failed.
 *
 * `spawn uvx ENOENT` on Windows means "no such program", not "no such file": the definition is
 * fine and the tool is absent or off the PATH this process was handed.
 */
export function missingCommand(result: { error?: string; stderr?: string[] }): string | undefined {
  const said = [result.error ?? '', ...(result.stderr ?? [])].join('\n');
  if (!/ENOENT|not recognized as an internal|command not found/i.test(said)) return undefined;
  return /failed to start "([^"]+)"/i.exec(said)?.[1] ?? undefined;
}

/** Where the runner behind a missing command comes from, phrased as the next thing to do. */
const COMMAND_HINTS: Record<string, string> = {
  node: 'Install Node.js',
  npm: 'Install Node.js — npm ships with it',
  npx: 'Install Node.js — npx ships with it',
  uv: 'Install uv (astral.sh/uv)',
  uvx: 'Install uv (astral.sh/uv) — uvx ships with it',
  pipx: 'Install pipx',
  python: 'Install Python or point the definition at an interpreter',
  python3: 'Install Python or point the definition at an interpreter',
  docker: 'Start Docker Desktop — the `docker` command comes with it',
  deno: 'Install Deno',
  bun: 'Install Bun',
};

export function commandHint(command: string): string | undefined {
  const base = command.trim().replace(/\.(?:exe|cmd|bat|com)$/i, '').toLowerCase();
  return COMMAND_HINTS[base];
}

/**
 * A `spawn` failure, said in terms the user can act on.
 *
 * The raw text (`failed to start "uvx": spawn uvx ENOENT`) reads like a missing argument to most
 * people; on Windows that ENOENT always means the program itself was not found.
 */
export function startFailure(command: string, message: string): string {
  const base = `failed to start "${command}": ${message}`;
  if (!/ENOENT/.test(message)) return base;
  return `${base} — no executable named "${command}" is on the app PATH or in the usual install folders`;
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
  const missing = missingCommand(result);
  if (missing) {
    const hint = commandHint(missing) ?? `install it`;
    return `${missing} could not be found. ${hint}. If it is installed, the folder holding it is missing from the app PATH.`;
  }
  if (/not recognized|no such file|cannot find/i.test(said)) {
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

/** Which server names a pasted block produced, and which entries had nothing to store. */
export interface PastedMcpServer {
  name: string;
  config: McpServerConfig;
}

export interface PastedMcpConfig {
  servers: PastedMcpServer[];
  /** Entries that named neither a command nor a url. */
  skipped: string[];
  /** Why the paste could not be read at all; set only when `servers` is empty. */
  error?: string;
}

const PASTED_TIMEOUT_MS = 30_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The first balanced `{...}` block, so the code fence, the "add this to your config" sentence and
 * the trailing full stop a page prints around a snippet do not have to be trimmed off by hand.
 */
function jsonObjectIn(text: string): string | undefined {
  const start = text.indexOf('{');
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  // Unbalanced: hand the rest back so JSON.parse reports the real syntax error.
  return text.slice(start);
}

/** `npx -y pkg --flag "a b"` → the argv a stdio child would get. */
function splitCommandLine(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote = '';
  for (const char of line.trim()) {
    if (quote) {
      if (char === quote) quote = '';
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) tokens.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

/** A pasted `env`/`headers` map: JSON allows numbers and booleans, the config stores strings. */
function stringMap(value: unknown): Record<string, string> | undefined {
  if (!isPlainObject(value)) return undefined;
  const entries = Object.entries(value)
    .filter(([, entry]) => entry !== null && entry !== undefined && String(entry).trim() !== '')
    .map(([key, entry]): [string, string] => [key, String(entry)]);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** One entry of a pasted block, or the whole block when the user pasted a single definition. */
function pastedDefinition(raw: unknown): McpServerConfig | undefined {
  if (typeof raw === 'string') {
    const [command, ...args] = splitCommandLine(raw);
    if (!command) return undefined;
    return { enabled: false, transport: 'stdio', command, args, timeoutMs: PASTED_TIMEOUT_MS };
  }
  if (!isPlainObject(raw)) return undefined;
  const command = typeof raw.command === 'string' ? raw.command.trim() : '';
  // `serverUrl` is Cursor's spelling, `httpUrl` VS Code's — the same endpoint either way.
  const url = [raw.url, raw.serverUrl, raw.httpUrl]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .find(Boolean);
  // `command` wins over `url`: a definition carrying both still has to spawn something.
  if (command) {
    const args = Array.isArray(raw.args) ? raw.args.map((arg) => String(arg)) : [];
    const env = stringMap(raw.env);
    return {
      enabled: false,
      transport: 'stdio',
      command,
      args,
      ...(env ? { env } : {}),
      timeoutMs: PASTED_TIMEOUT_MS,
    };
  }
  if (url) {
    const headers = stringMap(raw.headers);
    return {
      enabled: false,
      transport: 'http',
      url,
      ...(headers ? { headers } : {}),
      timeoutMs: PASTED_TIMEOUT_MS,
    };
  }
  return undefined;
}

/** `https://mcp.example.com/v1` → `example`; a url-only paste still needs a config key. */
function nameFromUrl(url: string): string {
  try {
    const labels = new URL(url).hostname.replace(/^www\./, '').split('.');
    // The middle label is the product (`mcp.example.com`); the subdomain only says it speaks MCP.
    return serverNameFrom(labels.length > 1 ? (labels[labels.length - 2] ?? '') : (labels[0] ?? ''));
  } catch {
    return 'mcp-server';
  }
}

function looksLikeOneServer(value: Record<string, unknown>): boolean {
  return (
    typeof value.command === 'string' ||
    typeof value.url === 'string' ||
    typeof value.serverUrl === 'string' ||
    typeof value.httpUrl === 'string'
  );
}

/**
 * Read a pasted MCP configuration into every server it defines, ready to be stored disabled.
 *
 * People paste blocks, not fields: Claude Desktop's `{"mcpServers": {...}}`, the `{"servers":
 * {...}}` map VS Code and Cursor print, a bare name→definition map, or one `{"command": ...}`
 * object lifted out of a README. Whatever the shape, every entry comes back disabled — a paste
 * must never start a process before the user has seen what would run, the same rule the Add form
 * follows. Names are sanitised and de-duplicated within the paste; collisions with servers
 * already configured are the caller's to resolve, because only it knows what is stored.
 */
export function parseMcpConfigText(text: string): PastedMcpConfig {
  const body = jsonObjectIn(text);
  if (!body) return { servers: [], skipped: [], error: 'no JSON object found — paste a configuration to add' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    return {
      servers: [],
      skipped: [],
      error: `that JSON could not be read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!isPlainObject(parsed)) return { servers: [], skipped: [], error: 'the pasted JSON is not an object' };
  const container = isPlainObject(parsed.mcpServers)
    ? parsed.mcpServers
    : isPlainObject(parsed.servers)
      ? parsed.servers
      : isPlainObject(parsed.mcp_servers)
        ? parsed.mcp_servers
        : parsed;
  let entries: Array<[string, unknown]>;
  if (looksLikeOneServer(container)) {
    const command = typeof container.command === 'string' ? container.command : '';
    const named = command
      ? serverNameFromCommand(command, Array.isArray(container.args) ? container.args.map(String) : undefined)
      : nameFromUrl(String(container.url ?? container.serverUrl ?? container.httpUrl ?? ''));
    entries = [[named, container]];
  } else {
    entries = Object.entries(container);
  }


  const servers: PastedMcpServer[] = [];
  const skipped: string[] = [];
  const used = new Set<string>();
  for (const [rawName, raw] of entries) {
    const config = pastedDefinition(raw);
    if (!config) {
      skipped.push(String(rawName));
      continue;
    }
    const name = uniqueServerName(serverNameFrom(String(rawName)), used);
    used.add(name);
    servers.push({ name, config });
  }
  if (!servers.length) {
    return { servers, skipped, error: 'no server in that JSON has a "command" or a "url"' };
  }
  return { servers, skipped };
}

export function describeServer(server: McpServerConfig): string {
  if (server.transport === 'http') return server.url ?? '(no url)';
  return [server.command ?? '(no command)', ...(server.args ?? [])].join(' ');
}
