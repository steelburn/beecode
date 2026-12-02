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
 *   node serve.mjs --retention=30     forget submissions older than 30 days
 *   node serve.mjs --encrypt --key-file=../key.txt   encrypt the answers at rest
 *   node serve.mjs --export=out.json  write every submission, decrypted, then exit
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
 * node:sqlite is experimental: on some Nodes it only imports behind --experimental-sqlite,
 * and on every Node that has it, importing prints an ExperimentalWarning. Rather than start
 * noisy, the host re-executes itself once with the flags that keep it quiet — so what lands
 * on stderr is this file's own logging and nothing else. A Node with no node:sqlite at all
 * (before 22.5) falls back to JSON lines in submissions.jsonl: same validation, same numbering.
 *
 * Two hosts may open the same archive. SQLite serialises their writes inside busy_timeout,
 * and when it still refuses, the submission is answered with a 503 and a Retry-After instead
 * of a 500 that loses it. Nothing caps how much it collects: --max is opt-in, and the real
 * ceiling is the store, reported as a 507 instead of a 500 that looks like a bug. --retention
 * and --keep decide how much is kept; --encrypt keeps the
 * answers unreadable to whoever has only the folder, and --export writes them back out.
 *
 */
import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The folder being served — this file's own folder, nothing above it. */
const ROOT = dirname(fileURLToPath(import.meta.url));

const DB_FILE = 'submissions.db';
const JSONL_FILE = 'submissions.jsonl';
const SEED_FILE = 'submissions.json';

/**
 * How many submissions an archive accepts before it stops. Zero — the default — means it keeps
 * collecting until the store itself refuses: a full disk, a broken filesystem, SQLite's own
 * 281 TB ceiling. A row count invented by the host would stop real bulk collection long before
 * any of that, so a limit is something an operator asks for with --max — or the slate asks for
 * itself with submit.limit, which is adopted unless --max overrides it.
 */
const DEFAULT_MAX = 0;

/** How long SQLite itself waits for the write lock before it answers SQLITE_BUSY. */
const DEFAULT_BUSY_MS = 4000;

/** How many times an insert is retried when another host holds the write lock. */
const WRITE_ATTEMPTS = 5;

/** Marks an encrypted fields column, so a plaintext row from an earlier copy still reads. */
const ENC_PREFIX = 'enc1:';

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
  console.log('usage: node serve.mjs [--port=N] [--host=H] [--sink=sqlite|jsonl] [--retention=DAYS] [--keep=N]');
  console.log('');
  console.log('  --port   port to listen on (default 8080, 0 picks a free one)');
  console.log('  --host   interface to bind (default 127.0.0.1)');
  console.log('  --sink   submission sink: sqlite (default) or jsonl');
  console.log('  --busy-ms  ms SQLite waits for a concurrent writer (default ' + DEFAULT_BUSY_MS + ')');
  console.log('  --retention=DAYS  forget submissions older than DAYS (default: keep all)');
  console.log('  --keep=N  keep only the newest N submissions (default: keep all)');
  console.log('  --max=N  stop accepting after N stored submissions (default: no limit)');
  console.log('  --encrypt  encrypt the answers at rest (needs --key-file or SLATE_SERVE_KEY)');
  console.log('  --key-file=PATH  file holding the encryption key, or a passphrase');
  console.log('  --export=PATH  write every submission, decrypted, to PATH as JSON and exit');
  console.log('');
  console.log('Serves this folder, answering POST <path>/submit into ' + DB_FILE + '.');
}

