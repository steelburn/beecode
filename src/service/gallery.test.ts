import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  decodeEntities,
  deriveName,
  Gallery,
  galleryUrl,
  parseMcpPage,
  parseMcpSnippet,
  parseSkillPage,
  parseSitemap,
  skillMarkdownUrl,
  type GalleryLog,
} from './gallery';
import type { GalleryItem } from '../shared/protocol';

// The test runner bundles into dist-test, so resolve the fixtures from the repo root and
// fall back to the bundle location.
const fixturesDir = (): string => {
  const roots = [join(process.cwd(), 'src', 'service', '__fixtures__'), join(__dirname, '__fixtures__')];
  const found = roots.find((dir) => existsSync(join(dir, 'sitemap.xml')));
  return found ?? roots[0];
};

const fixture = (name: string): string => readFileSync(join(fixturesDir(), name), 'utf8');

const silent: GalleryLog = { info: () => {}, warn: () => {} };

const item = (kind: 'skill' | 'mcp', slug: string): GalleryItem => ({
  id: `${kind}:${slug}`,
  kind,
  slug,
  name: deriveName(slug),
  url: galleryUrl(kind, slug),
});

/** A `fetch` stand-in that serves the given body per URL and counts calls. */
function stubFetch(handler: (url: string) => { ok?: boolean; status?: number; body: string }) {
  const calls: string[] = [];
  const impl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const { ok = true, status = 200, body } = handler(url);
    return { ok, status, text: async () => body } as unknown as Response;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

/* ---------------------------------------------------------------- parsing */

test('parseSitemap keeps skill and mcp pages and drops everything else', () => {
  const items = parseSitemap(fixture('sitemap.xml'));
  assert.equal(items.length, 6, 'the /about loc must be ignored');
  assert.deepEqual(
    items.map((entry) => entry.id),
    [
      'skill:generate-lut',
      'skill:telegram-bot-ui',
      'skill:ghostpaw-affinity',
      'mcp:notion',
      'mcp:linear',
      'mcp:hourtick',
    ],
  );
  assert.equal(items[0].url, 'https://agenticskills.io/skills/generate-lut');
  assert.equal(items[3].url, 'https://agenticskills.io/mcp/notion');
  assert.equal(items[0].kind, 'skill');
  assert.equal(items[3].kind, 'mcp');
  assert.equal(items[0].name, 'Generate Lut');
});

test('deriveName and decodeEntities cover the shapes the pages produce', () => {
  assert.equal(deriveName('generate-lut'), 'Generate Lut');
  assert.equal(deriveName('ui'), 'UI');
  assert.equal(decodeEntities('Notion&#x27;s &amp; &quot;hosted&quot; &lt;MCP&gt;'), 'Notion\'s & "hosted" <MCP>');
});

test('parseSkillPage reads name, author, install command and the raw SKILL.md url', () => {
  const target = item('skill', 'generate-lut');
  const detail = parseSkillPage(fixture('skill-page.html'), target);
  assert.equal(detail.name, 'Generate LUT');
  assert.equal(detail.author, 'kaiyihe699-max');
  assert.equal(detail.installCommand, 'npx skills add kaiyihe699-max/codex-skills@generate-lut');
  assert.equal(detail.repo, 'kaiyihe699-max/codex-skills');
  assert.equal(
    detail.skillUrl,
    'https://raw.githubusercontent.com/kaiyihe699-max/codex-skills/HEAD/generate-lut/SKILL.md',
  );
  assert.match(detail.summary ?? '', /color-grading/);
});

test('skillMarkdownUrl is only derived when the repository is known', () => {
  assert.equal(skillMarkdownUrl(undefined, 'x'), undefined);
  assert.equal(
    skillMarkdownUrl('owner/repo', 'x'),
    'https://raw.githubusercontent.com/owner/repo/HEAD/x/SKILL.md',
  );
});

test('parseMcpPage adopts a verified config snippet', () => {
  const target = item('mcp', 'monday');
  const detail = parseMcpPage(fixture('mcp-page.html'), target);
  assert.equal(detail.name, 'Monday.com MCP Server');
  assert.deepEqual(detail.mcp, { transport: 'http', url: 'https://mcp.monday.com/mcp' });
  assert.match(detail.summary ?? '', /monday\.com boards/);
});

test('parseMcpPage leaves mcp undefined when the page carries no snippet', () => {
  const detail = parseMcpPage(fixture('mcp-page-manual.html'), item('mcp', 'notion'));
  assert.equal(detail.mcp, undefined);
  assert.equal(detail.name, 'Notion MCP Server');
});

test('parseMcpSnippet maps stdio servers, args and env', () => {
  const snippet = JSON.stringify({
    mcpServers: {
      demo: { command: 'npx', args: ['-y', 'demo-mcp'], env: { DEMO_KEY: 'value', skip: 42 } },
    },
  });
  assert.deepEqual(parseMcpSnippet(snippet), {
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'demo-mcp'],
    env: { DEMO_KEY: 'value' },
  });
  assert.equal(parseMcpSnippet('not json'), undefined);
  assert.equal(parseMcpSnippet('{"mcpServers":{"x":{"foo":"bar"}}}'), undefined);
});

