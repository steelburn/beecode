import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  GalleryCategory,
  GalleryDetail,
  GalleryItem,
  GalleryListResult,
  GalleryMcpConfig,
  GalleryProgress,
} from '../shared/protocol';
import {
  SkillResolver,
  filterItems,
  type SkillFileResolver,
  type SkillResolveOptions,
  type SkillResolveResult,
  pageOf,
  type GalleryListInput,
  type GalleryLog,
} from './gallery';

/** Where the published snapshot lives; `BEECODE_GALLERY_SNAPSHOT_URL` or the config overrides it. */
export const DEFAULT_SNAPSHOT_ORIGIN = 'https://steelburn.github.io/ai-skill-gallery';

/** The one bucket that carries an entry's recipe rather than only the row it is listed by. */
const CATALOG_FILE = 'catalog.json';
const CATALOG_LABEL = 'the catalog';

/** A resolver built without a log still has to answer; its warnings go nowhere. */
const QUIET_LOG: GalleryLog = { info: () => {}, warn: () => {} };

/**
 * Gallery client for a pre-built `ai-skill-gallery` snapshot.
 *
 * The two sites the catalog is built from are never read: this client reads only the snapshot, and
 * `./gallery` resolves the `SKILL.md` an install needs from the repository on GitHub. The snapshot
 * is split so that opening the gallery costs one small request rather than a whole harvest:
 *
 *   `/v1/manifest.json`          ids, counts, ttl and the byte size of every other file
 *   `/v1/categories.json`        the chips: id, label, how many entries each holds (~2 kB)
 *   `/v1/categories/<id>.json`   one bucket's rows (~0.1–1.4 MB), the browse path
 *   `/v1/index.json`             every row (8.6 MB), for the "all" bucket
 *   `/v1/mcp.json`               every MCP entry with its server definition (100 kB)
 *   `/v1/catalog.json`           the same rows with their install recipe (23 MB), opened only
 *                                when an entry is opened, then kept on disk
 *
 * So a category paints in one small request and the manifest's byte counts make the wait
 * measurable: the card shows a bar instead of a spinner. Copies are kept on disk per bucket, so
 * a restart costs no traffic at all.
 *
 * A browse row carries no install recipe, so opening an entry reads the catalog bucket — once per
 * snapshot, since it is cached beside the others. Which files inside the repository hold the
 * skill is the one thing no snapshot can know; the resolver reads that from GitHub.
 */

/** The bucket that means "every entry"; served from `/v1/index.json`. */
const ALL = 'all';
/** Full MCP entries with their server definitions; read on demand, never for browsing. */
const MCP_SCOPE = 'mcp';
/** Bumped when the on-disk cache shape changes: an older file is ignored, not migrated. */
const CACHE_VERSION = 2;
const DEFAULT_TTL_MS = 15 * 60_000;
const DEFAULT_TIMEOUT_MS = 30_000;
/** Progress is pushed at most this often, so a fast link does not flood the renderer. */
const PROGRESS_STEP_MS = 120;

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/** One file of the snapshot, as the manifest describes it. */
export interface SnapshotManifestFile {
  path: string;
  bytes?: number;
  sha256?: string;
}

/** The snapshot's own table of contents. */
export interface SnapshotManifest {
  schema: string;
  schemaVersion: number;
  snapshotId: string;
  generatedAt: string;
  etag?: string;
  ttlSeconds?: number;
  counts?: {
    total?: number;
    skill?: number;
    mcp?: number;
    byCategory?: Record<string, number>;
  };
  files?: SnapshotManifestFile[];
}

/**
 * One entry exactly as the snapshot carries it: the harvest already read the upstream page, so
 * these fields *are* the detail view. Opening a row fetches nothing.
 */
export interface SnapshotItem extends GalleryItem {
  description?: string;
  author?: string;
  repo?: string;
  installCommand?: string;
  /** Path of the skill inside `repo`, when the page's recipe named one. */
  skillPath?: string;
  skillName?: string;
  /** `SKILL.md` files a collection installs, when the page listed them. */
  skillFiles?: string[];
  skillUrl?: string;
  skillPreview?: string;
  /** Which bucket the entry sits in. */
  category?: string;
  /** The installer commands the upstream page printed. */
  commands?: string[];
  tags?: string[];
  mcp?: GalleryMcpConfig;
}

