// Publishes one job's installers to the GitHub release for a tag, the moment that job is done.
//
// The release is assembled in pieces: every packaging job in `.github/workflows/release.yml`
// uploads what it built and marks the release published, and no job waits for another. That is
// the point — a platform that is offline, slow or broken costs its own installer and nothing
// else, so the Windows `.exe` is downloadable before the macOS `.dmg` has even been unpacked.
// The GitHub REST API does the work with `GITHUB_TOKEN`; the self-hosted runners need no tool
// of their own, which is why this is not a sequence of `gh` calls.
//
// The release body is the CHANGELOG section for the tag (`release-notes.mjs`), so the notes are
// whatever the release commit wrote. Jobs can create a draft each, and GitHub accepts that: it
// only refuses to publish the second one. So drafts are looked up in the release list (the
// by-tag endpoint does not return them), and every job settles on the same release: the
// published one, else the oldest draft. Uploading clobbers an asset of the same name, so a
// re-run replaces the file instead of stacking a duplicate.
//
// Usage: node scripts/publish-release.mjs <tag> "<glob> [<glob>…]" [--dry-run]
//   the globs are matched by this script (not by the shell), so the Windows job's pwsh does not
//   have to expand wildcards; `*` stands in the file name only. Needs GITHUB_TOKEN (contents:
//   write) and GITHUB_REPOSITORY, both set by the workflow.
import fs from 'node:fs';
import path from 'node:path';
import { releaseNotes } from './release-notes.mjs';

const API = 'https://api.github.com';
const MANIFEST = 'latest.json';

function fail(message) {
  console.error(`[release] ${message}`);
  process.exit(1);
}

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const [tag, ...specs] = args.filter((a) => !a.startsWith('--'));
if (!tag) fail('usage: node scripts/publish-release.mjs <tag> "<glob> …" [--dry-run]');

const patterns = specs
  .flatMap((s) => s.trim().split(/\s+/))
  .filter(Boolean);
if (!patterns.length) fail(`no asset glob given for ${tag}`);

/** Files matching a `dir/*.ext` pattern; only `*` in the last segment is supported. */
function expand(pattern) {
  const dir = path.dirname(pattern);
  const base = path.basename(pattern);
  if (dir.includes('*')) throw new Error(`only a wildcard in the file name is supported: ${pattern}`);
  if (!fs.existsSync(dir)) return [];
  const re = new RegExp(
    '^' + base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/\\\\]*') + '$'
  );
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && re.test(e.name))
    .map((e) => path.join(dir, e.name));
}

const files = [...new Set(patterns.flatMap(expand))].sort();
if (files.length === 0) fail(`nothing matches ${patterns.join(' ')} — did the packaging step run?`);

const version = tag.replace(/^v/, '');
let notes;
try {
  notes = releaseNotes(tag);
} catch (err) {
  fail(err.message);
}

console.log(`[release] ${tag} ← ${files.map((f) => path.basename(f)).join(', ')}`);
if (dryRun) {
  console.log(`[release] dry run: would set the release to "beeCode ${version}" with notes of ${notes.length} chars`);
  process.exit(0);
}

const repo = process.env.GITHUB_REPOSITORY;
const token = process.env.GITHUB_TOKEN;
if (!repo) fail('GITHUB_REPOSITORY is not set');
if (!token) fail('GITHUB_TOKEN is not set');

const headers = {
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'beecode-release',
  'Content-Type': 'application/json',
};

const url = (p) => `${API}/repos/${repo}${p}`;

async function describe(res) {
  return `${res.status} ${(await res.text()).slice(0, 400)}`;
}

// The list includes drafts, which `/releases/tags/<tag>` does not. A release for the tag being
// published is among the newest, so one page is enough.
async function findRelease() {
  const res = await fetch(url('/releases?per_page=100'), { headers });
  if (!res.ok) fail(`reading the releases failed: ${await describe(res)}`);
  const same = (await res.json()).filter((r) => r.tag_name === tag).sort((a, b) => a.id - b.id);
  return same.find((r) => !r.draft) ?? same[0] ?? null;
}

let release = await findRelease();
if (!release) {
  console.log(`[release] creating the draft release for ${tag}`);
  const res = await fetch(url('/releases'), {
    method: 'POST',
    headers,
    body: JSON.stringify({
      tag_name: tag,
      name: `beeCode ${version}`,
      body: notes,
      draft: true,
      prerelease: false,
    }),
  });
  if (!res.ok && res.status !== 422) fail(`creating the release failed: ${await describe(res)}`);
  const created = res.ok ? await res.json() : null;
  // Another job may have created one between our read and our write.
  release = (await findRelease()) ?? created;
  if (!release) fail(`creating the release for ${tag} failed`);
  if (created && created.id !== release.id) {
    // Ours lost and nothing has been uploaded to it yet.
    const gone = await fetch(url(`/releases/${created.id}`), { method: 'DELETE', headers });
    if (!gone.ok && gone.status !== 404) console.warn(`[release] could not delete the spare draft ${created.id}`);
  }
}

