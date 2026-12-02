import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { slateArchivePlan, type SlateAppManifest } from './slateApp';
import { SLATE_SERVE_NAME, SLATE_SERVE_SCRIPT } from './slateServe';

/**
 * The archive carries its own host, so these tests unpack a folder, start that file the way
 * a user would (`node serve.mjs --port 0`) and talk to it over HTTP. Nothing is stubbed:
 * what is asserted here is what a deployed copy actually answers.
 */

const AT = '2026-02-01T09:00:00.000Z';

function liveManifest(): SlateAppManifest {
  return {
    schema: 'beecode.slate.app/v1',
    id: 'hours',
    title: 'Hours',
    kind: 'html',
    entry: 'index.html',
    version: 2,
    createdAt: AT,
    updatedAt: AT,
    live: true,
    origins: ['https://api.example.com'],
    versions: [
      { n: 1, file: '001-hours.html', bytes: 12, createdAt: AT },
      { n: 2, file: '002-hours.html', bytes: 12, createdAt: AT },
    ],
    packagedAt: AT,
    submit: {
      fields: [
        { name: 'hours', type: 'number', required: true },
        { name: 'note', type: 'text', maxLength: 20 },
        { name: 'team', type: 'select', options: ['a', 'b'] },
        { name: 'agree', type: 'checkbox' },
      ],
    },
  } as unknown as SlateAppManifest;
}

function documentManifest(): SlateAppManifest {
  return {
    schema: 'beecode.slate.app/v1',
    id: 'notes',
    title: 'Notes',
    kind: 'markdown',
    entry: 'document.md',
    version: 1,
    createdAt: AT,
    updatedAt: AT,
    live: false,
    origins: [],
    versions: [{ n: 1, file: '001-notes.md', bytes: 8, createdAt: AT }],
    packagedAt: AT,
  } as unknown as SlateAppManifest;
}

interface Running {
  base: string;
  stop: () => Promise<void>;
}

async function unpack(manifest: SlateAppManifest, files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'slate-serve-'));
  await writeFile(join(dir, 'app.json'), JSON.stringify(manifest, null, 2));
  await writeFile(join(dir, SLATE_SERVE_NAME), SLATE_SERVE_SCRIPT);
  for (const [name, data] of Object.entries(files)) {
    await writeFile(join(dir, name), data);
  }
  return dir;
}

/** Start the archive's host and wait until it says which port it took. */
async function start(dir: string): Promise<Running> {
  const child = spawn(process.execPath, [join(dir, SLATE_SERVE_NAME), '--port', '0'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stderr.on('data', (chunk: Buffer) => {
    err += String(chunk);
  });
  const base = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`serve.mjs did not start: ${out}${err}`)), 15_000);
    child.stdout.on('data', (chunk: Buffer) => {
      out += String(chunk);
      const found = /listening on (http:\/\/\S+?)\//.exec(out);
      if (!found?.[1]) return;
      clearTimeout(timer);
      resolve(found[1]);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`serve.mjs exited with ${code}: ${out}${err}`));
    });
  });
  return {
    base,
    // Windows keeps the folder busy until the child is gone, so stop() waits for it.
    stop: async () => {
      if (child.exitCode !== null) return;
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill();
      await exited;
    },
  };
}

