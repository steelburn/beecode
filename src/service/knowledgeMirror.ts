import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { KnowledgeRemoteKind, KnowledgeRemoteSource } from '../shared/protocol';

/**
 * Mirrors a remote knowledge source (URL, WebDAV collection or git repository) into a local
 * folder, so everything downstream — the policy roots, the explorer, the file tools and the
 * prompt block — keeps working on plain local files.
 *
 * Two rules shape this module:
 *
 * - A failed mirror must never destroy the previous snapshot. Content is built in a staging
 *   folder next to the destination and swapped in only after it is complete, so an offline
 *   server or a bad ref leaves the last good copy readable.
 * - A remote source is untrusted input. `..` in a WebDAV href, an aborted connection that
 *   streams forever, or a repository with 200k files must all fail loudly instead of writing
 *   outside the cache or filling the disk.
 */

/** Cap on the whole mirror. A knowledge folder is context, not a data warehouse. */
export const MAX_MIRROR_BYTES = 64 * 1024 * 1024;
/** Cap on the number of files a single mirror may write. */
export const MAX_MIRROR_FILES = 4000;
/** How deep a WebDAV tree is walked. */
const MAX_DAV_DEPTH = 12;
const FETCH_TIMEOUT_MS = 30_000;
const GIT_TIMEOUT_MS = 180_000;

/** The slice of `fetch` this module needs; injectable so tests stay offline. */
export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    redirect?: 'follow';
  },
) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export interface MirrorRequest {
  source: KnowledgeRemoteSource;
  /** Folder the mirrored content ends up in; an existing one is replaced on success. */
  dest: string;
  /** WebDAV password, read from the secrets store by the caller. */
  password?: string;
  /** Credentials resolved from the Safe Wallet by the caller (see src/service/remoteAuth.ts). */
  auth?: MirrorAuth;
  /** Test seam; defaults to the global `fetch`. */
  fetchImpl?: FetchLike;
  /** Test seam: resolves the `git` executable (a path is used verbatim). */
  gitCommand?: string;
}

/**
 * What a Safe Wallet entry resolved to. The mirror never reads the wallet itself: it is handed
 * the finished headers (and, for the Graph mirror, the bearer token) so this module stays a
 * pure fetch-and-write step that tests can drive offline.
 */
export interface MirrorAuth {
  /** Wallet entry name, so a failure can say which entry the credential came from. */
  label?: string;
  headers?: Record<string, string>;
  /** Query parameters every request URL gets, for an API key that lives in the query string. */
  query?: Record<string, string>;
  /** Bearer token for Microsoft Graph, when the entry produced one. */
  token?: string;
  /** An ssh key pair for an `ssh://` or `git@host:` remote, written to a temp file per clone. */
  ssh?: { privateKey: string; passphrase?: string };
}

export interface MirrorResult {
  files: number;
  bytes: number;
}

/**
 * Stable, filesystem-safe folder name for a source.
 *
 * The name is derived from kind + url + ref rather than from the label, so renaming a source
 * in the UI keeps pointing at the same mirror instead of re-downloading it.
 */
export function mirrorCacheKey(source: KnowledgeRemoteSource): string {
  const seed = [source.kind, source.url.trim(), source.ref?.trim() ?? ''].join('|');
  return createHash('sha1').update(seed).digest('hex').slice(0, 16);
}

/** Best-effort human label: the repository name, the page slug, or the DAV folder name. */
export function deriveSourceLabel(source: KnowledgeRemoteSource): string {
  const url = source.url.trim();
  if (source.kind === 'git') {
    const tail = url.replace(/\/+$/, '').split(/[/:]/).filter(Boolean).pop() ?? 'repository';
    return tail.replace(/\.git$/i, '') || 'repository';
  }
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments.pop();
    if (last) return decodeURIComponent(last);
    return parsed.hostname || 'source';
  } catch {
    return url;
  }
}

/**
 * Reject anything that is not a plain, explicit remote location.
 *
 * A leading `-` would be parsed as a `git` option, and a newline would smuggle a header, so
 * both are refused before any request is made.
 */
