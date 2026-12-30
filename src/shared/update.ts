/**
 * Update checking. The published installer is a GitHub release asset, so "is there a newer
 * beeCode?" is a question about `releases/latest` — nothing here talks to the network: the
 * main process fetches the payload, these functions decide what it means and say it in one
 * line. Pure on purpose, so the interesting part (which release counts as newer, and why a
 * failed check must not hide a known update) is testable without Electron.
 */

export const UPDATE_REPO = 'steelburn/beecode';
export const RELEASES_API_URL = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`;

/**
 * The same answer as a release asset (written by `scripts/publish-release.mjs`), in the API's
 * shape. A download, not a REST call, so it does not spend the API's per-IP rate limit.
 */
export const RELEASE_MANIFEST_URL = `https://github.com/${UPDATE_REPO}/releases/latest/download/latest.json`;
export const RELEASES_PAGE_URL = `https://github.com/${UPDATE_REPO}/releases`;

/**
 * How long a successful check stays fresh. The installer is published by hand a few times a
 * week at most; asking GitHub more often is a request per minute for an answer that cannot
 * change that fast, and unauthenticated callers get 60 requests an hour per address.
 */
export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** A request that hangs must not leave the check spinning for the life of the window. */
export const UPDATE_FETCH_TIMEOUT_MS = 8000;

export interface UpdateAsset {
  name: string;
  size: number;
  url: string;
  /**
   * sha256 of the installer's bytes, lowercase hex. Read from the GitHub API asset's `digest`
   * field or the `sha256` the release manifest carries. Absent when the release published no
   * digest: such an installer is never started, because nothing would prove it is the update.
   */
  sha256?: string;
}

export interface UpdateRelease {
  /** Normalised `major.minor.patch`, no `v` prefix. */
  version: string;
  /** The raw tag, e.g. `v0.1.4` — what the release page is filed under. */
  tag: string;
  name: string;
  notes: string;
  url: string;
  publishedAt: string;
  /** The installer for this platform — the Windows `.exe`, the Linux `.AppImage` — when there is one. */
  asset: UpdateAsset | null;
}

export type UpdateStatus =
  | { state: 'idle' }
  | { state: 'checking' }
  | { state: 'current'; checkedAt: number; version: string; latest: string }
  | { state: 'available'; checkedAt: number; version: string; release: UpdateRelease }
  | { state: 'error'; checkedAt: number; version: string; message: string };

/**
 * What the app's own download is doing. The published installer used to be handed to the
 * browser; now it is fetched into the user-data folder by the main process and launched from
 * there, so "Download" is a background job with progress of its own — this is the state the
 * badge and the Settings row paint while it runs.
 */
export type UpdateDownloadState =
  | { state: 'idle' }
  | { state: 'downloading'; version: string; received: number; total: number }
  | { state: 'ready'; version: string; file: string }
  | { state: 'installing'; version: string; file: string }
  | { state: 'manual'; version: string; message: string }
  | { state: 'error'; version: string; message: string };

/** 0–100 while the total is known, `0` while it is not: a bar that guesses is worse than none. */
export function downloadPercent(state: UpdateDownloadState): number {
  if (state.state !== 'downloading' || state.total <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((state.received / state.total) * 100)));
}

/** True while a second click must not start another download or a second installer. */
export function downloadBusy(state: UpdateDownloadState): boolean {
  return state.state === 'downloading' || state.state === 'ready' || state.state === 'installing';
}

/**
 * One line for the badge and the tooltip, or `undefined` when the download has nothing to
 * say. `ready` is the moment between a finished download and the installer starting, so it
 * speaks in the past tense: the file is there, the app is about to leave.
 */
export function downloadNotice(state: UpdateDownloadState): string | undefined {
  switch (state.state) {
    case 'downloading':
      return state.total > 0
        ? `Downloading ${downloadPercent(state)}%`
        : `Downloading ${formatUpdateSize(state.received)}`;
    case 'ready':
      return 'Starting the installer…';
    case 'installing':
      return 'Installing…';
    case 'manual':
      return `The update cannot be installed automatically — ${state.message}`;
    case 'error':
      return `The update could not be downloaded — ${state.message}`;
    default:
      return undefined;
  }
}

export interface ParsedVersion {
  parts: [number, number, number];
  /** Empty for a plain release; a prerelease sorts below the same `parts`. */
  prerelease: string;
}

/**
 * `v1.2.3`, `1.2.3`, `1.2.3-beta.1` and `1.2.3+build` are all understood; anything else is
 * not a version this app can compare, and `null` keeps it out of a comparison instead of
 * letting it win one.
 */
