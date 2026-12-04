import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  collectionGate,
  decodeEntities,
  deriveName,
  Gallery,
  galleryItem,
  galleryUrl,
  mcpFromCommandLine,
  mcpFromRecipe,
  parseMcpPage,
  parseMcpSnippet,
  parseSkillPage,
  parseSkillRecipe,
  parseSitemap,
  parseSkillsShPage,
  parseSkillsShSitemap,
  skillFileLabel,
  skillsShItem,
  skillMarkdownUrl,
  skillMarkdownUrls,
  type GalleryLog,
} from './gallery';
import type { GalleryDetail, GalleryItem } from '../shared/protocol';

// The test runner bundles into dist-test, so resolve the fixtures from the repo root and
// fall back to the bundle location.
const fixturesDir = (): string => {
  const roots = [join(process.cwd(), 'src', 'service', '__fixtures__'), join(__dirname, '__fixtures__')];
  const found = roots.find((dir) => existsSync(join(dir, 'sitemap.xml')));
  return found ?? roots[0];
};

const fixture = (name: string): string => readFileSync(join(fixturesDir(), name), 'utf8');

const silent: GalleryLog = { info: () => {}, warn: () => {} };

/** Let a background refresh finish: the service never waits for it. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));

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

test('list reads every sitemap once and filters by query and kind', async () => {
  const { impl, calls } = stubFetch((url) => ({
    body: fixture(url.includes('agenticskills.io') ? 'sitemap.xml' : 'sitemap-skills-sh.xml'),
  }));
  const gallery = new Gallery(silent, { fetch: impl });

  const all = await gallery.list();
  assert.equal(all.items.length, 8, 'six agenticskills entries and two from skills.sh');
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

  assert.equal(calls.length, 3, 'every sitemap is read once and then cached');
  assert.equal(calls[0], 'https://agenticskills.io/sitemap.xml');
  assert.ok(calls.some((url) => url === 'https://skills.sh/sitemap-skills-1.xml'));
});

test('list refetches once the catalog TTL expires', async () => {
  let now = 1_000;
  const { impl, calls } = stubFetch((url) => ({
    body: fixture(url.includes('agenticskills.io') ? 'sitemap.xml' : 'sitemap-skills-sh.xml'),
  }));
  const gallery = new Gallery(silent, { fetch: impl, now: () => now, catalogTtlMs: 1_000 });

  await gallery.list();
  now += 500;
  await gallery.list();
  assert.equal(calls.length, 3, 'three sitemaps, one per catalog file');

  now += 600;
  await gallery.list();
  assert.equal(calls.length, 6);
});

test('list serves the stale catalog at once and reports the failed refresh afterwards', async () => {
  let now = 1_000;
  let fail = false;
  const { impl } = stubFetch((url) => {
    if (fail) return { ok: false, status: 503, body: 'nope' };
    return { body: fixture(url.includes('agenticskills.io') ? 'sitemap.xml' : 'sitemap-skills-sh.xml') };
  });
  const gallery = new Gallery(silent, { fetch: impl, now: () => now, catalogTtlMs: 1_000 });

  const first = await gallery.list();
  assert.equal(first.items.length, 8);

  fail = true;
  now += 5_000;
  const stale = await gallery.list();
  assert.equal(stale.items.length, 8, 'the last good catalog is still served');
  assert.equal(stale.stale, true, 'the copy on hand is older than the TTL');
  assert.equal(stale.refreshing, true, 'and the refetch runs behind the response');

  await settle();
  const after = await gallery.list();
  assert.match(after.error ?? '', /503/, 'the failed refresh is reported on the next look');
  assert.equal(after.items.length, 8, 'without losing the rows already on screen');
});

test('list reports the failure when the first crawl fails', async () => {
  const { impl } = stubFetch(() => ({ ok: false, status: 403, body: '{"error":"forbidden"}' }));
  const gallery = new Gallery(silent, { fetch: impl });
  await assert.rejects(gallery.list(), /403/);
});

test('detail reads one page, enriches the catalog entry and caches it', async () => {
  const { impl, calls } = stubFetch((url) => {
    if (url.includes('/mcp/')) return { body: fixture('mcp-page.html') };
    if (url.startsWith('https://raw.githubusercontent.com/')) {
      return { body: '# Generate LUT\n\nTurns a curve list into a .cube file.' };
    }
    return { body: fixture('skill-page.html') };
  });
  const gallery = new Gallery(silent, { fetch: impl });

  const skill = await gallery.detail('skill:generate-lut');
  assert.equal(skill.item.id, 'skill:generate-lut');
  assert.equal(skill.name, 'Generate LUT');
  assert.equal(skill.repo, 'kaiyihe699-max/codex-skills');
  assert.equal(calls[0], 'https://agenticskills.io/skills/generate-lut');
  assert.match(skill.skillUrl ?? '', /SKILL\.md$/);
  assert.match(skill.skillPreview ?? '', /^# Generate LUT/);

  const reads = calls.length;
  await gallery.detail('skill:generate-lut');
  assert.equal(calls.length, reads, 'a detail page is fetched once per TTL');

  const mcp = await gallery.detail('mcp:monday');
  assert.deepEqual(mcp.mcp, { transport: 'http', url: 'https://mcp.monday.com/mcp' });
});

/** A catalog stub where agenticskills serves its sitemap and skills.sh its own. */
const bothCatalogs = (url: string) => ({
  body: fixture(url.includes('agenticskills.io') ? 'sitemap.xml' : 'sitemap-skills-sh.xml'),
});

