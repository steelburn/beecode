import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { GalleryProgress } from '../shared/protocol';
import { SnapshotGalleryCatalog, snapshotOrigin } from './gallerySnapshot';

const SCHEMA = 'ai-skill-gallery/v1';

const MANIFEST = {
  schema: SCHEMA,
  schemaVersion: 1,
  snapshotId: 'snap-1',
  generatedAt: '2026-01-01T00:00:00.000Z',
  etag: '"abc"',
  ttlSeconds: 900,
  files: [
    { path: '/v1/index.json', bytes: 240 },
    { path: '/v1/categories.json', bytes: 90 },
    { path: '/v1/categories/design.json', bytes: 200 },
    { path: '/v1/mcp.json', bytes: 120 },
  ],
};

const CATEGORIES = {
  schema: SCHEMA,
  total: 3,
  categories: [
    { id: 'design', label: 'Design & UI/UX', items: 1, skills: 0, mcp: 1 },
    { id: 'testing', label: 'Testing & QA', items: 2, skills: 2, mcp: 0 },
  ],
};

const row = (
  id: string,
  name: string,
  kind: 'skill' | 'mcp' = 'skill',
  category = 'design',
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  kind,
  name,
  url: `https://agenticskills.io/${kind}/${name}`,
  source: 'agenticskills',
  summary: `${name} summary`,
  category,
  detailState: 'ready',
  ...extra,
});

const DESIGN = {
  schema: SCHEMA,
  category: 'design',
  label: 'Design & UI/UX',
  total: 2,
  items: [row('skill:figma', 'Figma helper'), row('mcp:excalidraw', 'Excalidraw MCP', 'mcp')],
};

const INDEX = {
  schema: SCHEMA,
  items: [
    ...DESIGN.items,
    row('skill:vitest', 'Vitest runner', 'skill', 'testing'),
    row('skill:playwright', 'Playwright runner', 'skill', 'testing'),
  ],
};

const MCP = {
  schema: SCHEMA,
  kind: 'mcp',
  items: [
    row('mcp:excalidraw', 'Excalidraw MCP', 'mcp', 'design', {
      description: 'Draw on an infinite canvas.',
      author: 'excalidraw',
      mcp: { name: 'excalidraw', transport: 'stdio', command: 'npx', args: ['-y', 'excalidraw-mcp'] },
    }),
  ],
};

const EMPTY = { items: [], total: 0, fetchedAt: '2026-01-01T00:00:00.000Z' };

const ROUTES: Record<string, unknown> = {
  '/v1/manifest.json': MANIFEST,
  '/v1/categories.json': CATEGORIES,
  '/v1/index.json': INDEX,
  '/v1/categories/design.json': DESIGN,
  '/v1/mcp.json': MCP,
};

/** A snapshot as a fetch implementation, recording the paths it was asked for. */
function server(routes: Record<string, unknown>, seen: string[] = []): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    seen.push(path);
    const body = routes[path];
    if (body === undefined) return new Response('missing', { status: 404 });
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

async function catalog(options: {
  seen?: string[];
  progress?: GalleryProgress[];
  routes?: Record<string, unknown>;
  cachePath?: string;
  fallback?: ConstructorParameters<typeof SnapshotGalleryCatalog>[0]['fallback'];
} = {}): Promise<SnapshotGalleryCatalog> {
  const cachePath = options.cachePath ?? join(await mkdtemp(join(tmpdir(), 'gallery-snapshot-')), 'catalog.json');
  return new SnapshotGalleryCatalog({
    origin: 'https://gallery.test',
    cachePath,
    fetch: server(options.routes ?? ROUTES, options.seen),
    now: () => 1_000,
    ...(options.progress ? { onProgress: (progress) => options.progress?.push(progress) } : {}),
    ...(options.fallback ? { fallback: options.fallback } : {}),
  });
}