export function parseVersion(text: string): ParsedVersion | null {
  const match = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z.-]{1,64}))?(?:\+[0-9A-Za-z.-]{1,64})?$/.exec(
    (text ?? '').trim(),
  );
  if (!match) return null;
  return {
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ?? '',
  };
}

/**
 * Semver order, restricted to what a release tag can be: numbers compare numerically, and a
 * prerelease sits below its release (`0.2.0-rc.1 < 0.2.0`). Two unreadable versions compare
 * equal — a caller that cannot read a version must not be told there is an update.
 */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (left.parts[i] !== right.parts[i]) return left.parts[i] < right.parts[i] ? -1 : 1;
  }
  if (left.prerelease === right.prerelease) return 0;
  if (!left.prerelease) return 1;
  if (!right.prerelease) return -1;
  return left.prerelease < right.prerelease ? -1 : 1;
}

/** Strictly newer — the same version, or an older one, is not an update. */
export function isNewerVersion(latest: string, current: string): boolean {
  return compareVersions(latest, current) > 0;
}

/** What an install is on each platform: the asset suffix, and the name to prefer among them. */
const INSTALLER_ASSET: Partial<Record<NodeJS.Platform, { suffix: string; prefer?: RegExp }>> = {
  win32: { suffix: '.exe', prefer: /setup/i },
  linux: { suffix: '.appimage' },
};

/**
 * The platform a check is for. Read at call time and guarded: the renderer imports this
 * module for its wording and has no `process` at all.
 */
function hostPlatform(): NodeJS.Platform {
  return typeof process === 'undefined' ? 'win32' : process.platform;
}

/** A digest is 64 hex characters and nothing else; `sha256:` is the API's prefix. */
export function digestOf(value: unknown): string {
  if (typeof value !== 'string') return '';
  const hex = value.trim().toLowerCase().replace(/^sha256:/, '');
  return /^[0-9a-f]{64}$/.test(hex) ? hex : '';
}

/**
 * The asset that installs on `platform` — the Windows `.exe`, the Linux `.AppImage` — or
 * `null` when the release carries nothing this platform can install from, which leaves the
 * release page in the browser as the only way to get it.
 */
function pickInstaller(assets: unknown, platform: NodeJS.Platform): UpdateAsset | null {
  const wanted = INSTALLER_ASSET[platform];
  if (!wanted || !Array.isArray(assets)) return null;
  const files = assets.filter(
    (asset): asset is Record<string, unknown> =>
      !!asset && typeof asset === 'object' && typeof (asset as { name?: unknown }).name === 'string' &&
      (asset as { name: string }).name.toLowerCase().endsWith(wanted.suffix),
  );
  // An installer is the one named as such; a release may also carry debug tooling as `.exe`.
  const prefer = wanted.prefer;
  const chosen =
    (prefer ? files.find((asset) => prefer.test(asset.name as string)) : undefined) ?? files[0];
  if (!chosen) return null;
  const name = chosen.name as string;
  const size = typeof chosen.size === 'number' ? chosen.size : 0;
  const url = typeof chosen.browser_download_url === 'string' ? chosen.browser_download_url : '';
  // The API publishes `digest: "sha256:<hex>"`; the manifest `sha256: "<hex>"`. Either shape,
  // or nothing: a value that is not 64 hex characters is not a digest and is dropped.
  const sha256 = digestOf(chosen.digest) || digestOf(chosen.sha256);
  return sha256 ? { name, size, url, sha256 } : { name, size, url };
}

/** Longest release body the update dialog renders, in characters. */
export const NOTES_LIMIT = 2000;

/** Appended to a shortened body, so a cut does not read as the end of the notes. */
const NOTES_MARKER = '…';

/** How a line may end and still read as finished — markdown emphasis included. */
const FINISHED_LINE = /[.!?)\]"'`*_\u201d\u2019]$/;

/**
 * Shorten a release body to at most `limit` characters without cutting a line in half. GitHub
 * bodies are markdown wrapped by hand or by the editor, so a blind slice ended mid-word
 * ("…probes every") and even a line-boundary cut could stop mid-sentence. Take the last line
 * that reads as *finished* — terminal punctuation, past the halfway mark of the budget — else
 * the last whole line, else the last whole word, and only then cut blindly. A heading that lost
 * its body to the cut goes with it: an empty section looks like a bug, not a truncation.
 */