function parseArgs(argv) {
  const options = {
    port: 8080,
    host: '127.0.0.1',
    sink: 'sqlite',
    busyMs: DEFAULT_BUSY_MS,
    retentionDays: 0,
    keep: 0,
    max: DEFAULT_MAX,
    encrypt: false,
    keyFile: '',
    exportFile: '',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '-h' || arg === '--help') {
      printUsage();
      process.exit(0);
    }
    const split = arg.split('=');
    const name = split[0];
    const inline = split.length > 1 ? split.slice(1).join('=') : undefined;
    const take = () => {
      if (inline !== undefined) return inline;
      index += 1;
      return argv[index];
    };
    if (name === '--port') {
      options.port = Number(take());
      if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
        fail('--port needs a whole number between 0 and 65535');
      }
    } else if (name === '--host') {
      options.host = take();
    } else if (name === '--sink') {
      const sink = take();
      if (sink !== 'sqlite' && sink !== 'jsonl') fail('--sink is sqlite or jsonl');
      options.sink = sink;
    } else if (name === '--busy-ms') {
      options.busyMs = Number(take());
      if (!Number.isInteger(options.busyMs) || options.busyMs < 0) {
        fail('--busy-ms needs a whole number of milliseconds');
      }
    } else if (name === '--retention') {
      options.retentionDays = Number(take());
      if (!Number.isFinite(options.retentionDays) || options.retentionDays <= 0) {
        fail('--retention needs a number of days');
      }
    } else if (name === '--keep') {
      options.keep = Number(take());
      if (!Number.isInteger(options.keep) || options.keep <= 0) fail('--keep needs a whole number of submissions');
    } else if (name === '--max') {
      options.max = Number(take());
      if (!Number.isInteger(options.max) || options.max <= 0) {
        fail('--max needs a whole number of submissions (omit it to keep collecting)');
      }
    } else if (name === '--encrypt') {
      options.encrypt = true;
    } else if (name === '--key-file') {
      options.keyFile = String(take());
    } else if (name === '--export') {
      options.exportFile = String(take());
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

/**
 * Exhaustion of the store itself — SQLITE_FULL, or the ENOSPC that produced it. This is the
 * hard cap an archive really has; the host can only report it honestly.
 */
function isStorageFull(error) {
  if (!error) return false;
  if (error.errcode === 13 || error.errstr === 'SQLITE_FULL') return true;
  return /SQLITE_FULL|database or disk is full|ENOSPC|no space left/i.test(String(error.message || ''));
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

const RESTARTED = process.env.SLATE_SERVE_NO_FLAG_RETRY === '1';

/**
 * The flags this Node needs before node:sqlite imports, and before it keeps quiet about being
 * experimental. Deciding this *before* the import is the point: the warning is printed on the
 * way in, so suppressing it afterwards would be too late.
 *
 * A Node with no node:sqlite at all (before 22.5) gets no flags — none would conjure the
 * module, and the caller falls back to JSON lines instead.
 */
function sqliteFlags(execArgv) {
  if (RESTARTED) return [];
  const version = process.versions.node.split('.');
  const major = Number(version[0]);
  const minor = Number(version[1]);
  if (!(major > 22 || (major === 22 && minor >= 5))) return [];
  const needsFlag = !(major > 23 || (major === 23 && minor >= 4));
  const quiet = execArgv.some(
    (arg) => arg === '--no-warnings' || (arg.indexOf('--disable-warning=') === 0 && arg.indexOf('ExperimentalWarning') !== -1)
  );
  const flags = [];
  if (needsFlag && execArgv.indexOf('--experimental-sqlite') === -1) flags.push('--experimental-sqlite');
  if (!quiet) flags.push('--disable-warning=ExperimentalWarning');
  return flags;
}

function restartWithFlags(flags) {
  log('restarting once with ' + flags.join(' ') + ' — node:sqlite is experimental');
  const child = spawn(process.execPath, flags.concat(process.argv.slice(1)), {
    stdio: 'inherit',
    env: Object.assign({}, process.env, { SLATE_SERVE_NO_FLAG_RETRY: '1' }),
  });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      try {
        child.kill(signal);
      } catch {
        /* the child is already gone */
      }
    });
  }
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code === null ? 1 : code);
  });
  // This process now exists only to forward signals and the child's exit code.
  return new Promise(() => {});
}

/* ------------------------------------------------------- the key, retention, retries */

/**
 * The key that keeps answers unreadable to whoever has only the folder. A file of exactly 32
 * bytes is the key itself; anything else is a passphrase, stretched with scrypt and the slate
 * id as salt so the same file opens the archive later with no extra state to keep.
 */
