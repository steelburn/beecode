import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { slateArchivePlan, type SlateAppManifest } from './slateApp';
import { SLATE_SERVE_NAME, SLATE_SERVE_SCRIPT } from './slateServe';
import { UI_RUNTIME_TEXT } from './uiRuntimeBundle';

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
  /** Everything the host wrote to stderr — where node:sqlite would have announced itself. */
  stderr: () => string;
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

/**
 * Remove a test folder. Windows keeps the sqlite files of a just-killed host locked for a
 * moment, so the unlink is retried instead of failing the test with EBUSY.
 */
async function cleanup(dir: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt >= 20) throw err;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/** Start the archive's host and wait until it says which port it took. */
async function start(dir: string, args: string[] = []): Promise<Running> {
  const child = spawn(process.execPath, [join(dir, SLATE_SERVE_NAME), '--port', '0', ...args], {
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
    stderr: () => err,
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

    // The sink is SQLite: the records shipped in submissions.json plus the two posts, in
    // one file — and that file is the operator's, so it is never served.
    assert.equal((await fetch(`${server.base}/submissions.db`)).status, 404, 'the records are not public');
    const db = new DatabaseSync(join(dir, 'submissions.db'));
    try {
      const rows = db
        .prepare(`SELECT slate_id, slate_version, n, submission_id, received_at, fields FROM submissions ORDER BY n`)
        .all() as {
        slate_id: string;
        slate_version: number;
        n: number;
        submission_id: string;
        received_at: string;
        fields: string;
      }[];
      assert.equal(rows.length, 4, 'the two seeded records plus the two accepted posts');
      assert.deepEqual(
        rows.map((row) => row.n),
        [1, 2, 3, 4],
        'numbering continues past the seed instead of restarting'
      );
      assert.equal(rows[2]?.submission_id, 'post-1', 'the client id is the idempotency key');
      const last = rows[3]!;
      assert.notEqual(last.submission_id, 'post-1');
      assert.match(last.submission_id, /\S/, 'a post without an id still gets one');
      assert.equal(last.slate_version, 2, 'the packaged version stamps the record');
      assert.deepEqual(JSON.parse(last.fields) as unknown, { hours: 7 });
      assert.match(last.received_at, /^\d{4}-\d{2}-\d{2}T/);
      assert.equal(rows[0]!.slate_id, last.slate_id, 'one archive, one slate id');
      assert.equal(rows[0]!.slate_id, liveManifest().id);
    } finally {
      db.close();
    }
  } finally {
    await server.stop();
    await cleanup(dir);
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
    await cleanup(dir);
  }
});