export function assertSourceUrl(kind: KnowledgeRemoteKind, url: string): string {
  const trimmed = url.trim();
  if (!trimmed) throw new Error('a knowledge source needs a location');
  if (/[\r\n\t]/.test(trimmed)) throw new Error('the location must not contain line breaks');
  if (trimmed.startsWith('-')) throw new Error('the location must not start with "-"');
  if (kind === 'git') {
    const scpLike = /^[\w.-]+@[\w.-]+:[\w./-]+$/.test(trimmed);
    if (!scpLike && !/^(https?|ssh|git|file):\/\/\S+$/i.test(trimmed)) {
      throw new Error('a git source needs an https, ssh or git:// clone URL');
    }
    return trimmed;
  }
  if (kind === 'sharepoint') {
    // A library URL pasted from the browser may still carry the raw space of "Shared Documents";
    // encoding it here is what makes that paste work instead of asking the user to edit it.
    const encoded = trimmed.replace(/ /g, '%20');
    if (!/^https?:\/\/\S+$/i.test(encoded)) {
      throw new Error(`a ${kind} source needs an http:// or https:// URL`);
    }
    // A URL that names a list (…/Lists/Tasks/AllItems.aspx) is not a library: JSON/Graph would
    // silently fall back to the site's default document library, so refuse it and name the fix.
    if (/\/lists\//i.test(encoded)) {
      throw new Error(
        'that URL points at a SharePoint list, not a document library — paste the library URL instead (for example …/sites/team/Shared Documents)',
      );
    }
    return encoded;
  }
  if (!/^https?:\/\/\S+$/i.test(trimmed)) {
    throw new Error(`a ${kind} source needs an http:// or https:// URL`);
  }
  return trimmed;
}

/**
 * Mirror `source` into `dest`, replacing what is there on success only.
 *
 * The staging folder lives next to the destination so the final swap is a rename within one
 * volume; a failed run deletes it and leaves the previous snapshot untouched.
 */