/** The surface both gallery clients offer; `service.ts` depends only on this. */
export interface GalleryCatalog {
  list(input?: GalleryListInput): Promise<GalleryListResult>;
  detail(id: string): Promise<GalleryDetail>;
  resolveSkill(detail: GalleryDetail, options?: SkillResolveOptions): Promise<SkillResolveResult>;
  resolveSkillUrls(detail: GalleryDetail): Promise<string[]>;
  resolveSkillUrl(detail: GalleryDetail): Promise<string | undefined>;
}

export interface SnapshotGalleryOptions {
  /** Snapshot origin, e.g. `https://gallery.example`; a trailing slash is tolerated. */
  origin: string;
  /** JSON file the cache is rooted at; the buckets live in `gallery-snapshot/` beside it. */
  cachePath: string;
  /** Injected for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
  now?: () => number;
  log?: GalleryLog;
  timeoutMs?: number;
  /** Freshness window when the manifest does not state one. */
  ttlMs?: number;
  /** Called while a file downloads, so the card can paint a bar. */
  onProgress?: (progress: GalleryProgress) => void;
  /**
   * The client that turns an entry into the `SKILL.md` files an install reads. It talks to
   * GitHub only: the two sites the snapshot was built from are never contacted.
   */
  resolver?: SkillFileResolver;
}

export class SnapshotGalleryCatalog implements GalleryCatalog {
  private readonly origin: string;
  private readonly cacheDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly log?: GalleryLog;
  private readonly timeoutMs: number;
  private readonly resolver: SkillFileResolver;
  private readonly onProgress?: (progress: GalleryProgress) => void;
  private ttlMs: number;

  private manifest?: SnapshotManifest;
  private snapshotId = '';
  /** The catalog behind the browse rows, indexed by id once it has been read. */
  private catalogIndex?: Map<string, SnapshotItem>;
  private catalogLoad?: Promise<Map<string, SnapshotItem>>;
  private failure?: string;

  private categories: GalleryCategory[] = [];
  private categoriesAt = 0;
  private categoriesSnapshot = '';
  private categoriesLoad?: Promise<void>;

  /** Loaded buckets, by scope: `all`, `mcp` or a category id. */
  private readonly buckets = new Map<string, SnapshotItem[]>();
  private readonly bucketsAt = new Map<string, number>();
  private readonly loading = new Map<string, Promise<SnapshotItem[]>>();
  /** Scope names whose rows came from the disk rather than from this run's fetch. */
  private readonly fromDisk = new Set<string>();
  private readonly rows = new Map<string, SnapshotItem>();

  constructor(options: SnapshotGalleryOptions) {
    this.origin = (options.origin ?? '').trim().replace(/\/+$/, '');
    this.cacheDir = join(dirname(options.cachePath), 'gallery-snapshot');
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.log = options.log;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.resolver =
      options.resolver ??
      new SkillResolver(options.log ?? QUIET_LOG, { fetch: options.fetch, now: options.now });
    this.onProgress = options.onProgress;
  }

  /** Which snapshot the loaded rows came from, and which buckets are in memory. */
  get snapshot(): { origin: string; id: string; categories: number; buckets: string[] } {
    return {
      origin: this.origin,
      id: this.snapshotId,
      categories: this.categories.length,
      buckets: [...this.buckets.keys()],
    };
  }

  async list(input: GalleryListInput = {}): Promise<GalleryListResult> {
    const scope = (input.category ?? '').trim() || ALL;
    const force = input.refresh === true;
    try {
      const categories = await this.ensureCategories(force);
      const bucket = await this.bucket(scope, force);
      const filtered = filterItems(bucket, input);
      const window = pageOf(filtered, input);
      return {
        source: input.source,
        cached: this.fromDisk.has(scope),
        items: window.items,
        total: filtered.length,
        offset: window.offset,
        category: scope,
        categories,
        fetchedAt: new Date(this.bucketsAt.get(scope) ?? this.now()).toISOString(),
        stale: this.failure !== undefined,
      };
    } catch (error) {
      this.failure = message(error);
      this.log?.warn?.('gallery snapshot unavailable', { error: this.failure });
      throw error;
    }
  }

