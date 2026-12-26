// Vendors the Python runtime beeCode ships with.
//
// The app must not depend on the machine's Python: a bare Windows install has none, and a
// packaged GUI process often inherits a PATH that hides a per-user install. So a full CPython
// build is downloaded once, unpacked into resources/python, and copied outside the asar by
// electron-builder (see extraResources). Runs from `prepackage` and `predist`; skip it and the
// app falls back to an OS interpreter (src/service/python.ts).
//
// Two distributions, one per platform, because a CPython build does not travel between them:
//
//  - win32 — the NuGet python package: an embeddable, relocatable CPython with
//    Lib\site-packages\pip and the VC runtimes next to python.exe, and it is relocatable, which
//    is what allows it to live under resources/ at all.
//  - linux — python-build-standalone (astral-sh) `install_only_stripped`: bin/python3 beside
//    lib/python3.12, with pip and venv inside and no dependency on the distro's python. It too
//    is built to be relocated, so it runs from the mount an AppImage unpacks to. The stripped
//    asset drops the debug symbols (87 MB of libpython3.12.so becomes a fraction of that),
//    which is worth half the installer size.
//
// Usage: node scripts/fetch-python.mjs [--force] [--version 3.12.10]

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const targetDir = join(root, 'resources', 'python');
const cacheDir = join(root, 'resources', '.cache');

// The payload belongs to the machine doing the packaging: `predist` runs per target, so the
// host decides which build is vendored. A platform with no bundled runtime is not an error —
// the app falls back to an OS interpreter there.
const platform = process.platform;
if (platform !== 'win32' && platform !== 'linux') {
  console.log(`[python] no bundled runtime for ${platform}: leaving resources/python alone`);
  process.exit(0);
}
const linux = platform === 'linux';

// Tried in order: nuget.org keeps every published patch release, but pinning a single version
// would rot as downloads move on. BEECODE_PYTHON_VERSION overrides the list.
const CANDIDATE_VERSIONS = ['3.12.10', '3.12.9', '3.12.8'];

// python-build-standalone publishes one tag per build and the asset name carries both the
// Python version and that tag. The hash is the one GitHub reported for the asset, so a swapped
// or half-downloaded tarball cannot reach resources/python.
const LINUX_RELEASES = [
  { version: '3.12.16', tag: '20261215', sha256: '482ab7e324d42b0701f9ae88a8a86e9591b84a9a89d69e91d760796474609aad' },
  { version: '3.12.16', tag: '20261211', sha256: 'cd332a11067f6b347839bc5f88a350b0bc00437a1e1db7629d66e03a7d4fba56' },
  { version: '3.12.16', tag: '20261201', sha256: '9c494efad4224aa6f6ed2e0083ff26abd2a743c6698451fd99758974b453a617' },
];

const args = process.argv.slice(2);
const force = args.includes('--force');
const versionArgIndex = args.indexOf('--version');
const pinnedVersion =
  versionArgIndex >= 0 ? args[versionArgIndex + 1] : process.env.BEECODE_PYTHON_VERSION || '';

/** Files committed to the repository; vendoring must never delete them. */
const TRACKED_FILES = new Set(['README.md']);

function log(message) {
  console.log(`[python] ${message}`);
}

const packageUrl = (version) =>
  `https://api.nuget.org/v3-flatcontainer/python/${version}/python.${version}.nupkg`;
const linuxUrl = (release) =>
  `https://github.com/astral-sh/python-build-standalone/releases/download/${release.tag}/` +
  `cpython-${release.version}%2B${release.tag}-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz`;
const archivePath = (version) =>
  join(
    cacheDir,
    linux
      ? `python-${version}-linux-amd64-install_only_stripped.tar.gz`
      : `python-${version}-win-amd64.nupkg`,
  );

/**
 * Drop what a previous run vendored, keeping the committed files.
 *
 * `rmSync(targetDir, { recursive: true })` would take resources/python/README.md with it —
 * a tracked file — so the tree would show up as deleted in `git status`. Vendoring is
 * additive: every entry except the committed ones goes, the folder itself stays.
 */
function clearVendored(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    if (TRACKED_FILES.has(entry)) continue;
    rmSync(join(dir, entry), { recursive: true, force: true });
  }
}

function dirFiles(dir) {
  try {
    return readdirSync(dir).length;
  } catch {
    return 0;
  }
}

function dirBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    // A symlink is counted as nothing: statSync would follow it and bill the interpreter
    // (or libpython.so) once per link, reporting a payload twice its real size.
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    total += entry.isDirectory() ? dirBytes(full) : statSync(full).size;
  }
  return total;
}

async function head(url) {
  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'follow' });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Choose the archive to fetch: a published patch release on nuget.org for Windows, a
 * python-build-standalone tag (version and asset name move together) for Linux.
 */
