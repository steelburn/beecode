import { execFile, spawnSync } from 'node:child_process';
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { stat as statAsync } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path';

/**
 * One lookup path for every executable beeCode starts.
 *
 * A packaged GUI app inherits whatever `PATH` the desktop session handed it: per-user
 * installs (`%LOCALAPPDATA%\Programs\Python\Python312`), npm global shims, scoop/choco
 * shims and `Program Files` subdirectories are routinely missing from it. Looking a
 * command up only on `PATH` therefore reports "not installed" for tools that are very
 * much installed. Everything that resolves a command — the shell tool, the subagent
 * adapters, the desktop driver — goes through this module so a tool is found the same
 * way everywhere.
 */

/** Extensions a bare command name is tried with on Windows, PATHEXT first. */
const WIN_EXE_EXT_DEFAULT = ['.exe', '.cmd', '.bat', '.com'];

/** Directories that hold a Python interpreter, so `findExecutable('python')` sees installs off PATH. */
let cachedSearchDirs: string[] | undefined;
let cachedPathKey: string | undefined;
let cachedPersistedPath: string[] | undefined;
/** Programs Windows starts by bare file name, see `registeredAppPaths`. */
let cachedAppPaths: Map<string, string> | undefined;
/** The in-flight async registry read, so concurrent callers share one `reg` spawn. */
let pendingAppPaths: Promise<Map<string, string>> | undefined;

/** Drop the memoized directory lists. Tests and long-lived processes call this. */
export function resetExecutableCache(): void {
  cachedSearchDirs = undefined;
  cachedPathKey = undefined;
  cachedPersistedPath = undefined;
  cachedAppPaths = undefined;
}