test('the packaged host serves the folder and answers the form post', async () => {
  const dir = await unpack(liveManifest(), {
    'index.html': '<!doctype html><h1>hours</h1>',
    'submissions.json': JSON.stringify([
      { n: 1, id: 'seed-1', at: AT, version: 1, fields: { hours: 4 } },
      { n: 2, id: 'seed-2', at: AT, version: 1, fields: { hours: 5 } },
    ]),
  });
  const server = await start(dir);
  try {
    const page = await fetch(`${server.base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await page.text(), /<h1>hours<\/h1>/);
    const csp = page.headers.get('content-security-policy') ?? '';
    assert.match(csp, /https:\/\/api\.example\.com/, 'the declared origin is allowed');
    assert.doesNotMatch(csp, /\*/);

    const head = await fetch(`${server.base}/`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');

    // The records are the operator's, not the world's.
    assert.equal((await fetch(`${server.base}/submissions.jsonl`)).status, 404);
    assert.equal((await fetch(`${server.base}/submissions.json`)).status, 404);

    // Nothing outside the folder, and no odd paths.
    assert.equal((await fetch(`${server.base}/%2e%2e%2f%2e%2e%2fpackage.json`)).status, 404);
    assert.equal((await fetch(`${server.base}/missing.html`)).status, 404);

    // The first post continues the numbering the snapshot left behind.
    const first = await fetch(`${server.base}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        submissionId: 'post-1',
        fields: { hours: 8, note: 'ok', team: 'a', agree: true },
      }),
    });
    assert.equal(first.status, 200);
    const accepted = (await first.json()) as { ok: boolean; n: number };
    assert.deepEqual({ ok: accepted.ok, n: accepted.n }, { ok: true, n: 3 });

    // A retry of the same id is not a second submission.
    const retry = await fetch(`${server.base}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ submissionId: 'post-1', fields: { hours: 8 } }),
    });
    assert.equal(retry.status, 200);
    assert.equal(((await retry.json()) as { n: number; duplicate: boolean }).duplicate, true);

    // The page posts to `location.pathname + '/submit'`, so a suffix path has to work too.
    const suffixed = await fetch(`${server.base}/index.html/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { hours: 7 } }),
    });
    assert.equal(suffixed.status, 200);
    assert.equal(((await suffixed.json()) as { n: number }).n, 4);

    // Strict on purpose: wrong types and undeclared keys are refused, not coerced.
    const wrongType = await fetch(`${server.base}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { hours: '8' } }),
    });
    assert.equal(wrongType.status, 422);
    const wrongTypeBody = (await wrongType.json()) as { errors: { field: string; message: string }[] };
    assert.equal(wrongTypeBody.errors[0]?.field, 'hours');
    assert.match(wrongTypeBody.errors[0]?.message ?? '', /expected a number/);

    const undeclared = await fetch(`${server.base}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { hours: 1, sneaky: 'x' } }),
    });
    assert.equal(undeclared.status, 422);
    assert.match(JSON.stringify(await undeclared.json()), /is not a declared field/);

    const missing = await fetch(`${server.base}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { team: 'a' } }),
    });
    assert.equal(missing.status, 422);
    assert.match(JSON.stringify(await missing.json()), /is required/);

    assert.equal((await fetch(`${server.base}/submit`)).status, 405);

    // A form post from another site is refused before it reaches the sink.
    const crossSite = await fetch(`${server.base}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ fields: { hours: 1 } }),
    });
    assert.equal(crossSite.status, 403);

    const notJson = await fetch(`${server.base}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'hours=1',
    });
    assert.equal(notJson.status, 415);

    const records = (await readFile(join(dir, 'submissions.jsonl'), 'utf8')).trim().split('\n');
    assert.equal(records.length, 4, 'the two seeded records plus the two accepted posts');
    const last = JSON.parse(records[3] as string) as {
      n: number;
      id: string;
      at: string;
      version: number;
      fields: unknown;
    };
    assert.deepEqual(last, {
      n: 4,
      id: last.id,
      at: last.at,
      version: 2,
      fields: { hours: 7 },
    });
    assert.match(String(last.id), /\S/, 'a post without an id still gets one');
  } finally {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a slate without a form serves read-only, and refuses what it cannot answer', async () => {
  const dir = await unpack(documentManifest(), { 'document.md': '# Notes\n' });
  const server = await start(dir);
  try {
    const page = await fetch(`${server.base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/markdown/);
    assert.equal(await page.text(), '# Notes\n');
    assert.match(page.headers.get('content-security-policy') ?? '', /script-src 'none'/);

    const post = await fetch(`${server.base}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(post.status, 404);
    assert.match(JSON.stringify(await post.json()), /declares no form/);

    const put = await fetch(`${server.base}/document.md`, { method: 'PUT', body: 'x' });
    assert.equal(put.status, 405);
  } finally {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('every archive carries the host, and the readme says how to run it', async () => {
  const script = SLATE_SERVE_SCRIPT;
  assert.match(script, /^#!\/usr\/bin\/env node/, 'the archive host is a script you can run');
  assert.doesNotMatch(script, /require\(/, 'it imports only node builtins, as ESM');
  assert.match(script, /from 'node:http'/);
  assert.match(script, /POST <any path>\/submit/);
  assert.equal(SLATE_SERVE_NAME, 'serve.mjs');

  // The packager writes this exact file, not a placeholder that happens to be named
  // serve.mjs — a drift here would ship an archive whose host cannot run.
  const plan = slateArchivePlan({
    manifest: liveManifest(),
    entryContent: '<!doctype html>',
    versions: [],
  });
  const host = plan.files.find((file) => file.name === 'hours/serve.mjs');
  assert.equal(host?.data, SLATE_SERVE_SCRIPT);
  assert.match(plan.names.join(' '), /hours\/serve\.mjs/);
});
