import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { mirrorKnowledgeSource, type FetchLike } from './knowledgeMirror';

/**
 * A SharePoint library mirrored through Microsoft Graph.
 *
 * Graph is the only door that takes a token, so the mirror is driven through an injected
 * `fetch` that answers the four endpoints it uses — site, drives, children, content — and
 * refuses everything else, which is what makes an unexpected call show up as a failure.
 */

const LIBRARY = 'https://contoso.sharepoint.com/sites/team/Shared Documents';
const SITE_ID = 'contoso.sharepoint.com,site-1,web-1';

function response(body: string, status = 200) {
  return {
    ok: status === 200,
    status,
    headers: { get: () => null },
    text: async () => body,
    arrayBuffer: async () => new TextEncoder().encode(body).buffer as ArrayBuffer,
  };
}

/** The library: one policy file at the root and one nested note. */
function graphFetch(seen: string[]): FetchLike {
  const routes: Record<string, string> = {
    [`https://graph.microsoft.com/v1.0/sites/${'contoso.sharepoint.com'}:/sites/team`]: JSON.stringify({
      id: SITE_ID,
    }),
    [`https://graph.microsoft.com/v1.0/sites/${SITE_ID}/drives`]: JSON.stringify({
      value: [{ id: 'drive-1', driveType: 'documentLibrary', webUrl: LIBRARY }],
    }),
    'https://graph.microsoft.com/v1.0/drives/drive-1/items/root/children?$top=200': JSON.stringify({
      value: [
        { id: 'item-1', name: 'policy.md', file: { mimeType: 'text/markdown' } },
        { id: 'folder-1', name: 'sub', folder: { childCount: 1 } },
      ],
    }),
    'https://graph.microsoft.com/v1.0/drives/drive-1/items/folder-1/children?$top=200': JSON.stringify({
      value: [{ id: 'item-2', name: 'note.txt', file: {} }],
    }),
    'https://graph.microsoft.com/v1.0/drives/drive-1/items/item-1/content': '# Policy\n',
    'https://graph.microsoft.com/v1.0/drives/drive-1/items/item-2/content': 'nested note',
  };
  const fetchImpl: FetchLike = async (url, init) => {
    seen.push(url);
    const body = routes[url];
    if (body === undefined) return response('', 404);
    // Every Graph call has to carry the bearer token the wallet resolved.
    const authHeader = init?.headers?.authorization ?? init?.headers?.Authorization;
    if (authHeader !== 'Bearer graph-token') return response('', 401);
    return response(body);
  };
  return fetchImpl;
}

test('a SharePoint library is walked through Graph with the wallet token', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bee-sharepoint-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dest = join(root, 'library');
  const seen: string[] = [];

  await mirrorKnowledgeSource({
    source: { kind: 'sharepoint', url: LIBRARY },
    dest,
    fetchImpl: graphFetch(seen),
    auth: { headers: { authorization: 'Bearer graph-token' }, query: {}, token: 'graph-token' },
  });

  assert.equal(readFileSync(join(dest, 'policy.md'), 'utf8'), '# Policy\n');
  assert.equal(readFileSync(join(dest, 'sub', 'note.txt'), 'utf8'), 'nested note');
  assert.ok(seen.some((url) => url.endsWith('/drives')), 'the drive was resolved');
});

test('a SharePoint mirror without a Graph token says so before touching the network', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bee-sharepoint-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seen: string[] = [];

  await assert.rejects(
    mirrorKnowledgeSource({
      source: { kind: 'sharepoint', url: LIBRARY },
      dest: join(root, 'library'),
      fetchImpl: graphFetch(seen),
    }),
    /needs a Safe Wallet entry that produces a Microsoft Graph token/,
  );
  assert.equal(seen.length, 0, 'no request leaves the process without a token');
  assert.equal(existsSync(join(root, 'library')), false);
});

test('a SharePoint list URL is refused before any request', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bee-sharepoint-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seen: string[] = [];

  // Graph would happily walk the site's default document library for a list URL, so the
  // mistake has to be caught by the location check rather than by the response.
  await assert.rejects(
    mirrorKnowledgeSource({
      source: {
        kind: 'sharepoint',
        url: 'https://contoso.sharepoint.com/sites/team/Lists/Tasks/AllItems.aspx',
      },
      dest: join(root, 'list'),
      fetchImpl: graphFetch(seen),
      auth: { headers: { authorization: 'Bearer graph-token' } },
    }),
    /points at a SharePoint list, not a document library/,
  );
  assert.equal(seen.length, 0, 'the list URL is refused before any request');
});

test('a sharing link is resolved through the Graph /shares endpoint', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bee-sharepoint-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dest = join(root, 'shared');
  const link = 'https://contoso.sharepoint.com/:w:/s/team/EaBcDeFg';
  const encoded = `u!${Buffer.from(link, 'utf8').toString('base64url')}`;
  const seen: string[] = [];

  const fetchImpl: FetchLike = async (url) => {
    seen.push(url);
    if (url === `https://graph.microsoft.com/v1.0/shares/${encoded}/driveItem`) {
      return response(
        JSON.stringify({
          id: 'shared-item',
          name: 'shared',
          folder: { childCount: 1 },
          remoteItem: { id: 'shared-item', parentReference: { driveId: 'drive-2' } },
        }),
      );
    }
    if (url === 'https://graph.microsoft.com/v1.0/drives/drive-2/items/shared-item/children?$top=200') {
      return response(JSON.stringify({ value: [{ id: 'item-9', name: 'brief.md', file: {} }] }));
    }
    if (url === 'https://graph.microsoft.com/v1.0/drives/drive-2/items/item-9/content') {
      return response('# Brief\n');
    }
    return response('', 404);
  };

  await mirrorKnowledgeSource({
    source: { kind: 'sharepoint', url: link },
    dest,
    fetchImpl,
    auth: { headers: { authorization: 'Bearer graph-token' }, query: {}, token: 'graph-token' },
  });

  assert.equal(readFileSync(join(dest, 'brief.md'), 'utf8'), '# Brief\n');
  assert.ok(seen[0]!.includes('/shares/u!'), 'the link is read through /shares');
});

test('a Graph refusal surfaces as the SharePoint error rather than an empty mirror', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bee-sharepoint-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  await assert.rejects(
    mirrorKnowledgeSource({
      source: { kind: 'sharepoint', url: LIBRARY },
      dest: join(root, 'library'),
      fetchImpl: async () => response('denied', 403),
      auth: { headers: { authorization: 'Bearer stale' }, query: {} },
    }),
    /Microsoft Graph refused the credentials \(403\)/,
  );
});