async function pickSource() {
  if (linux) {
    const wanted = pinnedVersion
      ? LINUX_RELEASES.filter((release) => release.version === pinnedVersion)
      : LINUX_RELEASES;
    for (const release of wanted) {
      if (await head(linuxUrl(release))) {
        return { version: release.version, url: linuxUrl(release), sha256: release.sha256 };
      }
    }
    return undefined;
  }
  const versions = pinnedVersion ? [pinnedVersion] : CANDIDATE_VERSIONS;
  for (const version of versions) {
    if (await head(packageUrl(version))) {
      // nuget.org publishes no digest next to the package; the download is HTTPS-only.
      return { version, url: packageUrl(version), sha256: '' };
    }
  }
  return undefined;
}

async function download(source, file) {
  const res = await fetch(source.url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`download failed: ${res.status} ${res.statusText}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (source.sha256) {
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== source.sha256) {
      throw new Error(
        `checksum mismatch for ${source.url}\n  expected ${source.sha256}\n  got      ${digest}`,
      );
    }
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
  return bytes.length;
}

/** Unpack with whatever the platform has: bsdtar ships with Windows 10+ and macOS. */
function extract(archive, dest) {
  mkdirSync(dest, { recursive: true });
  const tar = spawnSync('tar', ['-xf', archive, '-C', dest], { encoding: 'utf8', windowsHide: true });
  if (tar.status === 0) return true;
  const ps = spawnSync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${archive}' -DestinationPath '${dest}' -Force`],
    { encoding: 'utf8', windowsHide: true },
  );
  if (ps.status === 0) return true;
  throw new Error(`could not unpack ${archive}: ${tar.stderr || ps.stderr}`);
}

/**
 * The nupkg wraps the interpreter in tools/<arch>/ and the Linux tarball in python/; return
 * that folder (or the root itself), so the payload lands directly in resources/python.
 */
function payloadRoot(dir) {
  if (linux) {
    const bundle = join(dir, 'python');
    return existsSync(join(bundle, 'bin', 'python3')) ? bundle : dir;
  }
  for (const tools of [join(dir, 'tools'), dir]) {
    if (existsSync(join(tools, 'python.exe'))) return tools;
  }
  return join(dir, 'tools');
}

/**
 * A payload is only reusable if it can do the two things the app promises: `pip` and `venv`.
 * An older embeddable payload fails this check, so switching distributions re-vendors itself.
 */
function isVendored(dir) {
  if (linux) {
    return (
      existsSync(join(dir, 'bin', 'python3')) &&
      existsSync(join(dir, 'lib', 'python3.12', 'venv')) &&
      existsSync(join(dir, 'lib', 'python3.12', 'ensurepip'))
    );
  }
  return (
    existsSync(join(dir, 'python.exe')) &&
    existsSync(join(dir, 'Lib', 'venv')) &&
    existsSync(join(dir, 'Lib', 'ensurepip', '_bundled'))
  );
}

/**
 * `python3`, `py`, `pip` and `pip3` are what scripts and muscle memory reach for; the payload
 * only ships python.exe/pythonw.exe and keeps pip as a module. These shims bridge the names in
 * the same folder, so the whole runtime is one `PATH` entry.
 *
 * The Linux build already carries python, python3, pip and pip3 in bin/ — nothing to bridge.
 */
function writeShims(dir) {
  if (linux) return;
  // The interpreter path is quoted on its own so arguments stay arguments: a shim that quoted
  // `"%~dp0python.exe -m pip"` made cmd look for a file named after the whole command line.
  const shim = (file, args) =>
    writeFileSync(join(dir, file), `@echo off\r\n"%~dp0python.exe" ${args}%*\r\n`);
  shim('python3.cmd', '');
  shim('py.cmd', '');
  shim('pip.cmd', '-m pip ');
  shim('pip3.cmd', '-m pip ');
}

/** Provenance travels with the payload: what it is, where it came from and when. */
function writeProvenance(dir, release, bytes, files) {
  writeFileSync(
    join(dir, 'BUNDLED.txt'),
    [
      'beeCode bundled Python',
      `platform: ${platform} (${process.arch})`,
      `version: ${release.version}`,
      `source:  ${release.url}`,
      ...(release.sha256 ? [`sha256:  ${release.sha256}`] : []),
      `size:    ${bytes} bytes in ${files} entries`,
      'licence: Python Software Foundation License (see LICENSE.txt in this folder)',
      `fetched: ${new Date().toISOString()}`,
      '',
    ].join('\r\n'),
  );
}

const interpreter = (dir) => (linux ? join(dir, 'bin', 'python3') : join(dir, 'python.exe'));