test('parseSkillsShSitemap keeps only /owner/repo/skill addresses', () => {
  const items = parseSkillsShSitemap(fixture('sitemap-skills-sh.xml'));
  assert.deepEqual(
    items.map((entry) => entry.slug),
    ['vercel-labs/skills/find-skills', 'heygen-com/hyperframes/hyperframes-cli'],
  );
  assert.ok(items.every((entry) => entry.source === 'skills.sh'));
  assert.equal(items[0].id, 'skill:skills.sh/vercel-labs/skills/find-skills');
  assert.equal(items[0].url, 'https://skills.sh/vercel-labs/skills/find-skills');
  assert.equal(items[0].name, 'find-skills');
});

test('skillsShItem takes a bare path and refuses another host', () => {
  assert.equal(skillsShItem('/acme/tools/lint')?.slug, 'acme/tools/lint');
  assert.equal(skillsShItem('https://agenticskills.io/skills/generate-lut'), undefined);
  assert.equal(skillsShItem('https://www.skills.sh/vercel-labs/skills'), undefined);
});

test('parseSkillsShPage reads the crawler block and the printed install line', () => {
  const entry = galleryItem('skill', 'vercel-labs/skills/find-skills', 'skills.sh');
  const parsed = parseSkillsShPage(fixture('skill-page-skills-sh.html'), entry);
  assert.equal(parsed.name, 'find-skills');
  assert.equal(parsed.repo, 'vercel-labs/skills');
  assert.equal(parsed.author, 'vercel-labs');
  assert.equal(parsed.skillPath, 'find-skills');
  assert.match(parsed.summary ?? '', /discover and install agent skills/);
});

test('list merges both catalogs and keeps their sources apart', async () => {
  const { impl } = stubFetch(bothCatalogs);
  const gallery = new Gallery(silent, { fetch: impl });
  const { items, total } = await gallery.list({ kind: 'skill' });
  assert.equal(total, items.length);
  const fromSkillsSh = items.filter((entry) => entry.source === 'skills.sh');
  const fromAgentic = items.filter((entry) => entry.source === 'agenticskills');
  assert.equal(fromSkillsSh.length, 2);
  assert.equal(fromAgentic.length, 3);

  const searched = await gallery.list({ query: 'find-skills' });
  assert.deepEqual(
    searched.items.map((entry) => entry.id),
    ['skill:skills.sh/vercel-labs/skills/find-skills'],
  );
});