  async detail(id: string): Promise<GalleryDetail> {
    const row = (await this.find(id)) ?? (await this.catalog()).get(id);
    if (!row) {
      throw new Error(`gallery entry ${id} is not in snapshot ${this.snapshotId || '(none)'}`);
    }
    const detail = this.toDetail(await this.enrich(row));
    await this.resolver.attachSkillSource(detail);
    return detail;
  }

  /**
   * The `SKILL.md` files an install can read.
   *
   * The snapshot names the repository and the install command, but which files sit in that
   * repository is the one thing it cannot know, so the resolver reads the repository tree —
   * GitHub, cached per repository — and offers only the URLs that answer. The sites the
   * snapshot was built from are never read.
   */
  async resolveSkill(
    detail: GalleryDetail,
    options?: SkillResolveOptions,
  ): Promise<SkillResolveResult> {
    return await this.resolver.resolveSkill(detail, options);
  }

  async resolveSkillUrls(detail: GalleryDetail): Promise<string[]> {
    return await this.resolver.resolveSkillUrls(detail);
  }

  async resolveSkillUrl(detail: GalleryDetail): Promise<string | undefined> {
    return await this.resolver.resolveSkillUrl(detail);
  }

  /* --------------------------------------------------------------- buckets */

  /** The rows of one bucket: memory, then disk, then one request per scope at a time. */
  private async bucket(scope: string, force = false): Promise<SnapshotItem[]> {
    const loaded = this.buckets.get(scope);
    if (loaded && !force) return loaded;
    const pending = this.loading.get(scope);
    if (pending && !force) return await pending;
    const run = this.loadBucket(scope, force).finally(() => {
      this.loading.delete(scope);
    });
    this.loading.set(scope, run);
    return await run;
  }

  private async loadBucket(scope: string, force: boolean): Promise<SnapshotItem[]> {
    if (!this.origin) throw new Error('no gallery snapshot origin is configured');
    // Disk first: a category the user already browsed costs no request at all.
    if (!force) {
      const cached = await this.readCache<SnapshotItem[]>(cacheFile(scope));
      if (cached && cached.value.length) {
        this.fromDisk.add(scope);
        return this.apply(scope, cached.value, cached.fetchedAt);
      }
    }
    const path = bucketPath(scope);
    const text = await this.download(path, scope, labelOf(scope, this.categories), fileBytes(this.manifest, path));
    const items = parseItems((JSON.parse(text) as { items?: unknown }).items);
    if (!items.length) throw new Error(`snapshot bucket ${scope} carries no entries`);
    this.fromDisk.delete(scope);
    const at = this.now();
    const rows = this.apply(scope, items, at);
    void this.writeCache(cacheFile(scope), rows, at).catch((error: unknown) => {
      this.log?.warn?.('gallery snapshot cache write failed', { scope, error: message(error) });
    });
    return rows;
  }

  /** Sort one bucket once and remember every row in it, so a detail read needs no lookup file. */
  private apply(scope: string, items: SnapshotItem[], at: number): SnapshotItem[] {
    const rows = [...items].sort((a, b) => collator.compare(a.name, b.name));
    this.buckets.set(scope, rows);
    this.bucketsAt.set(scope, at);
    for (const row of rows) this.rows.set(row.id, row);
    return rows;
  }

  /** A row that was never listed on this run: one full index read answers it. */
  private async find(id: string): Promise<SnapshotItem | undefined> {
    const known = this.rows.get(id);
    if (known) return known;
    try {
      await this.bucket(ALL);
    } catch (error) {
      this.log?.warn?.('gallery snapshot index unavailable', { error: message(error) });
      return undefined;
    }
    return this.rows.get(id);
  }

