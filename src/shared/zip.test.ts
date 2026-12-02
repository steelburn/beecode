import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { test } from 'node:test';
import { crc32, dosDateTime, zipArchive } from './zip';

/**
 * The archive is the one thing a user hands to someone else, so it has to be readable by a
 * stock unzip: these tests parse the bytes back with the format's own rules instead of
 * trusting the writer that produced them.
 */

interface ParsedEntry {
  name: string;
  method: number;
  crc: number;
  size: number;
  compressed: number;
  data: Buffer;
}

/** A reference CRC-32, bit by bit, so the table-driven one is not its own witness. */
function referenceCrc(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Read an archive back, from the end-of-central-directory record inwards. */
function readArchive(buffer: Buffer): ParsedEntry[] {
  const eocdAt = buffer.length - 22;
  assert.equal(buffer.readUInt32LE(eocdAt), 0x06054b50, 'the archive ends with an EOCD record');
  const count = buffer.readUInt16LE(eocdAt + 10);
  let at = buffer.readUInt32LE(eocdAt + 16);
  const entries: ParsedEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    assert.equal(buffer.readUInt32LE(at), 0x02014b50, 'central header signature');
    const method = buffer.readUInt16LE(at + 10);
    const crc = buffer.readUInt32LE(at + 16);
    const compressed = buffer.readUInt32LE(at + 20);
    const size = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    const localAt = buffer.readUInt32LE(at + 42);
    const name = buffer.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    at += 46 + nameLength + extraLength + commentLength;

    assert.equal(buffer.readUInt32LE(localAt), 0x04034b50, 'local header signature');
    const localName = buffer.readUInt16LE(localAt + 26);
    const localExtra = buffer.readUInt16LE(localAt + 28);
    const start = localAt + 30 + localName + localExtra;
    const raw = buffer.subarray(start, start + compressed);
    entries.push({
      name,
      method,
      crc,
      size,
      compressed,
      data: method === 8 ? inflateRawSync(raw) : Buffer.from(raw),
    });
  }
  return entries;
}

test('crc32 agrees with a bitwise reference implementation', () => {
  for (const sample of ['', 'a', 'beeCode', 'not all those who wander are lost']) {
    const bytes = Buffer.from(sample, 'utf8');
    assert.equal(crc32(bytes), referenceCrc(bytes), `crc of "${sample}"`);
  }
});

test('a zipped slate reads back entry for entry', () => {
  const html = Buffer.from('<h1>Hours</h1>\n'.repeat(40), 'utf8');
  const manifest = Buffer.from('{ "schema": "beecode.slate.app/v1" }\n', 'utf8');
  const archive = zipArchive(
    [
      { name: 'hours/app.json', data: manifest },
      { name: 'hours/index.html', data: html },
    ],
    new Date('2025-03-04T09:30:00Z'),
  );

  assert.equal(archive.buffer.subarray(0, 4).toString('hex'), '504b0304', 'local header first');
  const entries = readArchive(archive.buffer);
  assert.deepEqual(
    entries.map((entry) => entry.name),
    ['hours/app.json', 'hours/index.html'],
  );
  assert.equal(entries[1].data.toString('utf8'), html.toString('utf8'));
  for (const entry of entries) {
    assert.equal(entry.crc, referenceCrc(entry.data));
    assert.equal(entry.size, entry.data.byteLength);
  }
  // Repetitive text is worth deflating; the writer must have chosen method 8 for it.
  assert.equal(entries[1].method, 8);
  assert.ok(entries[1].compressed < entries[1].size);
});

test('an empty file is stored, never deflated into something an unzip chokes on', () => {
  const archive = zipArchive([{ name: 'hours/empty.txt', data: Buffer.alloc(0) }]);
  const [entry] = readArchive(archive.buffer);
  assert.equal(entry.method, 0);
  assert.equal(entry.size, 0);
  assert.equal(entry.crc, 0);
});

test('backslashes become forward slashes and one name cannot appear twice', () => {
  const archive = zipArchive([{ name: 'hours\\a.html', data: Buffer.from('x') }]);
  assert.equal(readArchive(archive.buffer)[0].name, 'hours/a.html');
  assert.throws(
    () =>
      zipArchive([
        { name: 'a.txt', data: Buffer.from('1') },
        { name: 'a.txt', data: Buffer.from('2') },
      ]),
    /appears twice/,
  );
  assert.throws(() => zipArchive([{ name: 'folder/', data: Buffer.from('') }]), /not a file name/);
});

test('the DOS timestamp is what the headers carry', () => {
  // 2025-03-04 09:30:00 → date 0x5724 (2025-1980 = 45), time 0x4bc0.
  const { time, date } = dosDateTime(new Date(2025, 2, 4, 9, 30, 0));
  assert.equal(date, ((2025 - 1980) << 9) | (3 << 5) | 4);
  assert.equal(time, (9 << 11) | (30 << 5));
});