test('a failing catalog leaves the other one usable', async () => {
  const { impl } = stubFetch((url) => {
    if (url.includes('skills.sh')) return { ok: false, status: 500, body: 'boom' };
    return { body: fixture('sitemap.xml') };
  });
  const gallery = new Gallery(silent, { fetch: impl });
  const result = await gallery.list();
  assert.equal(result.items.length, 6, 'the readable catalog is served');
  assert.equal(result.items.every((entry) => entry.source === 'agenticskills'), true);
  assert.match(result.error ?? '', /skills\.sh: .*500/, 'and the failure names the catalog');
  assert.equal(result.stale, undefined);
});

test('detail routes a skills.sh id to its own page', async () => {
  const { impl, calls } = stubFetch(() => ({ body: fixture('skill-page-skills-sh.html') }));
  const gallery = new Gallery(silent, { fetch: impl });
  const detail = await gallery.detail('skill:skills.sh/vercel-labs/skills/find-skills');
  assert.equal(calls[0], 'https://skills.sh/vercel-labs/skills/find-skills');
  assert.equal(detail.item.source, 'skills.sh');
  assert.equal(detail.name, 'find-skills');
  assert.equal(detail.repo, 'vercel-labs/skills');
});

test('detail rejects an id it cannot address', async () => {
  const { impl } = stubFetch(() => ({ body: fixture('sitemap.xml') }));
  const gallery = new Gallery(silent, { fetch: impl });
  await assert.rejects(() => gallery.detail('generate-lut'), /unknown gallery id/);
});


test('the catalog is written to disk and the next run reads no network at all', async () => {
  const cachePath = join(tmpdir(), `gallery-cache-${process.pid}-${Date.now()}.json`);
  const { impl, calls } = stubFetch((url) => ({
    body: fixture(url.includes('agenticskills.io') ? 'sitemap.xml' : 'sitemap-skills-sh.xml'),
  }));
  const first = new Gallery(silent, { fetch: impl, cachePath });
  const warm = await first.list();
  assert.equal(warm.items.length, 8);
  assert.equal(warm.cached, undefined, 'the first run reads the sites');
  const reads = calls.length;
  assert.equal(existsSync(cachePath), true, 'and leaves the catalog on disk');

  const second = new Gallery(silent, { fetch: impl, cachePath });
  const cold = await second.list();
  assert.equal(cold.items.length, 8, 'a new process serves the same rows');
  assert.equal(cold.cached, true);
  assert.equal(calls.length, reads, 'without touching the network');

  const filtered = await second.list({ kind: 'mcp' });
  assert.equal(filtered.cached, true, 'a filtered look is served from the same copy');
  await rm(cachePath, { force: true });
});

test('an aged disk cache is served at once and refreshed behind the request', async () => {
  const cachePath = join(tmpdir(), `gallery-cache-old-${process.pid}-${Date.now()}.json`);
  const { impl } = stubFetch((url) => ({
    body: fixture(url.includes('agenticskills.io') ? 'sitemap.xml' : 'sitemap-skills-sh.xml'),
  }));
  const first = new Gallery(silent, { fetch: impl, cachePath, now: () => 1_000, catalogTtlMs: 1_000 });
  await first.list();

  const second = new Gallery(silent, {
    fetch: impl,
    cachePath,
    now: () => 10_000,
    catalogTtlMs: 1_000,
  });
  const result = await second.list({ source: 'skills.sh' });
  assert.equal(result.items.length, 2, 'the rows are there before the refetch returns');
  assert.equal(result.cached, true);
  assert.equal(result.stale, true);
  assert.equal(result.refreshing, true);

  await settle();
  const fresh = await second.list({ source: 'skills.sh' });
  assert.equal(fresh.cached, undefined, 'the refreshed copy replaces the one read from disk');
  await rm(cachePath, { force: true });
});