/* ----------------------------------------------------------------- client */

test('list reads the sitemap once and filters by query and kind', async () => {
  const { impl, calls } = stubFetch(() => ({ body: fixture('sitemap.xml') }));
  const gallery = new Gallery(silent, { fetch: impl });

  const all = await gallery.list();
  assert.equal(all.items.length, 6);
  assert.equal(all.stale, undefined);
  assert.ok(all.fetchedAt);

  const mcpOnly = await gallery.list({ kind: 'mcp' });
  assert.deepEqual(
    mcpOnly.items.map((entry) => entry.slug),
    ['notion', 'linear', 'hourtick'],
  );

  const search = await gallery.list({ query: 'GHOSTPAW' });
  assert.deepEqual(
    search.items.map((entry) => entry.slug),
    ['ghostpaw-affinity'],
  );

  assert.equal(calls.length, 1, 'the catalog must be cached across calls');
  assert.equal(calls[0], 'https://agenticskills.io/sitemap.xml');
});

test('list refetches once the catalog TTL expires', async () => {
  let now = 1_000;
  const { impl, calls } = stubFetch(() => ({ body: fixture('sitemap.xml') }));
  const gallery = new Gallery(silent, { fetch: impl, now: () => now, catalogTtlMs: 1_000 });

  await gallery.list();
  now += 500;
  await gallery.list();
  assert.equal(calls.length, 1);

  now += 600;
  await gallery.list();
  assert.equal(calls.length, 2);
});

test('list serves the stale catalog when a refresh fails', async () => {
  let now = 1_000;
  let fail = false;
  const { impl } = stubFetch(() => {
    if (fail) return { ok: false, status: 503, body: 'nope' };
    return { body: fixture('sitemap.xml') };
  });
  const gallery = new Gallery(silent, { fetch: impl, now: () => now, catalogTtlMs: 1_000 });

  const first = await gallery.list();
  assert.equal(first.items.length, 6);

  fail = true;
  now += 5_000;
  const stale = await gallery.list();
  assert.equal(stale.stale, true);
  assert.equal(stale.items.length, 6, 'the last good catalog is still served');
  assert.match(stale.error ?? '', /503/);
});

test('list reports an error and no items when the first crawl fails', async () => {
  const { impl } = stubFetch(() => ({ ok: false, status: 403, body: '{"error":"forbidden"}' }));
  const gallery = new Gallery(silent, { fetch: impl });
  const result = await gallery.list();
  assert.deepEqual(result.items, []);
  assert.equal(result.stale, false);
  assert.match(result.error ?? '', /403/);
});

test('detail reads one page, enriches the catalog entry and caches it', async () => {
  const { impl, calls } = stubFetch((url) =>
    url.includes('/mcp/')
      ? { body: fixture('mcp-page.html') }
      : { body: fixture('skill-page.html') },
  );
  const gallery = new Gallery(silent, { fetch: impl });

  const skill = await gallery.detail('skill:generate-lut');
  assert.equal(skill.item.id, 'skill:generate-lut');
  assert.equal(skill.name, 'Generate LUT');
  assert.equal(skill.repo, 'kaiyihe699-max/codex-skills');
  assert.equal(calls[0], 'https://agenticskills.io/skills/generate-lut');

  await gallery.detail('skill:generate-lut');
  assert.equal(calls.length, 1, 'a detail page is fetched once per TTL');

  const mcp = await gallery.detail('mcp:monday');
  assert.deepEqual(mcp.mcp, { transport: 'http', url: 'https://mcp.monday.com/mcp' });
});

test('detail rejects an id it cannot address', async () => {
  const { impl } = stubFetch(() => ({ body: fixture('sitemap.xml') }));
  const gallery = new Gallery(silent, { fetch: impl });
  await assert.rejects(() => gallery.detail('generate-lut'), /unknown gallery id/);
});