test('a node without node:sqlite keeps working on the json-lines sink', async () => {
  const dir = await unpack(liveManifest(), {
    'index.html': '<!doctype html><h1>hours</h1>',
    'submissions.json': JSON.stringify([{ n: 1, id: 'seed-1', at: AT, version: 1, fields: { hours: 4 } }]),
  });
  const server = await start(dir, ['--sink=jsonl']);
  try {
    const accepted = await fetch(`${server.base}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ submissionId: 'post-1', fields: { hours: 6 } }),
    });
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { ok: true, submissionId: 'post-1', n: 2 });

    const lines = (await readFile(join(dir, 'submissions.jsonl'), 'utf8')).trim().split('\n');
    assert.equal(lines.length, 2, 'the seed plus the accepted post');
    const record = JSON.parse(lines[1] as string) as {
      n: number;
      id: string;
      at: string;
      version: number;
      fields: unknown;
    };
    assert.equal(record.n, 2, 'the seed numbering carries over');
    assert.equal(record.id, 'post-1');
    assert.equal(record.version, 2);
    assert.deepEqual(record.fields, { hours: 6 });
    assert.match(record.at, /^\d{4}-\d{2}-\d{2}T/);
    await assert.rejects(readFile(join(dir, 'submissions.db')), 'the fallback writes no database');
  } finally {
    await server.stop();
    await cleanup(dir);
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
/** Run the host to completion — the `--export` path — instead of leaving it serving. */
async function runToExit(dir: string, args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  const child = spawn(process.execPath, [join(dir, SLATE_SERVE_NAME), ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    cwd: dir,
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk: Buffer) => {
    out += String(chunk);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    err += String(chunk);
  });
  const code = await new Promise<number | null>((done) => child.once('exit', (value) => done(value)));
  return { code, out, err };
}

/** What the archive's database actually holds, read the way an operator would read it. */
function rows(dir: string): Array<{ n: number; id: string; fields: string }> {
  const db = new DatabaseSync(join(dir, 'submissions.db'));
  try {
    const found = db.prepare('SELECT n, submission_id AS id, fields FROM submissions ORDER BY n').all();
    return (found as unknown as Array<{ n: number; id: string; fields: string }>).map((row) => ({
      n: Number(row.n),
      id: String(row.id),
      fields: String(row.fields),
    }));
  } finally {
    db.close();
  }
}

const LONG_AGO = new Date(Date.now() - 90 * 86_400_000).toISOString();
const RECENTLY = new Date(Date.now() - 5 * 86_400_000).toISOString();

test('a first start is quiet: node:sqlite imports without the experimental warning', async () => {
  const dir = await unpack(liveManifest(), { 'index.html': '<!doctype html><h1>hours</h1>' });
  const server = await start(dir);
  try {
    const accepted = await fetch(`${server.base}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ submissionId: 'quiet-1', fields: { hours: 5 } }),
    });
    assert.equal(accepted.status, 200);
    // The warning is printed on the import, so it can only be prevented beforehand — which is
    // why the host re-executes itself instead of trying to filter its own stderr.
    assert.doesNotMatch(server.stderr(), /ExperimentalWarning/);
  } finally {
    await server.stop();
  }
  assert.equal(rows(dir).length, 1);
  await cleanup(dir);
});

test('two hosts share one archive without losing or renumbering a submission', async () => {
  const dir = await unpack(liveManifest(), { 'index.html': '<!doctype html><h1>hours</h1>' });
  const first = await start(dir);
  const second = await start(dir);
  const numbers: number[] = [];
  try {
    const posted: Array<Promise<Response>> = [];
    for (let index = 1; index <= 3; index += 1) {
      posted.push(
        fetch(`${first.base}/submit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ submissionId: `a-${index}`, fields: { hours: index } }),
        }),
        fetch(`${second.base}/submit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ submissionId: `b-${index}`, fields: { hours: index } }),
        })
      );
    }
    for (const answer of await Promise.all(posted)) {
      assert.equal(answer.status, 200);
      numbers.push(((await answer.json()) as { n: number }).n);
    }
  } finally {
    await first.stop();
    await second.stop();
  }
  // Six submissions, six numbers: the two hosts serialise through SQLite and re-read n rather
  // than trusting the number they computed before the other one wrote.
  assert.deepEqual(numbers.sort((left, right) => left - right), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(
    rows(dir)
      .map((row) => row.id)
      .sort(),
    ['a-1', 'a-2', 'a-3', 'b-1', 'b-2', 'b-3']
  );
  await cleanup(dir);
});

test('--retention forgets what is too old, and the numbering moves on', async () => {
  const dir = await unpack(liveManifest(), {
    'index.html': '<!doctype html><h1>hours</h1>',
    'submissions.json': JSON.stringify([
      { n: 1, id: 'too-old', at: LONG_AGO, version: 1, fields: { hours: 1 } },
      { n: 2, id: 'still-here', at: RECENTLY, version: 1, fields: { hours: 2 } },
    ]),
  });
  const server = await start(dir, ['--retention=30']);
  try {
    const accepted = await fetch(`${server.base}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ submissionId: 'after-the-sweep', fields: { hours: 7 } }),
    });
    assert.equal(accepted.status, 200);
    assert.equal(((await accepted.json()) as { n: number }).n, 3);
  } finally {
    await server.stop();
  }
  assert.deepEqual(
    rows(dir).map((row) => row.id),
    ['still-here', 'after-the-sweep']
  );
  await cleanup(dir);
});

test('--keep bounds the archive to its newest submissions', async () => {
  const dir = await unpack(liveManifest(), {
    'index.html': '<!doctype html><h1>hours</h1>',
    'submissions.json': JSON.stringify([1, 2, 3].map((n) => ({ n, id: `seed-${n}`, at: RECENTLY, version: 1, fields: { hours: n } }))),
  });
  const server = await start(dir, ['--keep=2']);
  try {
    const accepted = await fetch(`${server.base}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ submissionId: 'one-more', fields: { hours: 9 } }),
    });
    assert.equal(accepted.status, 200);
    assert.equal(((await accepted.json()) as { n: number }).n, 4);
  } finally {
    await server.stop();
  }
  // Two rows, not three: the sweep runs on open and after every accepted submission, so the
  // archive never briefly holds more than --keep allowed.
  assert.deepEqual(
    rows(dir).map((row) => row.id),
    ['seed-3', 'one-more']
  );
  await cleanup(dir);
});

