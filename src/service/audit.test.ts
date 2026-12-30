import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import type { AuditEntry } from '../shared/protocol';
import {
  AUDIT_GENESIS,
  AuditLog,
  auditChainFiles,
  auditRecordHash,
  canonicalJson,
  verifyAuditChain,
} from './audit';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'beecode-audit-'));

const ROTATED = /^audit-\d{8}(-\d+)?\.jsonl$/;

function rowsOf(file: string): AuditEntry[] {
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AuditEntry);
}

/** Three chained records in a fresh temp folder, plus the path they landed in. */
async function threeRecords(): Promise<{ file: string; entries: AuditEntry[] }> {
  const dir = tmp();
  const file = join(dir, 'audit.jsonl');
  const audit = new AuditLog(file);
  audit.record({ action: 'shell', outcome: 'allowed', detail: 'first' });
  audit.record({ action: 'shell', outcome: 'allowed', detail: 'second' });
  audit.record({ action: 'shell', outcome: 'allowed', detail: 'third' });
  await audit.flush();
  return { file, entries: rowsOf(file) };
}

test('canonical JSON ignores field order but not values', () => {
  const a = canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } });
  const b = canonicalJson({ a: { c: [3, { e: 5, f: 4 }], d: 2 }, b: 1 });
  assert.equal(a, b);
  assert.equal(a, '{"a":{"c":[3,{"e":5,"f":4}],"d":2},"b":1}');
  // undefined members vanish exactly as JSON.stringify drops them, so a record read back
  // from disk hashes the same as the one that was written.
  assert.equal(canonicalJson({ a: undefined, b: 1 }), '{"b":1}');
  assert.notEqual(canonicalJson({ a: 1 }), canonicalJson({ a: '1' }));
});

test('every record links to the one before it, from the genesis marker', async () => {
  const { entries } = await threeRecords();
  assert.equal(entries.length, 3);
  assert.equal(entries[0]?.prev, AUDIT_GENESIS);
  assert.equal(entries[1]?.prev, entries[0]?.hash);
  assert.equal(entries[2]?.prev, entries[1]?.hash);
  for (const entry of entries) assert.equal(auditRecordHash(entry), entry.hash);
});

test('an untouched trail verifies through its last record', async () => {
  const { file, entries } = await threeRecords();
  const audit = new AuditLog(file);
  const result = await audit.verify();
  assert.equal(result.ok, true);
  assert.equal(result.records, 3);
  assert.equal(result.preChain, 0);
  assert.equal(result.anchor, AUDIT_GENESIS);
  assert.equal(result.break, undefined);
  assert.deepEqual(result.verifiedThrough, {
    index: 2,
    id: entries[2]?.id,
    at: entries[2]?.at,
  });
  assert.deepEqual(result.files, ['audit.jsonl']);
});

test('a flipped byte in a middle record reports that record, index and id', async () => {
  const { file, entries } = await threeRecords();
  const lines = readFileSync(file, 'utf8').split('\n');
  assert.ok(lines[1]?.includes('second'));
  lines[1] = (lines[1] ?? '').replace('second', 'seconD'); // one byte, same length
  writeFileSync(file, lines.join('\n'));
  const result = await verifyAuditChain([file]);
  assert.equal(result.ok, false);
  assert.equal(result.break?.index, 1);
  assert.equal(result.break?.id, entries[1]?.id);
  assert.equal(result.break?.reason, 'hash');
  assert.match(result.break?.detail ?? '', /changed after it was written/);
  assert.equal(result.verifiedThrough?.id, entries[0]?.id, 'the walk stops at the break');
});

test('a deleted middle record reports the record that follows the gap', async () => {
  const { file, entries } = await threeRecords();
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  lines.splice(1, 1);
  writeFileSync(file, `${lines.join('\n')}\n`);
  const result = await verifyAuditChain([file]);
  assert.equal(result.ok, false);
  assert.equal(result.break?.index, 1);
  assert.equal(result.break?.reason, 'link');
  assert.equal(result.break?.id, entries[2]?.id);
  assert.match(result.break?.detail ?? '', /was removed or reordered/);
});

test('a line that is not JSON is a break, not an exception', async () => {
  const { file } = await threeRecords();
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  lines[2] = '{"id":"cut-off"';
  writeFileSync(file, `${lines.join('\n')}\n`);
  const result = await verifyAuditChain([file]);
  assert.equal(result.ok, false);
  assert.equal(result.break?.index, 2);
  assert.equal(result.break?.id, undefined);
  assert.equal(result.break?.reason, 'corrupt');
  assert.match(result.break?.detail ?? '', /line 3 is not valid JSON/);
});