test('a corrupt cache file is ignored rather than fatal', async () => {
  const cachePath = join(tmpdir(), `gallery-cache-bad-${process.pid}-${Date.now()}.json`);
  await writeFile(cachePath, '{ not json', 'utf8');
  const { impl } = stubFetch((url) => ({
    body: fixture(url.includes('agenticskills.io') ? 'sitemap.xml' : 'sitemap-skills-sh.xml'),
  }));
  const gallery = new Gallery(silent, { fetch: impl, cachePath });
  const result = await gallery.list();
  assert.equal(result.items.length, 8);
  await rm(cachePath, { force: true });
});

test('a source filter reads and returns one catalog only', async () => {
  const { impl, calls } = stubFetch((url) => ({
    body: fixture(url.includes('agenticskills.io') ? 'sitemap.xml' : 'sitemap-skills-sh.xml'),
  }));
  const gallery = new Gallery(silent, { fetch: impl });
  const result = await gallery.list({ source: 'agenticskills' });
  assert.equal(result.source, 'agenticskills');
  assert.equal(result.items.every((entry) => entry.source === 'agenticskills'), true);
  assert.equal(
    calls.some((url) => url.includes('skills.sh')),
    false,
    'the other catalog is not read for a one-catalog request',
  );
});

test('refresh refetches a catalog that is still fresh; a plain list does not', async () => {
  const { impl, calls } = stubFetch((url) => ({
    body: fixture(url.includes('agenticskills.io') ? 'sitemap.xml' : 'sitemap-skills-sh.xml'),
  }));
  const gallery = new Gallery(silent, { fetch: impl });
  await gallery.list({ source: 'agenticskills' });
  const before = calls.length;

  await gallery.list({ source: 'agenticskills' });
  assert.equal(calls.length, before, 'a fresh catalog is not read again');

  await gallery.list({ source: 'agenticskills', refresh: true });
  assert.equal(calls.length, before + 1, 'refresh reads it again');
});

/* ----------------------------------------- npx / repo resolution (gallery) */

type Route = { ok: boolean; body?: string };

/** A fetch stub that answers by URL; anything unmatched is a 404, like raw.githubusercontent. */
function stubRespond(route: (url: string) => Route) {
  return async (input: unknown): Promise<Response> => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : String((input as Request).url);
    const answer = route(url);
    return {
      ok: answer.ok,
      status: answer.ok ? 200 : 404,
      text: async () => answer.body ?? '',
    } as unknown as Response;
  };
}

function detailOf(name: string, kind: 'skill' | 'mcp', slug: string): GalleryDetail {
  const listed = item(kind, slug);
  return { item: listed, name: listed.name, summary: '', description: '', ...parseSkillPage(fixture(name), listed) };
}

test('parseSkillRecipe reads the repo, the pinned name and the folder from one page', () => {
  const recipe = parseSkillRecipe(fixture('skill-page.html'));
  assert.equal(recipe.repo, 'kaiyihe699-max/codex-skills');
  assert.equal(recipe.name, 'generate-lut');
  assert.equal(recipe.path, 'generate-lut');
  assert.match(recipe.installCommand ?? '', /^npx skills add kaiyihe699-max\/codex-skills@generate-lut$/);
});

test('parseSkillRecipe turns the sparse-checkout recipe into the folder the skill lives in', () => {
  const recipe = parseSkillRecipe(fixture('skill-page-nested.html'));
  assert.equal(recipe.repo, 'hlibsuslov/telegram-bot-ui');
  assert.equal(recipe.name, undefined);
  assert.equal(recipe.path, 'skills/telegram-bot-ui');
});

test('parseSkillRecipe finds the repo on a page that only prints the plugin recipe', () => {
  const recipe = parseSkillRecipe(fixture('skill-page-plugin.html'));
  assert.equal(recipe.repo, 'addyosmani/agent-skills');
  assert.equal(recipe.installCommand, undefined);
  assert.equal(recipe.path, 'plugins/agent-skills/skills/code-reviewer');
});

