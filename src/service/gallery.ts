import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseMcpConfigText } from '../shared/mcpSetup';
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
  /** JSON file remembering the `SKILL.md` URL each install resolved, keyed by gallery item id. */
  resolvedPath?: string;
  /**
   * Asks a model where a skill's `SKILL.md` could sit, used only when neither the recipe's
   * candidates nor the repository listing placed it. The model only proposes: every path it
   * names is probed before one is used, so a wrong answer costs one request.
   */
  suggestPaths?: (request: SkillPathRequest) => Promise<string[]>;
}

/** Why an install found no `SKILL.md`, so a spent quota is not reported as an empty repository. */
export type SkillResolveFailure = 'no-repository' | 'no-document' | 'rate-limited' | 'unreachable';

export interface SkillResolveResult {
  urls: string[];
  /** Set when `urls` is empty: looking failed, or nothing was there to find. */
  failure?: SkillResolveFailure;
}

/** What a resolution may do beyond looking: only an install lets a model name paths. */
export interface SkillResolveOptions {
  /**
   * Ask the configured model for candidate paths when nothing else placed the file. Off by
   * default: a detail sheet opening on a skill is not worth a model call, an install is.
   */
  suggest?: boolean;
}

/** What the resolver tells a model when it asks where a skill's `SKILL.md` could be. */
export interface SkillPathRequest {
  /** `<owner>/<repo>`. */
  repo: string;
  slug: string;
  /** The skill name the page's recipe pins, when it pins one. */
  name?: string;
  installCommand?: string;
  pageUrl?: string;
  /** URLs already probed and rejected, so the answer does not repeat them. */
  tried: string[];
}

/** How many paths a model may propose: each one costs a request to check. */
const SUGGESTED_PATHS_MAX = 5;

/** A response the gallery could not read, carrying the status so a quota error can be named. */
class GalleryHttpError extends Error {
  constructor(
    readonly status: number,
    url: string,
  ) {
    super(`gallery responded ${status} for ${url}`);
  }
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
 * Delegates to the shared reader, so the wizard, the chat tool and the gallery all accept the
 * same shapes: `stdio` (command/args/env) and `http` (url) servers only.
 */
export function parseMcpSnippet(code: string): GalleryMcpConfig | undefined {
  const first = parseMcpConfigText(code).servers[0];
  if (!first) return undefined;
  const { transport, command, args, url, env } = first.config;
  return {
    transport,
    ...(command ? { command } : {}),
    ...(args?.length ? { args } : {}),
    ...(url ? { url } : {}),
    ...(env ? { env } : {}),
  };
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
  resolveSkill(detail: GalleryDetail, options?: SkillResolveOptions): Promise<SkillResolveResult>;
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
  /** Item id -> the `SKILL.md` URL that last answered, kept across runs in a JSON file. */
  private readonly resolved = new Map<string, string>();
  private readonly resolvedPath: string | undefined;
  private readonly suggestPaths: ((request: SkillPathRequest) => Promise<string[]>) | undefined;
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
    if (!response.ok) throw new GalleryHttpError(response.status, url);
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
    const answer = await this.read(url);
    return answer.ok ? answer.body : undefined;
  }

  /**
   * A probe that keeps the status: a `403` from the tree API is its hourly quota, not an empty
   * repository, and the two must not read the same in front of the user.
   */