test('a category is one manifest, one chips file and one bucket', async () => {
  const seen: string[] = [];
  const gallery = await catalog({ seen });
  const result = await gallery.list({ category: 'design' });

  assert.deepEqual(seen, ['/v1/manifest.json', '/v1/categories.json', '/v1/categories/design.json']);
  assert.equal(result.category, 'design');
  assert.equal(result.total, 2);
  assert.deepEqual(
    result.items.map((item) => item.name),
    ['Excalidraw MCP', 'Figma helper'],
  );
  // The chips are ordered by how much sits behind them, so the biggest bucket leads.
  assert.deepEqual(
    result.categories?.map((entry) => [entry.id, entry.items]),
    [
      ['testing', 2],
      ['design', 1],
    ],
  );
});

test('the all bucket pages through the index without the caller filtering', async () => {
  const seen: string[] = [];
  const gallery = await catalog({ seen });
  const first = await gallery.list({ limit: 2 });
  assert.deepEqual(seen, ['/v1/manifest.json', '/v1/categories.json', '/v1/index.json']);
  assert.equal(first.category, 'all');
  assert.equal(first.total, 4);
  assert.equal(first.items.length, 2);

  const second = await gallery.list({ limit: 2, offset: 2 });
  assert.equal(second.items.length, 2);
  assert.notDeepEqual(
    second.items.map((item) => item.id),
    first.items.map((item) => item.id),
  );
  // The index is in memory now: paging costs no second request.
  assert.deepEqual(seen.length, 3);
});

test('a search reaches the service, which filters the bucket it read', async () => {
  const gallery = await catalog();
  const result = await gallery.list({ query: 'figma' });
  assert.deepEqual(
    result.items.map((item) => item.name),
    ['Figma helper'],
  );
  assert.equal(result.total, 1);

  const mcp = await gallery.list({ kind: 'mcp' });
  assert.deepEqual(
    mcp.items.map((item) => item.name),
    ['Excalidraw MCP'],
  );
});

test('the manifest byte count drives the progress the card paints', async () => {
  const progress: GalleryProgress[] = [];
  const gallery = await catalog({ progress });
  await gallery.list({ category: 'design' });

  const design = progress.filter((event) => event.scope === 'design');
  assert.ok(design.length >= 2, 'a start and a finish at least');
  // A determinate bar: the manifest says 200 bytes for this bucket.
  assert.equal(design[0]?.total, 200);
  assert.equal(design[0]?.percent, 0);
  assert.equal(design[0]?.received, 0);
  const last = design[design.length - 1];
  assert.equal(last?.done, true);
  assert.equal(last?.percent, 100);
  assert.equal(last?.label, 'Design & UI/UX');
});

test('the whole catalog is one labelled download', async () => {
  const progress: GalleryProgress[] = [];
  const gallery = await catalog({ progress });
  await gallery.list({});
  const all = progress.filter((event) => event.scope === 'all');
  assert.equal(all[0]?.label, 'the whole gallery');
  assert.equal(all[0]?.total, 240);
});

test('a copy on disk answers the next start with no request at all', async () => {
  const cachePath = join(await mkdtemp(join(tmpdir(), 'gallery-snapshot-')), 'catalog.json');
  const first = await catalog({ cachePath });
  await first.list({ category: 'design' });
  await waitFor(() => existsSync(join(cachePath, '..', 'gallery-snapshot', 'items-design.json')));

  const offline = new SnapshotGalleryCatalog({
    origin: 'https://gallery.test',
    cachePath,
    fetch: (async () => {
      throw new Error('the disk copy should have answered this');
    }) as typeof fetch,
    now: () => 2_000,
  });
  const result = await offline.list({ category: 'design' });
  assert.equal(result.cached, true);
  assert.equal(result.items.length, 2);
});

test('an mcp row gains its server definition from the definitions file', async () => {
  const seen: string[] = [];
  const gallery = await catalog({ seen });
  await gallery.list({ category: 'design' });
  const detail = await gallery.detail('mcp:excalidraw');
  assert.ok(seen.includes('/v1/mcp.json'), 'the definitions file is read on demand');
  assert.equal(detail.mcp?.command, 'npx');
  assert.deepEqual(detail.mcp?.args, ['-y', 'excalidraw-mcp']);
  assert.equal(detail.author, 'excalidraw');
  assert.equal(detail.description, 'Draw on an infinite canvas.');
});