test('--encrypt keeps the answers unreadable on disk, and --export is the way back', async () => {
  const dir = await unpack(liveManifest(), { 'index.html': '<!doctype html><h1>hours</h1>' });
  await writeFile(join(dir, 'key.txt'), 'correct horse battery staple\n');
  await writeFile(join(dir, 'other.txt'), 'a different passphrase\n');
  const server = await start(dir, ['--encrypt', '--key-file=key.txt']);
  try {
    const accepted = await fetch(`${server.base}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ submissionId: 'sealed-1', fields: { hours: 7 } }),
    });
    assert.equal(accepted.status, 200);
  } finally {
    await server.stop();
  }

  const stored = rows(dir);
  assert.equal(stored.length, 1);
  assert.match(stored[0].fields, /^enc1:/);
  assert.doesNotMatch(stored[0].fields, /hours/);

  const exported = await runToExit(dir, ['--encrypt', '--key-file=key.txt', '--export=out.json']);
  assert.equal(exported.code, 0);
  const records = JSON.parse(await readFile(join(dir, 'out.json'), 'utf8')) as Array<{
    n: number;
    id: string;
    fields: { hours: number };
  }>;
  assert.deepEqual(
    records.map((record) => ({ n: record.n, id: record.id, fields: record.fields })),
    [{ n: 1, id: 'sealed-1', fields: { hours: 7 } }]
  );

  // A wrong key is a wrong key: the export stops rather than writing garbage.
  const refused = await runToExit(dir, ['--encrypt', '--key-file=other.txt', '--export=wrong.json']);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /does not open the submissions/);
  await cleanup(dir);
});

test('an archive collects in bulk: no row count of its own stops it', async () => {
  const dir = await unpack(liveManifest(), { 'index.html': '<!doctype html><h1>hours</h1>' });
  const server = await start(dir);
  // More than the host used to accept and quit at, which is the point: nothing but the store
  // itself decides when an archive is full.
  const total = 250;
  const numbers: number[] = [];
  try {
    const posted: Array<Promise<Response>> = [];
    for (let index = 1; index <= total; index += 1) {
      posted.push(
        fetch(`${server.base}/submit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ submissionId: `bulk-${index}`, fields: { hours: index } }),
        })
      );
    }
    for (const answer of await Promise.all(posted)) {
      assert.equal(answer.status, 200, 'every submission is stored');
      numbers.push(((await answer.json()) as { n: number }).n);
    }
  } finally {
    await server.stop();
  }
  assert.equal(numbers.length, total);
  assert.deepEqual(
    numbers.sort((left, right) => left - right),
    Array.from({ length: total }, (_, index) => index + 1),
    'numbering runs unbroken past the old ceiling'
  );
  const stored = rows(dir);
  assert.equal(stored.length, total);
  assert.equal(stored[total - 1]!.n, total);
  await cleanup(dir);
});