function unique(dirs: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of dirs) {
    const dir = raw.trim();
    if (!dir) continue;
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function exists(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The user PATH as *persisted*, not the copy this process inherited.
 *
 * Explorer hands every application the `PATH` it captured at logon, so a tool the user put on
 * `PATH` afterwards — a fresh `uv`/`uvx`, a new nvm shim folder, pipx — is invisible to a
 * desktop app while a terminal started later finds it. Reading the registry once closes that gap
 * for every command this app starts (MCP servers, skills, agents), not just Python.
 */
export function persistedPathDirs(): string[] {
  if (process.platform !== 'win32') return [];
  if (cachedPersistedPath) return cachedPersistedPath;
  cachedPersistedPath = unique([
    ...registryPath('HKCU\\Environment'),
    ...registryPath('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'),
  ]);
  return cachedPersistedPath;
}

function registryPath(key: string): string[] {
  try {
    const result = spawnSync('reg', ['query', key, '/v', 'Path'], {
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true,
    });
    if (result.status !== 0 || !result.stdout) return [];
    return splitRegistryPath(result.stdout);
  } catch {
    // `reg` is always there on Windows, but a policy-locked hive must not break a lookup.
    return [];
  }
}

/** The `Path` value out of `reg query` output, `%VARS%` expanded as the shell would. */
export function splitRegistryPath(output: string): string[] {
  const line = output
    .split(/\r?\n/)
    .find((entry) => /\bPath\b\s+REG_(?:EXPAND_)?SZ/i.test(entry));
  if (!line) return [];
  const value = line.replace(/^.*?REG_(?:EXPAND_)?SZ\s+/i, '').trim();
  if (!value) return [];
  // The registry stores a `;`-delimited list whatever the host separator is.
  return expandEnvVars(value)
    .split(';')
    .map((dir) => dir.trim())
    .filter(Boolean);
}

/** `PATH` entries in order, without blanks or duplicates. */
export function pathDirs(): string[] {
  const raw = process.env.PATH ?? process.env.Path ?? '';
  return unique(raw.split(delimiter));
}

/** The hives that hold `App Paths`, most specific first. */
const APP_PATH_HIVES = [
  'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths',
  'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths',
  'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths',
];

/**
 * Programs Windows itself can start by file name.
 *
 * `App Paths` is the registry's answer to "where is `powerpnt.exe`": an installer
 * registers the full path there precisely because the program lives where no `PATH`
 * mentions — Office sits in `%ProgramFiles%\Microsoft Office\root\Office16`, and a
 * rule that only names the executable would otherwise never launch. One `reg query` per
 * hive, memoized for the process, is what lets every bare name be found.
 */
export function registeredAppPaths(): Map<string, string> {
  if (cachedAppPaths) return cachedAppPaths;
  const registered = new Map<string, string>();
  cachedAppPaths = registered;
  if (process.platform !== 'win32') return registered;
  for (const hive of APP_PATH_HIVES) {
    for (const [exe, file] of parseAppPaths(regQueryKey(hive))) {
      if (!registered.has(exe)) registered.set(exe, file);
    }
  }
  return registered;
}

/**
 * The async twin of {@link registeredAppPaths}: one `reg` child per hive, none of them
 * blocking. The result lands in the same memo, so a later synchronous lookup is free.
 */
export function registeredAppPathsAsync(): Promise<Map<string, string>> {
  if (cachedAppPaths) return Promise.resolve(cachedAppPaths);
  pendingAppPaths ??= queryAppPathHives();
  return pendingAppPaths;
}

async function queryAppPathHives(): Promise<Map<string, string>> {
  const registered = new Map<string, string>();
  if (process.platform !== 'win32') {
    cachedAppPaths = registered;
    return registered;
  }
  const outputs = await Promise.all(APP_PATH_HIVES.map((hive) => regQueryKeyAsync(hive)));
  for (const output of outputs) {
    for (const [exe, file] of parseAppPaths(output)) {
      if (!registered.has(exe)) registered.set(exe, file);
    }
  }
  cachedAppPaths = registered;
  return registered;
}

function regQueryKeyAsync(key: string): Promise<string> {
  return new Promise((resolve) => {
    try {
      execFile(
        'reg',
        ['query', key, '/s'],
        { encoding: 'utf8', timeout: 5000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
        (error, stdout) => resolve(error || !stdout ? '' : stdout),
      );
    } catch {
      // A policy-locked hive must not break a lookup.
      resolve('');
    }
  });
}

function regQueryKey(key: string): string {
  try {
    const result = spawnSync('reg', ['query', key, '/s'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    if (result.status !== 0 || !result.stdout) return '';
    return result.stdout;
  } catch {
    // A policy-locked hive must not break a lookup.
    return '';
  }
}

/**
 * `App Paths` entries out of `reg query <hive> /s` output, `%VARS%` expanded.
 *
 * Every block header names the executable (`…\App Paths\POWERPNT.EXE`) and its default
 * value holds the full path. Windows localizes the default value's *name* — `(Default)`
 * here, `(Standaard)` there — but never wraps it in anything else, so the parser keys on
 * the parentheses instead of the English word.
 */
export function parseAppPaths(output: string): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  let exe = '';
  let file = '';
  let dir = '';
  const flush = (): void => {
    const resolved = file || (dir && exe ? join(dir, exe) : '');
    if (exe && resolved) entries.push([exe.toLowerCase(), resolved]);
    file = '';
    dir = '';
  };
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) {
      // A key header: the executable it registers is the last path segment.
      flush();
      exe = (line.split('\\').pop() ?? '').trim();
      continue;
    }
    const value = line
      .replace(/^.*?\bREG_(?:EXPAND_)?SZ\s+/i, '')
      .trim()
      .replace(/^"(.*)"$/, '$1');
    if (/^\s+\([^)]*\)\s+REG_(?:EXPAND_)?SZ\b/i.test(line)) file = expandEnvVars(value);
    else if (/^\s+Path\s+REG_(?:EXPAND_)?SZ\b/i.test(line)) dir = expandEnvVars(value);
  }
  flush();
  return entries;
}

function expandEnvVars(value: string): string {
  return value.replace(/%([^%]+)%/g, (match, name: string) => {
    const fromEnv = process.env[name] ?? process.env[name.toUpperCase()];
    return fromEnv ?? match;
  });
}

/**
 * Where installers put executables, per platform.
 *
 * Only the conventional locations are listed — this is a fallback for a `PATH` that a
 * desktop session truncated, not a filesystem-wide scan.
 */
export function osInstallDirs(): string[] {
  const env = process.env;
  const home = homedir();
  const dirs: string[] = [];

  if (process.platform === 'win32') {
    const sysRoot = env.SystemRoot ?? 'C:\\Windows';
    const programFiles = env.ProgramFiles ?? 'C:\\Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const localAppData = env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
    const appData = env.APPDATA ?? join(home, 'AppData', 'Roaming');
    const programData = env.ProgramData ?? 'C:\\ProgramData';

    dirs.push(
      sysRoot,
      join(sysRoot, 'System32'),
      join(sysRoot, 'System32', 'Wbem'),
      join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
      programFiles,
      programFilesX86,
      join(programFiles, 'nodejs'),
      join(programFiles, 'Git', 'cmd'),
      join(programFiles, 'Git', 'usr', 'bin'),
      join(localAppData, 'Microsoft', 'WindowsApps'),
      join(localAppData, 'Programs'),
      join(appData, 'npm'),
      join(home, 'scoop', 'shims'),
      join(programData, 'chocolatey', 'bin'),
      join(home, '.local', 'bin'),
      // `uv`/`uvx` start most Python MCP servers: its own installer uses `~/.local/bin`, the
      // cargo, pipx-adjacent and hermes toolchains keep their shims in these.
      join(home, '.cargo', 'bin'),
      join(home, 'AppData', 'Local', 'hermes', 'bin'),
      join(home, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links'),
      join(home, 'AppData', 'Local', 'Microsoft', 'WindowsApps'),
    );

    // Office installs itself deep (`Microsoft Office\root\Office16`) and puts nothing on
    // PATH, so the versioned folder is discovered the way Python's folders are.
    for (const base of [programFiles, programFilesX86]) {
      for (const entry of safeReaddir(join(base, 'Microsoft Office', 'root'))) {
        dirs.push(join(base, 'Microsoft Office', 'root', entry));
      }
      dirs.push(join(base, 'Microsoft Office', 'Office16'));
      dirs.push(join(base, 'Microsoft Office', 'Office15'));
    }

    // Installers name their versioned folders themselves (`Python312`, `Python311`, …), so
    // the folders are discovered rather than guessed.
    for (const root of [join(localAppData, 'Programs'), programFiles, programFilesX86, home]) {
      for (const entry of safeReaddir(root)) {
        if (/^python\d*/i.test(entry)) {
          dirs.push(join(root, entry), join(root, entry, 'Scripts'));
        }
      }
    }
    for (const entry of safeReaddir(join(localAppData, 'Programs'))) {
      dirs.push(join(localAppData, 'Programs', entry), join(localAppData, 'Programs', entry, 'bin'));
    }
    for (const entry of safeReaddir(join(home, 'AppData', 'Local', 'Microsoft', 'WindowsApps'))) {
      dirs.push(join(home, 'AppData', 'Local', 'Microsoft', 'WindowsApps', entry));
    }
    for (const anaconda of ['anaconda3', 'miniconda3', 'miniforge3']) {
      dirs.push(join(home, anaconda), join(home, anaconda, 'Scripts'), join(home, anaconda, 'Library', 'bin'));
    }
  } else {
    dirs.push(
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
      '/snap/bin',
      '/opt/homebrew/bin',
      '/opt/homebrew/sbin',
      '/opt/local/bin',
      '/usr/local/sbin',
      join(home, '.local', 'bin'),
      join(home, '.npm-global', 'bin'),
      join(home, '.volta', 'bin'),
      join(home, '.bun', 'bin'),
      join(home, 'Library', 'Python'),
    );
    // pyenv/asdf keep one directory per installed interpreter.
    for (const root of [join(home, '.pyenv', 'versions'), join(home, '.asdf', 'installs', 'python')]) {
      for (const entry of safeReaddir(root)) dirs.push(join(root, entry, 'bin'));
    }
  }

  // The persisted user PATH last: the inherited one wins, so a deliberately stale session is
  // still honoured, but a tool installed after logon is not lost.
  dirs.push(...persistedPathDirs());

  return unique(dirs.filter(exists));
}

/** Every directory a lookup considers: explicit extras, `PATH`, then the install roots. */
export function searchDirs(extra: readonly string[] = []): string[] {
  const rawPath = process.env.PATH ?? process.env.Path ?? '';
  if (!cachedSearchDirs || cachedPathKey !== rawPath) {
    const all = unique([...pathDirs(), ...osInstallDirs()]);
    // The memo is rebuilt whenever PATH changes; extras are cheap and stay per call.
    cachedSearchDirs = all;
    cachedPathKey = rawPath;
    return unique([...extra, ...all]);
  }
  return unique([...extra, ...cachedSearchDirs]);
}

function windowsExtensions(): string[] {
  const fromEnv = (process.env.PATHEXT ?? '')
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean);
  return unique([...fromEnv, ...WIN_EXE_EXT_DEFAULT]);
}

/** The names a bare command is tried under, in order. */
function candidateNames(name: string): string[] {
  if (process.platform !== 'win32') return [name];
  const extensions = windowsExtensions();
  const lower = name.toLowerCase();
  if (extensions.some((ext) => lower.endsWith(ext))) return [name];
  // Never the bare name: `CreateProcess` needs a PATHEXT suffix, and node's own install root
  // ships the Unix shims `npx`/`npm` right next to `npx.cmd`. Trying `npx` first resolved that
  // extensionless script, so starting an MCP server died with `spawn C:\...\nodexx\npx ENOENT`.
  return extensions.map((ext) => name + ext);
}

function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
  } catch {
    return false;
  }
  // Same rule for an explicitly passed path: an extensionless file is not startable here.
  if (process.platform === 'win32') return basename(file).includes('.');
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface FindExecutableOptions {
  /** Directories to search before `PATH` (a bundled runtime, a project `node_modules/.bin`). */
  extraDirs?: readonly string[];
  /** Registry `App Paths` map; defaults to the machine's. Tests inject their own. */
  appPaths?: ReadonlyMap<string, string>;
}