test('a skill row is answered without any request', async () => {
  const seen: string[] = [];
  const gallery = await catalog({ seen });
  await gallery.list({ category: 'design' });
  const before = seen.length;
  const detail = await gallery.detail('skill:figma');
  assert.equal(detail.name, 'Figma helper');
  assert.equal(detail.summary, 'Figma helper summary');
  assert.equal(seen.length, before, 'no request: the row already carried its summary');
});

test('an unlisted row falls back to the index', async () => {
  const seen: string[] = [];
  const gallery = await catalog({ seen });
  const detail = await gallery.detail('skill:vitest');
  assert.equal(detail.name, 'Vitest runner');
  assert.ok(seen.includes('/v1/index.json'));
});

test('a skill install asks the scraping client for the recipe, not the catalog', async () => {
  const asked: string[] = [];
  const gallery = await catalog({
    fallback: {
      list: async () => EMPTY,
      detail: async () => {
        throw new Error('not used');
      },
      resolveSkillUrls: async (detail) => {
        asked.push(detail.item.id);
        return ['https://raw.githubusercontent.com/acme/skills/HEAD/figma/SKILL.md'];
      },
      resolveSkillUrl: async () => undefined,
    },
  });
  await gallery.list({ category: 'design' });
  const detail = await gallery.detail('skill:figma');
  const urls = await gallery.resolveSkillUrls(detail);
  assert.deepEqual(asked, ['skill:figma']);
  assert.deepEqual(urls, ['https://raw.githubusercontent.com/acme/skills/HEAD/figma/SKILL.md']);
});

test('a declared skill file outranks a page read', async () => {
  const gallery = await catalog({
    routes: {
      ...ROUTES,
      '/v1/mcp.json': {
        schema: SCHEMA,
        kind: 'mcp',
        items: [
          row('mcp:excalidraw', 'Excalidraw MCP', 'mcp', 'design', {
            skillFiles: ['skills/canvas/SKILL.md'],
          }),
        ],
      },
    },
    fallback: {
      list: async () => EMPTY,
      detail: async () => {
        throw new Error('not used');
      },
      resolveSkillUrls: async () => {
        throw new Error('the row already names its files');
      },
      resolveSkillUrl: async () => undefined,
    },
  });
  await gallery.list({ category: 'design' });
  const detail = await gallery.detail('mcp:excalidraw');
  assert.deepEqual(await gallery.resolveSkillUrls(detail), ['skills/canvas/SKILL.md']);
});

test('an unreachable snapshot scrapes instead of failing the panel', async () => {
  const gallery = await catalog({
    routes: {},
    fallback: {
      list: async () => ({ ...EMPTY, error: 'scraped' }),
      detail: async () => {
        throw new Error('not used');
      },
      resolveSkillUrls: async () => [],
      resolveSkillUrl: async () => undefined,
    },
  });
  const result = await gallery.list({ category: 'design' });
  assert.equal(result.error, 'scraped');
});

test('the snapshot origin defaults to the published gallery', () => {
  assert.equal(snapshotOrigin(undefined, {}), 'https://steelburn.github.io/ai-skill-gallery');
  assert.equal(snapshotOrigin('', {}), 'https://steelburn.github.io/ai-skill-gallery');
  assert.equal(
    snapshotOrigin('http://localhost:8080/', {}),
    'http://localhost:8080',
    'a trailing slash is tolerated',
  );
  assert.equal(
    snapshotOrigin(undefined, { BEECODE_GALLERY_SNAPSHOT_URL: 'https://example.test' }),
    'https://example.test',
  );
  assert.equal(snapshotOrigin('scrape', {}), '', 'an explicit scrape opts out of the snapshot');
});

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('the cache write never landed');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