test('skillMarkdownUrls orders the candidates and drops duplicates', () => {
  assert.deepEqual(skillMarkdownUrls('owner/repo', 'foo', { path: 'skills/foo', name: 'foo' }), [
    'https://raw.githubusercontent.com/owner/repo/HEAD/skills/foo/SKILL.md',
    'https://raw.githubusercontent.com/owner/repo/HEAD/foo/SKILL.md',
    'https://raw.githubusercontent.com/owner/repo/HEAD/.claude/skills/foo/SKILL.md',
    'https://raw.githubusercontent.com/owner/repo/HEAD/SKILL.md',
  ]);
  assert.deepEqual(skillMarkdownUrls(undefined, 'foo'), []);
});

test('parseSkillPage keeps the recipe folder, so an install knows where to look', () => {
  const detail = detailOf('skill-page-nested.html', 'skill', 'telegram-bot-ui');
  assert.equal(detail.repo, 'hlibsuslov/telegram-bot-ui');
  assert.equal(detail.skillPath, 'skills/telegram-bot-ui');
  assert.equal(detail.skillUrl, 'https://raw.githubusercontent.com/hlibsuslov/telegram-bot-ui/HEAD/telegram-bot-ui/SKILL.md');
});

test('resolveSkillUrl walks the candidates and stops at the first readable SKILL.md', async () => {
  const detail = detailOf('skill-page-nested.html', 'skill', 'telegram-bot-ui');
  const seen: string[] = [];
  const gallery = new Gallery(silent, {
    fetch: stubRespond((url) => {
      seen.push(url);
      return url.endsWith('/HEAD/telegram-bot-ui/SKILL.md') ? { ok: true, body: '# Telegram Bot UI' } : { ok: false };
    }),
  });
  assert.equal(
    await gallery.resolveSkillUrl(detail),
    'https://raw.githubusercontent.com/hlibsuslov/telegram-bot-ui/HEAD/telegram-bot-ui/SKILL.md',
  );
  assert.deepEqual(seen, [
    'https://raw.githubusercontent.com/hlibsuslov/telegram-bot-ui/HEAD/skills/telegram-bot-ui/SKILL.md',
    'https://raw.githubusercontent.com/hlibsuslov/telegram-bot-ui/HEAD/telegram-bot-ui/SKILL.md',
  ]);
});

test('resolveSkillUrl asks the repo tree when every guessed path misses', async () => {
  const detail: GalleryDetail = {
    item: item('skill', 'code-reviewer'),
    name: 'Code Reviewer',
    summary: '',
    description: '',
    repo: 'addyosmani/agent-skills',
    skillPath: 'skills/code-reviewer',
  };
  const tree = JSON.stringify({ tree: [{ path: 'README.md' }, { path: 'plugins/agent-skills/skills/code-reviewer/SKILL.md' }] });
  const gallery = new Gallery(silent, {
    fetch: stubRespond((url) =>
      url.startsWith('https://api.github.com/repos/addyosmani/agent-skills/') ||
      url.endsWith('/HEAD/plugins/agent-skills/skills/code-reviewer/SKILL.md')
        ? { ok: true, body: url.startsWith('https://api.github.com') ? tree : '# Code Reviewer' }
        : { ok: false },
    ),
  });
  assert.equal(
    await gallery.resolveSkillUrl(detail),
    'https://raw.githubusercontent.com/addyosmani/agent-skills/HEAD/plugins/agent-skills/skills/code-reviewer/SKILL.md',
  );
});

test('resolveSkillUrl answers undefined when nothing in the repo matches', async () => {
  const detail: GalleryDetail = { item: item('skill', 'ghost'), name: 'Ghost', summary: '', description: '', repo: 'nobody/nothing' };
  const gallery = new Gallery(silent, { fetch: stubRespond(() => ({ ok: false })) });
  assert.equal(await gallery.resolveSkillUrl(detail), undefined);
});