/**
 * Locate `name` and return its absolute path, or `undefined` when it is nowhere.
 *
 * `name` may be a bare command (`python`), a relative or an absolute path; on Windows the
 * PATHEXT suffixes are appended to a bare name, which is what `where` does and what
 * `spawn('python')` needs to succeed.
 */
export function findExecutable(name: string, options: FindExecutableOptions = {}): string | undefined {
  const command = name.trim();
  if (!command) return undefined;
  const names = candidateNames(command);

  const explicit = command.includes('/') || command.includes('\\') || isAbsolute(command);
  if (explicit) {
    const base = isAbsolute(command) ? command : resolve(command);
    for (const candidate of candidateNames(base)) {
      if (isExecutableFile(candidate)) return candidate;
    }
    return undefined;
  }

  for (const dir of searchDirs(options.extraDirs)) {
    for (const candidate of names) {
      const file = join(dir, candidate);
      if (isExecutableFile(file)) return file;
    }
  }

  // Neither PATH nor the install roots: Windows itself may still know the name. Office
  // registers `powerpnt.exe` in `App Paths` because nothing else would find it.
  const registered = options.appPaths ?? registeredAppPaths();
  for (const candidate of names) {
    const hit = registered.get(candidate.toLowerCase());
    if (hit && isExecutableFile(hit)) return hit;
  }
  return undefined;
}

