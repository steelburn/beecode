/**
 * The archive's own host, as one dependency-free file.
 *
 * A packaged slate is a folder, and a folder needs a server the moment it has scripts or a
 * form: `file://` cannot POST, and the submissions a live slate collects in beeCode would
 * otherwise stop at the moment of packaging. So every archive carries `serve.mjs`, which
 * serves the folder it sits in and answers the same `POST <path>/submit` the in-app host
 * answers.
 *
 * The sink is SQLite through the `node:sqlite` builtin — still no package to install, and
 * a `submissions.db` any SQLite client can read. A Node without that builtin falls back to
 * appending JSON lines, so the archive never dies because of the Node it landed on.
 *
 * The script is written with plain string concatenation (no template literals, no
 * backticks) so that it can live inside the template literal below unchanged.
 */

/** The file name of the archive's own host, under the app folder. */
export const SLATE_SERVE_NAME = 'serve.mjs';

/** The SQLite file the archive's host keeps its submissions in. */
export const SLATE_SINK_DB = 'submissions.db';

/** The JSON-lines fallback, used only where `node:sqlite` is unavailable. */
export const SLATE_SINK_JSONL = 'submissions.jsonl';

/** The snapshot of submissions already collected in beeCode, imported on first start. */
export const SLATE_SEED_JSON = 'submissions.json';

