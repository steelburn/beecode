import type {
  GalleryDetail,
  GalleryItem,
  GalleryKind,
  GalleryListResult,
  GalleryMcpConfig,
} from '../shared/protocol';

/**
 * Catalog client for `https://agenticskills.io` — the MCP & Skills gallery.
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
const FETCH_TIMEOUT_MS = 8_000;
const MAX_DETAILS = 200;
const USER_AGENT = 'beeCode-gallery/1.0 (+https://github.com/steelburn/beecode)';

export interface GalleryOptions {
  /** Injected for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
  now?: () => number;
  catalogTtlMs?: number;
  detailTtlMs?: number;
  timeoutMs?: number;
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
    items.push({ id, kind, slug, name: deriveName(slug), url: galleryUrl(kind, slug) });
  }
  return items;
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
  const container = isRecord(parsed.mcpServers) ? parsed.mcpServers : parsed;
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

/** `npx skills add <owner>/<repo>@<slug>` → `owner/repo`. */
export function repoFromInstallCommand(command: string | undefined): string | undefined {
  if (!command) return undefined;
  const match = /npx\s+skills\s+add\s+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/.exec(command);
  return match ? match[1] : undefined;
}

/** Where the raw `SKILL.md` of a listed skill lives, when the page names its repo. */
export function skillMarkdownUrl(repo: string | undefined, slug: string): string | undefined {
  if (!repo) return undefined;
  return `https://raw.githubusercontent.com/${repo}/HEAD/${slug}/SKILL.md`;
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
  const instruction = codeBlocks(html).find((block) => /\bnpx\s+skills\s+add\b/.test(block));
  const installCommand = instruction
    ? (/\bnpx\s+skills\s+add\s+[^\s"'`]+/.exec(instruction)?.[0] ?? undefined)
    : undefined;
  const repo = repoFromInstallCommand(installCommand);
  const description =
    metaContent(html, 'og:description') ?? metaContent(html, 'description') ?? '';
  return {
    name: name ?? item.name,
    summary: summarize(description),
    description,
    ...(author ? { author } : {}),
    ...(installCommand ? { installCommand } : {}),
    ...(repo ? { repo } : {}),
    ...(skillMarkdownUrl(repo, item.slug) ? { skillUrl: skillMarkdownUrl(repo, item.slug) } : {}),
  };
}

/** Everything one MCP server page tells us, including its config when it has one. */
export function parseMcpPage(html: string, item: GalleryItem): Partial<GalleryDetail> {
  const title = pageTitle(html);
  const { name } = titleParts(title);
  const description =
    metaContent(html, 'og:description') ?? metaContent(html, 'description') ?? '';
  const snippet = codeBlocks(html).find((block) => /"mcpServers"\s*:/.test(block));
  const mcp = snippet ? parseMcpSnippet(snippet) : undefined;
  return {
    name: name ?? item.name,
    summary: summarize(description),
    description,
    ...(mcp ? { mcp } : {}),
  };
}

/** Keeps `[<n>]`-style list keys and blank summaries out of the UI. */
function splitId(id: string): { kind: GalleryKind; slug: string } | undefined {
  const match = /^(skill|mcp):(.+)$/.exec(id.trim());
  if (!match) return undefined;
  return { kind: match[1] as GalleryKind, slug: match[2] };
}

/* ------------------------------------------------------------------- client */

export class Gallery {
  private catalog?: { items: GalleryItem[]; fetchedAt: number };
  private pending?: Promise<GalleryItem[]>;
  private readonly details = new Map<string, { at: number; value: GalleryDetail }>();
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
  }

  private async get(url: string): Promise<string> {
    const response = await this.fetchImpl(url, {
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xml;q=0.9,*/*;q=0.8' },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) throw new Error(`gallery responded ${response.status} for ${url}`);
    return await response.text();
  }

  /** The catalog, filtered. Never throws: a failed refresh serves the last good copy. */
  async list(input: { query?: string; kind?: GalleryKind } = {}): Promise<GalleryListResult> {
    const now = this.now();
    const fresh = this.catalog && now - this.catalog.fetchedAt < this.catalogTtlMs;
    if (!fresh) {
      try {
        this.pending ??= this.get(`${GALLERY_ORIGIN}/sitemap.xml`).then((xml) => {
          const items = parseSitemap(xml);
          this.catalog = { items, fetchedAt: this.now() };
          this.log.info('gallery catalog loaded', { items: items.length });
          return items;
        });
        await this.pending;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.log.warn?.('gallery catalog refresh failed', { error: message });
        const items = this.catalog?.items ?? [];
        return {
          items: filterItems(items, input),
          fetchedAt: new Date(this.catalog?.fetchedAt ?? now).toISOString(),
          stale: Boolean(this.catalog),
          error: message,
        };
      } finally {
        this.pending = undefined;
      }
    }
    const items = this.catalog?.items ?? [];
    return { items: filterItems(items, input), fetchedAt: new Date(this.catalog?.fetchedAt ?? now).toISOString() };
  }

  /** One entry, read from its own page (cached). Throws only when the page cannot be read. */
  async detail(id: string): Promise<GalleryDetail> {
    const target = splitId(id);
    if (!target) throw new Error(`unknown gallery id "${id}"`);
    const key = `${target.kind}:${target.slug}`;
    const cached = this.details.get(key);
    if (cached && this.now() - cached.at < this.detailTtlMs) return cached.value;

    const item: GalleryItem = {
      id: key,
      kind: target.kind,
      slug: target.slug,
      name: deriveName(target.slug),
      url: galleryUrl(target.kind, target.slug),
    };
    const html = await this.get(item.url);
    const parsed = target.kind === 'mcp' ? parseMcpPage(html, item) : parseSkillPage(html, item);
    const value: GalleryDetail = {
      item,
      name: parsed.name ?? item.name,
      summary: parsed.summary ?? '',
      description: parsed.description ?? '',
      ...parsed,
    };
    if (this.details.size >= MAX_DETAILS) {
      const oldest = [...this.details.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) this.details.delete(oldest[0]);
    }
    this.details.set(key, { at: this.now(), value });
    return value;
  }
}

function filterItems(items: GalleryItem[], input: { query?: string; kind?: GalleryKind }): GalleryItem[] {
  const kind = input.kind;
  const query = input.query?.trim().toLowerCase() ?? '';
  return items.filter((item) => {
    if (kind && item.kind !== kind) return false;
    if (!query) return true;
    return `${item.name} ${item.slug} ${item.summary ?? ''}`.toLowerCase().includes(query);
  });
}
