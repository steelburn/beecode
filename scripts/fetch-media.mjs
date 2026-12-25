// Vendors the *bundled* half of the local media toolchain.
//
// Playback needs nothing: the window decodes audio and video with the browser's own
// <audio>/<video>, so viewing and listening work on a machine with no toolchain at all.
// What the installer carries is the one component whose licence allows it — whisper.cpp
// (MIT) for local speech to text. The other two are `first-run` by legal necessity and
// are fetched by the app itself on a click in Settings:
//
//   piper      MIT, but it links espeak-ng, which is GPL-3.0 — a copyleft binary cannot be
//              redistributed inside this installer.
//   ffmpeg     LGPL build, but H.264/AAC decoding sits under the MPEG-LA patent pools,
//              which a redistributor needs a licence for.
//
// src/shared/mediaToolchain.ts is the source of truth. This script re-states the whisper
// asset (a build step cannot import TypeScript) and refuses to run if the manifest no
// longer agrees that whisper is bundled, so the legal decision cannot silently drift.
//
// Runs from `prepackage` and `predist`. Skip it and src/service/media/toolchain.ts finds
// the binary on PATH instead, or reports the component as not installed.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = join(root, 'src', 'shared', 'mediaToolchain.ts');
const targetDir = join(root, 'resources', 'media');
const cacheDir = join(root, 'resources', '.cache');

const args = process.argv.slice(2);
const force = args.includes('--force');

/**
 * The bundled components. `minBytes` guards a truncated download: an HTML error page saved
 * as a zip would otherwise unpack into an empty folder and pass as "installed".
 */
const BUNDLED = [
  {
    id: 'whisper',
    folder: 'whisper',
    binaries: ['whisper-cli.exe', 'whisper-cli', 'main.exe', 'main'],
    // One asset per platform: v1.7.6 is the Windows zip, and the Linux build comes from the
    // `b`-tag releases, which are the ones that publish whisper-bin-ubuntu-x64.tar.gz.
    assets: {
      win32: {
        url: 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.7.6/whisper-bin-x64.zip',
        // Pinned to the v1.7.6 asset: the build refuses a download whose SHA-256 differs, so a
        // truncated or swapped asset cannot reach resources/media. An empty hash would mean
        // "accept unverified", as a first-run install does.
        sha256: '0d2eca299c248f965bd0341bcb219db4b433c7f0c0ce2200d4df85765e8156a9',
        minBytes: 3_000_000,
      },
      linux: {
        url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-ubuntu-x64.tar.gz',
        sha256: 'a6199027fe5b4239c84171d2bca4c0ff44ec86a515494d5a39b237b212d429bd',
        minBytes: 9_000_000,
      },
    },
  },
];

function log(message) {
  console.log(`[media] ${message}`);
}

/** The folder a component lives in must be gone before a fresh copy lands. */
function clearComponent(component) {
  rmSync(join(targetDir, component.folder), { recursive: true, force: true });
}

function dirBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    total += entry.isDirectory() ? dirBytes(full) : statSync(full).size;
  }
  return total;
}

/** The manifest block for one component, as text. */
function manifestBlock(id) {
  const text = readFileSync(manifest, 'utf8');
  const start = text.indexOf(`id: '${id}'`);
  if (start < 0) throw new Error(`${id} is no longer in the toolchain manifest`);
  const end = text.indexOf('releases:', start);
  return text.slice(start, end < 0 ? undefined : end);
}

/**
 * Refuse to vendor a component the manifest does not call `bundled`.
 *
 * This is the guard that keeps a licence decision out of a build script's hands: flipping
 * piper to `first-run` in the manifest is a legal statement, and the script must not
 * contradict it by shipping the binary anyway.
 */
function assertBundled(component, asset) {
  const block = manifestBlock(component.id);
  if (!/delivery:\s*'bundled'/.test(block)) {
    throw new Error(
      `the manifest no longer marks ${component.id} as bundled — it must not be shipped ` +
        'inside the installer (see src/shared/mediaToolchain.ts)',
    );
  }
  if (!readFileSync(manifest, 'utf8').includes(asset.url)) {
    throw new Error(`${component.id}: ${asset.url} is not the URL the manifest lists`);
  }
}

