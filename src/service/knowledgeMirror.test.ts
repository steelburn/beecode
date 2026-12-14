import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  assertSourceUrl,
  deriveSourceLabel,
  gitAuthEnv,
  gitRemoteScheme,
  gitSshCommand,
  mirrorCacheKey,
  mirrorKnowledgeSource,
  parseMultistatus,
  planGitAuth,
  redactSecrets,
  relativeHref,
  sanitizeSegment,
  writeAskpass,
  writePrivateKey,
  writeSshAskpass,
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


/* ---------------------------------------------------- wallet-backed git auth */

const basic = (username: string, password: string) =>
  `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;

test('a basic wallet entry becomes askpass answers, an api key becomes a header', () => {
  const askpass = planGitAuth('https://github.com/org/repo.git', {
    label: 'Corp Git',
    headers: { authorization: basic('bot', 'ghp_secret') },
  });
  assert.equal(askpass.mode, 'askpass');
  assert.equal(askpass.username, 'bot');
  assert.equal(askpass.password, 'ghp_secret');
  assert.ok(askpass.redact.includes('ghp_secret'), 'the password is marked for redaction');
  assert.deepEqual(askpass.headers, {}, 'nothing is sent as a raw header when askpass is used');

  const apiKey = planGitAuth('https://gitlab.example.com/org/repo.git', {
    headers: { 'PRIVATE-TOKEN': 'glpat-xyz' },
  });
  assert.equal(apiKey.mode, 'extraheader');
  assert.deepEqual(apiKey.headers, { 'PRIVATE-TOKEN': 'glpat-xyz' });
  assert.ok(apiKey.redact.includes('glpat-xyz'));

  const bearer = planGitAuth('https://example.com/o/r.git', { token: 'eyJ.token' });
  assert.equal(bearer.mode, 'extraheader');
  assert.deepEqual(bearer.headers, { authorization: 'Bearer eyJ.token' });

  assert.equal(planGitAuth('https://example.com/o/r.git', undefined).mode, 'none');
});

test('a token-only Basic entry stays a header, since there is no user name to ask for', () => {
  const plan = planGitAuth('https://github.com/org/repo.git', { headers: { authorization: basic('', 'ghp_only') } });
  assert.equal(plan.mode, 'extraheader');
  assert.deepEqual(plan.headers, { authorization: basic('', 'ghp_only') });
});

test('a wallet entry that cannot sign in to a git remote says so', () => {
  const auth = { label: 'Corp Git', headers: { authorization: basic('bot', 'secret') } };
  const ssh = /Safe Wallet entry "Corp Git" cannot authenticate this git remote/;
  assert.throws(() => planGitAuth('git@github.com:org/repo.git', auth), ssh);
  assert.throws(() => planGitAuth('ssh://git@github.com/org/repo.git', auth), ssh);
  assert.throws(() => planGitAuth('https://example.com/r.git', { query: { token: 'x' } }), /query parameter/);
  assert.throws(() => planGitAuth('https://example.com/r.git', { headers: { 'x-bad': 'a\nb' } }), /unusable HTTP header/);
});

test('a wallet entry on an ssh git source fails before anything is cloned', async () => {
  const root = tempDir();
  try {
    const dest = join(root, 'mirror');
    await assert.rejects(
      mirrorKnowledgeSource({
        source: { kind: 'git', url: 'git@github.com:org/repo.git' },
        dest,
        auth: { label: 'Corp Git', headers: { authorization: basic('bot', 'secret') } },
      }),
      /cannot authenticate this git remote/,
    );
    assert.deepEqual(readdirSync(root), [], 'no staging folder and no mirror are left behind');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the git environment clears the system helper and carries the credential', () => {
  const plan = planGitAuth('https://example.com/r.git', { headers: { authorization: basic('bot', 'secret') } });
  const env = gitAuthEnv(plan, 'C:/tmp/askpass.cmd');
  assert.equal(env.GIT_CONFIG_KEY_0, 'credential.helper');
  assert.equal(env.GIT_CONFIG_VALUE_0, '', 'Git Credential Manager would answer first otherwise');
  assert.equal(env.GIT_CONFIG_COUNT, '1');
  assert.equal(env.GIT_ASKPASS, 'C:/tmp/askpass.cmd');
  assert.equal(env.GIT_ASKPASS_REQUIRE, 'force');
  assert.equal(env.BEECODE_GIT_USERNAME, 'bot');
  assert.equal(env.BEECODE_GIT_PASSWORD, 'secret');
  assert.deepEqual(plan.headers, {}, 'the secret travels in the environment, not in argv');

  const keyed = gitAuthEnv(planGitAuth('https://example.com/r.git', { headers: { 'PRIVATE-TOKEN': 'glpat' } }));
  assert.equal(keyed.GIT_CONFIG_KEY_1, 'http.extraHeader');
  assert.equal(keyed.GIT_CONFIG_VALUE_1, 'PRIVATE-TOKEN: glpat');
  assert.equal(keyed.GIT_CONFIG_COUNT, '2');
  assert.equal(keyed.GIT_ASKPASS, undefined);

  assert.deepEqual(gitAuthEnv({ mode: 'none', headers: {}, redact: [] }), {}, 'anonymous clones keep ambient git config');
});

test('the askpass helper leaks no secret and answers git prompt for prompt', async (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = await writeAskpass(dir);
  assert.equal(readFileSync(script, 'utf8').includes('hunter2'), false, 'the script prints env vars, it does not hold them');

  const plan = planGitAuth('https://example.com/r.git', {
    headers: { authorization: basic('bot', 'hunter2') },
  });
  const env = { ...process.env, ...gitAuthEnv(plan, script), GIT_TERMINAL_PROMPT: '0' };

  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed here');
    return;
  }

  // The real question: does the environment we hand git make it answer with the wallet credential?
  const filled = await new Promise<string>((resolve, reject) => {
    const child = spawn('git', ['credential', 'fill'], { env, windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += String(chunk)));
    child.stderr.on('data', (chunk) => (err += String(chunk)));
    const timer = setTimeout(() => child.kill(), 20_000);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`git credential fill exited ${code}: ${err}`));
    });
    child.stdin.end('protocol=https\nhost=example.com\n\n');
  });

  assert.match(filled, /username=bot\r?\n/);
  assert.match(filled, /password=hunter2\r?\n/);
});

test('a credential never reaches the failure message', () => {
  const text = redactSecrets(
    `fatal: Authentication failed for 'https://bot:ghp_secret@github.com/org/repo.git' (token ghp_secret)`,
    ['ghp_secret'],
  );
  assert.equal(text.includes('ghp_secret'), false);
  assert.match(text, /Authentication failed/);
  assert.match(text, /https:\/\/\*\*\*@github\.com/);
});



/* ---------------------------------------------------- wallet-backed ssh key */

const SSH_KEY = [
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gt',
  'ZWQyNTUxOQAAACD8fakesecretkeybodyfakesecretkeybodyfakesecretkeybodyfake',
  '-----END OPENSSH PRIVATE KEY-----',
].join('\n');

/** Split a shell-ish command the way git would, keeping a quoted path in one piece. */
function tokens(command: string): string[] {
  return (command.match(/(?:"[^"]*"|\S)+/g) ?? []).map((part) => part.replace(/"/g, ''));
}

test('an ssh remote takes an ssh key entry, and nothing else does', () => {
  assert.equal(gitRemoteScheme('https://github.com/org/repo.git'), 'http');
  assert.equal(gitRemoteScheme('git@github.com:org/repo.git'), 'ssh');
  assert.equal(gitRemoteScheme('ssh://git@github.com/org/repo.git'), 'ssh');
  assert.equal(gitRemoteScheme('file:///c:/repos/repo.git'), 'other');

  const plan = planGitAuth('git@github.com:org/repo.git', { label: 'Deploy key', ssh: { privateKey: SSH_KEY } });
  assert.equal(plan.mode, 'ssh');
  assert.deepEqual(plan.headers, {}, 'a key is never sent as an HTTP header');
  assert.ok(
    plan.redact.some((value) => value.includes('fakesecretkeybody')),
    'the key body is marked for redaction',
  );

  assert.throws(
    () => planGitAuth('https://github.com/org/repo.git', { label: 'Deploy key', ssh: { privateKey: SSH_KEY } }),
    /holds an ssh key, which only an ssh:\/\/ or git@host: remote can use/,
  );
});

test('the ssh command pins the wallet key and answers nothing it cannot verify', () => {
  const plain = planGitAuth('git@github.com:org/repo.git', { ssh: { privateKey: SSH_KEY } });
  const env = gitAuthEnv(plain, undefined, 'C:\\tmp\\bee-code\\id_key');
  assert.match(env.GIT_SSH_COMMAND, /-i "C:\/tmp\/bee-code\/id_key"/);
  assert.match(env.GIT_SSH_COMMAND, /-o IdentitiesOnly=yes/);
  assert.match(env.GIT_SSH_COMMAND, /-o PreferredAuthentications=publickey/);
  assert.match(env.GIT_SSH_COMMAND, /-o BatchMode=yes/, 'no passphrase stored means no prompt may block');
  assert.equal(env.SSH_ASKPASS, undefined);

  const withPassphrase = planGitAuth('git@github.com:org/repo.git', {
    ssh: { privateKey: SSH_KEY, passphrase: 'correct horse' },
  });
  assert.ok(withPassphrase.redact.includes('correct horse'));
  const asked = gitAuthEnv(withPassphrase, 'C:/tmp/ssh-askpass.cmd', 'C:/tmp/id_key');
  assert.equal(asked.SSH_ASKPASS, 'C:/tmp/ssh-askpass.cmd');
  assert.equal(asked.SSH_ASKPASS_REQUIRE, 'force', 'ssh needs a terminal or this to use askpass at all');
  assert.equal(asked.BEECODE_SSH_PASSPHRASE, 'correct horse');
  assert.equal(/BatchMode/.test(asked.GIT_SSH_COMMAND), false, 'BatchMode would refuse the passphrase prompt');
});

test('ssh itself resolves the identity the wallet handed it', async (t) => {
  try {
    execFileSync('ssh', ['-V'], { stdio: 'ignore' });
  } catch {
    t.skip('ssh is not installed here');
    return;
  }
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keyFile = await writePrivateKey(dir, SSH_KEY);
  const env = gitAuthEnv(planGitAuth('git@github.com:org/repo.git', { ssh: { privateKey: SSH_KEY } }), undefined, keyFile);

  // `-G` makes ssh print the configuration it resolved from those very arguments, no network involved.
  const resolved = execFileSync('ssh', [...tokens(env.GIT_SSH_COMMAND).slice(1), '-G', 'git@example.com'], {
    encoding: 'utf8',
  });
  assert.match(resolved, /^identitiesonly yes$/m);
  assert.match(resolved, /^preferredauthentications publickey$/m);
  assert.match(resolved, /^batchmode yes$/m);
  assert.match(resolved, /^identityfile .*id_key$/m, 'the wallet key is the identity ssh would offer');
});

test('the key file is private, newline-terminated and usable by ssh', async (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  try {
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', join(dir, 'gen'), '-q', '-C', 'probe']);
  } catch {
    t.skip('ssh-keygen is not installed here');
    return;
  }
  const generated = readFileSync(join(dir, 'gen'), 'utf8');

  const keyFile = await writePrivateKey(dir, generated.trimEnd());
  assert.ok(keyFile.endsWith('id_key'));
  assert.ok(readFileSync(keyFile, 'utf8').endsWith('\n'), 'OpenSSH refuses a key with no trailing newline');
  if (process.platform !== 'win32') assert.equal(statSync(keyFile).mode & 0o777, 0o600);

  // `-y` reads the private key and prints the public half: proof the file is a key ssh can load.
  const derived = execFileSync('ssh-keygen', ['-y', '-f', keyFile], { encoding: 'utf8' });
  const published = readFileSync(join(dir, 'gen.pub'), 'utf8');
  assert.equal(derived.trim().split(' ')[1], published.trim().split(' ')[1]);
});

test('the ssh askpass answers the passphrase prompt and refuses the rest', async (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = await writeSshAskpass(dir);
  const env = { ...process.env, BEECODE_SSH_PASSPHRASE: 'p@ss phrase' };
  const ask = (prompt: string): string =>
    process.platform === 'win32'
      ? execFileSync('cmd', ['/c', script, prompt], { encoding: 'utf8', env }).trim()
      : execFileSync(script, [prompt], { encoding: 'utf8', env }).trim();

  assert.equal(ask('Enter passphrase for key /tmp/id_key: '), 'p@ss phrase');
  assert.equal(ask("The authenticity of host 'example.com' can't be established."), 'no');
  assert.equal(ask('git@example.com password: '), 'no');
});