  /** MCP rows keep their server definition in `mcp.json`, which browse never reads. */
  /**
   * The recipe behind a browse row.
   *
   * A bucket carries only what a row is listed by — name, summary, category — so the
   * repository, install command and file list come from the snapshot's own catalog. One file
   * serves the whole snapshot, which is why it is read when an entry is opened and then kept
   * on disk instead of being fetched together with every bucket.
   */
  private async enrich(row: SnapshotItem): Promise<SnapshotItem> {
    const merged = (await this.withRecipe(row)) ?? row;
    if (merged.kind !== 'mcp' || merged.mcp) return merged;
    try {
      const entries = await this.bucket(MCP_SCOPE);
      return entries.find((entry) => entry.id === row.id) ?? merged;
    } catch (error) {
      this.log?.warn?.('gallery mcp definitions unavailable', { error: message(error) });
      return merged;
    }
  }

  private async withRecipe(row: SnapshotItem): Promise<SnapshotItem | undefined> {
    if (row.repo && (row.installCommand || row.skillPath || row.skillFiles?.length)) return row;
    try {
      const full = (await this.catalog()).get(row.id);
      if (!full) return undefined;
      return { ...full, ...row };
    } catch (error) {
      this.log?.warn?.('gallery catalog unavailable', { error: message(error) });
      return undefined;
    }
  }

  /* ------------------------------------------------------------ categories */

  /** The chips: from the copy on hand while it is fresh, from the snapshot when it is not. */
  private async ensureCategories(force: boolean): Promise<GalleryCategory[]> {
    const fresh = this.categories.length > 0 && this.now() - this.categoriesAt < this.ttlMs;
    if (fresh && !force) return this.categories;
    if (this.categories.length && !force) {
      // Serve the chips on hand and catch up behind the response, so a stale copy never blocks.
      void this.loadCategories(true).catch(() => undefined);
      return this.categories;
    }
    this.categoriesLoad ??= this.loadCategories(force)
      .catch((error: unknown) => {
        this.failure = message(error);
        this.log?.warn?.('gallery snapshot categories failed', { error: this.failure });
        if (this.categories.length) return;
        throw error;
      })
      .finally(() => {
        this.categoriesLoad = undefined;
      });
    await this.categoriesLoad;
    return this.categories;
  }

  /**
   * The snapshot's catalog, indexed by id.
   *
   * An order of magnitude larger than a bucket and only needed once an entry is opened, so it
   * is read on demand, streamed like every other bucket (the bar keeps moving) and cached
   * beside them together with the snapshot id it belongs to.
   */
  private async catalog(): Promise<Map<string, SnapshotItem>> {
    if (this.catalogIndex) return this.catalogIndex;
    this.catalogLoad ??= this.loadCatalog().finally(() => {
      this.catalogLoad = undefined;
    });
    return await this.catalogLoad;
  }

  private async loadCatalog(): Promise<Map<string, SnapshotItem>> {
    const cached = await this.readCache<{ id: string; items: SnapshotItem[] }>(CATALOG_FILE);
    if (cached && cached.value.id === this.snapshotId && cached.value.items.length) {
      this.catalogIndex = new Map(cached.value.items.map((item) => [item.id, item]));
      return this.catalogIndex;
    }
    const path = '/v1/catalog.json';
    const text = await this.download(path, CATALOG_FILE, CATALOG_LABEL, fileBytes(this.manifest, path));
    const items = parseItems((JSON.parse(text) as { items?: unknown }).items);
    if (!items.length) throw new Error('the snapshot catalog carries no entries');
    this.catalogIndex = new Map(items.map((item) => [item.id, item]));
    void this.writeCache(CATALOG_FILE, { id: this.snapshotId, items }, this.now()).catch(
      (error: unknown) => {
        this.log?.warn?.('gallery catalog cache write failed', { error: message(error) });
      },
    );
    return this.catalogIndex;
  }

  private async loadCategories(force: boolean): Promise<void> {
    if (!this.origin) throw new Error('no gallery snapshot origin is configured');
    if (!force) {
      const cachedManifest = await this.readCache<SnapshotManifest>('manifest.json');
      if (cachedManifest) this.applyManifest(cachedManifest.value);
      const cached = await this.readCache<GalleryCategory[]>('categories.json');
      if (cached && cached.snapshotId === this.snapshotId && cached.value.length) {
        this.categories = cached.value;
        this.categoriesAt = cached.fetchedAt;
        this.categoriesSnapshot = cached.snapshotId;
        if (this.now() - this.categoriesAt < this.ttlMs) return;
      }
    }
    // One small request; the CDN answers `304` while the copy on hand is current.
    const manifest = await this.fetchManifest();
    if (manifest) this.applyManifest(manifest);
    if (
      !force &&
      this.categories.length &&
      this.categoriesSnapshot === this.snapshotId &&
      this.snapshotId.length > 0
    ) {
      return;
    }
    await this.fetchCategories();
  }