export function releaseNotes(body: string, limit: number = NOTES_LIMIT): string {
  const text = body.trim();
  if (text.length <= limit) return text;
  const room = limit - NOTES_MARKER.length;
  if (room <= 0) return NOTES_MARKER;
  const window = text.slice(0, room);
  let cut = lastLineBreak(window, room / 2, FINISHED_LINE) ?? lastLineBreak(window, room / 2);
  if (cut === null) cut = window.replace(/\s+\S*$/, '');
  cut = cut.replace(/\s+$/, '');
  const breakAt = cut.lastIndexOf('\n');
  if (breakAt > 0 && /^#{1,6}\s/.test(cut.slice(breakAt + 1))) cut = cut.slice(0, breakAt).replace(/\s+$/, '');
  return cut.length > 0 ? cut + NOTES_MARKER : NOTES_MARKER;
}

/**
 * Everything up to the last line break at or past `floor`, taking the line before it into
 * account only when `finished` matches it — so the result ends on a whole line either way.
 */
function lastLineBreak(text: string, floor: number, finished?: RegExp): string | null {
  for (let at = text.lastIndexOf('\n'); at >= floor; at = text.lastIndexOf('\n', at - 1)) {
    if (!finished || finished.test(text.slice(text.lastIndexOf('\n', at - 1) + 1, at))) return text.slice(0, at);
  }
  return null;
}

/**
 * Read one `releases/latest` payload. Drafts and prereleases are refused by name: they are
 * not something a user can be pointed at, and `releases/latest` may still surface one when
 * it is the only release in the repository.
 */
export function readLatestRelease(
  payload: unknown,
  platform: NodeJS.Platform = hostPlatform(),
): UpdateRelease | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const raw = payload as Record<string, unknown>;
  if (raw.draft === true || raw.prerelease === true) return null;
  const tag = typeof raw.tag_name === 'string' ? raw.tag_name.trim() : '';
  const parsed = parseVersion(tag);
  if (!parsed) return null;
  const version = parsed.parts.join('.');
  const notes = typeof raw.body === 'string' ? releaseNotes(raw.body) : '';
  return {
    version,
    tag,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : tag,
    notes,
    url: typeof raw.html_url === 'string' && /^https:\/\//.test(raw.html_url) ? raw.html_url : RELEASES_PAGE_URL,
    publishedAt: typeof raw.published_at === 'string' ? raw.published_at : '',
    asset: pickInstaller(raw.assets, platform),
  };
}

/** Turn a fetched payload into the one status the UI renders. */
export function evaluateRelease(
  payload: unknown,
  currentVersion: string,
  checkedAt: number,
  platform: NodeJS.Platform = hostPlatform(),
): UpdateStatus {
  const release = readLatestRelease(payload, platform);
  if (!release) {
    return {
      state: 'error',
      checkedAt,
      version: currentVersion,
      message: 'the published releases could not be read',
    };
  }
  // A newer local build (a dev tree ahead of the release) is not an update either: the check
  // answers "is there something newer to install", not "is the tag different".
  if (!isNewerVersion(release.version, currentVersion)) {
    return { state: 'current', checkedAt, version: currentVersion, latest: release.version };
  }
  return { state: 'available', checkedAt, version: currentVersion, release };
}

/** Where a user should go: their own release page when known, the list otherwise. */
export function updateDownloadUrl(status: UpdateStatus): string | undefined {
  if (status.state !== 'available') return undefined;
  return status.release.asset?.url || status.release.url || RELEASES_PAGE_URL;
}

export function formatUpdateSize(bytes: number): string {
  if (!bytes || bytes < 0) return '';
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * One sentence for the UI, or `undefined` when there is nothing to say. A failed check stays
 * quiet in the badge on purpose — an update check that never asked to be noticed must not
 * turn an unreachable network into a permanent error on screen — but it is still available
 * to the manual check, which is what a person asked for.
 */
export function updateNotice(status: UpdateStatus): string | undefined {
  switch (status.state) {
    case 'available': {
      const size = formatUpdateSize(status.release.asset?.size ?? 0);
      const what = size ? `${size} installer` : 'installer';
      return `beeCode ${status.release.version} is available — download the ${what}`;
    }
    case 'current':
      return `beeCode ${status.version} is up to date`;
    case 'error':
      return `Could not check for updates: ${status.message}`;
    default:
      return undefined;
  }
}

/** The badge is a version, not a sentence: it has to fit in the rail foot. */
export function updateBadgeLabel(status: UpdateStatus): string | undefined {
  return status.state === 'available' ? `↑ ${status.release.version}` : undefined;
}

/** Which state the status is in, for a one-line log line. */
export function describeUpdateStatus(status: UpdateStatus): string {
  return updateNotice(status) ?? `update check ${status.state}`;
}
