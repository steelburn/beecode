import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  GalleryDetail,
  GalleryItem,
  GalleryKind,
  GalleryListResult,
  GalleryMcpConfig,
  GallerySource,
} from '../shared/protocol';

/**
 * Catalog client for the MCP & Skills galleries.
 *
 * Two sites are read: `https://agenticskills.io` (skills and MCP servers) and
 * `https://skills.sh` (skills, published across numbered sitemaps). Every entry keeps the
 * catalog it came from, so the same slug on both sites stays two different entries.
 *
 * The site publishes no API (`/api/*` answers `403 {"error":"forbidden"}`), so this module
 * reads the catalog from its `sitemap.xml` and enriches a single entry from its own page on
 * demand. Nothing is crawled in bulk: the sitemap is one request and a detail page is one
 * request per entry the user actually opens or installs. Both are cached with a TTL so a
 * session costs a handful of requests, and `robots.txt` explicitly allows the pages.
 */
export const GALLERY_ORIGIN = 'https://agenticskills.io';

const CATALOG_TTL_MS = 30 * 60_000;
const DETAIL_TTL_MS = 30 * 60_000;
/** Bumped when the on-disk catalog shape changes: an older file is ignored, not migrated. */
const CACHE_VERSION = 1;
const ALL_SOURCES: GallerySource[] = ['agenticskills', 'skills.sh'];
const FETCH_TIMEOUT_MS = 8_000;
const MAX_DETAILS = 200;
/** Verified-URL answers kept around, so a `SKILL.md` probe survives the confirm round trip. */
const MAX_REACHABLE = 400;
const USER_AGENT = 'beeCode-gallery/1.0 (+https://github.com/steelburn/beecode)';
/** skills.sh splits its skills over numbered sitemaps; these are both of them. */
const SKILLS_SH_ORIGIN = 'https://skills.sh';
const SKILLS_SH_SITEMAPS = ['sitemap-skills-1.xml', 'sitemap-skills-2.xml'].map(
  (name) => `${SKILLS_SH_ORIGIN}/${name}`,
);
/**
 * Marks an id as coming from skills.sh: `skill:skills.sh/<owner>/<repo>/<skill>`. The
 * segment lives inside the slug so both catalogs share one id space, no second lookup.
 */
const SKILLS_SH_PREFIX = 'skills.sh/';
/** Characters of `SKILL.md` kept as a preview, so a review step has something to read. */
const PREVIEW_CHARS = 900;

export interface GalleryOptions {
  /** Injected for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
  now?: () => number;
  catalogTtlMs?: number;
  detailTtlMs?: number;
  timeoutMs?: number;
  /** JSON file the catalog is persisted to, so a restart does not refetch ~20k entries. */
  cachePath?: string;
}

export interface GalleryListInput {
  query?: string;
  kind?: GalleryKind;
  /**
   * One browse bucket of the snapshot instead of the whole catalog. A client that has no
   * buckets ignores it, so the row set stays the one its own catalog publishes.
   */
  category?: string;
  /** Where a window of rows starts; the card pages a bucket instead of holding 20k rows. */
  offset?: number;
  /** How many rows to hand back. Absent means all of them. */
  limit?: number;
  /** One catalog instead of both, so its rows can paint while the other still loads. */
  source?: GallerySource;
  /** Ignore the TTL and refetch even a fresh catalog. */
  refresh?: boolean;
}

export interface GalleryLog {
  info(message: string, meta?: Record<string, unknown>): void;
  warn?(message: string, meta?: Record<string, unknown>): void;
}

/* ------------------------------------------------------------------ parsing */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  nbsp: ' ',
  quot: '"',
};

/** Decode the HTML entities the gallery pages use inside text and `code` blocks. */
export function decodeEntities(value: string): string {
  return value.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (all, body: string) => {
    const named = NAMED_ENTITIES[body.toLowerCase()];
    if (named) return named;
    const code = body.startsWith('#x') || body.startsWith('#X')
      ? Number.parseInt(body.slice(2), 16)
      : body.startsWith('#')
        ? Number.parseInt(body.slice(1), 10)
        : Number.NaN;
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return all;
    try {
      return String.fromCodePoint(code);
    } catch {
      return all;
    }
  });
}

/** `generate-lut` → `Generate LUT`-ish; the detail page refines it when one is read. */
export function deriveName(slug: string): string {
  const words = slug.split(/[-_.]+/).filter(Boolean);
  if (!words.length) return slug;
  return words
    .map((word) => (word.length <= 2 ? word.toUpperCase() : word[0].toUpperCase() + word.slice(1)))
    .join(' ');
}

/** The canonical page for one entry. */
export function galleryUrl(kind: GalleryKind, slug: string): string {
  return `${GALLERY_ORIGIN}/${kind === 'mcp' ? 'mcp' : 'skills'}/${slug}`;
}