export async function mirrorKnowledgeSource(request: MirrorRequest): Promise<MirrorResult> {
  const url = assertSourceUrl(request.source.kind, request.source.url);
  const source: KnowledgeRemoteSource = { ...request.source, url };
  const staging = `${request.dest}.staging-${process.pid}-${Date.now()}`;
  await mkdir(dirname(request.dest), { recursive: true });
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });

  try {
    if (source.kind === 'git') {
      await mirrorGit({ ...request, source, dest: staging });
    } else if (source.kind === 'webdav') {
      await mirrorWebdav({ ...request, source, dest: staging });
    } else if (source.kind === 'sharepoint') {
      await mirrorSharePoint({ ...request, source, dest: staging });
    } else {
      await mirrorUrl({ ...request, source, dest: staging });
    }
    const totals = await measure(staging);
    await swap(staging, request.dest);
    return totals;
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/** Rename the finished staging folder over the destination. */
async function swap(staging: string, dest: string): Promise<void> {
  await rm(dest, { recursive: true, force: true });
  try {
    await rename(staging, dest);
  } catch {
    // A Windows rename can lose to a antivirus scan holding a handle; copy then.
    await cp(staging, dest, { recursive: true });
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Files and bytes written, ignoring git bookkeeping. */
async function measure(root: string): Promise<MirrorResult> {
  let files = 0;
  let bytes = 0;
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      files += 1;
      bytes += (await stat(full).catch(() => ({ size: 0 }))).size;
      if (files > MAX_MIRROR_FILES) throw new Error(`the source holds more than ${MAX_MIRROR_FILES} files`);
    }
  };
  await walk(root);
  return { files, bytes };
}

/* ------------------------------------------------------------------ url */

/**
 * A single page or file.
 *
 * An HTML page is stored as Markdown — the agent reads text, not markup — and every file gets
 * a two-line provenance header naming the URL it came from, because a knowledge folder mixes
 * snapshots of many origins.
 */
async function mirrorUrl(request: MirrorRequest & { dest: string; source: KnowledgeRemoteSource }): Promise<void> {
  const fetchImpl = request.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  if (typeof fetchImpl !== 'function') throw new Error('this build cannot fetch URLs');
  const url = request.source.url;
  if (url.endsWith('/')) throw new Error('point the source at a page or a file, not at a folder');
  const target = withAuth(url, {}, request.auth);
  const response = await withTimeout(
    (signal) => fetchImpl(target.url, { redirect: 'follow', headers: target.headers, signal }),
    FETCH_TIMEOUT_MS,
    target.url,
  );
  if (!response.ok) throw new Error(`the server answered ${response.status} for ${url}`);
  const type = (response.headers.get('content-type') ?? '').toLowerCase();
  const body = await response.arrayBuffer();
  if (body.byteLength > MAX_MIRROR_BYTES) throw new Error(`the page is larger than ${MAX_MIRROR_BYTES} bytes`);

  const name = fileNameFor(url, type);
  if (/html|xml/.test(type) || (!type && looksLikeHtml(Buffer.from(body).toString('utf8')))) {
    const html = Buffer.from(body).toString('utf8');
    const markdown = htmlToMarkdown(html, url, name);
    await writeFile(join(request.dest, `${name.replace(/\.[^.]+$/, '')}.md`), markdown, 'utf8');
    return;
  }
  await writeFile(join(request.dest, name), Buffer.from(body));
}

/** Filename for a fetched page, falling back to the extension implied by its content type. */
function fileNameFor(url: string, type: string): string {
  let base = 'index';
  try {
    const segments = new URL(url).pathname.split('/').filter(Boolean);
    base = decodeURIComponent(segments.pop() ?? 'index');
  } catch {
    /* keep the default */
  }
  base = sanitizeSegment(base) || 'index';
  if (/\.[a-z0-9]{1,8}$/i.test(base)) return base;
  const ext =
    /html|xml/.test(type) ? 'html' : /json/.test(type) ? 'json' : /plain/.test(type) ? 'txt' : 'txt';
  return `${base}.${ext}`;
}

function looksLikeHtml(text: string): boolean {
  return /^\s*<(?:!doctype|html|head|body)/i.test(text) || /<html[\s>]/i.test(text);
}

/**
 * Reduce a page to readable Markdown.
 *
 * Deliberately crude: no CSS-aware extraction and no script evaluation, because the point is
 * "quote this page as context", not "render it". The provenance header keeps the source
 * citable even though the markup is gone.
 */
export function htmlToMarkdown(html: string, url: string, fallbackTitle: string): string {
  const title = decodeEntities(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? '') || fallbackTitle;
  const body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(h[1-6])[^>]*>/gi, (_, tag: string) => `\n\n${'#'.repeat(Number(tag[1]))} `)
    .replace(/<\/(h[1-6]|p|div|section|article|li|tr|blockquote|pre|table|ul|ol|header|footer)>/gi, '\n\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>/gi, '\n')
    // Inline tags are dropped without a space: `<b>text</b>.` must not become `text .`.
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ');
  const text = decodeEntities(body)
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return `# ${title}\n\nSource: ${url}\n\n${text}\n`;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&');
}

/* --------------------------------------------------------------- webdav */

/**
 * Recursively download a WebDAV collection.
 *
 * `Depth: 1` per request rather than `Depth: infinity`: many servers refuse or truncate the
 * latter, and walking one level at a time keeps the file and byte caps meaningful.
 */
async function mirrorWebdav(request: MirrorRequest & { dest: string; source: KnowledgeRemoteSource }): Promise<void> {
  const fetchImpl = request.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  if (typeof fetchImpl !== 'function') throw new Error('this build cannot reach WebDAV servers');
  const base = request.source.url.endsWith('/') ? request.source.url : `${request.source.url}/`;
  const headers: Record<string, string> = {
    depth: '1',
    'content-type': 'application/xml; charset=utf-8',
  };
  if (request.source.username && request.password) {
    headers.authorization = `Basic ${Buffer.from(`${request.source.username}:${request.password}`).toString('base64')}`;
  }
  Object.assign(headers, request.auth?.headers ?? {});
  const body =
    '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/></d:prop></d:propfind>';

  let files = 0;
  let bytes = 0;
  const queue: { url: string; dir: string; depth: number }[] = [
    { url: withAuth(base, {}, request.auth).url, dir: '', depth: 0 },
  ];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const response = await withTimeout(
      (signal) => fetchImpl(current.url, { method: 'PROPFIND', headers, body, signal }),
      FETCH_TIMEOUT_MS,
      current.url,
    );
    if (response.status === 401 || response.status === 403) {
      throw new Error(`WebDAV refused the credentials (${response.status}) for ${current.url}`);
    }
    if (response.status !== 207) {
      throw new Error(`WebDAV answered ${response.status} to PROPFIND on ${current.url}`);
    }
    for (const entry of parseMultistatus(await response.text())) {
      const target = new URL(entry.href, current.url);
      const rel = relativeHref(target, base);
      if (!rel) continue;
      if (entry.collection) {
        if (current.depth + 1 > MAX_DAV_DEPTH) throw new Error('the WebDAV tree is deeper than the walk allows');
        queue.push({ url: target.toString(), dir: rel, depth: current.depth + 1 });
        continue;
      }
      const file = await withTimeout(
        (signal) =>
          fetchImpl(target.toString(), {
            headers: headers.authorization ? { authorization: headers.authorization } : {},
            signal,
          }),
        FETCH_TIMEOUT_MS,
        target.toString(),
      );
      if (!file.ok) throw new Error(`WebDAV answered ${file.status} for ${target.toString()}`);
      const data = Buffer.from(await file.arrayBuffer());
      bytes += data.byteLength;
      files += 1;
      if (files > MAX_MIRROR_FILES) throw new Error(`the WebDAV folder holds more than ${MAX_MIRROR_FILES} files`);
      if (bytes > MAX_MIRROR_BYTES) throw new Error(`the WebDAV folder is larger than ${MAX_MIRROR_BYTES} bytes`);
      const relative = rel
        .split('/')
        .map((segment) => sanitizeSegment(decodeSafe(segment)))
        .filter(Boolean);
      if (relative.length === 0) continue;
      const full = join(request.dest, ...relative);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, data);
    }
  }
  if (files === 0) throw new Error('the WebDAV folder is empty');
}

interface DavEntry {
  href: string;
  collection: boolean;
}

