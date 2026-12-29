import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GalleryDetail, GalleryItem, GalleryListResult } from '../shared/protocol';
import { filterItems, type GalleryListInput } from './gallery';
import { CuratedGalleryCatalog } from './galleryCurated';
import type { GalleryCatalog } from './gallerySnapshot';

const SNAPSHOT: GalleryItem[] = [
  { id: 'skill:pdf', kind: 'skill', slug: 'pdf', name: 'PDF Tools', summary: 'read pdf', url: 'https://snap/1' },
  { id: 'mcp:github', kind: 'mcp', slug: 'github', name: 'GitHub', summary: 'issues', url: 'https://snap/2' },
];

function snapshot(options: { items?: GalleryItem[]; fail?: Error } = {}) {
  const items = options.items ?? SNAPSHOT;
  const calls: GalleryListInput[] = [];
  const catalog: GalleryCatalog = {
    async list(input: GalleryListInput = {}): Promise<GalleryListResult> {
      calls.push(input);
      if (options.fail) throw options.fail;
      const picked = filterItems(items, input);
      const offset = Math.max(0, input.offset ?? 0);
      const window = input.limit === undefined ? picked.slice(offset) : picked.slice(offset, offset + input.limit);
      return {
        items: window,
        total: picked.length,
        offset,
        fetchedAt: '2026-01-01T00:00:00.000Z',
        category: input.category ?? 'all',
      };
    },
    async detail(id: string): Promise<GalleryDetail> {
      const item = items.find((candidate) => candidate.id === id);
      if (!item) throw new Error(`no such item ${id}`);
      return { item, name: item.name, summary: item.summary ?? '', description: '' };
    },
    async resolveSkill() {
      return { urls: [], failure: 'no-repository' };
    },
    async resolveSkillUrls() {
      return [];
    },
    async resolveSkillUrl() {
      return undefined;
    },
  };
  return { catalog, calls };
}

test('curated entries come first and total counts both sides', async () => {
  const { catalog } = snapshot();
  const page = await new CuratedGalleryCatalog(catalog).list({});

  assert.deepEqual(
    page.items.map((item) => item.id),
    ['mcp:cua-driver', 'mcp:deskdive', 'skill:pdf', 'mcp:github'],
  );
  assert.equal(page.items[0].source, 'beecode');
  assert.equal(page.total, 4);
});

test('they are findable by the words a user would type', async () => {
  const { catalog } = snapshot();
  const curated = new CuratedGalleryCatalog(catalog);

  for (const query of ['cua', 'deskdive', 'desktop', 'computer-use']) {
    const page = await curated.list({ query });
    assert.ok(page.items.length > 0, `"${query}" should find an entry`);
    assert.equal(page.items.every((item) => item.source === 'beecode'), true);
  }
});

test('a category filter hides them — they belong to no snapshot bucket', async () => {
  const { catalog } = snapshot();
  const page = await new CuratedGalleryCatalog(catalog).list({ category: 'design' });

  assert.equal(page.items.some((item) => item.source === 'beecode'), false);
  assert.equal(page.total, page.items.length);
});

test('the "all" category keeps them', async () => {
  const { catalog } = snapshot();
  const page = await new CuratedGalleryCatalog(catalog).list({ category: 'all' });

  assert.equal(page.items[0].id, 'mcp:cua-driver');
});

test('source: beecode returns only the curated entries', async () => {
  const { catalog } = snapshot();
  const page = await new CuratedGalleryCatalog(catalog).list({ source: 'beecode' });

  assert.deepEqual(
    page.items.map((item) => item.id),
    ['mcp:cua-driver', 'mcp:deskdive'],
  );
  assert.equal(page.total, 2);
});

test('paging walks across the curated rows into the snapshot without gaps', async () => {
  const { catalog, calls } = snapshot();
  const curated = new CuratedGalleryCatalog(catalog);

  const first = await curated.list({ limit: 2 });
  assert.deepEqual(
    first.items.map((item) => item.id),
    ['mcp:cua-driver', 'mcp:deskdive'],
  );
  assert.equal(first.offset, 0);

  const second = await curated.list({ offset: 2, limit: 2 });
  assert.deepEqual(
    second.items.map((item) => item.id),
    ['skill:pdf', 'mcp:github'],
  );
  assert.equal(calls.at(-1)?.offset, 0, 'the snapshot is asked from its own start, not past the curated rows');

  const third = await curated.list({ offset: 3, limit: 2 });
  assert.deepEqual(
    third.items.map((item) => item.id),
    ['mcp:github'],
  );
  assert.equal(calls.at(-1)?.offset, 1, 'rows already shown as curated are not shown twice');
});

test('a page that lands inside the curated rows asks for the remainder', async () => {
  const { catalog, calls } = snapshot();
  const page = await new CuratedGalleryCatalog(catalog).list({ offset: 1, limit: 3 });

  assert.deepEqual(
    page.items.map((item) => item.id),
    ['mcp:deskdive', 'skill:pdf', 'mcp:github'],
  );
  assert.equal(calls.at(-1)?.limit, 2);
});

test('the card still shows something when the snapshot is unreachable', async () => {
  const { catalog } = snapshot({ fail: new Error('getaddrinfo ENOTFOUND gallery.example') });
  const page = await new CuratedGalleryCatalog(catalog).list({});

  assert.deepEqual(
    page.items.map((item) => item.id),
    ['mcp:cua-driver', 'mcp:deskdive'],
  );
  assert.equal(page.total, 2);
  assert.match(page.error ?? '', /ENOTFOUND/);
});

test('a failed snapshot with nothing to fall back to still throws', async () => {
  const { catalog } = snapshot({ fail: new Error('offline') });
  await assert.rejects(() => new CuratedGalleryCatalog(catalog).list({ category: 'design' }), /offline/);
});

test('detail and skill resolution serve curated ids locally', async () => {
  const { catalog } = snapshot();
  const curated = new CuratedGalleryCatalog(catalog);

  const detail = await curated.detail('mcp:cua-driver');
  assert.equal(detail.name, 'Cua Driver');
  assert.equal(detail.mcp?.command, 'cua-driver');
  assert.deepEqual(detail.mcp?.args, ['mcp', '--foreground', '--grant', 'existing-profile']);
  assert.deepEqual(await curated.resolveSkillUrls(detail), [], 'an MCP entry installs no skill files');
  assert.equal(await curated.resolveSkillUrl(detail), undefined);

  await assert.rejects(() => curated.detail('mcp:nope'), /no such item/);
});