  private applyManifest(manifest: SnapshotManifest): void {
    this.manifest = manifest;
    if (typeof manifest.snapshotId === 'string') this.snapshotId = manifest.snapshotId;
    if (typeof manifest.ttlSeconds === 'number' && manifest.ttlSeconds > 0) {
      // The publisher knows how often it rebuilds; an hour is the cap, a minute the floor.
      this.ttlMs = Math.min(60 * 60_000, Math.max(60_000, manifest.ttlSeconds * 1000));
    }
  }

  /** `undefined` when the server confirms the manifest on hand (`304`). */
  private async fetchManifest(): Promise<SnapshotManifest | undefined> {
    const headers: Record<string, string> = {};
    const etag = this.manifest?.etag;
    if (etag) headers['if-none-match'] = etag;
    const response = await this.request('/v1/manifest.json', headers);
    if (response.status === 304) return undefined;
    if (!response.ok) throw new Error(`snapshot manifest responded ${response.status}`);
    const manifest = (await response.json()) as SnapshotManifest;
    void this.writeCache('manifest.json', manifest).catch(() => undefined);
    return manifest;
  }

  private async fetchCategories(): Promise<void> {
    const path = '/v1/categories.json';
    const text = await this.download(path, 'categories', 'the gallery index', fileBytes(this.manifest, path));
    const categories = parseCategories((JSON.parse(text) as { categories?: unknown }).categories);
    if (!categories.length) throw new Error('the snapshot publishes no categories');
    this.categories = categories;
    this.categoriesAt = this.now();
    this.categoriesSnapshot = this.snapshotId;
    void this.writeCache('categories.json', categories, this.categoriesAt).catch((error: unknown) => {
      this.log?.warn?.('gallery categories cache write failed', { error: message(error) });
    });
  }

  /* -------------------------------------------------------------- requests */