/**
 * Read a `207 Multistatus` body.
 *
 * Regex instead of an XML parser on purpose: the shape is flat and fixed, no DTD is involved,
 * and adding a parser dependency for three tags is not worth it. The `d:`/`D:` prefixes are
 * optional because servers disagree about them.
 */
export function parseMultistatus(xml: string): DavEntry[] {
  const entries: DavEntry[] = [];
  for (const chunk of xml.split(/<\/(?:[a-z0-9]+:)?response>/i)) {
    const href = /<(?:[a-z0-9]+:)?href[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?href>/i.exec(chunk)?.[1];
    if (!href) continue;
    entries.push({
      href: decodeEntities(href.trim()),
      collection: /<(?:[a-z0-9]+:)?collection\s*\/?>/i.test(chunk),
    });
  }
  return entries;
}

/** Path of `target` relative to the collection root, or '' for the root itself. */
export function relativeHref(target: URL, base: string): string {
  const root = new URL(base);
  if (target.origin !== root.origin) return '';
  const rootPath = root.pathname;
  const path = target.pathname;
  if (!path.startsWith(rootPath)) return '';
  const rel = path.slice(rootPath.length).replace(/\/+$/, '');
  return rel;
}

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * One path segment that cannot escape the destination.
 *
 * `..` would walk out of the cache, a `:` or `\` would turn a segment into a drive or a
 * nested path on Windows, and control characters make names unopenable — all are replaced.
 */
export function sanitizeSegment(segment: string): string {
  const cleaned = segment
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/^\.+$/, '_')
    .trim();
  if (cleaned === '..' || cleaned === '.') return '_';
  return cleaned.slice(0, 120);
}

/* ------------------------------------------------------------------ git */

/** How a git remote can be handed a wallet credential. */
export type GitAuthMode = 'askpass' | 'extraheader' | 'ssh' | 'none';

/**
 * A Safe Wallet entry translated into what `git` understands.
 *
 * `askpass` answers git's own username/password prompts, so git runs the HTTP negotiation itself
 * (redirects, digest, proxies) and the credential never reaches the command line.
 * `extraheader` sends the entry's headers verbatim — the only option for an API-key entry whose
 * key lives in a custom header, or a token-only entry with no user name.
 */
export interface GitAuthPlan {
  mode: GitAuthMode;
  username?: string;
  password?: string;
  headers: Record<string, string>;
  /** The key pair to write for an `ssh` plan. */
  ssh?: { privateKey: string; passphrase?: string };
  /** Values that must never be echoed back to the user. */
  redact: string[];
}

const GIT_USER_ENV = 'BEECODE_GIT_USERNAME';
const GIT_PASS_ENV = 'BEECODE_GIT_PASSWORD';
const SSH_PASS_ENV = 'BEECODE_SSH_PASSPHRASE';

/** Which credential a remote can use: an HTTP one, an ssh key, or neither (`file://`). */
export function gitRemoteScheme(url: string): 'http' | 'ssh' | 'other' {
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) return 'http';
  // `ssh://git@host/path` or the scp-like `git@host:path`.
  if (/^ssh:\/\//i.test(trimmed) || /^[\w.-]+@[\w.-]+:\S/.test(trimmed)) return 'ssh';
  return 'other';
}

/** `Authorization: Basic …` → the pair behind it, or undefined for any other scheme. */
function parseBasic(header: string): { username: string; password: string } | undefined {
  const match = /^basic\s+(\S+)$/i.exec(header.trim());
  if (!match) return undefined;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const cut = decoded.indexOf(':');
  if (cut < 0) return undefined;
  return { username: decoded.slice(0, cut), password: decoded.slice(cut + 1) };
}

/**
 * Decide how (and whether) a wallet entry can authenticate a git remote.
 *
 * Throws instead of returning `none` when an entry *was* named but cannot be used: a non-http
 * remote, or an entry that only produced a query parameter. Cloning anonymously in that case is
 * what used to surface as a bare `Authentication failed` with no hint that the wallet was ignored.
 */
export function planGitAuth(url: string, auth?: MirrorAuth): GitAuthPlan {
  if (!auth) return { mode: 'none', headers: {}, redact: [] };
  const where = auth.label ? `Safe Wallet entry "${auth.label}"` : 'the Safe Wallet entry';

  const scheme = gitRemoteScheme(url);

  if (auth.ssh) {
    if (scheme !== 'ssh') {
      throw new Error(
        `${where} holds an ssh key, which only an ssh:// or git@host: remote can use — pick an ` +
          'HTTP credential entry for this URL, or mirror the repository over ssh',
      );
    }
    if (!auth.ssh.privateKey.trim()) throw new Error(`${where} holds an empty private key`);
    return { mode: 'ssh', ssh: auth.ssh, headers: {}, redact: sshRedactions(auth.ssh) };
  }

  if (scheme !== 'http') {
    throw new Error(
      `${where} cannot authenticate this git remote: a wallet entry holds HTTP credentials, so use ` +
        'an https:// URL — or pick an SSH key entry, or clear the Safe Wallet selection and let ' +
        'ssh-agent do it',
    );
  }

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(auth.headers ?? {})) {
    const key = name.trim();
    if (!key || /[\r\n]/.test(key) || /[\r\n]/.test(value)) {
      throw new Error(`${where} produced an unusable HTTP header`);
    }
    headers[key] = value.trim();
  }
  if (auth.token) headers.authorization = `Bearer ${auth.token}`;

  if (Object.keys(headers).length === 0) {
    const inQuery = Object.keys(auth.query ?? {}).length > 0;
    throw new Error(
      `${where} provides no HTTP credential a git clone can send` +
        (inQuery ? ' (its API key is a query parameter, which git cannot attach)' : ''),
    );
  }

  const redact = new Set<string>();
  for (const value of Object.values(headers)) {
    redact.add(value).add(value.replace(/^\S+\s+/, ''));
    const basic = parseBasic(value);
    if (basic) redact.add(basic.password).add(basic.username);
  }

  // A single named Basic credential becomes an askpass answer; anything else goes verbatim.
  const names = Object.keys(headers);
  const basic =
    names.length === 1 && /^authorization$/i.test(names[0]) ? parseBasic(headers[names[0]]) : undefined;
  if (basic?.username) {
    return { mode: 'askpass', username: basic.username, password: basic.password, headers: {}, redact: [...redact] };
  }
  return { mode: 'extraheader', headers, redact: [...redact] };
}