async function loadCipher(options, slateId) {
  if (!options.encrypt) return undefined;
  let secret = process.env.SLATE_SERVE_KEY || '';
  if (options.keyFile) {
    try {
      secret = await readFile(resolve(ROOT, options.keyFile), 'utf8');
    } catch {
      fail('--key-file ' + options.keyFile + ' cannot be read');
    }
  }
  secret = String(secret).trim();
  if (!secret) fail('--encrypt needs --key-file=PATH or SLATE_SERVE_KEY');
  const key = Buffer.byteLength(secret) === 32 ? Buffer.from(secret) : scryptSync(secret, 'beecode-slate:' + slateId, 32);
  return {
    seal: (fields) => {
      const iv = randomBytes(12);
      const engine = createCipheriv('aes-256-gcm', key, iv);
      const sealed = Buffer.concat([engine.update(JSON.stringify(fields), 'utf8'), engine.final()]);
      return ENC_PREFIX + [iv.toString('base64'), engine.getAuthTag().toString('base64'), sealed.toString('base64')].join('.');
    },
    open: (stored) => {
      const text = String(stored);
      // A seed, or a row written before --encrypt was switched on, is still plain JSON.
      if (text.indexOf(ENC_PREFIX) !== 0) return JSON.parse(text);
      const parts = text.slice(ENC_PREFIX.length).split('.');
      if (parts.length !== 3) fail('a submission in this archive is encrypted in a format this host does not know');
      try {
        const engine = createDecipheriv('aes-256-gcm', key, Buffer.from(parts[0], 'base64'));
        engine.setAuthTag(Buffer.from(parts[1], 'base64'));
        const opened = Buffer.concat([engine.update(Buffer.from(parts[2], 'base64')), engine.final()]);
        return JSON.parse(opened.toString('utf8'));
      } catch {
        fail('the key does not open the submissions in this archive — wrong passphrase?');
      }
    },
  };
}

/** How much an archive decided to keep, in words, for the log. */
function describeRetention(options) {
  const parts = [];
  if (options.retentionDays) parts.push('the last ' + options.retentionDays + ' day(s)');
  if (options.keep) parts.push('the newest ' + options.keep);
  return parts.join(' and ');
}