test('a record written by 0.4.4 reads as pre-chain and the chain starts after it', async () => {
  const dir = tmp();
  const file = join(dir, 'audit.jsonl');
  const legacy: AuditEntry[] = [
    { id: 'old-1', at: '2025-01-01T00:00:00.000Z', action: 'shell', outcome: 'allowed', detail: 'a' },
    { id: 'old-2', at: '2025-01-01T00:00:01.000Z', action: 'shell', outcome: 'allowed', detail: 'b' },
  ];
  writeFileSync(file, `${legacy.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
  const audit = new AuditLog(file);
  audit.record({ action: 'shell', outcome: 'allowed', detail: 'new' });
  await audit.flush();
  const rows = rowsOf(file);
  assert.equal(rows.length, 3);
  assert.equal(rows[0]?.hash, undefined);
  assert.equal(rows[1]?.hash, undefined);
  assert.equal(rows[2]?.prev, AUDIT_GENESIS, 'the first chained record starts at the marker');
  const result = await audit.verify();
  assert.equal(result.ok, true);
  assert.equal(result.preChain, 2);
  assert.equal(result.records, 3);
  assert.equal(result.anchor, AUDIT_GENESIS);
  assert.equal(result.verifiedThrough?.id, rows[2]?.id);
});

test('a hashless record appended after the chain started is a break', async () => {
  const { file, entries } = await threeRecords();
  writeFileSync(
    file,
    `${readFileSync(file, 'utf8')}${JSON.stringify({ id: 'by-hand', at: entries[2]?.at, action: 'shell', outcome: 'allowed' })}\n`,
  );
  const result = await verifyAuditChain([file]);
  assert.equal(result.ok, false);
  assert.equal(result.break?.index, 3);
  assert.equal(result.break?.reason, 'unhashed');
  assert.equal(result.break?.id, 'by-hand');
});

test('rotation keeps the chain: the new file starts at the last hash of the old one', async () => {
  const dir = tmp();
  const file = join(dir, 'audit.jsonl');
  const audit = new AuditLog(file, { maxBytes: 400, retainedFiles: 14 });
  for (let i = 0; i < 12; i++) audit.record({ action: 'shell', outcome: 'allowed', detail: `run ${i}` });
  await audit.flush();

  const rotated = readdirSync(dir).filter((name) => ROTATED.test(name)).sort();
  assert.ok(rotated.length >= 1, 'the trail rotated');
  const files = await auditChainFiles(file);
  assert.equal(files.length, rotated.length + 1, 'every rotated file plus the live one');

  const newestRotated = rowsOf(files[files.length - 2] ?? '');
  const live = rowsOf(file);
  assert.equal(live[0]?.prev, newestRotated[newestRotated.length - 1]?.hash);

  const result = await verifyAuditChain(files);
  assert.equal(result.ok, true);
  assert.equal(result.records, 12);
  assert.equal(result.preChain, 0);
  assert.equal(result.files.length, files.length);
});

test('retention keeps the newest rotated files and prunes the oldest', async () => {
  const dir = tmp();
  let day = 0;
  const file = join(dir, 'audit.jsonl');
  const audit = new AuditLog(file, {
    maxBytes: 150,
    retainedFiles: 3,
    now: () => new Date(2025, 0, ++day, 12, 0, 0),
  });
  for (let i = 0; i < 20; i++) audit.record({ action: 'shell', outcome: 'allowed', detail: `run ${i}` });
  await audit.flush();

  const rotated = readdirSync(dir).filter((name) => ROTATED.test(name)).sort();
  assert.equal(rotated.length, 3);
  const runs = (path: string): number[] =>
    rowsOf(path).map((entry) => Number(entry.detail?.replace('run ', '')));
  const liveRuns = runs(file);
  assert.ok(liveRuns.length > 0);
  assert.equal(
    Math.max(...runs(join(dir, rotated[rotated.length - 1] ?? ''))),
    Math.min(...liveRuns) - 1,
    'the newest rotated file is the one just before the live file — it was not the file deleted',
  );
  assert.ok(
    Math.min(...runs(join(dir, rotated[0] ?? ''))) > 0,
    'the earliest rotations are gone',
  );
  const result = await audit.verify();
  assert.equal(result.ok, true, 'the surviving chain still verifies after pruning');
});

test('recent is a tail reader that spans the rotation, newest last', async () => {
  const dir = tmp();
  const file = join(dir, 'audit.jsonl');
  const audit = new AuditLog(file, { maxBytes: 400 });
  for (let i = 0; i < 12; i++) audit.record({ action: 'shell', outcome: 'allowed', detail: `run ${i}` });
  await audit.flush();

  const tail = await audit.recent(3);
  assert.deepEqual(tail.map((entry) => entry.detail), ['run 9', 'run 10', 'run 11']);
  const all = await audit.recent(200);
  assert.equal(all.length, 12);
  assert.equal(all[0]?.detail, 'run 0');
  assert.equal(all[11]?.detail, 'run 11');
});

test('a 0.4.4 .1 file takes part in the walk as the oldest file', async () => {
  const dir = tmp();
  const file = join(dir, 'audit.jsonl');
  const plain = (id: string, detail: string): string =>
    JSON.stringify({ id, at: '2025-01-01T00:00:00.000Z', action: 'shell', outcome: 'allowed', detail });
  writeFileSync(`${file}.1`, `${plain('old-1', 'rotated by 0.4.4')}\n`);
  writeFileSync(file, `${plain('old-2', 'live in 0.4.4')}\n`);

  const audit = new AuditLog(file);
  audit.record({ action: 'shell', outcome: 'allowed', detail: 'chained' });
  await audit.flush();

  const files = await auditChainFiles(file);
  assert.deepEqual(files.map((path) => basename(path)), ['audit.jsonl.1', 'audit.jsonl']);
  const result = await audit.verify();
  assert.equal(result.ok, true);
  assert.equal(result.preChain, 2);
  assert.equal(result.records, 3);
  assert.equal(result.verifiedThrough?.id, rowsOf(file)[1]?.id);
});

test('the chain picks up from disk after a restart', async () => {
  const dir = tmp();
  const file = join(dir, 'audit.jsonl');
  const first = new AuditLog(file);
  first.record({ action: 'shell', outcome: 'allowed', detail: 'before restart' });
  await first.flush();

  const second = new AuditLog(file);
  second.record({ action: 'shell', outcome: 'allowed', detail: 'after restart' });
  await second.flush();

  const rows = rowsOf(file);
  assert.equal(rows[1]?.prev, rows[0]?.hash);
  const result = await second.verify();
  assert.equal(result.ok, true);
  assert.equal(result.records, 2);
});
