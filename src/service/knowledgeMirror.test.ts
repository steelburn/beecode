import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  assertSourceUrl,
  deriveSourceLabel,
  mirrorCacheKey,
  mirrorKnowledgeSource,
  parseMultistatus,
  relativeHref,
  sanitizeSegment,
  type FetchLike,
} from './knowledgeMirror';

/**
 * The mirror is the trust boundary for a remote knowledge source: it decides what ends up in
 * the cache the agent may read. These tests drive it through an injected `fetch`, so every
 * failure mode — a 404, a 401, a href full of `..` — is exercised without a network.
 */

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'bee-knowledge-'));
}

/** A `fetch` that answers from a fixed table of url → { status, body, type }. */
function fakeFetch(routes: Record<string, { status?: number; body: string; type?: string }>): FetchLike {
  return async (url) => {
    const route = routes[url];
    const status = route?.status ?? (route ? 200 : 404);
    const body = route?.body ?? '';
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? route?.type ?? 'text/plain' : null) },
      text: async () => body,
      arrayBuffer: async () => new TextEncoder().encode(body).buffer as ArrayBuffer,
    };
  };
}

test('a URL source is stored as Markdown with its origin quoted', async (t) => {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dest = join(root, 'page');
  await mirrorKnowledgeSource({
    source: { kind: 'url', url: 'https://example.com/docs/intro.html' },
    dest,
    fetchImpl: fakeFetch({
      'https://example.com/docs/intro.html': {
        type: 'text/html; charset=utf-8',
        body: '<html><head><title>Intro &amp; setup</title><style>x{}</style></head><body><h1>Hello</h1><p>Body <b>text</b>.</p><script>bad()</script></body></html>',
      },
    }),
  });

  const stored = readFileSync(join(dest, 'intro.md'), 'utf8');
  assert.match(stored, /^# Intro & setup/m);
  assert.match(stored, /Source: https:\/\/example\.com\/docs\/intro\.html/);
  assert.match(stored, /# Hello/);
  assert.match(stored, /Body text\./);
  assert.doesNotMatch(stored, /bad\(\)/, 'scripts are stripped');
});

test('a URL source keeps a plain file byte for byte', async (t) => {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dest = join(root, 'notes');
  await mirrorKnowledgeSource({
    source: { kind: 'url', url: 'https://example.com/notes.txt' },
    dest,
    fetchImpl: fakeFetch({ 'https://example.com/notes.txt': { body: 'line one\nline two\n' } }),
  });
  assert.equal(readFileSync(join(dest, 'notes.txt'), 'utf8'), 'line one\nline two\n');
});

test('a failed mirror keeps the previous snapshot and leaves no staging folder behind', async (t) => {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dest = join(root, 'page');
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, 'intro.md'), 'previous snapshot');

  await assert.rejects(
    mirrorKnowledgeSource({
      source: { kind: 'url', url: 'https://example.com/gone' },
      dest,
      fetchImpl: fakeFetch({ 'https://example.com/gone': { status: 404, body: 'nope' } }),
    }),
    /answered 404/,
  );
  assert.equal(readFileSync(join(dest, 'intro.md'), 'utf8'), 'previous snapshot');
  assert.deepEqual(readdirSync(root), ['page'], 'the staging folder is cleaned up');
});

test('a URL source refuses a folder location instead of guessing', async (t) => {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await assert.rejects(
    mirrorKnowledgeSource({
      source: { kind: 'url', url: 'https://example.com/docs/' },
      dest: join(root, 'docs'),
      fetchImpl: fakeFetch({}),
    }),
    /page or a file, not at a folder/,
  );
});

test('a WebDAV mirror walks the collection and never writes outside the destination', async (t) => {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dest = join(root, 'dav');
  const listing = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/kb/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
  <d:response><d:href>/kb/readme.md</d:href><d:propstat><d:prop><d:resourcetype/></d:prop></d:propstat></d:response>
  <d:response><d:href>/kb/../escape.txt</d:href><d:propstat><d:prop><d:resourcetype/></d:prop></d:propstat></d:response>
  <d:response><d:href>/kb/deep/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
</d:multistatus>`;
  const nested = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/kb/deep/note.txt</d:href><d:propstat><d:prop><d:resourcetype/></d:prop></d:propstat></d:response>
</d:multistatus>`;
  const seen: string[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    seen.push(`${init?.method ?? 'GET'} ${url}`);
    const table: Record<string, { status?: number; body: string }> = {
      'https://dav.example.com/kb/': { body: listing },
      'https://dav.example.com/kb/readme.md': { body: '# readme' },
      'https://dav.example.com/kb/deep/': { body: nested },
      'https://dav.example.com/kb/deep/note.txt': { body: 'nested note' },
      'https://dav.example.com/escape.txt': { body: 'escaped' },
    };
    const hit = table[url] ?? { status: 404, body: '' };
    // A real server answers a PROPFIND with 207 Multistatus, never 200.
    const status = hit.status ?? (init?.method === 'PROPFIND' ? 207 : 200);
    return {
      ok: status === 200,
      status,
      headers: { get: () => 'text/plain' },
      text: async () => hit.body,
      arrayBuffer: async () => new TextEncoder().encode(hit.body).buffer as ArrayBuffer,
    };
  };

  await mirrorKnowledgeSource({
    source: { kind: 'webdav', url: 'https://dav.example.com/kb/', username: 'u' },
    dest,
    fetchImpl,
    password: 'p',
  });

  assert.equal(readFileSync(join(dest, 'readme.md'), 'utf8'), '# readme');
  assert.equal(readFileSync(join(dest, 'deep', 'note.txt'), 'utf8'), 'nested note');
  // `/kb/../escape.txt` resolves above the collection root, so it is simply not mirrored.
  assert.equal(existsSync(join(root, 'escape.txt')), false);
  assert.ok(seen.includes('PROPFIND https://dav.example.com/kb/'));
});

