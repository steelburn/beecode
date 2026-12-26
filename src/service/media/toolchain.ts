import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  TOOLCHAIN_COMPONENTS,
  modelIsPinned,
  modelsFor,
  releaseFor,
  releaseIsPinned,
  toolchainComponent,
  type ToolchainArchive,
  type ToolchainComponent,
} from '../../shared/mediaToolchain';
import { beeCodeHome } from '../../shared/tools';
import { findExecutable } from '../executables';
import { childEnvironment, pythonRuntime } from '../python';
import {
  installModels,
  missingModelBytes,
  missingModels,
  modelsReady,
  removeModels,
  requiredModels,
} from './models';
import { readZip } from '../skills/zip';

/**
 * Where the local media toolchain comes from (docs/media-playback.md).
 *
 * Three places, in this order:
 *
 *   1. `resources/media`            — bundled by the installer, for the components whose
 *                                     licence allows it (whisper.cpp, MIT).
 *   2. `~/.beecode/toolchain`       — installed on first use, for the ones that do not
 *                                     (piper over GPL espeak-ng, ffmpeg over MPEG-LA).
 *   3. the machine's own `PATH`     — a copy the user already has, used as-is.
 *
 * Nothing here downloads anything until `installComponent` is called: resolving is free and
 * offline, so Settings can always state what is present without touching the network.
 */

/** Root of the bundled toolchain in a checkout and in a packaged app. */
export function bundledRoots(): string[] {
  const roots: string[] = [];
  const override = process.env.BEECODE_MEDIA_HOME?.trim();
  if (override) roots.push(override);

  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resourcesPath === 'string' && resourcesPath) roots.push(join(resourcesPath, 'media'));

  let dir = __dirname;
  for (let depth = 0; depth < 6; depth += 1) {
    roots.push(join(dir, 'resources', 'media'));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [...new Set(roots)];
}

/** Where a first-run install lands. One folder per component. */
export function installedRoot(): string {
  return join(beeCodeHome(), 'toolchain');
}

/** Where one component is or would be installed. */
export function componentDir(component: ToolchainComponent): string {
  return join(installedRoot(), component.folder);
}