  /**
   * One JSON file, read as a stream so the card can show how far along it is. `expected` is the
   * manifest's byte count, used when the response does not state a length.
   */
  private async download(path: string, scope: string, label: string, expected?: number): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.url(path), {
        headers: { accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`snapshot ${path} responded ${response.status}`);
      const stated = Number(response.headers.get('content-length') ?? '');
      // A `Content-Length` of a compressed body is not the payload, so the manifest's own count
      // wins when it has one.
      const total = expected ?? (Number.isFinite(stated) && stated > 0 ? stated : undefined);
      this.report({ phase: 'catalog', scope, label, received: 0, total, percent: total ? 0 : undefined, done: false });
      const body = response.body;
      if (!body) {
        const text = await response.text();
        const received = Buffer.byteLength(text);
        this.report({ phase: 'catalog', scope, label, received, total: total ?? received, percent: 100, done: true });
        return text;
      }
      const reader = body.getReader();
      const chunks: Buffer[] = [];
      let received = 0;
      let reportedAt = this.now();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.length) continue;
        chunks.push(Buffer.from(value));
        received += value.length;
        const at = this.now();
        if (at - reportedAt < PROGRESS_STEP_MS) continue;
        reportedAt = at;
        this.report({
          phase: 'catalog',
          scope,
          label,
          received,
          total,
          // Hold the bar below 100 until the file is parsed: the last percent is the wait.
          percent: total ? Math.min(99, Math.round((received / total) * 100)) : undefined,
          done: false,
        });
      }
      const text = Buffer.concat(chunks).toString('utf8');
      this.report({ phase: 'catalog', scope, label, received, total: total ?? received, percent: 100, done: true });
      return text;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  private async request(path: string, headers: Record<string, string> = {}): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(this.url(path), {
        headers: { accept: 'application/json', ...headers },
        signal: controller.signal,
      });
    } finally {
      // Headers are in: the caller reads the body itself, so the timeout stops here.
      clearTimeout(timer);
    }
  }

  private url(path: string): string {
    return `${this.origin}${path.startsWith('/') ? path : `/${path}`}`;
  }

  private report(progress: GalleryProgress): void {
    try {
      this.onProgress?.(progress);
    } catch (error) {
      this.log?.warn?.('gallery progress listener failed', { error: message(error) });
    }
  }

  /* ----------------------------------------------------------------- cache */

  private async readCache<T>(
    name: string,
  ): Promise<{ value: T; snapshotId: string; fetchedAt: number } | undefined> {
    try {
      const text = await readFile(join(this.cacheDir, name), 'utf8');
      const parsed = JSON.parse(text) as {
        version?: number;
        origin?: string;
        snapshotId?: string;
        fetchedAt?: number;
        value?: T;
      };
      if (parsed.version !== CACHE_VERSION) return undefined;
      if ((parsed.origin ?? '') !== this.origin) return undefined;
      if (typeof parsed.snapshotId !== 'string' || parsed.value === undefined) return undefined;
      return { value: parsed.value, snapshotId: parsed.snapshotId, fetchedAt: Number(parsed.fetchedAt) || 0 };
    } catch {
      // No copy on hand (or an unreadable one): the caller fetches.
      return undefined;
    }
  }

  private async writeCache(name: string, value: unknown, fetchedAt = this.now()): Promise<void> {
    const path = join(this.cacheDir, name);
    const temp = `${path}.tmp`;
    await mkdir(this.cacheDir, { recursive: true });
    await writeFile(
      temp,
      JSON.stringify({
        version: CACHE_VERSION,
        origin: this.origin,
        snapshotId: this.snapshotId,
        fetchedAt,
        value,
      }),
      'utf8',
    );
    await rename(temp, path);
  }

  /* ---------------------------------------------------------------- detail */

  private toDetail(item: SnapshotItem): GalleryDetail {
    return {
      item: {
        id: item.id,
        kind: item.kind,
        slug: item.slug,
        name: item.name,
        url: item.url,
        ...(item.source ? { source: item.source } : {}),
        ...(item.summary ? { summary: item.summary } : {}),
      },
      name: item.name,
      summary: item.summary ?? item.description ?? '',
      description: item.description ?? item.summary ?? '',
      ...(item.author ? { author: item.author } : {}),
      ...(item.repo ? { repo: item.repo } : {}),
      ...(item.installCommand ? { installCommand: item.installCommand } : {}),
      ...(item.skillPath ? { skillPath: item.skillPath } : {}),
      ...(item.skillName ? { skillName: item.skillName } : {}),
      ...(item.skillFiles?.length ? { skillFiles: item.skillFiles } : {}),
      ...(item.skillUrl ? { skillUrl: item.skillUrl } : {}),
      ...(item.skillPreview ? { skillPreview: item.skillPreview } : {}),
      ...(item.mcp ? { mcp: item.mcp } : {}),
    };
  }
}

/**
 * Where a scope's rows live. `all` is the published index and `mcp` the definitions file; every
 * other scope is one category.
 */
export function bucketPath(scope: string): string {
  if (scope === ALL) return '/v1/index.json';
  if (scope === MCP_SCOPE) return '/v1/mcp.json';
  return `/v1/categories/${encodeURIComponent(scope)}.json`;
}

/** The cache file a scope's rows are kept in — one per bucket, so browsing stays request-free. */
export function cacheFile(scope: string): string {
  return `items-${scope.replace(/[^a-z0-9._-]+/gi, '_')}.json`;
}

function labelOf(scope: string, categories: GalleryCategory[]): string {
  if (scope === ALL) return 'the whole gallery';
  if (scope === MCP_SCOPE) return 'the MCP servers';
  return categories.find((entry) => entry.id === scope)?.label ?? scope;
}

/** The manifest's own byte count for a file, which is what makes the bar determinate. */
function fileBytes(manifest: SnapshotManifest | undefined, path: string): number | undefined {
  const file = manifest?.files?.find((entry) => entry.path === path);
  return typeof file?.bytes === 'number' && file.bytes > 0 ? file.bytes : undefined;
}

