import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GalleryDetail, GalleryItem } from '../shared/protocol';
import {
  SkillResolver,
  collectionGate,
  decodeEntities,
  deriveName,
  filterItems,
  pageOf,
  parseMcpSnippet,
  skillFileLabel,
  skillMarkdownUrl,
  skillMarkdownUrls,
} from './gallery';

/* ---------------------------------------------------------------- helpers */

const silent = { info: () => {}, warn: () => {} };

/**
 * A `fetch` that answers GitHub and remembers every URL it was asked for.
 *
 * Nothing else is stubbed: the assertions below check the hosts, so a request that strayed to
 * the sites the snapshot was built from would show up as a failed expectation rather than as a
 * silent success.
 */
function githubFetch(pages: Record<string, { status?: number; body?: string }> = {}) {
  const calls: string[] = [];
  const impl = (async (input: string | URL) => {
    const url = String(input);
    calls.push(url);
    const hit = Object.entries(pages).find(([needle]) => url.includes(needle));
    const status = hit?.[1].status ?? 200;
    return new Response(status === 200 ? (hit?.[1].body ?? '') : null, { status });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

function item(overrides: Partial<GalleryItem> = {}): GalleryItem {
  return {
    id: 'skill:analytics',
    kind: 'skill',
    slug: 'analytics',
    name: 'Analytics Tracking',
    url: 'https://agenticskills.io/skills/analytics',
    source: 'agenticskills',
    summary: 'Set up analytics.',
    ...overrides,
  };
}

function detail(overrides: Partial<GalleryDetail> = {}): GalleryDetail {
  return {
    item: item(),
    name: 'Analytics Tracking',
    summary: 'Set up analytics.',
    description: 'Set up analytics.',
    ...overrides,
  } as GalleryDetail;
}

/* ---------------------------------------------------------------- parsing */

test('deriveName and decodeEntities cover the shapes a row produces', () => {
  assert.equal(deriveName('generate-lut'), 'Generate Lut');
  assert.equal(deriveName('ui'), 'UI');
  assert.equal(decodeEntities('Notion&#x27;s &amp; &quot;hosted&quot; &lt;MCP&gt;'), 'Notion\'s & "hosted" <MCP>');
});

test('skillMarkdownUrl is only derived when the repository is known', () => {
  assert.equal(skillMarkdownUrl(undefined, 'x'), undefined);
  assert.equal(
    skillMarkdownUrl('owner/repo', 'x'),
    'https://raw.githubusercontent.com/owner/repo/HEAD/x/SKILL.md',
  );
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
    env: { DEMO_KEY: 'value', skip: '42' },
  });
  // A number in a pasted env map is kept as text: the config only stores strings, so dropping it
  // would quietly change what the child is started with.
  assert.equal(parseMcpSnippet('not json'), undefined);
  assert.equal(parseMcpSnippet('{"mcpServers":{"x":{"foo":"bar"}}}'), undefined);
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
  assert.equal(collectionGate(files, true), undefined);
  assert.equal(collectionGate([files[0]!], false), undefined);
  assert.equal(collectionGate([], false), undefined);
  assert.deepEqual(collectionGate([files[0]!], false, 5), {
    count: 1,
    files: ['skills/a/SKILL.md'],
    declared: 5,
  });
});

test('skillFileLabel keeps a url that is not a raw GitHub file as it is', () => {
  assert.equal(
    skillFileLabel('https://raw.githubusercontent.com/o/r/HEAD/skills/web-design/SKILL.md'),
    'skills/web-design/SKILL.md',
  );
  assert.equal(skillFileLabel('https://example.com/SKILL.md'), 'https://example.com/SKILL.md');
});

/* ---------------------------------------------------------------- browsing */

test('filterItems narrows by kind and query, and pageOf cuts a window', () => {
  const rows = [
    item({ id: 'skill:a', slug: 'a', name: 'Alpha', summary: 'charts' }),
    item({ id: 'skill:b', slug: 'b', name: 'Beta', summary: 'tables' }),
    item({ id: 'mcp:c', slug: 'c', name: 'Gamma', kind: 'mcp', source: 'agenticskills' }),
  ];
  assert.deepEqual(
    filterItems(rows, { query: 'tables' }).map((row) => row.slug),
    ['b'],
  );
  assert.deepEqual(
    filterItems(rows, { kind: 'mcp' }).map((row) => row.slug),
    ['c'],
  );
  assert.equal(filterItems(rows, {}).length, 3);
  assert.deepEqual(pageOf(rows, { offset: 1, limit: 1 }), { items: [rows[1]!], offset: 1 });
});

/* ---------------------------------------------------------------- resolving */

test('the resolver reads the SKILL.md out of the repository the snapshot names', async () => {
  const { impl, calls } = githubFetch({ 'raw.githubusercontent.com': { body: '# Analytics\n' } });
  const resolver = new SkillResolver(silent, { fetch: impl, now: () => 0 });

  const urls = await resolver.resolveSkillUrls(
    detail({ repo: 'owner/repo', installCommand: 'npx skills add owner/repo --skill analytics' }),
  );

  assert.equal(urls.length, 1);
  assert.match(urls[0]!, /^https:\/\/raw\.githubusercontent\.com\/owner\/repo\/HEAD\/.+SKILL\.md$/);
  // The whole point of the snapshot: neither of the two catalog sites is contacted any more.
  assert.ok(
    calls.every((url) => url.startsWith('https://raw.githubusercontent.com/')),
    JSON.stringify(calls),
  );
  assert.ok(!calls.some((url) => /agenticskills\.io|skills\.sh/.test(url)), JSON.stringify(calls));
});

test('an entry that names no repository resolves to nothing and asks nobody', async () => {
  const { impl, calls } = githubFetch();
  const resolver = new SkillResolver(silent, { fetch: impl, now: () => 0 });

  assert.deepEqual(await resolver.resolveSkillUrls(detail()), []);
  assert.deepEqual(calls, []);
});

test('attachSkillSource fills skillUrl and a preview from GitHub', async () => {
  const { impl, calls } = githubFetch({
    'raw.githubusercontent.com': { body: '# Analytics\n\nSend the events.\n' },
  });
  const resolver = new SkillResolver(silent, { fetch: impl, now: () => 0 });
  const target = detail({
    repo: 'owner/repo',
    skillUrl: 'https://raw.githubusercontent.com/owner/repo/HEAD/analytics/SKILL.md',
  });

  await resolver.attachSkillSource(target);

  assert.equal(target.skillUrl, 'https://raw.githubusercontent.com/owner/repo/HEAD/analytics/SKILL.md');
  assert.match(target.skillPreview ?? '', /^# Analytics\n\nSend the events\./);
  assert.deepEqual(calls, [target.skillUrl]);
});