async function download(url, file) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`download failed: ${res.status} ${res.statusText}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
  return bytes;
}

/** Unpack with whatever the platform has: bsdtar ships with Windows 10+ and macOS. */
function extract(archive, dest) {
  mkdirSync(dest, { recursive: true });
  const tar = spawnSync('tar', ['-xf', archive, '-C', dest], { encoding: 'utf8', windowsHide: true });
  if (tar.status === 0) return true;
  const ps = spawnSync(
    'powershell',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Expand-Archive -LiteralPath '${archive}' -DestinationPath '${dest}' -Force`,
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  if (ps.status === 0) return true;
  throw new Error(`could not unpack ${archive}: ${tar.stderr || ps.stderr}`);
}

/** The directory inside an unpacked archive that holds the binary, or undefined. */
function payloadRoot(dir, binaries, depth = 0) {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile() && binaries.includes(entry.name)) return dir;
  }
  if (depth >= 2) return undefined;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = payloadRoot(join(dir, entry.name), binaries, depth + 1);
    if (found) return found;
  }
  return undefined;
}

/**
 * A payload only counts as vendored when it carries an executable *this* platform can run.
 * The assets differ per platform (a Windows zip, a Linux tarball), and a tree that last built
 * the other one still holds its binaries — so checking `binaries` alone accepted that
 * leftover, and a Windows package built on such a tree shipped a whisper no .exe could start.
 */
function vendored(component) {
  const dir = join(targetDir, component.folder);
  if (!existsSync(dir)) return false;
  const exe = process.platform === 'win32';
  return component.binaries.some(
    (name) => name.endsWith('.exe') === exe && existsSync(join(dir, name)),
  );
}

async function vendor(component) {
  const asset = component.assets[process.platform];
  if (!asset) {
    log(`${component.id}: no bundled build for ${process.platform} — nothing to vendor`);
    return;
  }
  assertBundled(component, asset);
  const dir = join(targetDir, component.folder);
  if (!force && vendored(component)) {
    log(`${component.id}: already vendored (${dir})`);
    return;
  }

  const suffix = asset.url.endsWith('.tar.gz') ? '.tar.gz' : '.zip';
  const archive = join(cacheDir, `media-${component.id}-${process.platform}${suffix}`);
  if (force || !existsSync(archive)) {
    log(`${component.id}: downloading ${asset.url}`);
    const bytes = await download(asset.url, archive);
    if (bytes.length < asset.minBytes) {
      rmSync(archive, { force: true });
      throw new Error(`${component.id}: download is only ${bytes.length} bytes — not the release`);
    }
    if (asset.sha256) {
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (digest !== asset.sha256) {
        rmSync(archive, { force: true });
        throw new Error(`${component.id}: SHA-256 mismatch (got ${digest})`);
      }
      log(`${component.id}: checksum verified`);
    } else {
      log(`${component.id}: no pinned checksum — accepting the download unverified`);
    }
  }

  const staging = mkdtempSync(join(tmpdir(), `beecode-media-${component.id}-`));
  try {
    extract(archive, staging);
    const source = payloadRoot(staging, component.binaries);
    if (!source) {
      throw new Error(
        `${component.id}: none of ${component.binaries.join(', ')} was found in the archive`,
      );
    }
    // Only replace the target once the archive has proved it contains the binary.
    clearComponent(component);
    mkdirSync(dir, { recursive: true });
    cpSync(source, dir, { recursive: true, verbatimSymlinks: true });
    const bytes = dirBytes(dir);
    log(`${component.id}: vendored ${Math.round(bytes / (1024 * 1024))} MB into ${dir}`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

async function main() {
  mkdirSync(targetDir, { recursive: true });
  for (const component of BUNDLED) {
    await vendor(component);
  }
  log('bundled media toolchain is up to date');
}

main().catch((error) => {
  log(`failed: ${error.message}`);
  process.exitCode = 1;
});
