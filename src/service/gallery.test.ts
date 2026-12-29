import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  parseSkillPathSuggestions,
  skillDocumentsOf,
  skillFileLabel,
  skillMarkdownUrl,
  skillMarkdownUrls,
  treePathsOf,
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

/* --------------------------------------------- resolving a nested layout */

test('a skill nested two folders deep resolves through the quota-free listing', async () => {
  // GitHub's tree API answers 403 (60 requests an hour, anonymous), so the mirror is asked for
  // the same listing — the layout a plain `<slug>/SKILL.md` guess gets wrong.
  const { impl, calls } = githubFetch({
    'api.github.com': { status: 403 },
    'ungh.cc': {
      body: JSON.stringify({
        files: [{ path: 'agent-skills/3d/water/SKILL.md' }, { path: 'README.md' }],
      }),
    },
    'agent-skills/3d/water/SKILL.md': { body: '# Water\n' },
  });
  const resolver = new SkillResolver(silent, { fetch: impl, now: () => 0 });

  const result = await resolver.resolveSkill(
    detail({ repo: 'mengto/skills', item: item({ slug: 'water' }) }),
  );

  assert.deepEqual(result.urls, [
    'https://raw.githubusercontent.com/mengto/skills/HEAD/agent-skills/3d/water/SKILL.md',
  ]);
  assert.equal(result.failure, undefined);
  assert.ok(calls.some((url) => url.includes('ungh.cc')));
});

test('the GitHub listing answers first and the mirror is never asked', async () => {
  const { impl, calls } = githubFetch({
    'api.github.com': { body: JSON.stringify({ tree: [{ path: 'agent-skills/3d/water/SKILL.md' }] }) },
    'agent-skills/3d/water/SKILL.md': { body: '# Water\n' },
  });
  const resolver = new SkillResolver(silent, { fetch: impl, now: () => 0 });

  const result = await resolver.resolveSkill(
    detail({ repo: 'mengto/skills', item: item({ slug: 'water' }) }),
  );

  assert.deepEqual(result.urls, [
    'https://raw.githubusercontent.com/mengto/skills/HEAD/agent-skills/3d/water/SKILL.md',
  ]);
  assert.ok(!calls.some((url) => url.includes('ungh.cc')));
});

test('a spent GitHub quota is reported as such, not as an absent SKILL.md', async () => {
  const { impl } = githubFetch({ 'api.github.com': { status: 403 }, 'ungh.cc': { status: 503 } });
  const resolver = new SkillResolver(silent, { fetch: impl, now: () => 0 });

  const result = await resolver.resolveSkill(detail({ repo: 'mengto/skills' }));

  assert.deepEqual(result.urls, []);
  assert.equal(result.failure, 'rate-limited');
});

test('a listing that answers without the skill is an absent document, not a failure to look', async () => {
  const { impl } = githubFetch({
    'api.github.com': { body: JSON.stringify({ tree: [{ path: 'README.md' }] }) },
  });
  const resolver = new SkillResolver(silent, { fetch: impl, now: () => 0 });

  const result = await resolver.resolveSkill(detail({ repo: 'owner/repo' }));

  assert.deepEqual(result.urls, []);
  assert.equal(result.failure, 'no-document');
});

/* ------------------------------------------------------ remembered URLs */

