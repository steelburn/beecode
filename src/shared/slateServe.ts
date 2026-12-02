/**
 * The archive's own host, as one dependency-free file.
 *
 * A packaged slate is a folder, and a folder needs a server the moment it has scripts or a
 * form: `file://` cannot POST, and the submissions a live slate collects in beeCode would
 * otherwise stop at the moment of packaging. So every archive carries `serve.mjs`, which
 * serves the folder it sits in and answers the same `POST <path>/submit` the in-app host
 * answers — appending to `submissions.jsonl` instead of the slate store.
 *
 * The script reads `app.json` at runtime, so this constant is the whole implementation for
 * every archive: no per-slate code generation, and what the archive runs is exactly what
 * this file says. It is written without template literals and without `${` on purpose —
 * `src/shared/slateServe.test.ts` unpacks it, runs it and posts to it.
 */
export const SLATE_SERVE_SCRIPT: string = `#!/usr/bin/env node
/**
 * A packaged beeCode slate, served by its own host — one file, no dependencies, Node 18+.
 *
 *   node serve.mjs                          # http://127.0.0.1:8080/
 *   node serve.mjs --port 3000              # another port
 *   node serve.mjs --host 0.0.0.0 --port 80 # on a network: run it behind a proxy you trust
 *
 * It serves the folder it sits in, and it answers the form posts a live slate's page
 * already makes: POST <any path>/submit with a body of { submissionId, fields } — the
 * shape beeCode's in-app host accepts. An accepted submission is appended to
 * submissions.jsonl beside app.json, so a packaged slate keeps collecting the same records
 * it collected while it was live.
 *
 * What it refuses, on purpose: anything but GET/HEAD, anything outside this folder,
 * a submission that is not same-origin JSON, and the 201st submission. Two things it
 * does that a plain static host does not:
 *   - the manifest's declared origins become a real Content-Security-Policy, so the
 *     allowlist a live slate was authored against is still enforced;
 *   - submissions.jsonl is never served over HTTP, so publishing this folder does not
 *     publish what people sent you.
 */
import { createServer } from 'node:http';
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)));
const MANIFEST = join(ROOT, 'app.json');
const RECORDS = join(ROOT, 'submissions.jsonl');
const SNAPSHOT = join(ROOT, 'submissions.json');

/** One payload, as JSON text — the cap beeCode's own sink applies. */
const MAX_BODY = 64 * 1024;
const MAX_SUBMISSIONS = 200;
const MAX_ID = 64;
const MAX_FIELD = 4000;

/** Written by this server, reachable from disk, never from the network. */
const NOT_SERVED = new Set(['submissions.jsonl', 'submissions.json']);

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
  '.woff2': 'font/woff2',
};

function fail(message) {
  console.error('serve.mjs: ' + message);
  process.exit(1);
}

function parseArgs(argv) {
  const out = {
    port: Number(process.env.PORT || 8080),
    host: process.env.HOST || '127.0.0.1',
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const [flag, inline] = argv[i].split('=');
    if (flag === '--port') out.port = Number(inline === undefined ? argv[(i += 1)] : inline);
    else if (flag === '--host') out.host = inline === undefined ? argv[(i += 1)] : inline;
    else if (flag === '--help' || flag === '-h') out.help = true;
    else fail('unknown argument ' + argv[i]);
  }
  if (!Number.isInteger(out.port) || out.port < 0 || out.port > 65535) {
    fail('--port must be a whole number between 0 and 65535');
  }
  if (!out.host) fail('--host needs a value');
  return out;
}

function loadManifest() {
  if (!existsSync(MANIFEST)) {
    fail('app.json is missing — serve.mjs must stay beside the manifest it was packaged with');
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  } catch (error) {
    fail('app.json is not JSON: ' + error.message);
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.versions)) {
    fail('app.json is not a slate manifest (it needs an id and its versions)');
  }
  return parsed;
}

/** The form the packaged version declared, normalised to what validation needs. */
function readSchema(manifest) {
  const raw = manifest.submit;
  if (!raw || !Array.isArray(raw.fields) || raw.fields.length === 0) return null;
  const fields = [];
  for (const field of raw.fields) {
    if (!field || typeof field.name !== 'string') return null;
    fields.push({
      name: field.name,
      type: typeof field.type === 'string' ? field.type : 'text',
      required: field.required === true,
      maxLength: Number.isFinite(field.maxLength) ? field.maxLength : MAX_FIELD,
      options: Array.isArray(field.options) ? field.options.filter((o) => typeof o === 'string') : [],
    });
  }
  return { fields: fields };
}

/**
 * The same contract as the app's own validator: unknown keys rejected, values never
 * coerced, and every problem reported per field.
 */
function validate(schema, payload) {
  const posted =
    payload && typeof payload === 'object' && !Array.isArray(payload) &&
    payload.fields && typeof payload.fields === 'object' && !Array.isArray(payload.fields)
      ? payload.fields
      : null;
  if (!posted) {
    return { errors: [{ field: 'fields', message: 'the submission must carry a fields object' }] };
  }
  const errors = [];
  const declared = new Map(schema.fields.map((field) => [field.name, field]));
  for (const key of Object.keys(posted)) {
    if (!declared.has(key)) errors.push({ field: key, message: 'is not a declared field' });
  }
  const fields = {};
  for (const field of schema.fields) {
    const value = posted[field.name];
    if (value === undefined || value === null || value === '') {
      if (field.required) errors.push({ field: field.name, message: 'is required' });
      continue;
    }
    if (field.type === 'text' || field.type === 'textarea') {
      if (typeof value !== 'string') {
        errors.push({ field: field.name, message: 'expected text' });
        continue;
      }
      const limit = Math.min(field.maxLength, MAX_FIELD);
      if (value.length > limit) {
        errors.push({ field: field.name, message: 'longer than ' + limit + ' characters' });
        continue;
      }
      fields[field.name] = value;
      continue;
    }
    if (field.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        errors.push({ field: field.name, message: 'expected a number' });
        continue;
      }
      fields[field.name] = value;
      continue;
    }
    if (field.type === 'checkbox') {
      if (typeof value !== 'boolean') {
        errors.push({ field: field.name, message: 'expected true or false' });
        continue;
      }
      fields[field.name] = value;
      continue;
    }
    if (field.type === 'select') {
      if (typeof value !== 'string') {
        errors.push({ field: field.name, message: 'expected text' });
        continue;
      }
      if (field.options.length > 0 && !field.options.includes(value)) {
        errors.push({ field: field.name, message: 'is not one of the declared options' });
        continue;
      }
      fields[field.name] = value;
      continue;
    }
    errors.push({ field: field.name, message: 'has an unsupported type ' + field.type });
  }
  return errors.length > 0 ? { errors: errors } : { fields: fields };
}

function parseRecords(text) {
  const out = [];
  for (const line of text.split('\\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed);
      if (entry && typeof entry.n === 'number' && typeof entry.id === 'string' && entry.fields) {
        out.push(entry);
      }
    } catch {
      /* a half-written last line is not a reason to stop serving */
    }
  }
  return out;
}

/** Continue from the snapshot the archive shipped, on the first append. */
function seedFromSnapshot() {
  if (!existsSync(SNAPSHOT)) return [];
  try {
    const parsed = JSON.parse(readFileSync(SNAPSHOT, 'utf8'));
    if (!Array.isArray(parsed) || parsed.length === 0) return [];
    const written = parsed.filter((entry) => entry && typeof entry.id === 'string');
    appendFileSync(RECORDS, written.map((entry) => JSON.stringify(entry)).join('\\n') + '\\n');
    return written;
  } catch (error) {
    console.error('serve.mjs: ignoring submissions.json: ' + error.message);
    return [];
  }
}

function readRecords() {
  if (!existsSync(RECORDS)) return seedFromSnapshot();
  return parseRecords(readFileSync(RECORDS, 'utf8'));
}

/** The manifest's allowlist, as headers — the sandbox a static host would not give it. */
function policy(manifest) {
  const origins = Array.isArray(manifest.origins)
    ? manifest.origins.filter((origin) => typeof origin === 'string' && origin.length > 0)
    : [];
  const extra = origins.length > 0 ? ' ' + origins.join(' ') : '';
  if (manifest.live === true) {
    return (
      "default-src 'self'; " +
      "script-src 'self' 'unsafe-inline'; " +
      "style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data: blob:" + extra + '; ' +
      "font-src 'self' data:; " +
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
        'content-length': Buffer.byteLength(text),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
      extra || {},
    ),
  );
  res.end(text);
}

function rejection(res, status, message, extra) {
  json(res, status, { ok: false, errors: [{ field: '', message: message }] }, extra);
}

/** A path under ROOT, or a refusal — never a path outside it. */
function locate(pathname, entry) {
  const rel = pathname === '/' || pathname === '' ? '/' + entry : pathname.endsWith('/') ? pathname + entry : pathname;
  let decoded;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    return { status: 400 };
  }
  if (decoded.indexOf('\\0') !== -1) return { status: 400 };
  const target = resolve(ROOT, '.' + decoded);
  if (target === ROOT || !target.startsWith(ROOT + sep)) return { status: 404 };
  for (const part of relative(ROOT, target).split(sep)) {
    if (part.startsWith('.') || NOT_SERVED.has(part)) return { status: 404 };
  }
  return { file: target };
}

function serveFile(req, res, manifest, entry) {
  const found = locate(req.url ? new URL(req.url, 'http://localhost').pathname : '/', entry);
  if (found.status === 400) return rejection(res, 400, 'that path is not valid');
  if (!found.file) return rejection(res, 404, 'no such file in this archive');
  let info;
  try {
    info = statSync(found.file);
  } catch {
    return rejection(res, 404, 'no such file in this archive');
  }
  if (!info.isFile()) return rejection(res, 404, 'no such file in this archive');
  let body;
  try {
    body = readFileSync(found.file);
  } catch (error) {
    return rejection(res, 500, 'cannot read ' + relative(ROOT, found.file) + ': ' + error.message);
  }
  res.writeHead(200, {
    'content-type': TYPES[extname(found.file).toLowerCase()] || 'application/octet-stream',
    'content-length': body.length,
    'cache-control': 'no-cache',
    'content-security-policy': policy(manifest),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function handleSubmit(req, res, manifest, schema) {
  if (!schema) {
    return rejection(res, 404, 'this slate declares no form, so there is nothing to submit to');
  }
  if (req.method !== 'POST') {
    return rejection(res, 405, 'submit with POST', { allow: 'POST' });
  }
  // A cross-site form post is exactly what this endpoint must not accept: JSON and a
  // same-origin caller are required, so the browser has to preflight and fail.
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') {
    return rejection(res, 415, 'submit JSON with content-type: application/json');
  }
  const origin = req.headers.origin;
  const host = req.headers.host || '';
  if (origin && host && origin !== 'http://' + host && origin !== 'https://' + host) {
    return rejection(res, 403, 'this form only accepts posts from the page it serves');
  }
  const chunks = [];
  let size = 0;
  let stopped = false;
  req.on('data', (chunk) => {
    if (stopped) return;
    size += chunk.length;
    if (size > MAX_BODY) {
      stopped = true;
      rejection(res, 413, 'the submission is too large');
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('error', () => {
    if (!stopped) {
      stopped = true;
      rejection(res, 400, 'the submission did not arrive');
    }
  });
  req.on('end', () => {
    if (stopped) return;
    stopped = true;
    accept(req, res, manifest, schema, Buffer.concat(chunks).toString('utf8'));
  });
}

function accept(req, res, manifest, schema, text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return rejection(res, 400, 'the submission is not JSON');
  }
  const posted = body && typeof body === 'object' && !Array.isArray(body) ? body.submissionId : undefined;
  const submissionId = typeof posted === 'string' ? posted.trim() : '';
  if (submissionId.length > MAX_ID) {
    return rejection(res, 400, 'the submission id is longer than ' + MAX_ID + ' characters');
  }
  const id = submissionId || randomUUID();
  let existing;
  try {
    existing = readRecords();
  } catch (error) {
    return rejection(res, 500, 'cannot read submissions.jsonl: ' + error.message);
  }
  const seen = existing.find((entry) => entry.id === id);
  if (seen) return json(res, 200, { ok: true, n: seen.n, duplicate: true });
  if (existing.length >= MAX_SUBMISSIONS) {
    return rejection(
      res,
      429,
      'this slate already holds ' + MAX_SUBMISSIONS + ' submissions — move them somewhere else before sending more',
    );
  }
  const result = validate(schema, body);
  if (result.errors) return json(res, 422, { ok: false, errors: result.errors });
  const entry = {
    n: existing.length + 1,
    id: id,
    at: new Date().toISOString(),
    version: typeof manifest.version === 'number' ? manifest.version : 0,
    fields: result.fields,
  };
  try {
    appendFileSync(RECORDS, JSON.stringify(entry) + '\\n');
  } catch (error) {
    return rejection(res, 500, 'cannot write submissions.jsonl: ' + error.message);
  }
  return json(res, 200, { ok: true, n: entry.n, at: entry.at });
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log('node serve.mjs [--port 8080] [--host 127.0.0.1]   (PORT and HOST work too)');
  process.exit(0);
}
const manifest = loadManifest();
const schema = readSchema(manifest);
const entry = typeof manifest.entry === 'string' && manifest.entry ? manifest.entry : 'index.html';

const server = createServer((req, res) => {
  let pathname = '/';
  try {
    pathname = new URL(req.url || '/', 'http://localhost').pathname;
  } catch {
    return rejection(res, 400, 'that request is not a URL');
  }
  if (pathname === '/submit' || pathname.endsWith('/submit')) {
    return handleSubmit(req, res, manifest, schema);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return rejection(res, 405, 'this server answers GET, HEAD and POST /submit', { allow: 'GET, HEAD' });
  }
  return serveFile(req, res, manifest, entry);
});

server.on('error', (error) => fail('cannot listen: ' + error.message));

server.listen(args.port, args.host, () => {
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : args.port;
  console.log('slate ' + manifest.id + ' v' + manifest.version + ' — ' + manifest.title);
  console.log('listening on http://' + args.host + ':' + port + '/');
  console.log('root: ' + ROOT);
  console.log(
    schema
      ? 'POST /submit appends to submissions.jsonl (' + schema.fields.length + ' field' + (schema.fields.length === 1 ? '' : 's') + ')'
      : 'no form declared: POST /submit answers 404',
  );
  if (args.host === '0.0.0.0' || args.host === '::') {
    console.log('bound beyond localhost: anyone who can reach this port can read the app');
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
`;

/** The file name of the archive's own host, under the app folder. */
export const SLATE_SERVE_NAME = 'serve.mjs';