test('parseMcpPage lifts a stdio server from an npx recipe when the page carries no JSON', () => {
  const detail = parseMcpPage(fixture('mcp-page-npx.html'), item('mcp', 'task-master'));
  assert.deepEqual(detail.mcp, { transport: 'stdio', command: 'npx', args: ['-y', 'task-master-ai'] });
});

test('mcpFromRecipe refuses a vendor installer recipe', () => {
  assert.equal(mcpFromRecipe('<pre><code>npx ctx7 setup</code></pre>'), undefined);
  assert.deepEqual(mcpFromRecipe('<pre><code>npx -y @scope/server --port 1</code></pre>'), {
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@scope/server', '--port', '1'],
  });
});

test('mcpFromRecipe reads a hosted server from a claude mcp add line', () => {
  assert.deepEqual(
    mcpFromCommandLine('claude mcp add --transport http atlassian https://mcp.atlassian.com/v2/mcp'),
    { transport: 'http', url: 'https://mcp.atlassian.com/v2/mcp' },
  );
  assert.deepEqual(mcpFromCommandLine('claude mcp add taskmaster-ai -- npx -y task-master-ai'), {
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'task-master-ai'],
  });
  assert.equal(mcpFromCommandLine('claude mcp add --transport http linear-server'), undefined);
});

test('mcpFromRecipe reads a "servers" JSON block, not just "mcpServers"', () => {
  const html =
    '<pre><code>{ "servers": { "github": { "type": "http", "url": "https://api.githubcopilot.com/mcp/" } } }</code></pre>';
  assert.deepEqual(mcpFromRecipe(html), { transport: 'http', url: 'https://api.githubcopilot.com/mcp/' });
});


test('parseSkillRecipe treats a plugin page as a collection of SKILL.md files', () => {
  const recipe = parseSkillRecipe(fixture('skill-page-collection.html'));
  assert.equal(recipe.repo, 'dotnet/skills');
  assert.equal(recipe.plugin, 'dotnet-ai');
  assert.match(recipe.installCommand ?? '', /^\/plugin install dotnet-ai@dotnet-agent-skills$/);
  assert.deepEqual(recipe.files, [
    'https://raw.githubusercontent.com/dotnet/skills/main/plugins/dotnet-ai/skills/build-dotnet-app/SKILL.md',
    'https://raw.githubusercontent.com/dotnet/skills/main/plugins/dotnet-ai/skills/test-dotnet-app/SKILL.md',
  ]);
});

test('resolveSkillUrls verifies every member of a collection and drops a stale link', async () => {
  const detail = detailOf('skill-page-collection.html', 'skill', 'dotnet-ai');
  const seen: string[] = [];
  const gallery = new Gallery(silent, {
    fetch: stubRespond((url) => {
      seen.push(url);
      // The page still links a member the repo has moved away: it must not be counted.
      return { ok: !url.includes('test-dotnet-app') };
    }),
  });
  assert.deepEqual(await gallery.resolveSkillUrls(detail), [detail.skillFiles?.[0]]);
  assert.deepEqual(seen, detail.skillFiles);
});

test('resolveSkillUrls reads a plugin folder from the repo tree when the page links nothing', async () => {
  const detail: GalleryDetail = {
    item: item('skill', 'addy-agent-skills'),
    name: 'Agent Skills',
    summary: '',
    description: '',
    repo: 'addyosmani/agent-skills',
    installCommand: '/plugin install agent-skills@addy-agent-skills',
  };
  const tree = JSON.stringify({
    tree: [
      { path: 'plugins/agent-skills/skills/code-reviewer/SKILL.md' },
      { path: 'plugins/agent-skills/skills/test-writer/SKILL.md' },
      { path: 'plugins/other/skills/nope/SKILL.md' },
      { path: 'tests/fixtures/skills/fake/SKILL.md' },
    ],
  });
  const gallery = new Gallery(silent, {
    fetch: stubRespond((url) => (url.startsWith('https://api.github.com/') ? { ok: true, body: tree } : { ok: false })),
  });
  assert.deepEqual(await gallery.resolveSkillUrls(detail), [
    'https://raw.githubusercontent.com/addyosmani/agent-skills/HEAD/plugins/agent-skills/skills/code-reviewer/SKILL.md',
    'https://raw.githubusercontent.com/addyosmani/agent-skills/HEAD/plugins/agent-skills/skills/test-writer/SKILL.md',
  ]);
});