test('a resolved URL is remembered on disk and used before any listing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'beecode-gallery-'));
  const file = join(dir, 'gallery-resolved.json');
  const raw = 'https://raw.githubusercontent.com/mengto/skills/HEAD/agent-skills/3d/water/SKILL.md';
  try {
    const first = githubFetch({
      'api.github.com': { status: 403 },
      'ungh.cc': { body: JSON.stringify({ files: [{ path: 'agent-skills/3d/water/SKILL.md' }] }) },
      'agent-skills/3d/water/SKILL.md': { body: '# Water\n' },
    });
    const runner = new SkillResolver(silent, {
      fetch: first.impl,
      now: () => 0,
      resolvedPath: file,
    });
    const result = await runner.resolveSkill(
      detail({ repo: 'mengto/skills', item: item({ slug: 'water' }) }),
    );

    assert.deepEqual(result.urls, [raw]);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { 'skill:analytics': raw });

    // A second run on the same file needs no listing at all: the remembered URL answers first.
    const second = githubFetch({ 'agent-skills/3d/water/SKILL.md': { body: '# Water\n' } });
    const again = new SkillResolver(silent, {
      fetch: second.impl,
      now: () => 0,
      resolvedPath: file,
    });
    const remembered = await again.resolveSkill(
      detail({ repo: 'mengto/skills', item: item({ slug: 'water' }) }),
    );

    assert.deepEqual(remembered.urls, [raw]);
    assert.ok(!second.calls.some((url) => url.includes('api.github.com')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------- model-named candidates */

test('a model may name the path, and only a path that answers is used', async () => {
  const { impl, calls } = githubFetch({
    'api.github.com': { status: 403 },
    'ungh.cc': { status: 500 },
    'agent-skills/3d/water/SKILL.md': { body: '# Water\n' },
  });
  const asked: string[][] = [];
  const resolver = new SkillResolver(silent, {
    fetch: impl,
    now: () => 0,
    suggestPaths: async (request) => {
      asked.push(request.tried);
      return ['agent-skills/3d/water/SKILL.md', 'nope/SKILL.md'];
    },
  });

  const result = await resolver.resolveSkill(
    detail({ repo: 'mengto/skills', item: item({ slug: 'water' }) }),
    { suggest: true },
  );

  assert.deepEqual(result.urls, [
    'https://raw.githubusercontent.com/mengto/skills/HEAD/agent-skills/3d/water/SKILL.md',
  ]);
  // The model is handed what was already rejected, so it cannot just repeat the guess.
  assert.ok(asked[0]!.some((url) => url.includes('/HEAD/water/SKILL.md')));
  // The path it named was probed, and the one that did not answer was not taken on trust.
  assert.ok(calls.includes('https://raw.githubusercontent.com/mengto/skills/HEAD/agent-skills/3d/water/SKILL.md'));
  assert.ok(!result.urls.some((url) => url.includes('nope')));
});

test('a model that fails to answer is a miss, not an install failure', async () => {
  const { impl } = githubFetch({ 'api.github.com': { status: 403 }, 'ungh.cc': { status: 500 } });
  const resolver = new SkillResolver(silent, {
    fetch: impl,
    now: () => 0,
    suggestPaths: async () => {
      throw new Error('no model is configured — run setup to sign in or add a provider and key');
    },
  });

  const result = await resolver.resolveSkill(detail({ repo: 'mengto/skills' }), {
    suggest: true,
  });

  assert.deepEqual(result.urls, []);
  assert.equal(result.failure, 'rate-limited');
});

test('a detail sheet opening a skill never spends a model call', async () => {
  const { impl } = githubFetch({ 'api.github.com': { status: 403 }, 'ungh.cc': { status: 500 } });
  let asked = 0;
  const resolver = new SkillResolver(silent, {
    fetch: impl,
    now: () => 0,
    suggestPaths: async () => {
      asked += 1;
      return ['agent-skills/3d/water/SKILL.md'];
    },
  });

  const result = await resolver.resolveSkill(detail({ repo: 'mengto/skills' }));

  assert.equal(asked, 0, 'only an install may ask the model');
  assert.deepEqual(result.urls, []);
});

/* ------------------------------------------------------------- listings */

test('treePathsOf reads both listings and skillDocumentsOf keeps a root SKILL.md', () => {
  assert.deepEqual(treePathsOf('{"tree":[{"path":"a/SKILL.md"}]}'), ['a/SKILL.md']);
  assert.deepEqual(treePathsOf('{"files":[{"path":"a/SKILL.md"}]}'), ['a/SKILL.md']);
  assert.equal(treePathsOf('not json'), undefined);
  assert.deepEqual(skillDocumentsOf(['SKILL.md', 'a/SKILL.md', 'x/tests/SKILL.md']), [
    'SKILL.md',
    'a/SKILL.md',
  ]);
});

test('parseSkillPathSuggestions reads JSON, fenced JSON and prose', () => {
  assert.deepEqual(parseSkillPathSuggestions('{"paths":["a/SKILL.md"]}'), ['a/SKILL.md']);
  assert.deepEqual(
    parseSkillPathSuggestions('Here you go:\n```json\n{"paths":["a/SKILL.md","b/SKILL.md"]}\n```'),
    ['a/SKILL.md', 'b/SKILL.md'],
  );
  assert.deepEqual(parseSkillPathSuggestions('It likely lives at agent-skills/3d/water/SKILL.md.'), [
    'agent-skills/3d/water/SKILL.md',
  ]);
  assert.deepEqual(parseSkillPathSuggestions('no idea'), []);
});

test('the URL a detail sheet resolved is the first candidate and asks no listing', async () => {
  // A row that already carries a URL needs no guessing: walking the git tree is what burned the
  // quota in the first place, so the known-good path is tried before anything is derived.
  const known = 'https://raw.githubusercontent.com/mengto/skills/HEAD/agent-skills/3d/water/SKILL.md';
  const { impl, calls } = githubFetch({ 'agent-skills/3d/water/SKILL.md': { body: '# Water\n' } });
  const resolver = new SkillResolver(silent, { fetch: impl, now: () => 0 });

  const result = await resolver.resolveSkill(
    detail({ repo: 'mengto/skills', item: item({ slug: 'water' }), skillUrl: known }),
  );

  assert.deepEqual(result.urls, [known]);
  // One probe, no listing: the candidate list is deduped and the first answer wins.
  assert.deepEqual(calls, [known]);
});