/** The whole catalog: every `<loc>` that addresses a skill or an MCP server page. */
export function parseSitemap(xml: string): GalleryItem[] {
  const items: GalleryItem[] = [];
  const seen = new Set<string>();
  for (const match of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) {
    const parsed = /^https?:\/\/agenticskills\.io\/(skills|mcp)\/([^/?#]+)\/?$/.exec(match[1]);
    if (!parsed) continue;
    const kind: GalleryKind = parsed[1] === 'mcp' ? 'mcp' : 'skill';
    const slug = parsed[2];
    const id = `${kind}:${slug}`;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push(galleryItem(kind, slug));
  }
  return items;
}

/** The entry behind an id, built from the catalog address alone. */
export function galleryItem(
  kind: GalleryKind,
  slug: string,
  source: GallerySource = 'agenticskills',
): GalleryItem {
  if (source === 'skills.sh') {
    const parts = slug.split('/').filter(Boolean);
    const name = parts.length === 3 ? parts[2] : deriveName(parts[parts.length - 1] ?? slug);
    return {
      id: `skill:${SKILLS_SH_PREFIX}${slug}`,
      kind: 'skill',
      slug,
      name,
      url: `${SKILLS_SH_ORIGIN}/${slug}`,
      source: 'skills.sh',
    };
  }
  return {
    id: `${kind}:${slug}`,
    kind,
    slug,
    name: deriveName(slug),
    url: galleryUrl(kind, slug),
    source: 'agenticskills',
  };
}

/** One skills.sh sitemap `<loc>`: `/<owner>/<repo>/<skill>` is the whole catalog key. */
export function skillsShItem(loc: string): GalleryItem | undefined {
  // Only this catalog's own addresses count: an absolute URL on another host is not a
  // skills.sh entry, and a bare path is accepted so a captured sitemap also parses.
  const onSite = /^https?:\/\/(?:www\.)?skills\.sh\//i.test(loc.trim());
  const path = (onSite
    ? loc.trim().replace(/^https?:\/\/(?:www\.)?skills\.sh\//i, '')
    : loc.trim().startsWith('/')
      ? loc.trim().replace(/^\/+/, '')
      : '')
    .replace(/[?#].*$/, '')
    .replace(/^\/+|\/+$/g, '');
  const parts = path.split('/').filter(Boolean);
  if (parts.length !== 3) return undefined;
  if (parts.some((part) => !/^[A-Za-z0-9_.-]+$/.test(part))) return undefined;
  return galleryItem('skill', parts.join('/'), 'skills.sh');
}

/** Read one skills.sh sitemap file into entries; owners and misc pages are ignored. */
export function parseSkillsShSitemap(xml: string): GalleryItem[] {
  const items: GalleryItem[] = [];
  for (const match of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) {
    const item = skillsShItem(match[1]);
    if (item) items.push(item);
  }
  return items;
}

/** The `SoftwareApplication` block skills.sh pages embed for crawlers. */
export interface SkillsShApplication {
  name?: string;
  description?: string;
  publisher?: string;
}

export function skillsShApplication(html: string): SkillsShApplication | undefined {
  const blocks = html.matchAll(
    /<script[^>]*type=["\']application\/ld\+json["\'][^>]*>([\s\S]*?)<\/script>/gi,
  );
  for (const block of blocks) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(block[1].trim());
    } catch {
      continue;
    }
    for (const node of Array.isArray(parsed) ? parsed : [parsed]) {
      if (!isRecord(node) || node['@type'] !== 'SoftwareApplication') continue;
      const publisher = isRecord(node.publisher) ? node.publisher.name : node.publisher;
      return {
        ...(typeof node.name === 'string' ? { name: node.name } : {}),
        ...(typeof node.description === 'string' ? { description: node.description } : {}),
        ...(typeof publisher === 'string' ? { publisher } : {}),
      };
    }
  }
  return undefined;
}

/**
 * Everything one skills.sh page tells us.
 *
 * The page is a Next.js document, but it carries the crawler JSON above and prints its
 * install line, which is all the gallery needs: the repository comes from that line, the
 * skill folder from the URL itself.
 */
/**
 * The `npx skills add …` line skills.sh prints.
 *
 * It sits in the copy-command button, not in a `<pre>` block, so the page body is scanned
 * for the line itself rather than for a code block.
 */
export function skillsShInstallCommand(html: string): string | undefined {
  // The closing tag may be split over lines in the rendered page, so allow the whitespace.
  for (const match of html.matchAll(/<code[^>]*>([\s\S]*?)<\/code\s*>/gi)) {
    const text = decodeEntities(match[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (/npx\s+skills\s+add/.test(text)) return text.replace(/^\$\s*/, '');
  }
  return undefined;
}

export function parseSkillsShPage(html: string, item: GalleryItem): Partial<GalleryDetail> {
  const application = skillsShApplication(html);
  const installCommand =
    skillsShInstallCommand(html) ??
    codeBlocks(html).find((block) => /npx\s+skills\s+add/.test(block));
  const repo = repoFromInstallCommand(installCommand);
  const parts = item.slug.split('/');
  const name = application?.name ?? parts[2] ?? item.name;
  const description = (application?.description ?? metaContent(html, 'description') ?? '').trim();
  const author = application?.publisher ?? parts[0];
  return {
    name,
    summary: summarize(description) || item.name,
    description,
    ...(author ? { author } : {}),
    ...(repo ? { repo } : {}),
    ...(installCommand ? { installCommand } : {}),
    skillPath: name,
  };
}

function metaContent(html: string, key: string): string | undefined {
  const tag = new RegExp(`<meta[^>]*(?:name|property)=["']${key}["'][^>]*>`, 'i').exec(html)?.[0];
  if (!tag) return undefined;
  const content = /content=["']([\s\S]*?)["']/i.exec(tag)?.[1];
  const value = content ? decodeEntities(content).replace(/\s+/g, ' ').trim() : '';
  return value || undefined;
}

function pageTitle(html: string): string | undefined {
  const raw = /<title>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const title = raw ? decodeEntities(raw).replace(/\s+/g, ' ').trim() : '';
  return title || undefined;
}

/** The `<pre><code>` blocks of a detail page, as plain text. */
export function codeBlocks(html: string): string[] {
  return [...html.matchAll(/<pre[^>]*>([\s\S]*?)<\/pre>/gi)].map((match) =>
    decodeEntities(match[1].replace(/<[^>]+>/g, '')).trim(),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Turn a copy-pastable `{"mcpServers": {...}}` snippet into one server definition.
 * Only `stdio` (command/args/env) and `http` (url) servers can be adopted.
 */
export function parseMcpSnippet(code: string): GalleryMcpConfig | undefined {
  const start = code.indexOf('{');
  if (start < 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(code.slice(start));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  // `mcpServers` is the Claude Desktop wrapper, `servers` the one VS Code and GitHub print.
  const container = isRecord(parsed.mcpServers)
    ? parsed.mcpServers
    : isRecord(parsed.servers)
      ? parsed.servers
      : parsed;
  for (const entry of Object.values(container)) {
    if (!isRecord(entry)) continue;
    const url = typeof entry.url === 'string' ? entry.url.trim() : '';
    if (url) return { transport: 'http', url };
    const command = typeof entry.command === 'string' ? entry.command.trim() : '';
    if (!command) continue;
    const args = Array.isArray(entry.args)
      ? entry.args.filter((arg): arg is string => typeof arg === 'string')
      : undefined;
    const env: Record<string, string> = {};
    if (isRecord(entry.env)) {
      for (const [key, value] of Object.entries(entry.env)) {
        if (typeof value === 'string') env[key] = value;
      }
    }
    return {
      transport: 'stdio',
      command,
      ...(args?.length ? { args } : {}),
      ...(Object.keys(env).length ? { env } : {}),
    };
  }
  return undefined;
}

/**
 * `npx skills add <owner>/<repo>@<slug>` → `owner/repo`.
 *
 * skills.sh prints the longer `npx skills add https://github.com/<owner>/<repo> --skill
 * <name>`, so the repository also arrives as a URL.
 */
export function repoFromInstallCommand(command: string | undefined): string | undefined {
  if (!command) return undefined;
  const match =
    /npx\s+skills\s+add\s+(?:https?:\/\/(?:www\.)?github\.com\/)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/.exec(
      command,
    );
  return match ? match[1] : undefined;
}

/** `... --skill <name>` → `<name>`; the recipe-pinned `@name` form answers otherwise. */
export function skillNameFromInstallCommand(command: string | undefined): string | undefined {
  if (!command) return undefined;
  const flagged = /--skill\s+([A-Za-z0-9_.-]+)/.exec(command);
  if (flagged) return flagged[1];
  const pinned = /npx\s+skills\s+add\s+[^\s@]+@([A-Za-z0-9_.-]+)/.exec(command);
  return pinned ? pinned[1] : undefined;
}

/** Where the raw `SKILL.md` of a listed skill lives, when the page names its repo. */
export function skillMarkdownUrl(repo: string | undefined, slug: string): string | undefined {
  if (!repo) return undefined;
  return `https://raw.githubusercontent.com/${repo}/HEAD/${slug}/SKILL.md`;
}

/** `owner/repo`, plus the `@name` a recipe pins when it pins one. */
function splitRepoTarget(target: string): { repo: string; name?: string } | undefined {
  const match = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:@([A-Za-z0-9_.-]+))?$/.exec(target.trim());
  if (!match) return undefined;
  return { repo: match[1], ...(match[2] ? { name: match[2] } : {}) };
}

/** A path from a page recipe, when it is repo-relative (`skills/foo`, not `/tmp/x/skills/foo`). */
function repoRelative(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let path = value.replace(/["'`]/g, '').trim().replace(/\/+$/, '');
  // The copy step works in a scratch checkout: `/tmp/agenticskills-<slug>/skills/<slug>/. `.
  const scratch = /(?:^|\/)agenticskills-[^/]+\/(.+)$/.exec(path);
  if (scratch) path = scratch[1];
  if (!path || path === '.' || path.startsWith('/') || path.includes('..') || /^[A-Za-z]:/.test(path)) {
    return undefined;
  }
  return path.replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * How the page says the skill is installed.
 *
 * `npx skills add <owner>/<repo>[@<name>]` is the canonical line, but the pages also print a
 * `/plugin marketplace add <owner>/<repo>` variant and a `git clone --sparse` recipe whose
 * `sparse-checkout set <path>` and `cp -R <scratch>/<path>/. <dest>` steps name the folder the
 * skill actually lives in. That folder is the part a plain `<slug>/SKILL.md` guess gets wrong.
 */
export interface SkillRecipe {
  /** The `npx` install line, when the page prints one. */
  installCommand?: string;
  /** `owner/repo`, from whichever recipe form the page uses. */
  repo?: string;
  /** The skill folder inside the repo, when a recipe names it. */
  path?: string;
  /** The skill name the recipe pins (`owner/repo@name`). */
  name?: string;
  /** The plugin a collection entry installs (`/plugin install <name>@<marketplace>`). */
  plugin?: string;
  /** Every `SKILL.md` the page links inside that repo — a collection links all of its members. */
  files?: string[];
}

/**
 * Raw URLs of the `SKILL.md` files a page links inside `repo`.
 *
 * A collection page prints no download recipe, but it does link each member's file; those
 * links are the install list, and they are cheaper and more precise than a repo tree walk.
 */
function linkedSkillFiles(html: string, repo: string): string[] {
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const found = new Set<string>();
  const patterns = [
    new RegExp(`https://github\\.com/${escaped}/blob/([^"'\\s)]+?/SKILL\\.md)`, 'gi'),
    new RegExp(`https://raw\\.githubusercontent\\.com/${escaped}/([^"'\\s)]+?/SKILL\\.md)`, 'gi'),
  ];
  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) {
      found.add(`https://raw.githubusercontent.com/${repo}/${match[1]}`);
    }
  }
  return [...found].slice(0, 24);
}

export function parseSkillRecipe(html: string): SkillRecipe {
  const all = codeBlocks(html).join('\n');
  const target = /\bnpx\s+skills\s+add\s+([^\s"'`]+)/.exec(all);
  const pinned = target ? splitRepoTarget(target[1]) : undefined;
  const installLine = /\/plugin\s+install\s+[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+/.exec(all)?.[0];
  const repo =
    pinned?.repo ??
    /\/plugin\s+marketplace\s+add\s+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/.exec(all)?.[1] ??
    /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:[\s"'`]|$)/.exec(all)?.[1];
  const copied = /cp\s+-R\s+(\S+?)\/\.\s/.exec(all)?.[1];
  const sparse = /sparse-checkout\s+set\s+(\S+)/.exec(all)?.[1];
  const path = repoRelative(copied) ?? repoRelative(sparse);
  const plugin = installLine ? /\/plugin\s+install\s+([A-Za-z0-9_.-]+)@/.exec(installLine)?.[1] : undefined;
  const files = repo ? linkedSkillFiles(html, repo) : [];
  const installCommand = target?.[0] ?? installLine;
  return {
    ...(installCommand ? { installCommand } : {}),
    ...(repo ? { repo } : {}),
    ...(path ? { path } : {}),
    ...(pinned?.name ? { name: pinned.name } : {}),
    ...(plugin ? { plugin } : {}),
    ...(files.length ? { files } : {}),
  };
}

/**
 * Raw `SKILL.md` URLs worth trying for one skill, most specific first.
 *
 * The folder from the page recipe wins, then the name the recipe pins, then the usual
 * `<slug>` / `skills/<slug>` layouts, then the repo root. Only the first hit is ever read.
 */
export function skillMarkdownUrls(
  repo: string | undefined,
  slug: string,
  options: { path?: string; name?: string } = {},
): string[] {
  if (!repo) return [];
  const paths = [
    options.path ? `${options.path}/SKILL.md` : undefined,
    options.name ? `${options.name}/SKILL.md` : undefined,
    `${slug}/SKILL.md`,
    `skills/${slug}/SKILL.md`,
    `.claude/skills/${slug}/SKILL.md`,
    'SKILL.md',
  ].filter((value): value is string => Boolean(value));
  const seen = new Set<string>();
  return paths
    .filter((path) => (seen.has(path) ? false : Boolean(seen.add(path))))
    .map((path) => `https://raw.githubusercontent.com/${repo}/HEAD/${path}`);
}

/**
 * A server definition lifted from whatever recipe the page prints, for the entries that carry
 * no `mcpServers` JSON of their own.
 *
 * The site prints three shapes worth reading: a `"servers"` JSON block (the GitHub style), a
 * `claude mcp add [--transport http] <name> <url>` line for a hosted server, and
 * `npx -y <pkg>` for a published one.
 */
export function mcpFromRecipe(html: string): GalleryMcpConfig | undefined {
  const blocks = codeBlocks(html);
  const json = blocks.find((block) => /"(?:mcpServers|servers)"\s*:/.test(block));
  if (json) {
    const parsed = parseMcpSnippet(json);
    if (parsed) return parsed;
  }
  for (const block of blocks) {
    for (const raw of block.split('\n')) {
      const config = mcpFromCommandLine(raw.trim());
      if (config) return config;
    }
  }
  return undefined;
}

/**
 * `claude mcp add [--transport http] <name> <url|command>` and plain `npx -y <pkg>` lines.
 *
 * Only a command that pins `-y`/`--yes` or a scoped package counts: a bare `npx <pkg> setup` is
 * the vendor's own installer, not the server invocation, and installing one is not something a
 * gallery click should do.
 */
export function mcpFromCommandLine(line: string): GalleryMcpConfig | undefined {
  const tokens = line.split(/\s+/).filter((token) => token && token !== '\\');
  const add = tokens.indexOf('mcp');
  const tail = add >= 0 && tokens[add + 1] === 'add' ? tokens.slice(add + 2) : tokens;
  const after = tail.includes('--') ? tail.slice(tail.indexOf('--') + 1) : tail;
  const url = after.find((token) => /^https?:\/\//.test(token));
  if (url) return { transport: 'http', url: url.replace(/["'`]/g, '') };
  const index = after.findIndex((token) => token === 'npx' || token === 'npx.cmd');
  if (index < 0) return undefined;
  const args = after.slice(index + 1).map((arg) => arg.replace(/["'`]/g, ''));
  if (!args.length) return undefined;
  const pinned = args.some((arg) => arg === '-y' || arg === '--yes') || args.some((arg) => /^@[A-Za-z0-9_.-]+\//.test(arg));
  if (!pinned) return undefined;
  return { transport: 'stdio', command: after[index], args };
}

function titleParts(title: string | undefined): { name?: string; author?: string } {
  if (!title) return {};
  const head = title.split('|')[0];
  const [name, rest] = head.split('—').map((part) => part.trim());
  const author = rest ? /\bby\s+([A-Za-z0-9_.-]+)/.exec(rest)?.[1] : undefined;
  return { name: name || undefined, author };
}

function summarize(text: string | undefined): string {
  if (!text) return '';
  const firstSentence = text.split(/(?<=\.)\s/)[0] ?? text;
  const value = firstSentence.length > 200 ? `${firstSentence.slice(0, 197).trimEnd()}…` : firstSentence;
  return value.trim();
}

/** Everything one skill page tells us. */
export function parseSkillPage(html: string, item: GalleryItem): Partial<GalleryDetail> {
  const title = pageTitle(html);
  const { name, author } = titleParts(title);
  const recipe = parseSkillRecipe(html);
  const installCommand = recipe.installCommand;
  const repo = recipe.repo;
  const description =
    metaContent(html, 'og:description') ?? metaContent(html, 'description') ?? '';
  return {
    name: name ?? item.name,
    summary: summarize(description),
    description,
    ...(author ? { author } : {}),
    ...(installCommand ? { installCommand } : {}),
    ...(repo ? { repo } : {}),
    ...(recipe.path ? { skillPath: recipe.path } : {}),
    ...(recipe.files?.length ? { skillFiles: recipe.files } : {}),
    ...(skillMarkdownUrl(repo, item.slug) ? { skillUrl: skillMarkdownUrl(repo, item.slug) } : {}),
  };
}

/** Everything one MCP server page tells us, including its config when it has one. */
export function parseMcpPage(html: string, item: GalleryItem): Partial<GalleryDetail> {
  const title = pageTitle(html);
  const { name } = titleParts(title);
  const description =
    metaContent(html, 'og:description') ?? metaContent(html, 'description') ?? '';
  const mcp = mcpFromRecipe(html);
  return {
    name: name ?? item.name,
    summary: summarize(description),
    description,
    ...(mcp ? { mcp } : {}),
  };
}

/** Keeps `[<n>]`-style list keys and blank summaries out of the UI. */
/** An id, split into the catalog it came from and the slug inside that catalog. */
interface GalleryTarget {
  kind: GalleryKind;
  slug: string;
  source: GallerySource;
}

function splitId(id: string): GalleryTarget | undefined {
  const match = /^(skill|mcp):(.+)$/.exec(id.trim());
  if (!match) return undefined;
  const kind = match[1] as GalleryKind;
  const slug = match[2];
  // Only skills come from skills.sh, and only their ids carry the source segment.
  if (kind === 'skill' && slug.startsWith(SKILLS_SH_PREFIX)) {
    return { kind, slug: slug.slice(SKILLS_SH_PREFIX.length), source: 'skills.sh' };
  }
  return { kind, slug, source: 'agenticskills' };
}

/**
 * `skills/web-design/SKILL.md` for a raw URL, so a confirmation can name the files it would
 * write without repeating the long `raw.githubusercontent.com/<repo>/HEAD/` prefix.
 */
export function skillFileLabel(url: string): string {
  const match = /^https?:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[^/]+\/(.+)$/.exec(url);
  return match?.[1] ?? url;
}

/**
 * The gate in front of a collection install.
 *
 * A plugin pack writes every member in one go, so a single click on a gallery row must not seed a
 * dozen skills. `undefined` means "go ahead"; otherwise these are the files the caller has to
 * confirm, and the service writes nothing until it does.
 */
export function collectionGate(
  urls: string[],
  confirmed: boolean,
  declared: number = urls.length,
): { count: number; files: string[]; declared: number } | undefined {
  if (confirmed) return undefined;
  // A pack page stays a pack even when only one of its members still exists upstream, so the
  // page's own member count decides as well as the files that resolved.
  if (declared < 2 && urls.length < 2) return undefined;
  return { count: urls.length, files: urls.map(skillFileLabel), declared };
}

/* ------------------------------------------------------------------- client */

export class Gallery {
  /** What each catalog last returned, so one slow site never holds the other back. */
  private readonly sources = new Map<GallerySource, { items: GalleryItem[]; fetchedAt: number }>();
  private readonly pendingSources = new Map<GallerySource, Promise<GalleryItem[]>>();
  /** Sources whose entries on hand came from the disk cache, not from this run. */
  private readonly fromDisk = new Set<GallerySource>();
  private readonly failures = new Map<GallerySource, string>();
  private readonly cachePath?: string;
  private hydrated?: Promise<void>;
  private persistDirty = false;
  private persisting?: Promise<void>;
  private readonly details = new Map<string, { at: number; value: GalleryDetail }>();
  private readonly trees = new Map<string, { at: number; paths: string[] }>();
  /** Whether a `SKILL.md` answers, cached: confirming a collection probes the same files twice. */
  private readonly verified = new Map<string, { at: number; ok: boolean }>();
  private readonly treeTtlMs = 10 * 60_000;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly catalogTtlMs: number;
  private readonly detailTtlMs: number;
  private readonly timeoutMs: number;

  constructor(private readonly log: GalleryLog, options: GalleryOptions = {}) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.catalogTtlMs = options.catalogTtlMs ?? CATALOG_TTL_MS;
    this.detailTtlMs = options.detailTtlMs ?? DETAIL_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
    this.cachePath = options.cachePath;
  }

  private async get(url: string): Promise<string> {
    const response = await this.fetchImpl(url, {
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xml;q=0.9,*/*;q=0.8' },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) throw new Error(`gallery responded ${response.status} for ${url}`);
    return await response.text();
  }

  /**
   * The catalog, filtered by kind, catalog and query.
   *
   * Each site is fetched on its own, so a caller that names a source gets its rows as soon
   * as that source lands. Nothing is refetched while the copy on hand is fresh, and a copy
   * that has aged out is served at once while the network catches up behind the request —
   * the response then says `refreshing`, and asking again shortly returns the fresh rows.
   */
  async list(input: GalleryListInput = {}): Promise<GalleryListResult> {
    await this.hydrate();
    const now = this.now();
    const wanted: GallerySource[] = input.source ? [input.source] : ALL_SOURCES;
    let refreshing = false;

    for (const source of wanted) {
      const held = this.sources.get(source);
      const age = held ? now - held.fetchedAt : Number.POSITIVE_INFINITY;
      if (held && !input.refresh && age < this.catalogTtlMs) continue;
      if (held) {
        refreshing = true;
        this.refreshSource(source);
        continue;
      }
      try {
        await this.readSource(source);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.failures.set(source, `${source}: ${message}`);
        this.log.warn?.('gallery source failed', { source, error: message });
      }
    }

    const items = filterItems(this.allItems(), input);
    const failure = wanted
      .map((source) => this.failures.get(source) ?? '')
      .filter(Boolean)
      .join('; ');
    if (failure && !items.length) {
      // Nothing to show and nothing to fall back on: the caller has to know why.
      throw new Error(failure);
    }
    const window = pageOf(items, input);
    const fetchedAt = Math.max(0, ...[...this.sources.values()].map((entry) => entry.fetchedAt));
    const aged = wanted.some((source) => {
      const held = this.sources.get(source);
      return Boolean(held) && this.now() - (held?.fetchedAt ?? 0) >= this.catalogTtlMs;
    });
    return {
      items: window.items,
      total: items.length,
      offset: window.offset,
      fetchedAt: new Date(fetchedAt || now).toISOString(),
      ...(input.source ? { source: input.source } : {}),
      ...(wanted.every((source) => this.fromDisk.has(source)) ? { cached: true } : {}),
      ...(refreshing ? { refreshing: true } : {}),
      ...(failure ? { error: failure } : {}),
      ...(aged ? { stale: true } : {}),
    };
  }

  /** Every entry on hand, deduped across catalogs: the same slug stays two entries. */
  private allItems(): GalleryItem[] {
    const byId = new Map<string, GalleryItem>();
    for (const source of ALL_SOURCES) {
      for (const item of this.sources.get(source)?.items ?? []) byId.set(item.id, item);
    }
    return [...byId.values()];
  }

  /** Read the on-disk catalog once: the first paint then costs no network at all. */
  private hydrate(): Promise<void> {
    if (!this.cachePath) return Promise.resolve();
    this.hydrated ??= this.readCache();
    return this.hydrated;
  }

  private async readCache(): Promise<void> {
    const path = this.cachePath;
    if (!path) return;
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8')) as {
        version?: number;
        sources?: Record<string, { fetchedAt?: number; items?: GalleryItem[] }>;
      };
      if (parsed.version !== CACHE_VERSION || !parsed.sources) return;
      for (const source of ALL_SOURCES) {
        const entry = parsed.sources[source];
        if (!Array.isArray(entry?.items)) continue;
        const items = entry.items.filter(isGalleryItem);
        if (!items.length) continue;
        this.sources.set(source, { items, fetchedAt: entry.fetchedAt ?? 0 });
        this.fromDisk.add(source);
      }
      if (this.sources.size) {
        this.log.info('gallery catalog read from disk', { items: this.allItems().length });
      }
    } catch {
      // No cache yet, or one from another version: the fetch below fills it in.
    }
  }

  /** Write the catalog behind the request: a failed write only costs the next load its speed. */
  private persist(): Promise<void> {
    const path = this.cachePath;
    if (!path) return Promise.resolve();
    this.persistDirty = true;
    this.persisting ??= this.writeCache(path);
    return this.persisting;
  }

  private async writeCache(path: string): Promise<void> {
    while (this.persistDirty) {
      this.persistDirty = false;
      const sources = Object.fromEntries(this.sources);
      try {
        await mkdir(dirname(path), { recursive: true });
        const temp = `${path}.${process.pid}.tmp`;
        await writeFile(temp, JSON.stringify({ version: CACHE_VERSION, sources }), 'utf8');
        await rename(temp, path);
      } catch (error) {
        this.log.warn?.('gallery cache write failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.persisting = undefined;
  }

  /** One catalog, deduped: a list plus a refresh share a single fetch. */
  private readSource(source: GallerySource): Promise<GalleryItem[]> {
    const running = this.pendingSources.get(source);
    if (running) return running;
    const task = this.fetchSource(source)
      .then(async (items) => {
        this.sources.set(source, { items, fetchedAt: this.now() });
        this.fromDisk.delete(source);
        this.failures.delete(source);
        await this.persist();
        return items;
      })
      .finally(() => this.pendingSources.delete(source));
    this.pendingSources.set(source, task);
    return task;
  }

  private async fetchSource(source: GallerySource): Promise<GalleryItem[]> {
    const byId = new Map<string, GalleryItem>();
    if (source === 'agenticskills') {
      for (const item of parseSitemap(await this.get(`${GALLERY_ORIGIN}/sitemap.xml`))) {
        byId.set(item.id, item);
      }
    } else {
      const pages = await Promise.all(SKILLS_SH_SITEMAPS.map((url) => this.get(url)));
      for (const xml of pages) {
        for (const item of parseSkillsShSitemap(xml)) byId.set(item.id, item);
      }
    }
    this.log.info('gallery catalog loaded', { source, items: byId.size });
    return [...byId.values()];
  }

  private refreshSource(source: GallerySource): void {
    void this.readSource(source).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      this.failures.set(source, `${source}: ${message}`);
      this.log.warn?.('gallery catalog refresh failed', { source, error: message });
    });
  }


  /** One entry, read from its own page (cached). Throws only when the page cannot be read. */
  async detail(id: string): Promise<GalleryDetail> {
    const target = splitId(id);
    if (!target) throw new Error(`unknown gallery id "${id}"`);
    const item = galleryItem(target.kind, target.slug, target.source);
    const key = item.id;
    const cached = this.details.get(key);
    if (cached && this.now() - cached.at < this.detailTtlMs) return cached.value;

    const html = await this.get(item.url);
    const parsed =
      target.source === 'skills.sh'
        ? parseSkillsShPage(html, item)
        : target.kind === 'mcp'
          ? parseMcpPage(html, item)
          : parseSkillPage(html, item);
    const value: GalleryDetail = {
      item,
      name: parsed.name ?? item.name,
      summary: parsed.summary ?? '',
      description: parsed.description ?? '',
      ...parsed,
    };
    // A skill wizard reviews what will land, so the page is read while the entry is fresh.
    if (item.kind === 'skill') await this.attachSkillSource(value);
    if (this.details.size >= MAX_DETAILS) {
      const oldest = [...this.details.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) this.details.delete(oldest[0]);
    }
    this.details.set(key, { at: this.now(), value });
    return value;
  }

  /* ------------------------------------------------------------- resolution */

  /**
   * Fill in `skillUrl` / `skillPreview` for a skill.
   *
   * The wizard has to show what is about to land inside the skills folder, and the probe it
   * costs is cached, so the install that follows reuses the answer instead of repeating it.
   * A preview is a nicety: when the repository cannot be read the entry still works.
   */
  private async attachSkillSource(detail: GalleryDetail): Promise<void> {
    try {
      const url = detail.skillUrl ?? (await this.resolveSkillUrl(detail));
      if (!url) return;
      detail.skillUrl = url;
      const text = (await this.probe(url))?.replace(/\r\n/g, '\n').trim();
      if (!text) return;
      detail.skillPreview =
        text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS).trimEnd()}…` : text;
    } catch {
      // Reported by the install instead, where the user can act on it.
    }
  }

  /** Read a probe URL; `undefined` on any failure, so a miss costs one request and no throw. */
  private async probe(url: string): Promise<string | undefined> {
    try {
      return await this.get(url);
    } catch {
      return undefined;
    }
  }

  /** Whether a URL answers, remembered for the detail TTL so a second pass costs no requests. */
  private async reachable(url: string): Promise<boolean> {
    const cached = this.verified.get(url);
    if (cached && this.now() - cached.at < this.detailTtlMs) return cached.ok;
    const ok = (await this.probe(url)) !== undefined;
    if (this.verified.size >= MAX_REACHABLE) {
      const oldest = [...this.verified.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) this.verified.delete(oldest[0]);
    }
    this.verified.set(url, { at: this.now(), ok });
    return ok;
  }

  /**
   * The raw `SKILL.md` an install can actually read.
   *
   * Resolved lazily, on install only: the ordered candidates come from the page's own recipe,
   * and when none of them answers we ask GitHub for the repo tree and look for the folder that
   * carries the skill — the layout a plain `<slug>/SKILL.md` guess gets wrong.
   */
  async resolveSkillUrls(detail: GalleryDetail): Promise<string[]> {
    const repo = detail.repo;
    if (!repo) return [];
    const files = detail.skillFiles ?? [];
    // A collection links every member file and its recipe adds them all, so no guessing is
    // needed — but each link is verified: a pack page keeps pointing at files its repo has since
    // moved, and the confirmation in front of this install must count what will really land.
    if (files.length > 1) {
      const answers = await Promise.all(files.map((url) => this.reachable(url)));
      return files.filter((_, index) => answers[index]);
    }
    const command = detail.installCommand ?? '';
    const pinned = /\bnpx\s+skills\s+add\s+([^\s"'`]+)/.exec(command)?.[1];
    const name = pinned ? splitRepoTarget(pinned)?.name : undefined;
    const plugin = /\/plugin\s+install\s+([A-Za-z0-9_.-]+)@/.exec(command)?.[1];
    const candidates = [
      ...files,
      ...skillMarkdownUrls(repo, detail.item.slug, {
        ...(detail.skillPath ? { path: detail.skillPath } : {}),
        ...(name ? { name } : {}),
      }),
    ];
    for (const url of candidates) {
      if (await this.probe(url)) return [url];
    }
    if (plugin) {
      const members = await this.skillMembers(repo, plugin);
      if (members.length) return members;
    }
    for (const folder of await this.skillFolders(repo, detail.item.slug)) {
      const url = `https://raw.githubusercontent.com/${repo}/HEAD/${folder}/SKILL.md`;
      if (await this.probe(url)) return [url];
    }
    return [];
  }

  /** The first document `resolveSkillUrls` finds, for callers that only need one. */
  async resolveSkillUrl(detail: GalleryDetail): Promise<string | undefined> {
    return (await this.resolveSkillUrls(detail))[0];
  }

  /**
   * Every path in the repo, cached: the tree API is rate limited (60/h anonymous) while the
   * answer for a repo barely changes, and one install may need it twice.
   */
  private async repoTree(repo: string): Promise<string[]> {
    const cached = this.trees.get(repo);
    if (cached && this.now() - cached.at < this.treeTtlMs) return cached.paths;
    const body = await this.probe(`https://api.github.com/repos/${repo}/git/trees/HEAD?recursive=1`);
    if (!body) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return [];
    }
    const entries = isRecord(parsed) && Array.isArray(parsed.tree) ? parsed.tree : [];
    const paths = entries
      .map((entry) => (isRecord(entry) && typeof entry.path === 'string' ? entry.path : ''))
      .filter(Boolean);
    this.trees.set(repo, { at: this.now(), paths });
    return paths;
  }

  /** The repo's skill documents, minus the ones that are test fixtures. */
  private async skillDocuments(repo: string): Promise<string[]> {
    return (await this.repoTree(repo)).filter(
      (path) => path.endsWith('/SKILL.md') && !/\/(tests?|fixtures|__fixtures__)\//.test(path),
    );
  }

  /**
   * Every `SKILL.md` of a plugin, for the collection entries the site ships as a pack: the
   * page links them one by one, and one that does not is resolved from the repo tree instead.
   */
  private async skillMembers(repo: string, plugin: string): Promise<string[]> {
    const documents = await this.skillDocuments(repo);
    const wanted = plugin.toLowerCase();
    const named = documents.filter((path) => path.toLowerCase().split('/').includes(wanted));
    // `/plugin marketplace add <owner>/<repo>` over a repo that is one pack: the plugin name is
    // no folder, so the repo's own skills are the pack.
    const members = named.length ? named : documents.length > 1 ? documents : [];
    return members.slice(0, 24).map((path) => `https://raw.githubusercontent.com/${repo}/HEAD/${path}`);
  }

  /** Folders in the repo that carry a `SKILL.md`, best match for `slug` first. */
  private async skillFolders(repo: string, slug: string): Promise<string[]> {
    const folders = (await this.skillDocuments(repo)).map((path) => path.slice(0, -'/SKILL.md'.length));
    const want = slug.toLowerCase();
    const rank = (folder: string): number => {
      const base = folder.split('/').pop()?.toLowerCase() ?? '';
      if (base === want) return 0;
      if (base.includes(want) || want.includes(base)) return 1;
      return folders.length === 1 ? 2 : 9;
    };
    return folders
      .map((folder) => [folder, rank(folder)] as [string, number])
      .filter(([, order]) => order < 9)
      .sort((a, b) => a[1] - b[1] || a[0].length - b[0].length)
      .map(([folder]) => folder);
  }
}

/** A cache entry only survives the trip if it still looks like an entry. */
function isGalleryItem(value: unknown): value is GalleryItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<GalleryItem>;
  return (
    typeof item.id === 'string' &&
    typeof item.name === 'string' &&
    (item.kind === 'skill' || item.kind === 'mcp')
  );
}

/**
 * Cut one window out of a filtered list. `total` stays the count before the cut, so the card can
 * say "40 of 3206" without holding the other 3166 rows.
 */
export function pageOf(
  items: GalleryItem[],
  input: GalleryListInput,
): { items: GalleryItem[]; offset: number } {
  const offset = Math.max(0, input.offset ?? 0);
  if (input.limit === undefined) return { items: offset ? items.slice(offset) : items, offset };
  const limit = Math.max(0, input.limit);
  return { items: items.slice(offset, offset + limit), offset };
}

export function filterItems(items: GalleryItem[], input: GalleryListInput): GalleryItem[] {
  const kind = input.kind;
  const query = input.query?.trim().toLowerCase() ?? '';
  return items.filter((item) => {
    if (kind && item.kind !== kind) return false;
    if (input.source && item.source !== input.source) return false;
    if (!query) return true;
    return `${item.name} ${item.slug} ${item.summary ?? ''}`.toLowerCase().includes(query);
  });
}