function parseCategories(raw: unknown): GalleryCategory[] {
  if (!Array.isArray(raw)) return [];
  const categories: GalleryCategory[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    if (typeof row.id !== 'string' || !row.id) continue;
    const items = Number(row.items);
    categories.push({
      id: row.id,
      label: typeof row.label === 'string' && row.label ? row.label : row.id,
      items: Number.isFinite(items) ? items : 0,
      skills: Number(row.skills) || 0,
      mcp: Number(row.mcp) || 0,
    });
  }
  return categories.sort((a, b) => b.items - a.items || collator.compare(a.label, b.label));
}

/** Rows as the snapshot writes them, made safe to hand to the renderer. */
function parseItems(raw: unknown): SnapshotItem[] {
  if (!Array.isArray(raw)) return [];
  const items: SnapshotItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    if (typeof row.id !== 'string' || !row.id) continue;
    const name = typeof row.name === 'string' && row.name ? row.name : row.id;
    const kind = row.kind === 'mcp' ? 'mcp' : 'skill';
    const url = typeof row.url === 'string' ? row.url : '';
    const skills = Array.isArray(row.skillFiles)
      ? row.skillFiles.filter((file): file is string => typeof file === 'string')
      : undefined;
    const item: SnapshotItem = {
      id: row.id,
      kind,
      slug: typeof row.slug === 'string' && row.slug ? row.slug : slugOf(row.id, url),
      name,
      url,
      ...(row.source === 'skills.sh' || row.source === 'agenticskills'
        ? { source: row.source }
        : {}),
      ...(text(row.summary) ? { summary: text(row.summary) } : {}),
      ...(text(row.description) ? { description: text(row.description) } : {}),
      ...(text(row.author) ? { author: text(row.author) } : {}),
      ...(text(row.repo) ? { repo: text(row.repo) } : {}),
      ...(text(row.installCommand) ? { installCommand: text(row.installCommand) } : {}),
      ...(text(row.skillPath) ? { skillPath: text(row.skillPath) } : {}),
      ...(text(row.skillName) ? { skillName: text(row.skillName) } : {}),
      ...(skills?.length ? { skillFiles: skills } : {}),
      ...(text(row.skillUrl) ? { skillUrl: text(row.skillUrl) } : {}),
      ...(text(row.skillPreview) ? { skillPreview: text(row.skillPreview) } : {}),
      ...(text(row.category) ? { category: text(row.category) } : {}),
      ...(Array.isArray(row.commands)
        ? { commands: row.commands.filter((line): line is string => typeof line === 'string') }
        : {}),
      ...(Array.isArray(row.tags)
        ? { tags: row.tags.filter((tag): tag is string => typeof tag === 'string') }
        : {}),
      ...(isMcp(row.mcp) ? { mcp: row.mcp } : {}),
    };
    items.push(item);
  }
  return items;
}

function isMcp(raw: unknown): raw is GalleryMcpConfig {
  if (!raw || typeof raw !== 'object') return false;
  const config = raw as Record<string, unknown>;
  return typeof config.command === 'string' && config.command.length > 0;
}

function text(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/** `skill:<slug>`, or the last segment of the entry's page, for a row that names no slug. */
function slugOf(id: string, url: string): string {
  const [, tail] = id.split(':');
  if (tail) return tail;
  const parts = url.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? id;
}

/**
 * The snapshot this app reads.
 *
 * The published snapshot is the default: it makes the gallery one cached request instead of a
 * live scrape. `BEECODE_GALLERY_SNAPSHOT_URL` (or `gallery.origin`) points elsewhere — a local
 * `npm run serve` from the gallery repo, say — and `scrape`/`off` opts back into scraping.
 */
export function snapshotOrigin(configured: string | undefined, env: NodeJS.ProcessEnv): string {
  const fromEnv = (env.BEECODE_GALLERY_SNAPSHOT_URL ?? '').trim();
  const explicit = fromEnv || (configured ?? '').trim();
  if (!explicit) return DEFAULT_SNAPSHOT_ORIGIN;
  if (/^(off|none|false|0)$/i.test(explicit)) return '';
  return explicit.replace(/\/+$/, '');
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