export const SLATE_SERVE_SCRIPT: string = `#!/usr/bin/env node
/**
 * The host that ships inside a packaged slate.
 *
 *   node serve.mjs                    http://127.0.0.1:8080/
 *   node serve.mjs --port 3000
 *   node serve.mjs --host 0.0.0.0     reachable from other machines — read the warning
 *   node serve.mjs --sink=jsonl       skip SQLite
 *
 * Why this file exists: a folder cannot POST. A packaged slate keeps the form the live
 * version had, so something has to answer POST <any path>/submit — the same path, the same
 * payload and the same validation as the in-app host. That is all this is: a static server
 * for the folder it sits in, a CSP computed from app.json, and one submit endpoint.
 *
 * The sink is SQLite, through the node:sqlite builtin: no package to install, no build
 * step, and a single file you can read with any SQLite client:
 *
 *   sqlite3 submissions.db 'select n, received_at, fields from submissions order by n'
 *
 * Node 22 keeps node:sqlite behind --experimental-sqlite, so a first run on Node 22
 * restarts itself once with that flag. A Node with no node:sqlite at all (before 22.5)
 * falls back to JSON lines in submissions.jsonl: same validation, same numbering.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The folder being served — this file's own folder, nothing above it. */
const ROOT = dirname(fileURLToPath(import.meta.url));

const DB_FILE = 'submissions.db';
const JSONL_FILE = 'submissions.jsonl';
const SEED_FILE = 'submissions.json';

/** How many submissions an archive accepts before it stops, matching the live host. */
const MAX_CEILING = 200;

/** The largest body accepted, and the largest field value, matching the live host. */
const MAX_BODY = 64 * 1024;
const MAX_FIELD = 4000;

/** The operator's own records are never served: uploading the folder must not upload these. */
const NOT_SERVED = new Set([
  DB_FILE,
  DB_FILE + '-wal',
  DB_FILE + '-shm',
  DB_FILE + '-journal',
  JSONL_FILE,
  SEED_FILE,
]);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function log(message) {
  console.log('[serve] ' + message);
}

function fail(message) {
  console.error('[serve] ' + message);
  process.exit(1);
}

function printUsage() {
  console.log('usage: node serve.mjs [--port=N] [--host=H] [--sink=sqlite|jsonl]');
  console.log('');
  console.log('  --port   port to listen on (default 8080, 0 picks a free one)');
  console.log('  --host   interface to bind (default 127.0.0.1)');
  console.log('  --sink   submission sink: sqlite (default) or jsonl');
  console.log('');
  console.log('Serves this folder, answering POST <path>/submit into ' + DB_FILE + '.');
}

function parseArgs(argv) {
  const options = { port: 8080, host: '127.0.0.1', sink: 'sqlite' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '-h' || arg === '--help') {
      printUsage();
      process.exit(0);
    }
    const split = arg.split('=');
    const name = split[0];
    const inline = split.length > 1 ? split.slice(1).join('=') : undefined;
    const value = () => {
      if (inline !== undefined) return inline;
      index += 1;
      if (index >= argv.length) fail(name + ' needs a value');
      return argv[index];
    };
    if (name === '--port') {
      const port = Number(value());
      if (!Number.isInteger(port) || port < 0 || port > 65535) fail('--port must be 0-65535');
      options.port = port;
    } else if (name === '--host') {
      options.host = value();
    } else if (name === '--sink') {
      const sink = value();
      if (sink !== 'sqlite' && sink !== 'jsonl') fail('--sink must be sqlite or jsonl');
      options.sink = sink;
    } else {
      fail('unknown option ' + arg + ' (try --help)');
    }
  }
  return options;
}

/** The manifest the packager wrote next to this file, or a clear death. */
async function readManifest() {
  let text;
  try {
    text = await readFile(join(ROOT, 'app.json'), 'utf8');
  } catch {
    fail('app.json is missing next to serve.mjs — this folder is not a packaged slate');
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    fail('app.json is not valid JSON');
  }
  if (!manifest || typeof manifest !== 'object' || typeof manifest.id !== 'string' || !manifest.id) {
    fail('app.json is not a slate manifest (it needs an id)');
  }
  return manifest;
}

/** The form the packaged version declared, normalised to what validation needs. */
function readSchema(manifest) {
  const raw = manifest.submit;
  if (!raw || !Array.isArray(raw.fields) || raw.fields.length === 0) return null;
  const fields = [];
  for (const field of raw.fields) {
    if (!field || typeof field.name !== 'string' || !field.name) return null;
    fields.push({
      name: field.name,
      type: typeof field.type === 'string' ? field.type : 'text',
      required: field.required === true,
      maxLength: Number.isFinite(field.maxLength) ? field.maxLength : MAX_FIELD,
      options: Array.isArray(field.options) ? field.options.filter((it) => typeof it === 'string') : [],
    });
  }
  return { fields: fields };
}

/**
 * The same validation the in-app host applies: declared fields only, no coercion, required
 * means non-empty, a closed select must name one of its options, and the length cap holds.
 * Errors are returned per field so the page can show them where they belong.
 */
function validate(schema, posted) {
  const errors = [];
  const declared = new Map(schema.fields.map((field) => [field.name, field]));
  for (const key of Object.keys(posted)) {
    if (!declared.has(key)) errors.push({ field: key, message: 'is not a declared field of this form' });
  }
  for (const field of schema.fields) {
    const value = posted[field.name];
    if (value === undefined || value === null || value === '') {
      if (field.required) errors.push({ field: field.name, message: 'is required' });
      continue;
    }
    if (field.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        errors.push({ field: field.name, message: 'expected a number, not a string' });
      }
      continue;
    }
    if (field.type === 'checkbox' || field.type === 'boolean') {
      if (typeof value !== 'boolean') errors.push({ field: field.name, message: 'must be true or false' });
      continue;
    }
    if (typeof value !== 'string') {
      errors.push({ field: field.name, message: 'must be a string' });
      continue;
    }
    if (value.length > field.maxLength) {
      errors.push({ field: field.name, message: 'is longer than ' + field.maxLength + ' characters' });
    }
    if (field.options.length > 0 && field.options.indexOf(value) === -1) {
      errors.push({ field: field.name, message: 'must be one of: ' + field.options.join(', ') });
    }
  }
  return errors;
}

/**
 * The CSP the app was authored under, now as a response header. A live slate keeps its
 * declared origins as the only network it may reach — the one thing a plain static host
 * cannot promise. A non-live slate gets no scripts and no network at all.
 */
function pageCsp(manifest) {
  const origins = Array.isArray(manifest.origins)
    ? manifest.origins.filter((origin) => typeof origin === 'string' && origin.length > 0)
    : [];
  const extra = origins.length > 0 ? ' ' + origins.join(' ') : '';
  if (manifest.live === true) {
    return (
      "default-src 'self'; " +
      "script-src 'self' 'unsafe-inline'; " +
      "style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data: https:; " +
      "connect-src 'self'" + extra + '; ' +
      "form-action 'self'; " +
      "object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
    );
  }
  return (
    "default-src 'self'; " +
    "script-src 'none'; " +
    "style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data:; " +
    "connect-src 'none'; " +
    "form-action 'none'; " +
    "object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
  );
}

function json(res, status, body, extra) {
  const text = JSON.stringify(body);
  res.writeHead(
    status,
    Object.assign(
      {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(Buffer.byteLength(text)),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
      extra || {}
    )
  );
  res.end(text);
}

/**
 * The records the packager shipped in submissions.json — what the slate already collected
 * while it was live. They seed the sink, so a packaged form continues where it stopped
 * instead of starting again at n=1.
 */
async function readSeed() {
  let text;
  try {
    text = await readFile(join(ROOT, SEED_FILE), 'utf8');
  } catch {
    return [];
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const records = [];
  for (const record of parsed) {
    if (!record || typeof record.id !== 'string' || !record.id) continue;
    if (!Number.isFinite(record.n)) continue;
    records.push({
      n: Number(record.n),
      id: record.id,
      at: typeof record.at === 'string' ? record.at : new Date().toISOString(),
      version: Number.isFinite(record.version) ? Number(record.version) : 1,
      fields: record.fields && typeof record.fields === 'object' ? record.fields : {},
    });
  }
  return records;
}

async function loadSqlite() {
  try {
    return await import('node:sqlite');
  } catch {
    return undefined;
  }
}

/**
 * Node 22 keeps node:sqlite behind --experimental-sqlite. Restarting once with the flag is
 * better than downgrading the archive's sink for the rest of its life; a Node older than
 * 22.5 has no node:sqlite at all, so there the flag would only be an error.
 */
function flagRetryAvailable() {
  if (process.env.SLATE_SERVE_NO_FLAG_RETRY === '1') return false;
  if (process.execArgv.indexOf('--experimental-sqlite') !== -1) return false;
  const version = process.versions.node.split('.');
  const major = Number(version[0]);
  const minor = Number(version[1]);
  return major === 22 && minor >= 5;
}

function restartWithFlag() {
  log('node:sqlite is behind --experimental-sqlite on ' + process.version + ' — restarting with it');
  const child = spawn(process.execPath, ['--experimental-sqlite'].concat(process.argv.slice(1)), {
    stdio: 'inherit',
    env: Object.assign({}, process.env, { SLATE_SERVE_NO_FLAG_RETRY: '1' }),
  });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      try {
        child.kill(signal);
      } catch {
        /* already gone */
      }
    });
  }
  child.on('exit', (code, signal) => process.exit(signal ? 0 : code === null ? 1 : code));
  // This process is only a supervisor now: it must not bind the port itself.
  return new Promise(() => {});
}

const SCHEMA_SQL =
  'CREATE TABLE IF NOT EXISTS submissions (' +
  'seq INTEGER PRIMARY KEY AUTOINCREMENT, ' +
  'slate_id TEXT NOT NULL, ' +
  'slate_version INTEGER NOT NULL, ' +
  'n INTEGER NOT NULL, ' +
  'submission_id TEXT NOT NULL, ' +
  'received_at TEXT NOT NULL, ' +
  'fields TEXT NOT NULL, ' +
  'UNIQUE (slate_id, submission_id), ' +
  'UNIQUE (slate_id, n))';

function openSqliteSink(sqlite, file, slateId, records) {
  const db = new sqlite.DatabaseSync(file);
  // The default rollback journal keeps everything in one file, so copying submissions.db
  // copies the records — a WAL sidecar would quietly hold the newest ones back.
  db.exec('PRAGMA busy_timeout = 2000');
  db.exec(SCHEMA_SQL);
  const insert = db.prepare(
    'INSERT INTO submissions (slate_id, slate_version, n, submission_id, received_at, fields) ' +
      'VALUES (?, ?, ?, ?, ?, ?)'
  );
  const insertOnce = db.prepare(
    'INSERT OR IGNORE INTO submissions (slate_id, slate_version, n, submission_id, received_at, fields) ' +
      'VALUES (?, ?, ?, ?, ?, ?)'
  );
  const count = db.prepare('SELECT COUNT(*) AS total FROM submissions WHERE slate_id = ?');
  const find = db.prepare('SELECT n FROM submissions WHERE slate_id = ? AND submission_id = ?');
  const highest = db.prepare('SELECT COALESCE(MAX(n), 0) + 1 AS n FROM submissions WHERE slate_id = ?');

  for (const record of records) {
    insertOnce.run(
      slateId,
      record.version,
      record.n,
      record.id,
      record.at,
      JSON.stringify(record.fields)
    );
  }

  let next = Number(highest.get(slateId).n) || 1;
  return {
    kind: 'sqlite',
    file: file,
    total: () => Number(count.get(slateId).total) || 0,
    find: (id) => {
      const row = find.get(slateId, id);
      return row ? { n: Number(row.n) } : undefined;
    },
    add: (entry) => {
      const n = next;
      next += 1;
      insert.run(slateId, entry.version, n, entry.id, entry.at, JSON.stringify(entry.fields));
      return n;
    },
    close: () => {
      try {
        db.close();
      } catch {
        /* nothing left to close */
      }
    },
  };
}

async function openJsonlSink(file, records) {
  let existing = '';
  try {
    existing = await readFile(file, 'utf8');
  } catch {
    /* first start on this sink */
  }
  const known = new Map();
  for (const line of existing.split('\\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed.id === 'string') known.set(parsed.id, Number(parsed.n));
    } catch {
      /* a half-written line from a killed process is skipped, not fatal */
    }
  }
  const pending = [];
  for (const record of records) {
    if (known.has(record.id)) continue;
    known.set(record.id, record.n);
    pending.push(
      JSON.stringify({ n: record.n, id: record.id, at: record.at, version: record.version, fields: record.fields })
    );
  }
  if (pending.length > 0) await appendFile(file, pending.join('\\n') + '\\n');
  let next = 1;
  for (const n of known.values()) if (Number.isFinite(n) && n >= next) next = n + 1;
  return {
    kind: 'jsonl',
    file: file,
    total: () => known.size,
    find: (id) => (known.has(id) ? { n: known.get(id) } : undefined),
    add: async (entry) => {
      const n = next;
      next += 1;
      await appendFile(
        file,
        JSON.stringify({ n: n, id: entry.id, at: entry.at, version: entry.version, fields: entry.fields }) + '\\n'
      );
      known.set(entry.id, n);
      return n;
    },
    close: () => {},
  };
}

async function openSink(args, slateId) {
  const records = await readSeed();
  if (args.sink !== 'jsonl') {
    const sqlite = await loadSqlite();
    if (sqlite) return openSqliteSink(sqlite, join(ROOT, DB_FILE), slateId, records);
    if (flagRetryAvailable()) return restartWithFlag();
    log('node:sqlite is unavailable in ' + process.version + ' — falling back to ' + JSONL_FILE);
  }
  return openJsonlSink(join(ROOT, JSONL_FILE), records);
}

/** Where a URL points inside the folder, or undefined when it points anywhere else. */
function resolveTarget(pathname, entry) {
  let clean;
  try {
    clean = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  if (clean.indexOf('\\u0000') !== -1) return undefined;
  if (clean === '' || clean === '/') clean = '/' + entry;
  const target = resolve(ROOT, '.' + clean);
  if (target !== ROOT && !target.startsWith(ROOT + sep)) return undefined;
  const name = basename(target);
  if (name.startsWith('.') || NOT_SERVED.has(name)) return undefined;
  return target;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function handleSubmit(req, res, sink, schema, slateId) {
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST', 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'submit takes POST' }));
    return;
  }

  // A cross-site form cannot post into an operator's archive.
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin && origin !== 'null') {
    const host = req.headers.host;
    const same = host ? origin === 'http://' + host || origin === 'https://' + host : false;
    if (!same) {
      json(res, 403, { ok: false, error: 'submissions must come from this page, not from ' + origin });
      return;
    }
  }

  const type = String(req.headers['content-type'] || '');
  if (!/^application\\/json\\b/i.test(type)) {
    json(res, 415, { ok: false, error: 'the submission must be application/json' });
    return;
  }

  const body = await readBody(req);
  if (body === undefined) {
    json(res, 413, { ok: false, error: 'the submission is larger than ' + MAX_BODY + ' bytes' });
    return;
  }

  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    json(res, 400, { ok: false, error: 'the submission is not valid JSON' });
    return;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    json(res, 400, { ok: false, error: 'the submission must be a JSON object' });
    return;
  }

  const rawId = typeof payload.submissionId === 'string' ? payload.submissionId.trim() : '';
  const id = rawId ? rawId.slice(0, 64) : randomUUID();

  // The id is the client's idempotency key: a retry is answered, not counted twice.
  const existing = sink.find(id);
  if (existing) {
    log('submission ' + id + ' is a retry — n=' + existing.n);
    json(res, 200, { ok: true, duplicate: true, submissionId: id, n: existing.n });
    return;
  }

  const posted = payload.fields;
  if (!posted || typeof posted !== 'object' || Array.isArray(posted)) {
    json(res, 422, {
      ok: false,
      errors: [{ field: 'fields', message: 'the submission must carry a fields object' }],
    });
    return;
  }
  const errors = validate(schema, posted);
  if (errors.length > 0) {
    json(res, 422, { ok: false, errors: errors });
    return;
  }

  if (sink.total() >= MAX_CEILING) {
    json(res, 429, {
      ok: false,
      error: 'this archive stopped accepting submissions at ' + MAX_CEILING,
    });
    return;
  }

  const entry = {
    id: id,
    at: new Date().toISOString(),
    version: Number.isFinite(payload.version) ? Number(payload.version) : manifest.version,
    fields: posted,
  };
  const n = await sink.add(entry);
  log('accepted n=' + n + ' id=' + id + ' into ' + sink.file);
  json(res, 200, { ok: true, submissionId: id, n: n });
}

function isSubmitPath(pathname) {
  return pathname === '/submit' || pathname.endsWith('/submit');
}

function startServing(manifest, schema, sink, options) {
  const entry = typeof manifest.entry === 'string' && manifest.entry ? manifest.entry : 'index.html';

  const server = createServer((req, res) => {
    Promise.resolve()
      .then(() => handle(req, res))
      .catch((error) => {
        log('request ' + (req.method || '') + ' ' + (req.url || '') + ' failed: ' + (error && error.message));
        if (!res.headersSent) json(res, 500, { ok: false, error: 'the archive host failed on this request' });
        else res.destroy();
      });
  });

  async function handle(req, res) {
    const pathname = (req.url || '/').split('?')[0].split('#')[0];
    if (isSubmitPath(pathname)) {
      if (!schema) {
        json(res, 404, { ok: false, error: 'this slate declares no form, so it accepts no submissions' });
        return;
      }
      await handleSubmit(req, res, sink, schema, manifest.id);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      json(res, 405, { ok: false, error: 'this archive serves GET and HEAD' }, { allow: 'GET, HEAD' });
      return;
    }
    const target = resolveTarget(pathname, entry);
    if (!target) {
      json(res, 404, { ok: false, error: 'not found' });
      return;
    }
    let info;
    try {
      info = await stat(target);
    } catch {
      json(res, 404, { ok: false, error: 'not found' });
      return;
    }
    if (!info.isFile()) {
      json(res, 404, { ok: false, error: 'not found' });
      return;
    }
    const extension = extname(target).toLowerCase();
    res.writeHead(200, {
      'content-type': TYPES[extension] || 'application/octet-stream',
      'content-length': String(info.size),
      'content-security-policy': pageCsp(manifest),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = createReadStream(target);
    stream.on('error', () => {
      if (!res.headersSent) json(res, 500, { ok: false, error: 'the file could not be read' });
      else res.destroy();
    });
    stream.pipe(res);
  }

  const shutdown = (signal) => {
    log(signal + ' — closing the ' + sink.kind + ' sink');
    server.close(() => {
      sink.close();
      process.exit(0);
    });
    setTimeout(() => {
      sink.close();
      process.exit(0);
    }, 1000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  server.listen(options.port, options.host, () => {
    const address = server.address();
    const port = address && typeof address === 'object' ? address.port : options.port;
    const base = 'http://' + options.host + ':' + port;
    log('listening on ' + base + '/');
    const kind = typeof manifest.kind === 'string' ? manifest.kind : 'html';
    const version = Number.isFinite(manifest.version) ? Number(manifest.version) : 1;
    log('slate    ' + manifest.id + ' (' + kind + ', v' + version + (manifest.live === true ? ', live' : '') + ')');
    log('entry    ' + entry);
    log('sink     ' + sink.kind + ' → ' + sink.file);
    log('form     ' + (schema ? schema.fields.map((field) => field.name).join(', ') : 'none — POST submit answers 404'));
    if (options.host !== '127.0.0.1' && options.host !== 'localhost' && options.host !== '::1') {
      log('warning  bound to ' + options.host + ' — anyone who can reach this port can submit');
    }
  });
}

const options = parseArgs(process.argv.slice(2));
const manifest = await readManifest();
const schema = readSchema(manifest);
const sink = await openSink(options, manifest.id);
startServing(manifest, schema, sink, options);
`;