/** The oldest timestamp a retention window still keeps, as an ISO string. */
function retentionCutoff(days) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function delay(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

/**
 * Whether SQLite's answer to a concurrent writer is worth another attempt: a database another
 * host has locked, or an n another host took between this one reading it and writing it.
 */
function retriable(error) {
  const text = String((error && error.message) || error);
  if (error && (error.errcode === 5 || error.errcode === 6)) return true;
  return /SQLITE_BUSY|SQLITE_LOCKED|is locked|UNIQUE constraint failed/.test(text);
}

function writerConflict(cause) {
  const error = new Error('another host is writing this archive — retry the submission');
  error.code = 'SLATE_WRITER_CONFLICT';
  error.cause = cause;
  return error;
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

function openSqliteSink(sqlite, file, slateId, records, options, cipher) {
  const db = new sqlite.DatabaseSync(file);
  // The default rollback journal keeps everything in one file, so copying submissions.db
  // copies the records — a WAL sidecar would quietly hold the newest ones back.
  db.exec('PRAGMA busy_timeout = ' + Math.round(options.busyMs));
  db.exec(SCHEMA_SQL);
  const seal = (fields) => (cipher ? cipher.seal(fields) : JSON.stringify(fields));
  const open = (stored) => (cipher ? cipher.open(stored) : JSON.parse(String(stored)));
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
  const highest = db.prepare('SELECT COALESCE(MAX(n), 0) AS n FROM submissions WHERE slate_id = ?');
  const list = db.prepare(
    'SELECT n, submission_id, received_at, slate_version, fields FROM submissions WHERE slate_id = ? ORDER BY n'
  );
  // received_at is what --retention prunes on; n is already indexed by its UNIQUE constraint.
  db.exec('CREATE INDEX IF NOT EXISTS submissions_received ON submissions (slate_id, received_at)');

  const byAge = db.prepare('DELETE FROM submissions WHERE slate_id = ? AND received_at < ?');
  const byNumber = db.prepare(
    'DELETE FROM submissions WHERE slate_id = ? AND n <= (SELECT COALESCE(MAX(n), 0) AS high FROM submissions WHERE slate_id = ?) - ?'
  );

  // Pruning is a delete, not a filter: the rows leave the file, so a copy taken later cannot
  // still hold what --retention said to forget.
  function prune() {
    if (!options.retentionDays && !options.keep) return;
    let removed = 0;
    if (options.retentionDays) {
      removed += Number(byAge.run(slateId, retentionCutoff(options.retentionDays)).changes) || 0;
    }
    if (options.keep) {
      removed += Number(byNumber.run(slateId, slateId, options.keep).changes) || 0;
    }
    if (!removed) return;
    log('pruned ' + removed + ' submission(s), keeping ' + describeRetention(options));
    try {
      // A deleted row is gone, but its bytes can sit in the file's free pages: VACUUM is what
      // makes --retention mean forgotten rather than merely unlisted.
      db.exec('VACUUM');
    } catch {
      /* another host is mid-write — the rows are gone even if the file is not compacted */
    }
  }

  for (const record of records) {
    insertOnce.run(slateId, record.version, record.n, record.id, record.at, seal(record.fields));
  }
  prune();

  let next = Number(highest.get(slateId).n) || 1;
  return {
    kind: 'sqlite',
    file: file,
    total: () => Number(count.get(slateId).total) || 0,
    find: (id) => {
      const row = find.get(slateId, id);
      return row ? { n: Number(row.n) } : undefined;
    },
    add: async (entry) => {
      let attempt = 0;
      for (;;) {
        attempt += 1;
        // Recomputed rather than remembered: another host may have taken the n we had in mind
        // while this request was in flight, and n is unique per slate in the schema.
        const n = Math.max(next, (Number(highest.get(slateId).n) || 0) + 1);
        try {
          insert.run(slateId, entry.version, n, entry.id, entry.at, seal(entry.fields));
          next = n + 1;
          prune();
          return n;
        } catch (error) {
          if (!retriable(error) || attempt >= WRITE_ATTEMPTS) throw writerConflict(error);
          await delay(25 * attempt);
        }
      }
    },
    all: () =>
      list.all(slateId).map((row) => ({
        n: Number(row.n),
        id: row.submission_id,
        at: row.received_at,
        version: Number(row.slate_version),
        fields: open(row.fields),
      })),
    close: () => {
      try {
        db.close();
      } catch {
        /* nothing left to close */
      }
    },
  };
}

async function openJsonlSink(file, records, options, cipher) {
  let existing = '';
  try {
    existing = await readFile(file, 'utf8');
  } catch {
    /* first start on this sink */
  }
  // JSON lines hold the fields as they came from the page — an object — unless the archive is
  // encrypted, in which case the sealed text takes its place. Both shapes read back the same.
  const seal = (fields) => (cipher ? cipher.seal(fields) : fields);
  const open = (stored) => (typeof stored === 'string' ? (cipher ? cipher.open(stored) : JSON.parse(stored)) : stored);
  let entries = [];
  const known = new Map();
  const remember = (entry) => {
    entries.push(entry);
    known.set(entry.id, entry.n);
  };
  for (const line of existing.split('\\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed.id !== 'string' || !Number.isFinite(parsed.n)) continue;
      remember({
        n: Number(parsed.n),
        id: parsed.id,
        at: typeof parsed.at === 'string' ? parsed.at : new Date().toISOString(),
        version: Number(parsed.version) || 1,
        fields: open(parsed.fields),
        stored: parsed.fields,
      });
    } catch {
      /* a torn line is not a submission */
    }
  }
  // The seed has never been in this file, so it is written now: the log then holds everything
  // the archive knows, which is what makes copying submissions.jsonl a complete backup.
  const seeded = [];
  for (const record of records) {
    if (known.has(record.id)) continue;
    const stored = seal(record.fields);
    remember({
      n: record.n,
      id: record.id,
      at: record.at,
      version: record.version,
      fields: record.fields,
      stored: stored,
    });
    seeded.push(JSON.stringify({ n: record.n, id: record.id, at: record.at, version: record.version, fields: stored }));
  }
  if (seeded.length) await appendFile(file, seeded.join('\\n') + '\\n');
  entries.sort((left, right) => left.n - right.n);
  let next = 1;
  for (const entry of entries) if (entry.n >= next) next = entry.n + 1;

  // Retention has to rewrite this file rather than filter a query. Seeds from submissions.json
  // were never written here, so pruning them is only bookkeeping.
  async function prune() {
    if (!options.retentionDays && !options.keep) return;
    const cutoff = options.retentionDays ? retentionCutoff(options.retentionDays) : '';
    const drop = options.keep ? entries.length - options.keep : 0;
    const kept = [];
    let removed = 0;
    entries.forEach((entry, index) => {
      const tooOld = cutoff !== '' && String(entry.at) < cutoff;
      if (tooOld || index < drop) {
        known.delete(entry.id);
        removed += 1;
        return;
      }
      kept.push(entry);
    });
    if (!removed) return;
    entries = kept;
    const lines = kept
      .filter((entry) => entry.stored !== undefined)
      .map((entry) => JSON.stringify({ n: entry.n, id: entry.id, at: entry.at, version: entry.version, fields: entry.stored }));
    await writeFile(file, lines.length ? lines.join('\\n') + '\\n' : '');
    log('pruned ' + removed + ' submission(s), keeping ' + describeRetention(options));
  }
  await prune();

  return {
    kind: 'jsonl',
    file: file,
    total: () => entries.length,
    find: (id) => (known.has(id) ? { n: known.get(id) } : undefined),
    add: async (entry) => {
      const n = next;
      next += 1;
      const stored = seal(entry.fields);
      await appendFile(
        file,
        JSON.stringify({ n: n, id: entry.id, at: entry.at, version: entry.version, fields: stored }) + '\\n'
      );
      remember({ n: n, id: entry.id, at: entry.at, version: entry.version, fields: entry.fields, stored: stored });
      await prune();
      return n;
    },
    all: () =>
      entries.map((entry) => ({ n: entry.n, id: entry.id, at: entry.at, version: entry.version, fields: entry.fields })),
    close: () => {},
  };
}

async function openSink(args, slateId) {
  const records = await readSeed();
  const cipher = await loadCipher(args, slateId);
  if (args.sink !== 'jsonl') {
    const flags = sqliteFlags(process.execArgv);
    // Decided before the import: an ExperimentalWarning is printed on the way in.
    if (flags.length) return restartWithFlags(flags);
    const sqlite = await loadSqlite();
    if (sqlite) return openSqliteSink(sqlite, join(ROOT, DB_FILE), slateId, records, args, cipher);
    log('node:sqlite is unavailable in ' + process.version + ' — falling back to ' + JSONL_FILE);
  }
  return openJsonlSink(join(ROOT, JSONL_FILE), records, args, cipher);
}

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

  // Only counted when a limit was asked for. A count(*) on every submission is work nobody
  // requested, and the default is to keep counting until the store fails.
  if (options.max > 0 && sink.total() >= options.max) {
    json(res, 429, {
      ok: false,
      error:
        'this archive stopped accepting submissions at ' +
        options.max +
        (options.retentionDays > 0
          ? ' — it accepts again as rows older than ' + options.retentionDays + ' day(s) age out'
          : ' — prune, raise --max, or start a new archive to collect more'),
      limit: options.max,
      retry: options.retentionDays > 0,
    });
    return;
  }

  const entry = {
    id: id,
    at: new Date().toISOString(),
    version: Number.isFinite(payload.version) ? Number(payload.version) : manifest.version,
    fields: posted,
  };
  let n;
  try {
    n = await sink.add(entry);
  } catch (error) {
    // A conflict is the one failure a client must retry, and it must not look like a bug.
    if (error && error.code === 'SLATE_WRITER_CONFLICT') {
      log('refused ' + id + ' — ' + error.message);
      json(res, 503, { ok: false, error: error.message, retry: true }, { 'retry-after': '1' });
      return;
    }
    // The ceiling that is not ours. A 500 would look like a bug and invite the same submission
    // again, and silence would lose it; 507 says the host is out of room and nothing was stored.
    if (isStorageFull(error)) {
      log('refused a submission — the store is full: ' + (error && error.message));
      json(res, 507, {
        ok: false,
        error: 'the archive cannot store more submissions: the disk holding submissions.db is full',
      });
      return;
    }
    throw error;
  }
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
  // A slate that declared a ceiling on itself keeps it once packaged, unless the operator
  // overrides it with --max. No declaration means no limit, exactly like the live store.
  const declaredMax = Number(manifest?.submit?.limit);
  if (!(options.max > 0) && Number.isInteger(declaredMax) && declaredMax > 0) {
    options.max = declaredMax;
  }
const schema = readSchema(manifest);

// --export is the operator's way out: every submission leaves as JSON, decrypted, and the
// process stops. Nothing is served, because a published archive never serves its submissions.
if (options.exportFile) {
  const sink = await openSink(options, manifest.id);
  const records = sink.all();
  sink.close();
  const target = resolve(ROOT, options.exportFile);
  if (target.indexOf(ROOT + sep) === 0) {
    log('warning  the export lands inside the served folder — move it out of ' + ROOT);
  }
  await writeFile(target, JSON.stringify(records, null, 2) + '\\n');
  log('exported ' + records.length + ' submission(s) to ' + target);
  process.exit(0);
}

const sink = await openSink(options, manifest.id);
startServing(manifest, schema, sink, options);
`;