test('--max is how a limit is asked for, and retention says it is temporary', async () => {
  const dir = await unpack(liveManifest(), { 'index.html': '<!doctype html><h1>hours</h1>' });
  const help = await runToExit(dir, ['--help']);
  assert.equal(help.code, 0);
  assert.match(help.out, /--max=N/, 'the limit an operator can set is documented');

  const server = await start(dir, ['--max=3', '--retention=30']);
  try {
    for (let index = 1; index <= 3; index += 1) {
      const accepted = await fetch(`${server.base}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ submissionId: `capped-${index}`, fields: { hours: index } }),
      });
      assert.equal(accepted.status, 200);
    }
    const refused = await fetch(`${server.base}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ submissionId: 'capped-4', fields: { hours: 4 } }),
    });
    assert.equal(refused.status, 429);
    const body = (await refused.json()) as { error: string; limit: number; retry: boolean };
    assert.equal(body.limit, 3);
    assert.equal(body.retry, true, 'with retention on, the refusal is not permanent');
    assert.match(body.error, /age out/, 'and it says what will free a slot');
  } finally {
    await server.stop();
  }
  assert.equal(rows(dir).length, 3, 'the refused submission is not stored');
  await cleanup(dir);
});

test('the json-lines sink prunes by rewriting the file it appends to', async () => {
  const dir = await unpack(liveManifest(), {
    'index.html': '<!doctype html><h1>hours</h1>',
    'submissions.json': JSON.stringify([1, 2, 3].map((n) => ({ n, id: `seed-${n}`, at: RECENTLY, version: 1, fields: { hours: n } }))),
  });
  const server = await start(dir, ['--sink=jsonl', '--keep=1']);
  try {
    const accepted = await fetch(`${server.base}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ submissionId: 'jsonl-new', fields: { hours: 4 } }),
    });
    assert.equal(accepted.status, 200);
    assert.equal(((await accepted.json()) as { n: number }).n, 4);
  } finally {
    await server.stop();
  }
  const lines = (await readFile(join(dir, 'submissions.jsonl'), 'utf8')).split('\n').filter((line) => line.trim());
  assert.equal(lines.length, 1);
  const kept = JSON.parse(lines[0]) as { id: string; n: number; fields: { hours: number } };
  assert.deepEqual({ id: kept.id, n: kept.n, fields: kept.fields }, { id: 'jsonl-new', n: 4, fields: { hours: 4 } });
  await cleanup(dir);
});

test('a declared limit becomes the archive default, without --max', async () => {
  const manifest = liveManifest();
  assert.ok(manifest.submit);
  const capped = {
    ...manifest,
    submit: { ...manifest.submit, limit: 2 },
  } as SlateAppManifest;
  const dir = await unpack(capped, { 'index.html': '<!doctype html><h1>hours</h1>' });
  const server = await start(dir);
  try {
    const post = (submissionId: string, hours: number) =>
      fetch(`${server.base}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ submissionId, fields: { hours } }),
      });

    assert.equal((await post('c1', 1)).status, 200);
    assert.equal((await post('c2', 2)).status, 200);

    const refused = await post('c3', 3);
    assert.equal(refused.status, 429);
    const body = (await refused.json()) as { ok: boolean; limit: number };
    assert.deepEqual({ ok: body.ok, limit: body.limit }, { ok: false, limit: 2 });
  } finally {
    await server.stop();
    await cleanup(dir);
  }
});


test('a packaged page loads its submit runtime from its own folder', async () => {
  const manifest = {
    ...liveManifest(),
    runtime: { version: 1, file: 'ui-runtime.js' },
  } as SlateAppManifest;
  const dir = await unpack(manifest, {
    'index.html': '<!doctype html><form id="f"></form><script src="ui-runtime.js" defer></script>',
    'ui-runtime.js': UI_RUNTIME_TEXT,
  });
  const server = await start(dir);
  try {
    const page = await fetch(`${server.base}/`);
    assert.equal(page.status, 200);
    // The same origin the page came from is what the script tag resolves against.
    assert.match(page.headers.get('content-security-policy') ?? '', /script-src 'self'/);

    const runtime = await fetch(`${server.base}/ui-runtime.js`);
    assert.equal(runtime.status, 200);
    assert.match(runtime.headers.get('content-type') ?? '', /javascript/);
    assert.equal(await runtime.text(), UI_RUNTIME_TEXT);
  } finally {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