function runPython(dir, extraArgs) {
  // A shell with a venv activated exports these; the bundled interpreter has to answer with
  // its own prefix, not the one it inherited.
  const env = { ...process.env, PYTHONNOUSERSITE: '1' };
  if (linux) {
    delete env.PYTHONHOME;
    delete env.PYTHONPATH;
  }
  return spawnSync(interpreter(dir), extraArgs, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
    // Without this the machine's per-user site-packages answers first: verification reported the
    // user's `pip 24.0` while the payload shipped `pip 25.x` — the same shadowing the app avoids
    // by exporting PYTHONNOUSERSITE (src/service/python.ts).
    env,
  });
}

/**
 * A vendored runtime is only worth shipping if it actually starts and can build a venv, so
 * verification is the same three probes a user would run: the version, the imports venv needs
 * and pip itself. Failing here beats shipping an installer whose Python is half a runtime.
 */
function verify(dir) {
  const label = linux ? 'bin/python3' : 'python.exe';
  const version = runPython(dir, ['--version']);
  if (version.status !== 0) {
    throw new Error(`${label} does not run: ${(version.stderr || version.stdout || '').trim()}`);
  }
  const modules = runPython(dir, ['-c', 'import ensurepip, venv, sqlite3, ssl; print("ok")']);
  if (modules.status !== 0) {
    throw new Error(`runtime cannot create venvs: ${(modules.stderr || '').trim()}`);
  }
  const pip = runPython(dir, ['-m', 'pip', '--version']);
  if (pip.status !== 0) {
    throw new Error(`runtime has no working pip: ${(pip.stderr || '').trim()}`);
  }
  return {
    version: version.stdout.trim().replace(/^Python\s+/i, ''),
    pip: pip.stdout.trim().split(/\s+/)[1] ?? 'unknown',
  };
}

/** Keep the cache at one archive: stale downloads only cost disk. */
function pruneCache(keep) {
  if (!existsSync(cacheDir)) return;
  for (const entry of readdirSync(cacheDir)) {
    if (entry.startsWith('staging')) continue;
    if (join(cacheDir, entry) === keep) continue;
    rmSync(join(cacheDir, entry), { recursive: true, force: true });
  }
}

async function main() {
  const release = await pickSource();
  if (!release) {
    throw new Error(
      linux
        ? 'no candidate python-build-standalone release found'
        : 'no candidate CPython release found on nuget.org',
    );
  }

  if (!force && isVendored(targetDir)) {
    const info = verify(targetDir);
    log(`already vendored ${info.version} with pip ${info.pip} at ${targetDir}`);
    log('use --force to refresh');
    return;
  }

  const archive = archivePath(release.version);
  // A cached archive is only reusable if it is still the asset the manifest pins: a run that
  // switched variant or version cached the old bytes under a name it no longer owns.
  if (existsSync(archive) && release.sha256) {
    const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
    if (digest !== release.sha256) {
      log(`cached archive is not ${release.sha256.slice(0, 12)}… — downloading again`);
      rmSync(archive, { force: true });
    }
  }
  if (!existsSync(archive)) {
    log(`downloading CPython ${release.version} from ${new URL(release.url).host}`);
    const bytes = await download(release, archive);
    log(`cached ${(bytes / 1048576).toFixed(1)} MB → ${archive}`);
  }

  const staging = join(cacheDir, `staging-${release.version}`);
  try {
    rmSync(staging, { recursive: true, force: true });
    extract(archive, staging);
    const source = payloadRoot(staging);
    if (!existsSync(interpreter(source))) {
      throw new Error(`archive has no ${interpreter(source)}`);
    }

    clearVendored(targetDir);
    mkdirSync(targetDir, { recursive: true });
    // verbatimSymlinks: the tarball points bin/python3 at python3.12 by a relative link, and
    // fs.cpSync's default rewrites that into an absolute path into the staging folder — which is
    // deleted right after, leaving every interpreter symlink dangling in the shipped payload.
    cpSync(source, targetDir, { recursive: true, verbatimSymlinks: true });
    writeShims(targetDir);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }

  // Verified only once the staging folder is gone: a payload whose links still point back into
  // it is broken, and would have passed every check while the target was alive.
  const info = verify(targetDir);
  writeProvenance(targetDir, release, dirBytes(targetDir), dirFiles(targetDir));

  log(`vendored ${info.version} with pip ${info.pip} (${(dirBytes(targetDir) / 1048576).toFixed(1)} MB) at ${targetDir}`);
  log(`venv support: python -m venv <dir> (offline; pip is bootstrapped from the bundled wheel)`);
  pruneCache(archive);
}

main().catch((error) => {
  log(`failed: ${error.message}`);
  process.exitCode = 1;
});