/** A real file, not a folder that happens to share the executable's name. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The executable inside a directory, if this machine has one there. */
function binaryIn(dir: string, component: ToolchainComponent): string | undefined {
  for (const name of component.binaries) {
    const candidate = join(dir, name);
    if (isFile(candidate)) return candidate;
  }
  // An archive that wraps its files in a folder of its own (piper's release is
  // `piper/piper.exe`) leaves the binary one level down. Looking there means an install
  // made that way still speaks instead of having to be downloaded again.
  let children: string[] = [];
  try {
    children = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return undefined;
  }
  for (const child of children) {
    for (const name of component.binaries) {
      const candidate = join(dir, child, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/** Every place a component's binary may be found, most specific first. */
export function searchDirs(component: ToolchainComponent): string[] {
  const dirs: string[] = [];
  for (const root of bundledRoots()) dirs.push(join(root, component.folder), root);
  dirs.push(componentDir(component));
  return dirs;
}

/**
 * Where a Python component's dependencies are pip-installed — and what has to be on
 * `PYTHONPATH` when the program runs, because `--target` unpacks every distribution
 * straight into that folder.
 */
export function pythonHome(component: ToolchainComponent): string {
  return componentDir(component);
}

/**
 * `kokoro-onnx==0.6.1` → `kokoro_onnx-0.6.1.dist-info`, the folder pip writes. The name is
 * normalised the way PEP 503 prescribes, because the requirement may spell it
 * `kokoro-onnx` while the wheel's own metadata spells it `kokoro_onnx`.
 */
export function distInfoName(requirement: string): string | undefined {
  const match = /^\s*([A-Za-z0-9._-]+)\s*==\s*([A-Za-z0-9._+!-]+)\s*$/.exec(requirement);
  if (!match) return undefined;
  return `${match[1].replace(/[-_.]+/g, '_').toLowerCase()}-${match[2]}.dist-info`;
}

/**
 * The arguments of the pip run that installs a Python component: every distribution lands
 * in the component folder (`--target`), so uninstalling is one `rm -rf` and the shipped
 * interpreter's own site-packages are never touched.
 */
export function pythonInstallArgs(packages: ReadonlyArray<string>, target: string): string[] {
  return [
    '-m',
    'pip',
    'install',
    '--disable-pip-version-check',
    '--no-input',
    '--no-warn-script-location',
    // `--upgrade` replaces a half-installed target instead of refusing to touch it.
    '--upgrade',
    '--target',
    target,
    ...packages,
  ];
}

/** True when every pinned requirement is installed in the component folder. */
export function pythonReady(component: ToolchainComponent): boolean {
  const packages = component.python?.packages ?? [];
  if (packages.length === 0) return false;
  const dir = pythonHome(component);
  let installed: string[];
  try {
    installed = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name.toLowerCase());
  } catch {
    return false;
  }
  return packages.every((requirement) => {
    const name = distInfoName(requirement);
    if (!name) return false;
    // `RECORD` is the last file pip writes, so an interrupted install does not count.
    return installed.includes(name.toLowerCase()) && isFile(join(dir, name, 'RECORD'));
  });
}

/**
 * The readiness of a component that runs out of the shipped interpreter: its dependencies
 * are pip-installed and its weights are on disk. There is no binary of its own to look
 * for, so `executable` reports the interpreter the program will be started with.
 */
function pythonState(
  component: ToolchainComponent,
  base: Omit<ToolchainState, 'ready'>,
): ToolchainState {
  const runtime = pythonRuntime();
  const interpreter = runtime?.executable;
  // The component's own packages live in its folder, but the interpreter is the one the app
  // ships, so say so rather than calling it a system Python.
  const source = runtime?.bundled ? 'bundled' : 'system';
  if (!interpreter) {
    return {
      ...base,
      ready: false,
      missing: 'no Python interpreter on this machine, bundled or system',
    };
  }
  if (!pythonReady(component)) {
    return {
      ...base,
      executable: interpreter,
      source,
      ready: false,
      missing: 'dependencies not installed yet — press Install to pip-install them',
    };
  }
  const models = {
    ...base,
    executable: interpreter,
    source: 'installed' as const,
  };
  if (!modelsReady(component)) {
    return {
      ...models,
      ready: false,
      missing:
        `model weights not fetched yet (${base.models.present} of ${base.models.total})` +
        ' — press Install to download them',
    };
  }
  return { ...models, ready: true };
}

/** How much of a component's weight files is already on disk. */
export interface ModelsSummary {
  total: number;
  present: number;
  /** Bytes the missing weight files would cost to download. */
  bytes: number;
}

/** How much of a component's weight files is on disk, for the Settings card. */
function modelSummary(component: ToolchainComponent): ModelsSummary {
  // The optional weights (the rest of the piper voice catalogue) are not part of Install, so
  // they are not part of the card's progress either: the gallery tracks those one by one.
  const total = requiredModels(component).length;
  return {
    total,
    present: total - missingModels(component).length,
    bytes: missingModelBytes(component),
  };
}

export interface ToolchainState {
  id: string;
  label: string;
  purpose: ToolchainComponent['purpose'];
  summary: string;
  delivery: ToolchainComponent['delivery'];
  license: ToolchainComponent['license'];
  /** Where the executable that was found lives, when one was. */
  executable?: string;
  /** bundled / installed / system, whenever `executable` is set. */
  source?: 'bundled' | 'installed' | 'system';
  /** True when the component is usable right now. */
  ready: boolean;
  /** Bytes of the archive a first-run install would download. */
  downloadBytes: number;
  /** False while the release asset carries no pinned hash (docs/media-playback.md). */
  pinned: boolean;
  /** Weight files it loads: how many it needs, how many are on disk, bytes still to fetch. */
  models: ModelsSummary;
  /** Why it is not ready, when it is not. */
  missing?: string;
}

function classify(component: ToolchainComponent, executable: string): ToolchainState['source'] {
  const target = resolve(executable);
  for (const root of bundledRoots()) {
    if (target.startsWith(resolve(root) + sep)) return 'bundled';
  }
  if (target.startsWith(resolve(installedRoot()) + sep)) return 'installed';
  return 'system';
}

/** What this machine has, without touching the network. */
export function toolchainState(component: ToolchainComponent): ToolchainState {
  const release = releaseFor(component);
  const base = {
    id: component.id,
    label: component.label,
    purpose: component.purpose,
    summary: component.summary,
    delivery: component.delivery,
    license: component.license,
    downloadBytes: (release?.bytes ?? 0) + missingModelBytes(component),
    models: modelSummary(component),
    // A Python component has no archive to hash, so what stands in for that is every
    // requirement being spelled `name==version` — which is what distInfoName needs anyway.
    pinned:
      (release ? releaseIsPinned(release) : component.python !== undefined) &&
      modelsFor(component).every((model) => modelIsPinned(model)) &&
      (component.python?.packages ?? []).every(
        (requirement) => distInfoName(requirement) !== undefined,
      ),
  };

  if (component.python) return pythonState(component, base);

  let executable = findExecutable(component.binaries[0] ?? component.id, {
    extraDirs: searchDirs(component),
  });
  if (!executable) {
    for (const dir of searchDirs(component)) {
      executable = binaryIn(dir, component);
      if (executable) break;
    }
  }
  if (executable) {
    if (modelsReady(component)) {
      return { ...base, executable, source: classify(component, executable), ready: true };
    }
    return {
      ...base,
      executable,
      source: classify(component, executable),
      ready: false,
      missing:
        `model weights not fetched yet (${base.models.present} of ${base.models.total})` +
        ' — press Install to download them',
    };
  }
  return {
    ...base,
    ready: false,
    missing: release
      ? component.delivery === 'bundled'
        ? 'not bundled in this build and not installed yet'
        : 'not installed yet'
      : `no release is published for ${process.platform}`,
  };
}

/** Every component's state, in manifest order. */
export function toolchainStates(): ToolchainState[] {
  return TOOLCHAIN_COMPONENTS.map((component) => toolchainState(component));
}

export interface InstallOutcome {
  id: string;
  ok: boolean;
  /** Where the binary landed, when the install worked. */
  executable?: string;
  /** Files written, relative to the component folder. */
  files: number;
  /** True when the archive matched its pinned SHA-256. */
  verified: boolean;
  error?: string;
}

/** Progress of one install, for the Settings card to show while it runs. */
export interface InstallProgress {
  id: string;
  stage: 'download' | 'verify' | 'extract' | 'done' | 'failed';
  /** Bytes downloaded so far, and the total the manifest promised. */
  received?: number;
  total?: number;
  message?: string;
}

/** Hard ceiling on an archive, so a manifest mistake cannot fill the disk. */
const MAX_ARCHIVE_BYTES = 400 * 1024 * 1024;
/** How long `pip install` may take before it is abandoned — onnxruntime alone is ~60 MB. */
const PIP_TIMEOUT_MS = 15 * 60 * 1000;
/** How long a whole download may take before it is abandoned. */
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Install one component into `~/.beecode/toolchain/<folder>`.
 *
 * The archive is a ZIP or a tarball of a release build, so every entry keeps its relative
 * path and nothing is allowed to escape the component folder — a `../` entry is a failed
 * install, not a file written elsewhere. `onProgress` is called as the bytes arrive; the caller decides
 * how to surface it.
 */
export async function installComponent(
  id: string,
  onProgress: (progress: InstallProgress) => void = () => {},
  files?: string[],
): Promise<InstallOutcome> {
  const component = toolchainComponent(id);
  if (!component) {
    return { id, ok: false, files: 0, verified: false, error: `unknown component: ${id}` };
  }
  if (component.python) return installPythonComponent(component, onProgress);
  const release = releaseFor(component);
  if (!release) {
    return {
      id,
      ok: false,
      files: 0,
      verified: false,
      error: `no release is published for ${process.platform}`,
    };
  }
  if (release.bytes > MAX_ARCHIVE_BYTES) {
    return {
      id,
      ok: false,
      files: 0,
      verified: false,
      error: `release archive is too large (${release.bytes} bytes)`,
    };
  }

  // The binary may already be in place — bundled, or installed earlier — while the weights
  // are not. Then install fetches only the weights, instead of the whole archive again.
  // Naming files (`files`) asks for those weights only: the Voice Gallery installs one
  // voice without dragging in the rest of the catalogue.
  const present = toolchainState(component).executable;
  if (present && (files || !modelsReady(component))) {
    // `files` must travel: without it a named install falls back to the required weights,
    // which are on disk already — an install that fetches nothing and still says ok.
    const weights = await installModels(component, onProgress, files);
    if (!weights.ok) {
      onProgress({ id, stage: 'failed', message: weights.error ?? 'weight download failed' });
      return {
        id,
        ok: false,
        executable: present,
        files: weights.files,
        verified: weights.verified,
        error: weights.error,
      };
    }
    return { id, ok: true, executable: present, files: weights.files, verified: weights.verified };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    onProgress({ id, stage: 'download', received: 0, total: release.bytes });
    const response = await fetch(release.url, { signal: controller.signal, redirect: 'follow' });
    if (!response.ok) {
      throw new Error(`download failed (${response.status} ${response.statusText})`);
    }
    const archive = await readBody(response, release.bytes, (received) =>
      onProgress({ id, stage: 'download', received, total: release.bytes }),
    );

    onProgress({ id, stage: 'verify', received: archive.length, total: release.bytes });
    const verified = releaseIsPinned(release)
      ? createHash('sha256').update(archive).digest('hex') === release.sha256.trim().toLowerCase()
      : false;
    if (releaseIsPinned(release) && !verified) {
      throw new Error('archive SHA-256 does not match the pinned hash');
    }

    onProgress({ id, stage: 'extract', received: archive.length, total: release.bytes });
    const written = writeEntries(component, readArchive(archive, release.format));
    const weights = await installModels(component, onProgress, files);
    if (!weights.ok) {
      throw new Error(weights.error ?? 'the model weights failed to download');
    }

    onProgress({ id, stage: 'done', received: archive.length, total: release.bytes });
    return {
      id,
      ok: true,
      executable: written.executable,
      files: written.count + weights.files,
      verified: verified && weights.verified,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    onProgress({ id, stage: 'failed', message });
    return { id, ok: false, files: 0, verified: false, error: message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Install a Python component: pip-install its pinned requirements into the component
 * folder, then fetch the weights. No archive is unpacked — the interpreter is the one the
 * app already ships, so the only thing downloaded here is wheels and model files.
 */
async function installPythonComponent(
  component: ToolchainComponent,
  onProgress: (progress: InstallProgress) => void,
): Promise<InstallOutcome> {
  const { id } = component;
  const packages = component.python?.packages ?? [];
  const runtime = pythonRuntime();
  if (!runtime) {
    return {
      id,
      ok: false,
      files: 0,
      verified: false,
      error: 'no Python interpreter on this machine, bundled or system',
    };
  }
  if (!pythonReady(component)) {
    onProgress({ id, stage: 'extract', message: `pip install ${packages.join(' ')}` });
    const target = pythonHome(component);
    mkdirSync(target, { recursive: true });
    const result = spawnSync(runtime.executable, pythonInstallArgs(packages, target), {
        env: childEnvironment(),
        encoding: 'utf8',
        timeout: PIP_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    if (result.error || result.status !== 0 || !pythonReady(component)) {
      const message = pipFailure(result);
      onProgress({ id, stage: 'failed', message });
      return { id, ok: false, files: 0, verified: false, error: message };
    }
  }
  const weights = await installModels(component, onProgress);
  if (!weights.ok) {
    onProgress({ id, stage: 'failed', message: weights.error ?? 'weight download failed' });
    return {
      id,
      ok: false,
      files: weights.files,
      verified: weights.verified,
      error: weights.error,
    };
  }
  onProgress({ id, stage: 'done' });
  return {
    id,
    ok: true,
    executable: runtime.executable,
    files: weights.files,
    verified: weights.verified,
  };
}

/** The last thing pip said, so a failed install explains itself in Settings. */
function pipFailure(result: ReturnType<typeof spawnSync>): string {
  if (result.error) return `pip failed: ${result.error.message}`;
  const said = [result.stderr, result.stdout]
    .map((stream) => (typeof stream === 'string' ? stream : ''))
    .join('\n')
    .trim();
  const tail = said.split(/\r?\n/).filter((line) => line.trim().length > 0).slice(-3).join(' ');
  return tail ? `pip failed: ${tail}` : `pip failed with exit code ${result.status ?? -1}`;
}

/** Stream a response body, refusing anything larger than the manifest promised. */
async function readBody(
  response: Response,
  expected: number,
  onChunk: (received: number) => void,
): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    received += value.byteLength;
    if (received > Math.max(expected, 1) * 4 + 8 * 1024 * 1024) {
      await reader.cancel();
      throw new Error('download exceeded the size the manifest promised');
    }
    chunks.push(Buffer.from(value));
    onChunk(received);
  }
  return Buffer.concat(chunks);
}

/**
 * The folder an archive wraps every file in, if it wraps them in exactly one — piper's
 * release ships as `piper/piper.exe`, and unpacking that literally leaves the binary a
 * level below where the toolchain looks for it. Returns '' when there is nothing to strip
 * (files at the top level, or more than one top-level folder).
 */
function archiveWrapper(entries: ReadonlyArray<{ name: string }>): string {
  let wrapper = '';
  for (const entry of entries) {
    const name = entry.name.replace(/\\/g, '/');
    if (name.endsWith('/')) continue;
    const cut = name.indexOf('/');
    if (cut <= 0) return '';
    const head = name.slice(0, cut + 1);
    if (!wrapper) wrapper = head;
    else if (wrapper !== head) return '';
  }
  return wrapper;
}

/**
 * Write the archive into the component folder. The existing folder is replaced only after
 * the archive has been read, so a failed install never leaves half a toolchain behind.
 */
function writeEntries(
  component: ToolchainComponent,
  entries: ReadonlyArray<{ name: string; data: Buffer }>,
): { count: number; executable?: string } {
  const root = resolve(componentDir(component));
  const wrapper = archiveWrapper(entries);
  const files: Array<{ target: string; data: Buffer }> = [];
  for (const entry of entries) {
    if (entry.name.endsWith('/')) continue;
    const name = entry.name.replace(/\\/g, '/');
    const target = resolve(root, wrapper ? name.slice(wrapper.length) : name);
    const rel = relative(root, target);
    if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`)) {
      throw new Error(`archive entry escapes the toolchain folder: ${entry.name}`);
    }
    files.push({ target, data: entry.data });
  }
  if (!files.length) throw new Error('archive held no files');

  // Replace the folder only now that every entry has been checked: a rejected archive
  // leaves the previous install (if any) exactly as it was.
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const file of files) {
    mkdirSync(dirname(file.target), { recursive: true });
    writeFileSync(file.target, file.data);
  }
  const executable = binaryIn(root, component);
  // Neither a zip nor a tarball keeps the execute bit on the way in, and Unix will not start
  // a binary without one — the file the component is launched through is marked executable.
  if (executable && process.platform !== 'win32') chmodSync(executable, 0o755);
  return { count: files.length, executable };
}

/** Unpack a release archive, whichever way the manifest says it is packed. */
function readArchive(
  archive: Buffer,
  format: ToolchainArchive,
): Array<{ name: string; data: Buffer }> {
  return format === 'zip' ? readZip(archive) : readTar(archive);
}

/**
 * Read a `.tar.gz` / `.tar.xz` release into memory, as the same entries `readZip` gives.
 *
 * Node carries neither a tar reader nor an xz decoder, so the host `tar` (Linux, macOS, and
 * the one in Windows since 1803) unpacks into a scratch folder and the files are read back
 * out of it. Symbolic links are skipped: a release uses them for library aliases, and copying
 * the target into their place would duplicate megabytes to say nothing new.
 */
function readTar(archive: Buffer): Array<{ name: string; data: Buffer }> {
  const scratch = mkdtempSync(join(tmpdir(), 'beecode-tar-'));
  try {
    const file = join(scratch, 'archive');
    writeFileSync(file, archive);
    const root = join(scratch, 'out');
    mkdirSync(root, { recursive: true });
    const result = spawnSync('tar', ['-xf', file, '-C', root], { encoding: 'utf8' });
    if (result.error) {
      throw new Error(`the host tar is needed to unpack this release: ${result.error.message}`);
    }
    if (result.status !== 0) {
      const detail = (result.stderr || '').trim() || `exit ${result.status}`;
      throw new Error(`tar could not unpack the release archive: ${detail}`);
    }
    return walkEntries(root);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Every regular file under `dir`, named relative to it with forward slashes. */
function walkEntries(dir: string, sub = ''): Array<{ name: string; data: Buffer }> {
  const entries: Array<{ name: string; data: Buffer }> = [];
  for (const item of readdirSync(join(dir, sub), { withFileTypes: true })) {
    const name = sub ? `${sub}/${item.name}` : item.name;
    if (item.isSymbolicLink()) continue;
    if (item.isDirectory()) {
      entries.push(...walkEntries(dir, name));
      continue;
    }
    if (!item.isFile()) continue;
    entries.push({ name, data: readFileSync(join(dir, name)) });
  }
  return entries;
}

/** Delete an installed component, so the next install starts from nothing. */
export async function removeComponent(id: string): Promise<boolean> {
  const component = toolchainComponent(id);
  if (!component) return false;
  const dir = componentDir(component);
  if (!existsSync(dir)) return removeModels(component);
  await rm(dir, { recursive: true, force: true });
  await removeModels(component);
  return true;
}