/**
 * Environment for the `git` child: credential reset, askpass answers, or `http.extraHeader`.
 *
 * The values travel as `GIT_CONFIG_*` environment variables rather than `-c` arguments, so the
 * secret never shows up in the process list. The system helper is cleared first: Git Credential
 * Manager is on by default on Windows and answers before any higher-precedence helper, which would
 * hand the clone a stale credential for the same host.
 */
export function gitAuthEnv(plan: GitAuthPlan, askpass?: string, keyFile?: string): Record<string, string> {
  if (plan.mode === 'ssh') {
    const sshEnv: Record<string, string> = {};
    if (keyFile) sshEnv.GIT_SSH_COMMAND = gitSshCommand(keyFile, { batch: !plan.ssh?.passphrase });
    if (askpass && plan.ssh?.passphrase) {
      sshEnv.SSH_ASKPASS = askpass;
      // ssh only consults askpass with a terminal attached, which a sync does not have.
      sshEnv.SSH_ASKPASS_REQUIRE = 'force';
      sshEnv[SSH_PASS_ENV] = plan.ssh.passphrase;
    }
    return sshEnv;
  }

  const config: [string, string][] = [];
  if (plan.mode !== 'none') config.push(['credential.helper', '']);
  if (plan.mode === 'extraheader') {
    for (const [name, value] of Object.entries(plan.headers)) {
      config.push(['http.extraHeader', `${name}: ${value}`]);
    }
  }

  const env: Record<string, string> = {};
  config.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  if (config.length) env.GIT_CONFIG_COUNT = String(config.length);

  if (plan.mode === 'askpass' && askpass) {
    env.GIT_ASKPASS = askpass;
    // Without this git only consults the helper when it has a terminal, and a sync has none.
    env.GIT_ASKPASS_REQUIRE = 'force';
    env[GIT_USER_ENV] = plan.username ?? '';
    env[GIT_PASS_ENV] = plan.password ?? '';
  }
  return env;
}

/**
 * The `ssh` command git should run for one clone.
 *
 * `IdentitiesOnly=yes` keeps ssh-agent keys out of the attempt, so the wallet key is the one that
 * answers; `PreferredAuthentications=publickey` stops ssh falling back to a password prompt nobody
 * can answer. `BatchMode=yes` — used when no passphrase is stored — turns any remaining prompt
 * (a host key to confirm, say) into an immediate failure instead of a sync that hangs.
 */