  private async read(
    url: string,
  ): Promise<{ ok: true; body: string } | { ok: false; status?: number }> {
    try {
      return { ok: true, body: await this.get(url) };
    } catch (error) {
      return error instanceof GalleryHttpError
        ? { ok: false, status: error.status }
        : { ok: false };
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
   * The raw `SKILL.md` an install can actually read, and — when nothing was found — why.
   *
   * Resolved lazily, on install only: the candidates come from the URL that answered last time
   * and from the page's own recipe, then from the repository listing for the folders a plain
   * `<slug>/SKILL.md` guess gets wrong, and — when the caller allows it — from a model that
   * names candidate paths. A model answer is only a hint: every path it names is probed before it
   * is used. A failure to look (a spent GitHub quota, no network) is reported as such rather
   * than as an absent `SKILL.md`.
   */

  async resolveSkill(
    detail: GalleryDetail,
    options: SkillResolveOptions = {},
  ): Promise<SkillResolveResult> {
    const repo = detail.repo;
    if (!repo) return { urls: [], failure: 'no-repository' };
    const files = detail.skillFiles ?? [];
    // A collection links every member file and its recipe adds them all, so no guessing is
    // needed — but each link is verified: a pack page keeps pointing at files its repo has since
    // moved, and the confirmation in front of this install must count what will really land.
    if (files.length > 1) {
      const answers = await Promise.all(files.map((url) => this.reachable(url)));
      return { urls: files.filter((_, index) => answers[index]) };
    }
    const command = detail.installCommand ?? '';
    const pinned = /\bnpx\s+skills\s+add\s+([^\s"'`]+)/.exec(command)?.[1];
    const name = pinned ? splitRepoTarget(pinned)?.name : undefined;
    const plugin = /\/plugin\s+install\s+([A-Za-z0-9_.-]+)@/.exec(command)?.[1];
    // The URL a detail sheet already resolved goes first: it is the freshest answer, and a row
    // that carries one is resolved without a single guess. The URL that answered last time
    // follows it — rediscovering a path that is known to work must not be the only way back to
    // it. Either may repeat a linked file, so the list is deduped before it is walked.
    const remembered = this.resolved.get(detail.item.id);
    const candidates = [
      ...new Set([
        ...(detail.skillUrl ? [detail.skillUrl] : []),
        ...(remembered ? [remembered] : []),
        ...files,
        ...skillMarkdownUrls(repo, detail.item.slug, {
          ...(detail.skillPath ? { path: detail.skillPath } : {}),
          ...(name ? { name } : {}),
        }),
      ]),
    ];
    const tried: string[] = [];
    for (const url of candidates) {
      tried.push(url);
      if (await this.probe(url)) return this.found(detail.item.id, url);
    }
    const tree = await this.repoTree(repo);
    if (plugin) {
      const members = skillMembersOf(tree.paths, repo, plugin);
      if (members.length) return { urls: members };
    }
    for (const folder of skillFoldersOf(tree.paths, detail.item.slug)) {
      const url = `https://raw.githubusercontent.com/${repo}/HEAD/${folder}/SKILL.md`;
      tried.push(url);
      if (await this.probe(url)) return this.found(detail.item.id, url);
    }
    const guessed = options.suggest
      ? await this.suggestedSkillUrls({
          repo,
          slug: detail.item.slug,
          name,
          installCommand: command,
          pageUrl: detail.item.url,
          tried,
        })
      : [];
    for (const url of guessed) {
      if (await this.probe(url)) return this.found(detail.item.id, url);
    }
    if (tree.paths.length) return { urls: [], failure: 'no-document' };
    return { urls: [], failure: tree.failure ?? 'no-document' };
  }

  async resolveSkillUrls(detail: GalleryDetail): Promise<string[]> {
    return (await this.resolveSkill(detail)).urls;
  }

  /** A URL that answered: remembered on disk, so no later quota can unlearn it. */
  private found(id: string, url: string): SkillResolveResult {
    this.remember(id, url);
    return { urls: [url] };
  }

  /**
   * Candidate URLs a model proposed, normalized, deduplicated against what was already probed
   * and capped. A model failure is a miss, never an install failure: the deterministic
   * candidates were already tried and lost.
   */
  private async suggestedSkillUrls(request: SkillPathRequest): Promise<string[]> {
    if (!this.suggestPaths) return [];
    let proposed: unknown;
    try {
      proposed = await this.suggestPaths(request);
    } catch (error) {
      this.log.warn?.('skill path suggestion failed', {
        repo: request.repo,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
    const seen = new Set(request.tried);
    return (Array.isArray(proposed) ? proposed : [])
      .map((path) => repoRelative(String(path)))
      .filter((path): path is string => Boolean(path))
      .map((path) => `https://raw.githubusercontent.com/${request.repo}/HEAD/${path}`)
      .filter((url) => !seen.has(url))
      .slice(0, SUGGESTED_PATHS_MAX);
  }

  /**
   * Keep a resolved URL in a small JSON file: an install that needed the listing (or a model) to
   * place the file must not need it again, and a quota spent later in the day must not forget it.
   */
  private remember(id: string, url: string): void {
    if (this.resolved.get(id) === url) return;
    this.resolved.set(id, url);
    if (!this.resolvedPath) return;
    try {
      mkdirSync(dirname(this.resolvedPath), { recursive: true });
      writeFileSync(
        this.resolvedPath,
        `${JSON.stringify(Object.fromEntries(this.resolved), null, 2)}\n`,
        'utf8',
      );
    } catch (error) {
      this.log.warn?.('could not persist a resolved skill path', {
        path: this.resolvedPath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** The first document `resolveSkillUrls` finds, for callers that only need one. */

  async resolveSkillUrl(detail: GalleryDetail): Promise<string | undefined> {
    return (await this.resolveSkillUrls(detail))[0];
  }

  /**
   * Every path in the repo, cached: the tree API is rate limited (60/h anonymous) while the
   * answer for a repo barely changes, and one install may need it twice.
   */

  private async repoTree(
    repo: string,
  ): Promise<{ paths: string[]; failure?: SkillResolveFailure }> {
    const cached = this.trees.get(repo);
    if (cached && this.now() - cached.at < this.treeTtlMs) return { paths: cached.paths };
    let failure: SkillResolveFailure = 'unreachable';
    // GitHub first, then ungh.cc: the mirror needs no token and carries no quota, so a spent
    // GitHub limit costs one extra request instead of the install. The first real reason sticks.
    for (const source of [githubTreeUrl(repo), unghTreeUrl(repo)]) {
      const answer = await this.read(source);
      const paths = answer.ok ? treePathsOf(answer.body) : undefined;
      if (paths) {
        if (paths.length) this.trees.set(repo, { at: this.now(), paths });
        return paths.length ? { paths } : { paths, failure: 'no-document' };
      }
      const reason = answer.ok ? 'unreachable' : treeFailureOf(answer.status);
      if (failure === 'unreachable') failure = reason;
    }
    return { paths: [], failure };
  }

  constructor(private readonly log: GalleryLog, options: GalleryOptions = {}) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.detailTtlMs = options.detailTtlMs ?? DETAIL_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
    this.treeTtlMs = options.treeTtlMs ?? DETAIL_TTL_MS;
    this.resolvedPath = options.resolvedPath;
    this.suggestPaths = options.suggestPaths;
    for (const [id, url] of Object.entries(loadResolved(options.resolvedPath))) {
      this.resolved.set(id, url);
    }
  }
}

/* ------------------------------------------------------- repository listing */

/** The GitHub tree API: one request per repository, 60 an hour anonymous. */
function githubTreeUrl(repo: string): string {
  return `https://api.github.com/repos/${repo}/git/trees/HEAD?recursive=1`;
}

/** ungh.cc's listing of the same repository: no token, no quota, so a spent limit is not fatal. */
function unghTreeUrl(repo: string): string {
  return `https://ungh.cc/repos/${repo}/files/HEAD`;
}

/** A listing that answered `403`/`429` means the hourly quota is spent, not an empty repo. */
function treeFailureOf(status: number | undefined): SkillResolveFailure {
  if (status === 403 || status === 429) return 'rate-limited';
  if (status === 404 || status === 409) return 'no-document';
  return 'unreachable';
}

/** Every path a listing names, in either API's shape (`tree[].path` and `files[].path`). */
export function treePathsOf(body: string): string[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const entries = Array.isArray(parsed.tree)
    ? parsed.tree
    : Array.isArray(parsed.files)
      ? parsed.files
      : undefined;
  if (!entries) return undefined;
  return entries
    .map((entry) => (isRecord(entry) && typeof entry.path === 'string' ? entry.path : ''))
    .filter(Boolean);
}

/* ------------------------------------------------------------- skill files */

/** The repository's `SKILL.md` files, minus the ones a test or fixture folder carries. */
export function skillDocumentsOf(paths: string[]): string[] {
  return paths.filter(
    (path) =>
      (path === 'SKILL.md' || path.endsWith('/SKILL.md')) &&
      !/\/(tests?|fixtures|__fixtures__)\//.test(path),
  );
}

/**
 * Every `SKILL.md` of a plugin, for the collection entries the site ships as a pack: the page
 * links them one by one, and one that does not is resolved from the repository listing instead.
 */
export function skillMembersOf(paths: string[], repo: string, plugin: string): string[] {
  const documents = skillDocumentsOf(paths);
  const wanted = plugin.toLowerCase();
  const named = documents.filter((path) => path.toLowerCase().split('/').includes(wanted));
  // `/plugin marketplace add <owner>/<repo>` over a repo that is one pack: the plugin name is
  // no folder, so the repo's own skills are the pack.
  const members = named.length ? named : documents.length > 1 ? documents : [];
  return members
    .slice(0, 24)
    .map((path) => `https://raw.githubusercontent.com/${repo}/HEAD/${path}`);
}

/** Folders in the repository that carry a `SKILL.md`, best match for `slug` first. */
export function skillFoldersOf(paths: string[], slug: string): string[] {
  const folders = skillDocumentsOf(paths)
    .filter((path) => path !== 'SKILL.md')
    .map((path) => path.slice(0, -'/SKILL.md'.length));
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

/* -------------------------------------------------------- resolved URL cache */

/** The paths a model named, from JSON or from prose. Only ever a hint: the resolver probes them. */
export function parseSkillPathSuggestions(text: string): string[] {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed)?.[1] ?? trimmed;
  try {
    const parsed: unknown = JSON.parse(fenced);
    const list = isRecord(parsed)
      ? Array.isArray(parsed.paths)
        ? parsed.paths
        : Array.isArray(parsed.files)
          ? parsed.files
          : []
      : Array.isArray(parsed)
        ? parsed
        : [];
    const paths = list.filter(
      (entry): entry is string => typeof entry === 'string' && entry.length > 0,
    );
    if (paths.length) return paths.slice(0, SUGGESTED_PATHS_MAX);
  } catch {
    // A model that answered in prose still names paths; keep the ones that end in `SKILL.md`.
  }
  return (trimmed.match(/[A-Za-z0-9_./-]*SKILL\.md/g) ?? []).slice(0, SUGGESTED_PATHS_MAX);
}

/** The remembered `SKILL.md` URLs; a missing or unreadable file is an empty cache, no error. */
function loadResolved(path: string | undefined): Record<string, string> {
  if (!path) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(parsed)) return {};
    const entries = Object.entries(parsed).filter(
      (pair): pair is [string, string] =>
        typeof pair[1] === 'string' && /^https:\/\//.test(pair[1]),
    );
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
}
