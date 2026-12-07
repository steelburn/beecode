import type {
  GalleryDetail,
  GalleryItem,
  GalleryKind,
  GalleryListResult,
  GalleryMcpConfig,
  GallerySource,
} from '../shared/protocol';

/**
 * The pure half of the skill gallery: filtering and paging, the recipe and preview helpers,
 * and the resolver that turns an entry's GitHub repository into the `SKILL.md` URLs an
 * install reads.
 *
 * Nothing here talks to agenticskills.io or skills.sh. The catalog now comes from the
 * published snapshot (see `gallerySnapshot.ts`), and the snapshot's rows carry the recipe —
 * repository, install command, skill path — so the only network this module reaches is
 * GitHub: the tree that locates the skill folders, and the raw files an install needs.
 */


const DETAIL_TTL_MS = 30 * 60_000;
/** Bumped when the on-disk catalog shape changes: an older file is ignored, not migrated. */

const FETCH_TIMEOUT_MS = 8_000;

/** Verified-URL answers kept around, so a `SKILL.md` probe survives the confirm round trip. */
const MAX_REACHABLE = 400;

const USER_AGENT = 'beeCode-gallery/1.0 (+https://github.com/steelburn/beecode)';
/** Characters of `SKILL.md` kept as a preview, so a review step has something to read. */
const PREVIEW_CHARS = 900;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  nbsp: ' ',
  quot: '"',
};

/** Decode the HTML entities the gallery pages use inside text and `code` blocks. */

export interface GalleryOptions {
  /** Injected for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
  now?: () => number;
  catalogTtlMs?: number;
  detailTtlMs?: number;
  /** How long a repository tree is trusted before the resolver reads it again. */
  treeTtlMs?: number;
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

/** `generate-lut` → `Generate LUT`-ish; the detail page refines it when one is read. */
export function deriveName(slug: string): string {
  const words = slug.split(/[-_.]+/).filter(Boolean);
  if (!words.length) return slug;
  return words
    .map((word) => (word.length <= 2 ? word.toUpperCase() : word[0].toUpperCase() + word.slice(1)))
    .join(' ');
}

/** The canonical page for one entry. */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Turn a copy-pastable `{"mcpServers": {...}}` snippet into one server definition.
 * Only `stdio` (command/args/env) and `http` (url) servers can be adopted.
 */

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

/** `... --skill <name>` → `<name>`; the recipe-pinned `@name` form answers otherwise. */
export function skillNameFromInstallCommand(command: string | undefined): string | undefined {
  if (!command) return undefined;
  const flagged = /--skill\s+([A-Za-z0-9_.-]+)/.exec(command);
  if (flagged) return flagged[1];
  const pinned = /npx\s+skills\s+add\s+[^\s@]+@([A-Za-z0-9_.-]+)/.exec(command);
  return pinned ? pinned[1] : undefined;
}

/** Where the raw `SKILL.md` of a listed skill lives, when the page names its repo. */

/** Where the raw `SKILL.md` of a listed skill lives, when the page names its repo. */
export function skillMarkdownUrl(repo: string | undefined, slug: string): string | undefined {
  if (!repo) return undefined;
  return `https://raw.githubusercontent.com/${repo}/HEAD/${slug}/SKILL.md`;
}

/** `owner/repo`, plus the `@name` a recipe pins when it pins one. */

/** `owner/repo`, plus the `@name` a recipe pins when it pins one. */
function splitRepoTarget(target: string): { repo: string; name?: string } | undefined {
  const match = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:@([A-Za-z0-9_.-]+))?$/.exec(target.trim());
  if (!match) return undefined;
  return { repo: match[1], ...(match[2] ? { name: match[2] } : {}) };
}

/** A path from a page recipe, when it is repo-relative (`skills/foo`, not `/tmp/x/skills/foo`). */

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

/**
 * What the catalog needs of a resolver, so a test can hand it a fake.
 *
 * Keyed on behaviour rather than on the class, which keeps the snapshot free of any network
 * of its own.
 */
export interface SkillFileResolver {
  resolveSkillUrls(detail: GalleryDetail): Promise<string[]>;
  resolveSkillUrl(detail: GalleryDetail): Promise<string | undefined>;
  attachSkillSource(detail: GalleryDetail): Promise<void>;
}

/**
 * Resolves an entry to the files a skill install reads.
 *
 * A snapshot row names a repository and an install command but rarely the folder the skill
 * lives in, so the repository tree is fetched once (and cached), the SKILL.md files are
 * collected from it, and only a URL that answers is offered — a 404 in an install recipe is
 * worse than no recipe at all.
 */
export class SkillResolver {
  /** Details resolved this run, and the trees and reachability answers they relied on. */
  private readonly trees = new Map<string, { at: number; paths: string[] }>();
  private readonly verified = new Map<string, { at: number; ok: boolean }>();
  private readonly treeTtlMs: number;

  private readonly fetchImpl: typeof fetch;

  private readonly now: () => number;

  private readonly detailTtlMs: number;

  private readonly timeoutMs: number;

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

  /** Fills `skillUrl` and a short `skillPreview` from the repository, so a sheet shows the file. */
  async attachSkillSource(detail: GalleryDetail): Promise<void> {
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

  constructor(private readonly log: GalleryLog, options: GalleryOptions = {}) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.detailTtlMs = options.detailTtlMs ?? DETAIL_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
    this.treeTtlMs = options.treeTtlMs ?? DETAIL_TTL_MS;
  }
}