export function gitSshCommand(keyFile: string, options: { batch: boolean }): string {
  const key = keyFile.replace(/\\/g, '/').replace(/"/g, '');
  const parts = ['ssh', `-i "${key}"`, '-o IdentitiesOnly=yes', '-o PreferredAuthentications=publickey'];
  if (options.batch) parts.push('-o BatchMode=yes');
  return parts.join(' ');
}

/**
 * Materialise a private key for one clone, readable only by the current user.
 *
 * The mode is set when the file is opened, so there is no window in which the key sits there
 * world-readable. OpenSSH refuses a PEM without a trailing newline, and a pasted key often
 * arrives without one.
 */
export async function writePrivateKey(dir: string, privateKey: string): Promise<string> {
  const file = join(dir, 'id_key');
  const text = privateKey.endsWith('\n') ? privateKey : `${privateKey}\n`;
  await writeFile(file, text, { encoding: 'utf8', mode: 0o600 });
  await chmod(file, 0o600).catch(() => undefined);
  return file;
}

/**
 * Write the askpass helper that answers git's prompts.
 *
 * The script holds no secret: it prints the environment variables the clone passes, so a stale
 * copy left in a temp folder leaks nothing. Windows gets a batch file (no `node` dependency — the
 * service may be running inside Electron, where `process.execPath` is not a plain node).
 * Delayed expansion is used on Windows, so a password containing `!` is the one shape it cannot
 * answer — cmd would eat the `!` before `echo` sees it.
 */
export async function writeAskpass(dir: string): Promise<string> {
  const windows = process.platform === 'win32';
  const file = join(dir, windows ? 'askpass.cmd' : 'askpass.sh');
  const body = windows
    ? [
        '@echo off',
        'setlocal enabledelayedexpansion',
        'echo %~1| findstr /i /b /c:"username" >nul',
        // Delayed expansion is what keeps a `&` or `|` in a password from being parsed as
        // a command separator; `set /p <nul` would be safer still but exits 1, which git reads
        // as "no answer".
        `if errorlevel 1 (echo !${GIT_PASS_ENV}!) else (echo !${GIT_USER_ENV}!)`,
        '',
      ].join('\r\n')
    : [
        '#!/bin/sh',
        'case "$1" in',
        `  [Uu]sername*) printf '%s' "$${GIT_USER_ENV}" ;;`,
        `  *) printf '%s' "$${GIT_PASS_ENV}" ;;`,
        'esac',
        '',
      ].join('\n');
  await writeFile(file, body, 'utf8');
  if (!windows) await chmod(file, 0o700);
  return file;
}

/**
 * Askpass for ssh itself: it answers the key passphrase and refuses everything else.
 *
 * ssh asks the same helper about a host key it has never seen and about a password it would
 * otherwise prompt for; answering "no" keeps a clone from trusting an unknown host on its own or
 * falling back to a credential nobody stored.
 */
export async function writeSshAskpass(dir: string): Promise<string> {
  const windows = process.platform === 'win32';
  const file = join(dir, windows ? 'ssh-askpass.cmd' : 'ssh-askpass.sh');
  const body = windows
    ? [
        '@echo off',
        'setlocal enabledelayedexpansion',
        'echo %~1| findstr /i /c:"passphrase" >nul',
        'if errorlevel 1 goto refuse',
        `echo !${SSH_PASS_ENV}!`,
        'exit /b 0',
        ':refuse',
        'echo no',
        '',
      ].join('\r\n')
    : [
        '#!/bin/sh',
        'case "$1" in',
        `  *assphrase*) printf '%s' "$${SSH_PASS_ENV}" ;;`,
        "  *) printf '%s' no ;;",
        'esac',
        '',
      ].join('\n');
  await writeFile(file, body, 'utf8');
  if (!windows) await chmod(file, 0o700);
  return file;
}

/** The passphrase and the key body must never come back in an error message. */
function sshRedactions(ssh: { privateKey: string; passphrase?: string }): string[] {
  const out: string[] = [];
  if (ssh.passphrase) out.push(ssh.passphrase);
  for (const line of ssh.privateKey.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length >= 16 && !trimmed.startsWith('-----')) out.push(trimmed);
  }
  return out;
}

/** Keep a credential out of a message the user (or a screenshot) can see. */
export function redactSecrets(text: string, secrets: string[]): string {
  let out = text.replace(/(\/\/)[^/@\s:]+:[^/@\s]*@/g, '$1***@');
  for (const secret of secrets) {
    // A one-character user name would redact half the message; only real secrets are worth it.
    if (secret.length >= 4) out = out.split(secret).join('***');
  }
  return out;
}

/**
 * A shallow clone, then `.git` is dropped: the mirror is a snapshot, not a working copy.
 * A wallet-backed credential reaches the clone as askpass answers or `http.extraHeader`.
 */
