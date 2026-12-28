import { existsSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { appendFile, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { SLATE_LIMITS } from '../shared/protocol';
import { slateAppManifest, slateArchivePlan, slateEntryName } from '../shared/slateApp';
import { zipArchive } from '../shared/zip';
import { canSlateGoLive, normaliseSlateOrigins } from '../shared/slateSandbox';
import { normaliseSlateRecipe, type SlateRecipeStep } from '../shared/slateRecipe';
import { UI_RUNTIME_VERSION, recompilableRuntime } from '../shared/uiRuntime';
import {
  SLATE_SUBMIT_LIMITS,
  normaliseSlateSubmit,
  validateSlateSubmission,
  type SlateSubmission,
  type SlateSubmitError,
  type SlateSubmitSchema,
} from '../shared/slateSubmit';

/**
 * A slate is a document the agent writes for the app to render in its own tab, next to
 * the chat — instead of pasting the whole document into the transcript.
 *
 * Versions are append-only files (`001-<id>.md`, `002-<id>.md`, …) and `meta.json` holds
 * the pointer to the version the UI shows, so pinning an old version stays possible and
 * two versions can be compared without a shadow history:
 *
 *   <cwd>/.beecode/slates/<session>/<id>/001-<id>.md
 *                                        002-<id>.md
 *                                        meta.json
 *
 * The kind is fixed at creation: the version file's extension follows it, so a folder
 * with mixed extensions would render differently version to version.
 */
export type SlateKind = 'markdown' | 'html' | 'csv';

export const SLATE_KINDS: readonly SlateKind[] = ['markdown', 'html', 'csv'];

/**
 * Where a slate lives. A draft belongs to the session that wrote it and goes away with the
 * session; a promoted slate is an app of the workspace, and every session can open it.
 */
export type SlateScope = 'session' | 'workspace';

const EXTENSION: Record<SlateKind, string> = { markdown: 'md', html: 'html', csv: 'csv' };

/** One immutable version file. `n` is 1-based and matches the `NNN-` prefix. */
export interface SlateVersion {
  n: number;
  file: string;
  bytes: number;
  createdAt: string;
  /** What the version was built from — references only, no payloads. */
  recipe?: SlateRecipeStep[];
  /**
   * The submit runtime the version's page was written for. Absent means the version predates
   * the bundled runtime, so nothing is claimed about which one it needs.
   */
  runtime?: number;
  /**
   * The form this version accepts, if any. It belongs to the version and not to the
   * slate: a submission is validated against the schema of the version the page was
   * served, so updating the form cannot move the ground under a rendered page.
   */
  submit?: SlateSubmitSchema;
}

export interface SlateMeta {
  id: string;
  title: string;
  kind: SlateKind;
  /** Version the UI renders; moves with every update. */
  current: number;
  versions: SlateVersion[];
  createdAt: string;
  updatedAt: string;
  /** Origins an `html` slate may reach. Never a wildcard. */
  origins?: string[];
  /** True when the live host may run this slate's scripts; html only. */
  live?: boolean;
  /** Where the folder lives. Absent on a draft written before promotion existed. */
  scope?: SlateScope;
  /** When the slate left its session (workspace apps only). */
  promotedAt?: string;
  /** The session it was promoted from, so the gallery can say where it came from. */
  promotedFrom?: string;
}

export interface SlateLocation {
  /** Workspace folder the slate belongs to — slates never live outside it. */
  cwd: string;
  sessionId: string;
}

export interface SlateRead extends SlateLocation {
  id: string;
  /** Defaults to `meta.current`. */
  version?: number;
}

/** One version with its body. `path` is the absolute file the UI renders as a tab. */
export interface SlateContent {
  meta: SlateMeta;
  version: SlateVersion;
  path: string;
  content: string;
}

/**
 * The three hard caps (`SLATE_LIMITS`): a slate is a document, not an archive, a log or a
 * database. They are refusals, never pruning — nothing the agent was told to keep vanishes
 * silently, and the refusal says which slate to remove.
 */
export const MAX_SLATE_BYTES = SLATE_LIMITS.versionBytes;
export const MAX_SLATE_VERSIONS = SLATE_LIMITS.versions;
export const MAX_SLATES_PER_SESSION = SLATE_LIMITS.slates;

const MAX_ID_LENGTH = 64;

/**
 * Move a slate folder between the session store and the app store. `rename` is atomic on
 * one volume; across volumes it fails with EXDEV, so the fallback copies and then removes
 * the source. A slate is never left in both stores.
 */
async function moveDir(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    await cp(from, to, { recursive: true });
    await rm(from, { recursive: true, force: true });
  }
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function safeSegment(value: string, fallback: string): string {
  const cleaned = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned.slice(0, MAX_ID_LENGTH) : fallback;
}

/** `Sales Q3` → `sales-q3`; an unusable title falls back to `slate`. */
export function slateIdFrom(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return slug || 'slate';
}

/**
 * Rejects an id that could escape its folder. Ids reach us from the model and from the
 * renderer, so separators, `..` and absolute paths are refused rather than normalised.
 */
export function assertSlateId(id: string): string {
  const value = id.trim();
  if (!value) throw new Error('slate id is empty');
  if (value.length > MAX_ID_LENGTH) throw new Error('slate id is too long (limit is 64 characters)');
  if (value.includes('/') || value.includes('\\') || value.includes('..') || isAbsolute(value)) {
    throw new Error(`refusing slate id "${id}": path separators and ".." are not allowed`);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
    throw new Error(`refusing slate id "${id}": only letters, digits, ".", "_" and "-" are allowed`);
  }
  return value;
}

function normaliseKind(kind: string): SlateKind {
  const value = kind.trim().toLowerCase();
  if (value === 'md') return 'markdown';
  if ((SLATE_KINDS as readonly string[]).includes(value)) return value as SlateKind;
  throw new Error(`unsupported slate kind "${kind}" — use ${SLATE_KINDS.join(', ')}`);
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function assertSize(content: string): void {
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_SLATE_BYTES) {
    throw new Error(
      `slate content is ${formatBytes(bytes)} — the limit is ${formatBytes(MAX_SLATE_BYTES)} per version; split it or trim it`,
    );
  }
}

function versionFile(n: number, id: string, kind: SlateKind): string {
  return `${String(n).padStart(3, '0')}-${id}.${EXTENSION[kind]}`;
}

/** The sink: one JSON object per line, appended in arrival order. */
const SUBMISSIONS_FILE = 'submissions.jsonl';

/**
 * A warm view of each live sink, so a bulk run costs one append per post instead of one
 * full re-read of the log. Keyed by directory and validated by size + mtime, so an outside
 * edit is picked up rather than served stale. The live store is the app's own directory, so
 * a second concurrent writer is not a case this has to survive.
 */
const submissionViews = new Map<string, { size: number; mtimeMs: number; entries: SlateSubmission[] }>();

const rejectSubmission = (message: string): { ok: false; errors: SlateSubmitError[] } => ({
  ok: false,
  errors: [{ field: '', message }],
});

export class SlateStore {
  /** `<cwd>/.beecode/slates` — the parent of the per-session folders. */
  root(cwd: string): string {
    if (!cwd) throw new Error('no workspace folder is selected — a slate lives in the workspace');
    return join(cwd, '.beecode', 'slates');
  }

  /** `<cwd>/.beecode/slates/<session>`. */
  sessionRoot(location: SlateLocation): string {
    return join(this.root(location.cwd), safeSegment(location.sessionId, 'session'));
  }

  /** `<cwd>/.beecode/apps` — promoted slates: the apps of the workspace. */
  appsRoot(cwd: string): string {
    if (!cwd) throw new Error('no workspace folder is selected — a slate lives in the workspace');
    return join(cwd, '.beecode', 'apps');
  }

  /** `<cwd>/.beecode/exports` — packaged archives, outside both stores. */
  exportsRoot(cwd: string): string {
    if (!cwd) throw new Error('no workspace folder is selected — a slate lives in the workspace');
    return join(cwd, '.beecode', 'exports');
  }

  /** `<cwd>/.beecode/apps/<id>`, refusing an id that would escape the app store. */
  appDir(cwd: string, id: string): string {
    const appsRoot = this.appsRoot(cwd);
    const dir = join(appsRoot, assertSlateId(id));
    if (!isWithin(appsRoot, dir)) {
      throw new Error(`refusing slate id "${id}": it resolves outside the app folder`);
    }
    return dir;
  }

  /** True when `<id>` is a promoted slate: an app of the workspace, not of the session. */
  isWorkspaceApp(cwd: string, id: string): boolean {
    try {
      return existsSync(join(this.appDir(cwd, id), 'meta.json'));
    } catch {
      return false;
    }
  }

  /**
   * Where a slate id lives. The session's own draft wins, so a session keeps editing what
   * it wrote; otherwise the workspace app answers, which is what makes a promoted slate
   * openable from every session. An id in neither store resolves to the session folder, so
   * the caller's "unknown slate" error names the store it looked in.
   */
  slateDir(location: SlateLocation & { id: string }): string {
    const sessionRoot = this.sessionRoot(location);
    const dir = join(sessionRoot, assertSlateId(location.id));
    if (!isWithin(sessionRoot, dir)) {
      throw new Error(`refusing slate id "${location.id}": it resolves outside the session folder`);
    }
    if (existsSync(join(dir, 'meta.json'))) return dir;
    const app = this.appDir(location.cwd, location.id);
    return existsSync(join(app, 'meta.json')) ? app : dir;
  }

  /** The scope a slate id resolves to — where its folder is, not a permission. */
  scopeOf(location: SlateLocation & { id: string }): SlateScope {
    return this.slateDir(location) === this.appDir(location.cwd, location.id)
      ? 'workspace'
      : 'session';
  }

  /**
   * How many slates a session can open: its own drafts and the workspace's apps.
   *
   * Directory counts, not parsed metas — the session rail asks this for every row, and a
   * session without a slate folder costs one empty read. A session id that is not a legal
   * folder name, or a cwd that is gone, answers 0: one bad row must not fail the whole list.
   */
  async count(location: SlateLocation): Promise<number> {
    if (!location.cwd) return 0;
    let drafts = 0;
    try {
      drafts = await this.countSlates(this.sessionRoot(location));
    } catch {
      drafts = 0;
    }
    const apps = await this.countSlates(this.appsRoot(location.cwd)).catch(() => 0);
    return drafts + apps;
  }

  /**
   * Slates are folders, so the cap is a directory count: parsing every meta.json would make
   * creating the hundredth slate read the other ninety-nine first.
   */
  private async countSlates(sessionRoot: string): Promise<number> {
    const entries = await readdir(sessionRoot, { withFileTypes: true }).catch(() => []);
    return entries.filter((entry) => entry.isDirectory()).length;
  }

  /** Creates the slate and its first version, `001-<id>.<ext>`. */
  async create(
    input: SlateLocation & {
      title: string;
      kind: string;
      content: string;
      origins?: string[];
      submit?: unknown;
      /**
       * Run the page live without an allowlist. A widget that only posts its own form needs
       * the host and nothing else — see the check below for when it is refused.
       */
      live?: boolean;
    },
  ): Promise<SlateMeta> {
    const kind = normaliseKind(input.kind);
    assertSize(input.content);
    const submit = normaliseSlateSubmit(input.submit);
    if (submit && kind !== 'html') {
      throw new Error(`a ${kind} slate cannot take a form — only html slates have script to submit from`);
    }
    const title = input.title.trim() || 'Untitled slate';
    const sessionRoot = this.sessionRoot(input);
    await mkdir(sessionRoot, { recursive: true });
    const existing = await this.countSlates(sessionRoot);
    if (existing >= MAX_SLATES_PER_SESSION) {
      throw new Error(
        `this session already holds ${existing} slates — the limit is ${MAX_SLATES_PER_SESSION}; remove one with slate.remove before creating another`,
      );
    }
    // An app of the workspace keeps its id across sessions, so a new draft must not take
    // an id that would resolve to the app instead of the draft it is writing.
    const id = await this.freeId(sessionRoot, slateIdFrom(title), this.appsRoot(input.cwd));
    const dir = join(sessionRoot, id);
    await mkdir(dir, { recursive: true });
    const now = new Date().toISOString();
    const file = versionFile(1, id, kind);
    await writeFile(join(dir, file), input.content, 'utf8');
    const meta: SlateMeta = {
      id,
      title,
      kind,
      current: 1,
      versions: [
        {
          n: 1,
          file,
          bytes: Buffer.byteLength(input.content, 'utf8'),
          createdAt: now,
          ...(submit ? { submit, runtime: UI_RUNTIME_VERSION } : {}),
        },
      ],
      createdAt: now,
      updatedAt: now,
    };
    const origins = this.originsForCreate(kind, input.origins);
    if (origins.length) {
      meta.origins = origins;
      meta.live = true;
    }
    if (input.live === true && !meta.live) {
      if (!canSlateGoLive(kind)) {
        throw new Error(`a ${kind} slate cannot go live — there is no script in it to run`);
      }
      // Without a form there is nothing for a script to post and nowhere to go: the flag
      // would only buy a page the right to run code it does not have.
      if (!submit) throw new Error('a live slate needs a form to submit or an origin to reach');
      meta.live = true;
    }
    await this.writeMeta(dir, meta);
    return meta;
  }

  /**
   * Appends the next version and moves `meta.current` to it. Existing version files are
   * never rewritten, so an older version stays byte-identical.
   */
  async update(
    input: SlateLocation & { id: string; content: string; submit?: unknown },
  ): Promise<SlateMeta> {
    assertSize(input.content);
    const meta = await this.meta(input);
    if (meta.versions.length >= MAX_SLATE_VERSIONS) {
      throw new Error(
        `slate "${meta.id}" already has ${meta.versions.length} versions — the limit is ${MAX_SLATE_VERSIONS}; create a new slate for a fresh document`,
      );
    }
    const dir = this.slateDir(input);
    const now = new Date().toISOString();
    const n = meta.versions.reduce((max, version) => Math.max(max, version.n), 0) + 1;
    const file = versionFile(n, meta.id, meta.kind);
    await writeFile(join(dir, file), input.content, 'utf8');
    // `submit` omitted keeps the previous form (revise the body, keep the input), `null`
    // withdraws it, an object replaces it — the same shape `recipe` uses.
    const previous = meta.versions.find((version) => version.n === meta.current);
    // A page written for a newer runtime may use a field or an endpoint this build does not
    // know. Recompiling it here would quietly downgrade it, so the stored bytes stand and
    // the version keeps the form it declared.
    if (!recompilableRuntime(previous?.runtime)) {
      throw new Error(
        `this slate was written for submit runtime ${previous?.runtime}, newer than the ${UI_RUNTIME_VERSION} this build bundles — its pages are left as they are`,
      );
    }
    const carried = previous?.submit;
    const submit = input.submit === undefined ? carried : normaliseSlateSubmit(input.submit);
    if (submit && meta.kind !== 'html') {
      throw new Error(`a ${meta.kind} slate cannot take a form — only html slates have script to submit from`);
    }
    meta.versions.push({
      n,
      file,
      bytes: Buffer.byteLength(input.content, 'utf8'),
      createdAt: now,
      ...(submit ? { submit, runtime: UI_RUNTIME_VERSION } : {}),
    });
    meta.current = n;
    meta.updatedAt = now;
    await this.writeMeta(dir, meta);
    return meta;
  }

  /**
   * The allowlist a create may carry. Origins arrive from the model, and they are the one
   * thing about a slate that can widen what it reaches, so they are validated here instead
   * of being trusted from the tool arguments — and refused outright for a kind with no script.
   */
  private originsForCreate(kind: SlateKind, origins: readonly string[] | undefined): string[] {
    const list = normaliseSlateOrigins(origins);
    if (list.length && !canSlateGoLive(kind)) {
      throw new Error(`a ${kind} slate cannot go live — there is no script in it to run`);
    }
    return list;
  }

  /**
   * Turn the sandboxed live host on or off for one slate and set what it may call.
   *
   * This is the *user's* consent switch, which is why it is a store method reached over RPC
   * and not a tool: an agent may propose origins when it creates a slate — the approval card
   * prints them — but only the user widens or withdraws them afterwards.
   */
  async setLive(
    input: SlateLocation & { id: string; enabled: boolean; origins?: readonly string[] },
  ): Promise<SlateMeta> {
    const meta = await this.meta(input);
    const origins = normaliseSlateOrigins(input.origins ?? meta.origins);
    if ((input.enabled || origins.length) && !canSlateGoLive(meta.kind)) {
      throw new Error(`a ${meta.kind} slate cannot go live — there is no script in it to run`);
    }
    meta.live = input.enabled;
    if (origins.length) meta.origins = origins;
    else delete meta.origins;
    meta.updatedAt = new Date().toISOString();
    await this.writeMeta(this.slateDir(input), meta);
    return meta;
  }

  /** Reads one version's text — the current one unless `version` pins another. */
  async read(input: SlateRead): Promise<SlateContent> {
    const meta = await this.meta(input);
    const n = input.version ?? meta.current;
    const version = meta.versions.find((candidate) => candidate.n === n);
    if (!version) throw new Error(`slate "${meta.id}" has no version ${n}`);
    const dir = this.slateDir(input);
    const file = join(dir, version.file);
    if (!isWithin(dir, file)) throw new Error(`slate "${meta.id}" version ${n} points outside its folder`);
    const content = await readFile(file, 'utf8');
    return { meta, version, path: file, content };
  }

  async meta(location: SlateLocation & { id: string }): Promise<SlateMeta> {
    const dir = this.slateDir(location);
    let raw: string;
    try {
      raw = await readFile(join(dir, 'meta.json'), 'utf8');
    } catch {
      throw new Error(`unknown slate "${location.id}" in this session`);
    }
    let parsed: SlateMeta;
    try {
      parsed = JSON.parse(raw) as SlateMeta;
    } catch {
      throw new Error(`slate "${location.id}" has an unreadable meta.json`);
    }
    if (!parsed || typeof parsed.id !== 'string' || !Array.isArray(parsed.versions)) {
      throw new Error(`slate "${location.id}" has an unreadable meta.json`);
    }
    return parsed;
  }

  /**
   * Every slate the session can open: the workspace's apps first, because they are the
   * durable ones, then the session's own drafts — each group oldest first. A draft whose
   * id an app already holds is dropped rather than listed twice: `slateDir` resolves that
   * id to the draft, and the list must not offer a second entry that cannot open.
   */
  async list(location: SlateLocation): Promise<SlateMeta[]> {
    const apps = await this.readMetas(this.appsRoot(location.cwd), 'workspace');
    const drafts = await this.readMetas(this.sessionRoot(location), 'session');
    const drafted = new Set(drafts.map((meta) => meta.id));
    return [...apps.filter((meta) => !drafted.has(meta.id)), ...drafts];
  }

  /** Every slate folder under `root`, oldest first, stamped with the scope it lives in. */
  private async readMetas(root: string, scope: SlateScope): Promise<SlateMeta[]> {
    const names = await readdir(root).catch(() => [] as string[]);
    const metas: SlateMeta[] = [];
    for (const name of names) {
      try {
        const raw = await readFile(join(root, name, 'meta.json'), 'utf8');
        metas.push({ ...(JSON.parse(raw) as SlateMeta), scope });
      } catch {
        // A stray folder, or a torn meta.json, is not a slate.
      }
    }
    return metas.sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );
  }

  /**
   * Deletes a slate whole — every version file and its meta.json. Removing the folder in
   * one step is what keeps a stale version from outliving the pointer that names it.
   */
  async remove(location: SlateLocation & { id: string }): Promise<SlateMeta[]> {
    const meta = await this.meta(location);
    await rm(this.slateDir({ ...location, id: meta.id }), { recursive: true, force: true });
    return this.list(location);
  }

  /** `sales-q3`, then `sales-q3-2`, … so two slates may share a title. */
  private async freeId(sessionRoot: string, base: string, ...alsoTaken: string[]): Promise<string> {
    const taken = new Set(await readdir(sessionRoot).catch(() => [] as string[]));
    for (const root of alsoTaken) {
      for (const name of await readdir(root).catch(() => [] as string[])) taken.add(name);
    }
    if (!taken.has(base)) return base;
    for (let i = 2; i < 100; i += 1) {
      const candidate = `${base}-${i}`;
      if (!taken.has(candidate)) return candidate;
    }
    throw new Error(`too many slates named "${base}" in this session`);
  }

  /**
   * Drops one version file — the escape hatch for the version cap. Survivors keep their
   * numbers and `current` moves to the newest of them; the next append takes max+1, so it can
   * only reuse the number of a version removed from the top. The last version cannot be
   * dropped: that document is the slate.
   */
  async removeVersion(
    location: SlateLocation & { id: string; version: number },
  ): Promise<SlateMeta> {
    const meta = await this.meta(location);
    const version = meta.versions.find((candidate) => candidate.n === location.version);
    if (!version) throw new Error(`slate "${meta.id}" has no version ${location.version}`);
    if (meta.versions.length === 1) {
      throw new Error(`slate "${meta.id}" has one version left — remove the slate instead`);
    }
    const dir = this.slateDir(location);
    await rm(join(dir, version.file), { force: true });
    meta.versions = meta.versions.filter((candidate) => candidate.n !== version.n);
    if (meta.current === version.n) {
      meta.current = meta.versions.reduce((max, candidate) => Math.max(max, candidate.n), 0);
    }
    meta.updatedAt = new Date().toISOString();
    await this.writeMeta(dir, meta);
    return meta;
  }

  /**
   * Promote a slate: the folder leaves the session and becomes an app of the workspace,
   * which is what makes the document outlive the conversation and reach every session.
   * Versions, history and the live allowlist travel with the move; the id is kept unless
   * the app store already holds it. Promoting an app again changes nothing.
   */
  async promote(
    input: SlateLocation & { id: string; version?: number },
  ): Promise<{ meta: SlateMeta; dir: string; version: number; movedFrom?: string }> {
    const meta = await this.meta(input);
    const version = input.version ?? meta.current;
    if (!meta.versions.some((candidate) => candidate.n === version)) {
      throw new Error(`slate "${meta.id}" has no version ${version}`);
    }
    const source = this.slateDir(input);
    if (this.isWorkspaceApp(input.cwd, meta.id)) {
      return { meta: { ...meta, scope: 'workspace' }, dir: source, version };
    }
    const appsRoot = this.appsRoot(input.cwd);
    await mkdir(appsRoot, { recursive: true });
    const id = await this.freeId(appsRoot, meta.id);
    const dir = join(appsRoot, id);
    await moveDir(source, dir);
    const promoted: SlateMeta = {
      ...meta,
      id,
      scope: 'workspace',
      promotedAt: new Date().toISOString(),
      promotedFrom: input.sessionId,
    };
    await this.writeMeta(dir, promoted);
    return { meta: promoted, dir, version, movedFrom: source };
  }

  /**
   * Package one version — the current one unless pinned — into a deployable archive: a zip
   * holding the manifest, the entry file, every version and the submissions, so the
   * unpacked folder can be served by anything that speaks HTTP. The archive lands in the
   * workspace's export folder: it is an artifact, never part of the store.
   */
  async package(
    input: SlateLocation & { id: string; version?: number },
  ): Promise<{
    id: string;
    title: string;
    version: number;
    path: string;
    bytes: number;
    files: string[];
  }> {
    const slate = await this.read(input);
    const meta = slate.meta;
    const dir = this.slateDir(input);
    const packagedAt = new Date().toISOString();
    const manifest = slateAppManifest(
      { ...meta, versions: meta.versions },
      { version: slate.version.n, entry: slateEntryName(meta.kind), packagedAt },
    );
    if (slate.version.submit) manifest.submit = slate.version.submit;
    if (slate.version.recipe) manifest.recipe = slate.version.recipe;
    const versions: { file: string; content: string }[] = [];
    for (const info of meta.versions) {
      const versionFile = join(dir, info.file);
      if (!isWithin(dir, versionFile)) {
        throw new Error(`slate "${meta.id}" version ${info.n} points outside its folder`);
      }
      versions.push({ file: info.file, content: await readFile(versionFile, 'utf8') });
    }
    const submissions = await this.readSubmissions(dir);
    const plan = slateArchivePlan({
      manifest,
      entryContent: slate.content,
      versions,
      submissions: submissions.length ? `${JSON.stringify(submissions, null, 2)}\n` : undefined,
    });
    const archive = zipArchive(
      plan.files.map((entry) => ({ name: entry.name, data: Buffer.from(entry.data, 'utf8') })),
      new Date(packagedAt),
    );
    const exportsRoot = this.exportsRoot(input.cwd);
    await mkdir(exportsRoot, { recursive: true });
    const target = join(exportsRoot, `${meta.id}-v${slate.version.n}.zip`);
    await writeFile(target, archive.buffer);
    return {
      id: meta.id,
      title: meta.title,
      version: slate.version.n,
      path: target,
      bytes: archive.buffer.byteLength,
      files: plan.names,
    };
  }

  /**
   * Records what a version was built from, after the version file was written.
   *
   * The recipe belongs to the file it produced, so it is attached to the current version
   * and refused when that version has moved on: a recipe on the wrong version would claim
   * sources the document was not built from. References only — nothing is copied in.
   */
  async recordRecipe(
    input: SlateLocation & { id: string; version?: number; recipe: SlateRecipeStep[] },
  ): Promise<SlateMeta> {
    const meta = await this.meta(input);
    const n = input.version ?? meta.current;
    const version = meta.versions.find((candidate) => candidate.n === n);
    if (!version) throw new Error(`slate "${meta.id}" has no version ${n}`);
    if (n !== meta.current) {
      throw new Error(
        `slate "${meta.id}" has moved on to version ${meta.current} — a recipe records the version it produced, so only the current one can take it`,
      );
    }
    const steps = normaliseSlateRecipe(input.recipe);
    if (!steps.length) {
      throw new Error('recipe is empty — omit it rather than recording nothing');
    }
    version.recipe = steps;
    meta.updatedAt = new Date().toISOString();
    await this.writeMeta(this.slateDir(input), meta);
    return meta;
  }

  /**
   * Append one submission to the sink, after validating it against the schema of the
   * version it came from. A rejection is returned rather than thrown: the payload is
   * untrusted page input, so a bad post is a normal answer and not a failure.
   */
  async submit(
    input: SlateLocation & {
      id: string;
      version: number;
      submissionId: string;
      payload: unknown;
    },
  ): Promise<
    | { ok: true; submission: SlateSubmission; total: number }
    | { ok: false; errors: SlateSubmitError[] }
  > {
    const meta = await this.meta(input);
    const version = meta.versions.find((entry) => entry.n === input.version);
    if (!version) {
      return rejectSubmission(`version ${input.version} of slate "${meta.id}" does not exist`);
    }
    if (!version.submit) {
      return rejectSubmission(`slate "${meta.id}" version ${version.n} takes no submissions`);
    }
    const submissionId = input.submissionId.trim();
    if (!submissionId || submissionId.length > SLATE_SUBMIT_LIMITS.idLength) {
      return rejectSubmission(
        `submissionId must be 1-${SLATE_SUBMIT_LIMITS.idLength} characters`,
      );
    }

    const checked = validateSlateSubmission(version.submit, input.payload);
    if (!checked.ok) return checked;

    const dir = this.slateDir(input);
    const existing = await this.readCachedSubmissions(dir);
    const already = existing.find((entry) => entry.id === submissionId);
    // Replayed post (a double click, a retry after a dropped answer): same answer, no
    // second row. This is what the page-side idempotency key is for.
    if (already) return { ok: true, submission: already, total: existing.length };
    // No ceiling unless this version declared one. The host does not invent a cap: a form
    // takes submissions until the store refuses, and a declared limit is the author's
    // promise, answered to the page as a refusal rather than imposed by pruning.
    const limit = version.submit.limit ?? SLATE_SUBMIT_LIMITS.submissions;
    if (limit > 0 && existing.length >= limit) {
      return rejectSubmission(
        `slate "${meta.id}" already holds ${existing.length} submissions — this version accepts` +
          ` at most ${limit}; promote them into a document and start a new slate for more`,
      );
    }

    const submission: SlateSubmission = {
      n: existing.length + 1,
      id: submissionId,
      at: new Date().toISOString(),
      version: version.n,
      fields: checked.fields,
    };
    await appendFile(join(dir, SUBMISSIONS_FILE), JSON.stringify(submission) + '\n', 'utf8');
    await this.touchSubmissions(dir, submission);
    return { ok: true, submission, total: submission.n };
  }

  /** Every submission in arrival order; `since` skips the first `since` of them. */
  async submissions(
    input: SlateLocation & { id: string; since?: number },
  ): Promise<SlateSubmission[]> {
    await this.meta(input);
    const all = await this.readSubmissions(this.slateDir(input));
    const since = Number.isFinite(input.since) ? Number(input.since) : 0;
    return all.filter((entry) => entry.n > since);
  }

  /**
   * `readSubmissions` behind a stat-keyed view: a form that takes ten thousand answers must
   * not re-read ten thousand lines for every one of them.
   */
  private async readCachedSubmissions(dir: string): Promise<SlateSubmission[]> {
    let info: Stats;
    try {
      info = await stat(join(dir, SUBMISSIONS_FILE));
    } catch {
      submissionViews.delete(dir);
      return [];
    }
    const view = submissionViews.get(dir);
    if (view && view.size === info.size && view.mtimeMs === info.mtimeMs) return view.entries;
    const entries = await this.readSubmissions(dir);
    submissionViews.set(dir, { size: info.size, mtimeMs: info.mtimeMs, entries });
    return entries;
  }

  /** Keep the warm view honest after our own append, so the next post stays O(1). */
  private async touchSubmissions(dir: string, entry: SlateSubmission): Promise<void> {
    const view = submissionViews.get(dir);
    if (!view) return;
    view.entries.push(entry);
    try {
      const info = await stat(join(dir, SUBMISSIONS_FILE));
      view.size = info.size;
      view.mtimeMs = info.mtimeMs;
    } catch {
      // The file moved under us; the next read rebuilds from disk.
      submissionViews.delete(dir);
    }
  }

  /** One JSON object per line; a torn line is skipped, never fatal. */
  private async readSubmissions(dir: string): Promise<SlateSubmission[]> {
    let raw: string;
    try {
      raw = await readFile(join(dir, SUBMISSIONS_FILE), 'utf8');
    } catch {
      return [];
    }
    const out: SlateSubmission[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as SlateSubmission;
        if (entry && typeof entry.n === "number" && typeof entry.at === "string") out.push(entry);
      } catch {
        // Half-written append from a crash: keep the rest of the file.
      }
    }
    return out;
  }

  /**
   * meta.json is the store's own record. An app of the workspace also gets an app.json —
   * the manifest a reader (or another tool) can understand without knowing this store.
   */
  private async writeMeta(dir: string, meta: SlateMeta): Promise<void> {
    await writeFile(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    if (meta.scope === 'workspace') {
      const current = meta.versions.find((version) => version.n === meta.current);
      const manifest = slateAppManifest(meta, {
        // The manifest describes the folder it sits in, where versions lie flat, so the
        // entry is the version file itself; an archive flattens it to the root entry.
        entry: current ? current.file : slateEntryName(meta.kind),
      });
      await writeFile(join(dir, 'app.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    } else {
      await rm(join(dir, 'app.json'), { force: true });
    }
  }
}