if (release.name !== `beeCode ${version}` || release.body !== notes) {
  const res = await fetch(url(`/releases/${release.id}`), {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ name: `beeCode ${version}`, body: notes }),
  });
  if (!res.ok) fail(`updating the release notes failed: ${await describe(res)}`);
  release = await res.json();
}

for (const file of files) {
  // GitHub stores a space in an asset name as a dot — `beeCode Setup 0.4.2.exe` is served
  // as `beeCode.Setup.0.4.2.exe` — so the name has to be normalised before it is compared
  // with the release's assets. Otherwise the delete below finds nothing, the upload collides
  // with the asset the previous run left behind, and the job dies on a 422 already_exists.
  const name = path.basename(file).replace(/ /g, '.');
  const bytes = fs.readFileSync(file);

  const existing = (release.assets ?? []).find((a) => a.name === name);
  if (existing) {
    const res = await fetch(url(`/releases/assets/${existing.id}`), { method: 'DELETE', headers });
    if (!res.ok && res.status !== 404) fail(`removing the old ${name} failed: ${await describe(res)}`);
  }

  const upload = `${release.upload_url.replace('{?name,label}', '')}?name=${encodeURIComponent(name)}`;
  const res = await fetch(upload, {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(bytes.length),
    },
    body: bytes,
  });
  if (!res.ok) fail(`uploading ${name} failed: ${await describe(res)}`);
  const asset = await res.json();
  console.log(`[release] uploaded ${name} (${(asset.size / 1024 / 1024).toFixed(1)} MB)`);
}

// Published by whichever job finishes first, and the rest keep adding to it: an installer that
// exists is an installer someone can download, so nothing waits for the slowest platform.
if (release.draft) {
  const res = await fetch(url(`/releases/${release.id}`), {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ draft: false, make_latest: 'true' }),
  });
  if (!res.ok) fail(`publishing the release failed: ${await describe(res)}`);
  console.log(`[release] ${tag} is published`);
} else {
  console.log(`[release] ${tag} was already published; assets added`);
}

// `latest.json` is what the app's update check reads first. It is written after publishing,
// because a draft's download URLs are temporary ones.
await publishManifest();

async function readRelease() {
  const res = await fetch(url(`/releases/${release.id}`), { headers });
  if (!res.ok) fail(`reading the release failed: ${await describe(res)}`);
  return res.json();
}

// GitHub computes a sha256 for every uploaded asset and hands it back as `digest`. The
// installer's digest travels in the manifest under `sha256`, the shape the app reads: without
// it the release cannot be installed automatically at all, which is the intended failure.
function assetDigest(a) {
  return typeof a.digest === 'string' ? a.digest.trim().toLowerCase().replace(/^sha256:/, '') : '';
}

function manifestOf(r) {
  const { tag_name, name, body, html_url, published_at, draft, prerelease } = r;
  const assets = r.assets
    .filter((a) => a.name !== MANIFEST && a.state === 'uploaded')
    .map((a) => ({
      name: a.name,
      size: a.size,
      browser_download_url: a.browser_download_url,
      ...(assetDigest(a) ? { sha256: assetDigest(a) } : {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return JSON.stringify({ tag_name, name, body, html_url, published_at, draft, prerelease, assets });
}

// Every platform's job rewrites the one manifest, so a write is only done once the release,
// read again afterwards, still says the same and holds a manifest of that length.
async function publishManifest() {
  let current = await readRelease();
  for (let attempt = 1; attempt <= 10; attempt++) {
    // Jobs that collided must not retry in step.
    if (attempt > 1) {
      await new Promise((ok) => setTimeout(ok, Math.random() * 1000 * attempt));
      current = await readRelease();
    }
    const manifest = manifestOf(current);
    const old = current.assets.find((a) => a.name === MANIFEST);
    if (old) {
      const res = await fetch(url(`/releases/assets/${old.id}`), { method: 'DELETE', headers });
      if (!res.ok && res.status !== 404) fail(`removing the old ${MANIFEST} failed: ${await describe(res)}`);
    }
    const res = await fetch(`${current.upload_url.replace('{?name,label}', '')}?name=${MANIFEST}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: manifest,
    });
    // 422: another job uploaded its manifest between our delete and our upload.
    if (!res.ok && res.status !== 422) fail(`uploading ${MANIFEST} failed: ${await describe(res)}`);
    current = await readRelease();
    const written = current.assets.find((a) => a.name === MANIFEST);
    if (res.ok && written?.size === Buffer.byteLength(manifest) && manifestOf(current) === manifest) {
      console.log(`[release] uploaded ${MANIFEST}`);
      return;
    }
  }
  fail(`${MANIFEST} did not settle after 10 attempts; re-run this job`);
}