async function mirrorGit(request: MirrorRequest & { dest: string; source: KnowledgeRemoteSource }): Promise<void> {
  const plan = planGitAuth(request.source.url, request.auth);
  const args = ['clone', '--depth', '1', '--quiet'];
  if (request.source.ref) args.push('--branch', request.source.ref);
  args.push('--', request.source.url, request.dest);

  // The helper script and the key file exist only for the length of the clone.
  const scratch =
    plan.mode === 'askpass' || plan.mode === 'ssh'
      ? await mkdtemp(join(tmpdir(), 'beecode-git-'))
      : undefined;
  try {
    let askpass: string | undefined;
    let keyFile: string | undefined;
    if (scratch && plan.mode === 'askpass') askpass = await writeAskpass(scratch);
    if (scratch && plan.mode === 'ssh' && plan.ssh) {
      keyFile = await writePrivateKey(scratch, plan.ssh.privateKey);
      if (plan.ssh.passphrase) askpass = await writeSshAskpass(scratch);
    }
    const result = await runGit(
      request.gitCommand ?? 'git',
      args,
      GIT_TIMEOUT_MS,
      gitAuthEnv(plan, askpass, keyFile),
    );
    if (result.code !== 0) {
      const detail = result.stderr.trim().split('\n').filter(Boolean).slice(-3).join(' ');
      const safe = redactSecrets(detail, plan.redact);
      const hint =
        plan.mode === 'ssh' && /host key/i.test(detail)
          ? ' — connect to the host once with ssh to trust its key'
          : '';
      throw new Error(`${safe || `git clone failed with exit code ${result.code}`}${hint}`);
    }
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
  await rm(join(request.dest, '.git'), { recursive: true, force: true });
}

function runGit(
  command: string,
  args: string[],
  timeoutMs: number,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number | null; stderr: string; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extraEnv },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`git did not finish within ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        error.code === 'ENOENT'
          ? new Error('git is not installed or not on PATH — install git to add a repository source')
          : error,
      );
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stderr, stdout });
    });
  });
}

/* ---------------------------------------------------------------- utils */

/** `fetch` without a timeout can hang a sync forever on a dead host. */
async function withTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await run(controller.signal);
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') {
      throw new Error(`${label} did not answer within ${Math.round(ms / 1000)}s`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/* ----------------------------------------------------------- sharepoint */

/**
 * A SharePoint Online / OneDrive library walked through Microsoft Graph.
 *
 * Graph is the door that takes a token — app-only, delegated or pasted — so this is the path for
 * a library that does not answer anonymous WebDAV. SharePoint's own WebDAV endpoint still works
 * through `kind: 'webdav'` with a `cookie` wallet entry, and a sharing link is resolved through
 * Graph's `/shares` endpoint, which is the only thing that reads one.
 */
async function mirrorSharePoint(
  request: MirrorRequest & { dest: string; source: KnowledgeRemoteSource },
): Promise<void> {
  const fetchImpl = request.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  if (typeof fetchImpl !== 'function') throw new Error('this build cannot reach SharePoint');
  const headers: Record<string, string> = { ...(request.auth?.headers ?? {}) };
  if (!headers.authorization && request.auth?.token) headers.authorization = `Bearer ${request.auth.token}`;
  if (!headers.authorization) {
    throw new Error('SharePoint needs a Safe Wallet entry that produces a Microsoft Graph token');
  }

  const root = await resolveSharePointRoot(fetchImpl, request.source.url, headers);
  let files = 0;
  let bytes = 0;
  const queue: { itemId: string; dir: string }[] = [{ itemId: root.itemId, dir: '' }];

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of await graphChildren(fetchImpl, root.driveId, current.itemId, headers)) {
      const name = sanitizeSegment(String(child.name ?? 'untitled'));
      const target = current.dir ? join(current.dir, name) : name;
      if (child.folder) {
        await mkdir(join(request.dest, target), { recursive: true });
        queue.push({ itemId: String(child.id), dir: target });
        continue;
      }
      files += 1;
      if (files > MAX_MIRROR_FILES) throw new Error(`the library holds more than ${MAX_MIRROR_FILES} files`);
      const download =
        typeof child['@microsoft.graph.downloadUrl'] === 'string'
          ? child['@microsoft.graph.downloadUrl']
          : `https://graph.microsoft.com/v1.0/drives/${root.driveId}/items/${child.id}/content`;
      const response = await withTimeout(
        (signal) => fetchImpl(download, { redirect: 'follow', headers, signal }),
        FETCH_TIMEOUT_MS,
        download,
      );
      if (!response.ok) throw new Error(`SharePoint answered ${response.status} for ${name}`);
      const body = Buffer.from(await response.arrayBuffer());
      bytes += body.byteLength;
      if (bytes > MAX_MIRROR_BYTES) throw new Error(`the library is larger than ${MAX_MIRROR_BYTES} bytes`);
      await writeFile(join(request.dest, target), body);
    }
  }
}