test('resolveSkillUrls installs the repo pack when the plugin name is no folder', async () => {
  const detail: GalleryDetail = {
    item: item('skill', 'addy-agent-skills'),
    name: 'Agent Skills',
    summary: '',
    description: '',
    repo: 'addyosmani/agent-skills',
    installCommand: '/plugin install agent-skills@addy-agent-skills',
  };
  const tree = JSON.stringify({
    tree: [{ path: 'skills/code-reviewer/SKILL.md' }, { path: 'skills/test-writer/SKILL.md' }, { path: 'README.md' }],
  });
  const gallery = new Gallery(silent, {
    fetch: stubRespond((url) => (url.startsWith('https://api.github.com/') ? { ok: true, body: tree } : { ok: false })),
  });
  assert.deepEqual(await gallery.resolveSkillUrls(detail), [
    'https://raw.githubusercontent.com/addyosmani/agent-skills/HEAD/skills/code-reviewer/SKILL.md',
    'https://raw.githubusercontent.com/addyosmani/agent-skills/HEAD/skills/test-writer/SKILL.md',
  ]);
});

test('collectionGate asks before a pack is written and waves a single skill through', () => {
  const files = [
    'https://raw.githubusercontent.com/o/r/HEAD/skills/a/SKILL.md',
    'https://raw.githubusercontent.com/o/r/HEAD/skills/b/SKILL.md',
  ];
  assert.deepEqual(collectionGate(files, false), {
    count: 2,
    files: ['skills/a/SKILL.md', 'skills/b/SKILL.md'],
    declared: 2,
  });
  // Already confirmed, or only one file: nothing to ask about.
  assert.equal(collectionGate(files, true), undefined);
  assert.equal(collectionGate([files[0]!], false), undefined);
  assert.equal(collectionGate([], false), undefined);
  // A pack page whose members mostly went away is still a pack: the page count gates too.
  assert.deepEqual(collectionGate([files[0]!], false, 5), {
    count: 1,
    files: ['skills/a/SKILL.md'],
    declared: 5,
  });
});

test('collectionGate names the members a confirmed collection would write', async () => {
  const detail = detailOf('skill-page-collection.html', 'skill', 'dotnet-ai');
  const gallery = new Gallery(silent, {
    fetch: stubRespond(() => ({ ok: true, body: '# skill' })),
  });
  const urls = await gallery.resolveSkillUrls(detail);
  const gate = collectionGate(urls, false, detail.skillFiles?.length ?? 0);
  assert.equal(gate?.count, 2);
  assert.equal(gate?.declared, 2);
  assert.deepEqual(gate?.files, [
    'plugins/dotnet-ai/skills/build-dotnet-app/SKILL.md',
    'plugins/dotnet-ai/skills/test-dotnet-app/SKILL.md',
  ]);
  assert.equal(collectionGate(urls, true), undefined);
});

test('skillFileLabel keeps a url that is not a raw GitHub file as it is', () => {
  assert.equal(
    skillFileLabel('https://raw.githubusercontent.com/o/r/HEAD/skills/web-design/SKILL.md'),
    'skills/web-design/SKILL.md',
  );
  assert.equal(skillFileLabel('https://example.com/SKILL.md'), 'https://example.com/SKILL.md');
});