test('a WebDAV mirror reports refused credentials instead of an empty folder', async (t) => {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await assert.rejects(
    mirrorKnowledgeSource({
      source: { kind: 'webdav', url: 'https://dav.example.com/kb/' },
      dest: join(root, 'dav'),
      fetchImpl: fakeFetch({ 'https://dav.example.com/kb/': { status: 401, body: '' } }),
    }),
    /refused the credentials \(401\)/,
  );
});

test('a git source is cloned shallow and keeps no git metadata', async (t) => {
  let git = true;
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    git = false;
  }
  if (!git) {
    t.skip('git is not installed here');
    return;
  }
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, 'origin');
  mkdirSync(origin, { recursive: true });
  const run = (args: string[], cwd = origin) =>
    execFileSync('git', args, {
      cwd,
      stdio: 'ignore',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'bee',
        GIT_AUTHOR_EMAIL: 'bee@example.com',
        GIT_COMMITTER_NAME: 'bee',
        GIT_COMMITTER_EMAIL: 'bee@example.com',
      },
    });
  run(['init', '--initial-branch=main']);
  writeFileSync(join(origin, 'guide.md'), '# guide');
  run(['add', '.']);
  run(['commit', '-m', 'first']);

  const dest = join(root, 'mirror');
  await mirrorKnowledgeSource({ source: { kind: 'git', url: pathToFileURL(origin).href }, dest });

  assert.equal(readFileSync(join(dest, 'guide.md'), 'utf8'), '# guide');
  assert.equal(existsSync(join(dest, '.git')), false, 'the mirror is a snapshot, not a working copy');
});

test('source locations are validated before anything is fetched', () => {
  assert.equal(assertSourceUrl('url', ' https://example.com/a '), 'https://example.com/a');
  assert.throws(() => assertSourceUrl('url', 'ftp://example.com/a'), /http:\/\/ or https:\/\//);
  assert.throws(() => assertSourceUrl('url', ''), /needs a location/);
  assert.throws(() => assertSourceUrl('git', '--upload-pack=evil'), /must not start with/);
  assert.throws(() => assertSourceUrl('git', 'https://example.com/a\nheader: x'), /line breaks/);
  assert.equal(assertSourceUrl('git', 'git@github.com:org/repo.git'), 'git@github.com:org/repo.git');
});

test('a source key ignores the label but follows url and ref', () => {
  const base = { kind: 'git' as const, url: 'https://example.com/org/repo.git' };
  assert.equal(mirrorCacheKey(base), mirrorCacheKey({ ...base }));
  assert.notEqual(mirrorCacheKey(base), mirrorCacheKey({ ...base, ref: 'v2' }));
  assert.notEqual(mirrorCacheKey(base), mirrorCacheKey({ ...base, kind: 'webdav' }));
});

test('labels fall back to something readable for every kind', () => {
  assert.equal(deriveSourceLabel({ kind: 'git', url: 'https://example.com/org/repo.git' }), 'repo');
  assert.equal(deriveSourceLabel({ kind: 'git', url: 'git@example.com:org/tools.git' }), 'tools');
  assert.equal(deriveSourceLabel({ kind: 'url', url: 'https://example.com/a/handbook.html' }), 'handbook.html');
  assert.equal(deriveSourceLabel({ kind: 'webdav', url: 'https://dav.example.com/' }), 'dav.example.com');
});

test('WebDAV path segments cannot escape the destination', () => {
  assert.equal(sanitizeSegment('..'), '_');
  assert.equal(sanitizeSegment('.'), '_');
  assert.equal(sanitizeSegment('a/b'), 'a_b');
  assert.equal(sanitizeSegment('C:evil'), 'C_evil');
  assert.equal(sanitizeSegment('notes.md'), 'notes.md');
});

test('the multistatus reader copes with prefixed and unprefixed servers', () => {
  const namespaceFree = '<multistatus><response><href>/kb/a.txt</href><propstat><prop><resourcetype/></prop></propstat></response></multistatus>';
  assert.deepEqual(parseMultistatus(namespaceFree), [{ href: '/kb/a.txt', collection: false }]);

  const prefixed = '<D:multistatus xmlns:D="DAV:"><D:response><D:href>/kb/sub/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response></D:multistatus>';
  assert.deepEqual(parseMultistatus(prefixed), [{ href: '/kb/sub/', collection: true }]);
});

test('a href outside the collection root is ignored', () => {
  const base = 'https://dav.example.com/kb/';
  assert.equal(relativeHref(new URL('https://dav.example.com/kb/deep/x.txt'), base), 'deep/x.txt');
  assert.equal(relativeHref(new URL('https://dav.example.com/kb/'), base), '');
  assert.equal(relativeHref(new URL('https://other.example.com/kb/x.txt'), base), '');
});