/**
 * {@link findExecutable} without the synchronous filesystem and registry calls.
 *
 * The PATH scan awaits every `stat` and the App Paths fallback runs `reg` as a child
 * process, so a miss costs wall time but never a frozen event loop — a cold run over nine
 * agent CLIs used to block the service for ~2 s of pure `statSync`.
 */
export async function findExecutableAsync(
  name: string,
  options: FindExecutableOptions = {},
): Promise<string | undefined> {
  const command = name.trim();
  if (!command) return undefined;
  const names = candidateNames(command);

  const explicit = command.includes('/') || command.includes('\\') || isAbsolute(command);
  if (explicit) {
    const base = isAbsolute(command) ? command : resolve(command);
    for (const candidate of candidateNames(base)) {
      if (await isExecutableFileAsync(candidate)) return candidate;
    }
    return undefined;
  }

  for (const dir of searchDirs(options.extraDirs)) {
    for (const candidate of names) {
      const file = join(dir, candidate);
      if (await isExecutableFileAsync(file)) return file;
    }
  }

  const registered = options.appPaths ?? (await registeredAppPathsAsync());
  for (const candidate of names) {
    const hit = registered.get(candidate.toLowerCase());
    if (hit && (await isExecutableFileAsync(hit))) return hit;
  }
  return undefined;
}

/** The async twin of {@link isExecutableFile}: same rule, no blocking `stat`. */
async function isExecutableFileAsync(file: string): Promise<boolean> {
  try {
    if (!(await statAsync(file)).isFile()) return false;
  } catch {
    return false;
  }
  if (process.platform === 'win32') return basename(file).includes('.');
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** True when `name` resolves to something this machine can start. */
export function hasExecutable(name: string, options: FindExecutableOptions = {}): boolean {
  return findExecutable(name, options) !== undefined;
}

export interface SpawnSpec {
  file: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

/**
 * How to actually start a resolved command.
 *
 * `npm`, `npx`, `pnpm` and `yarn` ship as `.cmd` shims on Windows, and neither `spawn` nor
 * `execFile` can start one without a shell — `spawn npx ENOENT`, or `EINVAL` once the shim was
 * found. Routing through `cmd /s /c` is what the shell tool does; the extra pair of quotes is
 * stripped by `cmd` itself, so the rest of the line keeps its own quoting.
 */
export function spawnSpec(file: string, args: string[] = [], platform: NodeJS.Platform = process.platform): SpawnSpec {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(file)) return { file, args };
  const line = [file, ...args].map(quoteForCmd).join(' ');
  return {
    file: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

function quoteForCmd(value: string): string {
  if (!value) return '""';
  return /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}