/** The drive and folder item a SharePoint URL points at (the root item when it names a library). */
async function resolveSharePointRoot(
  fetchImpl: FetchLike,
  url: string,
  headers: Record<string, string>,
): Promise<{ driveId: string; itemId: string }> {
  if (isSharingLink(url)) {
    // Graph reads a sharing link only in this encoded form: u! + base64url of the link.
    const encoded = `u!${Buffer.from(url, 'utf8').toString('base64url')}`;
    const shared = (await graphJson(
      fetchImpl,
      `https://graph.microsoft.com/v1.0/shares/${encoded}/driveItem`,
      headers,
    )) as GraphItem;
    const remote = (shared.remoteItem ?? shared) as GraphItem;
    const driveId = remote.parentReference?.driveId ?? shared.parentReference?.driveId;
    const itemId = remote.id ?? shared.id;
    if (!driveId || !itemId) throw new Error('SharePoint returned a sharing link without a drive');
    return { driveId: String(driveId), itemId: String(itemId) };
  }

  const parsed = new URL(url);
  const decoded = decodeURIComponent(parsed.pathname).replace(/\/+$/, '');
  const site = /^\/sites\/[^/]+/i.exec(decoded)?.[0] ?? /^\/teams\/[^/]+/i.exec(decoded)?.[0] ?? '';
  const found = await graphJson(
    fetchImpl,
    `https://graph.microsoft.com/v1.0/sites/${parsed.host}:${site || '/'}`,
    headers,
  );
  if (!found.id) throw new Error(`SharePoint did not recognise ${parsed.host}${site}`);
  const listed = await graphJson(fetchImpl, `https://graph.microsoft.com/v1.0/sites/${found.id}/drives`, headers);
  const drives = (listed.value ?? []) as GraphDrive[];
  if (!drives.length) throw new Error('this SharePoint site has no document library');
  const wanted = `${parsed.origin}${decoded}`.toLowerCase();
  const drive =
    drives.find((candidate) => wanted.startsWith(decodeURIComponent(String(candidate.webUrl ?? '')).toLowerCase())) ??
    drives.find((candidate) => candidate.driveType === 'documentLibrary') ??
    drives[0];
  const rootUrl = decodeURIComponent(String(drive.webUrl ?? '')).toLowerCase();
  const rest = wanted.startsWith(rootUrl) ? wanted.slice(rootUrl.length).replace(/^\/+/, '') : '';
  if (!rest) return { driveId: String(drive.id), itemId: 'root' };
  const folder = await graphJson(
    fetchImpl,
    `https://graph.microsoft.com/v1.0/drives/${drive.id}/root:/${encodeURI(rest)}`,
    headers,
  );
  if (!folder.id) throw new Error(`SharePoint has no folder ${rest}`);
  return { driveId: String(drive.id), itemId: String(folder.id) };
}

/** One page of a folder's children, following Graph's paging until the folder is exhausted. */
async function graphChildren(
  fetchImpl: FetchLike,
  driveId: string,
  itemId: string,
  headers: Record<string, string>,
): Promise<GraphItem[]> {
  const children: GraphItem[] = [];
  let next: string | undefined =
    `https://graph.microsoft.com/v1.0/drives/${driveId}/items/${itemId === 'root' ? 'root' : itemId}/children?$top=200`;
  let pages = 0;
  while (next && pages < 50) {
    pages += 1;
    const page = await graphJson(fetchImpl, next, headers);
    children.push(...((page.value ?? []) as GraphItem[]));
    next = typeof page['@odata.nextLink'] === 'string' ? page['@odata.nextLink'] : undefined;
    if (children.length > MAX_MIRROR_FILES) break;
  }
  return children;
}

async function graphJson(
  fetchImpl: FetchLike,
  url: string,
  headers: Record<string, string>,
): Promise<Record<string, unknown>> {
  const response = await withTimeout(
    (signal) => fetchImpl(url, { redirect: 'follow', headers: { ...headers, accept: 'application/json' }, signal }),
    FETCH_TIMEOUT_MS,
    url,
  );
  if (response.status === 401 || response.status === 403) {
    throw new Error(`Microsoft Graph refused the credentials (${response.status})`);
  }
  if (!response.ok) throw new Error(`Microsoft Graph answered ${response.status} for ${url}`);
  return JSON.parse(await response.text()) as Record<string, unknown>;
}

interface GraphItem {
  id?: string;
  name?: string;
  folder?: Record<string, unknown>;
  parentReference?: { driveId?: string };
  remoteItem?: GraphItem;
  '@microsoft.graph.downloadUrl'?: string;
}

interface GraphDrive {
  id?: string;
  driveType?: string;
  webUrl?: string;
}

/** A SharePoint sharing link (`:w:`, `:x:`, `guestaccess.aspx`, `?share=`) rather than a library URL. */
function isSharingLink(url: string): boolean {
  return /\/:(?:w|x|p|b|t|f|o|u|i):\//i.test(url) || /guestaccess\.aspx/i.test(url) || /[?&]share=/i.test(url);
}

/**
 * Add the credentials a Safe Wallet entry resolved to: headers on every request, and query
 * parameters where an API key lives in the URL. Shared by the URL and WebDAV mirrors.
 */
export function withAuth(
  url: string,
  headers: Record<string, string>,
  auth?: MirrorAuth,
): { url: string; headers: Record<string, string> } {
  const merged = { ...headers, ...(auth?.headers ?? {}) };
  const query = Object.entries(auth?.query ?? {});
  if (!query.length) return { url, headers: merged };
  const parsed = new URL(url);
  for (const [name, value] of query) parsed.searchParams.set(name, value);
  return { url: parsed.toString(), headers: merged };
}
