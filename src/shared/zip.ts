import { deflateRawSync, inflateRawSync } from 'node:zlib';

/**
 * A minimal ZIP writer, so a slate can be packaged into an archive the user can unzip,
 * host or commit without the app growing a dependency. It writes the subset every
 * unpacker understands: local headers, a central directory and an end-of-central-directory
 * record. Entries are deflated when that actually shrinks them and stored otherwise — a
 * zip with a single 2 KB document still has to be readable by a stock unzip.
 */

/** One file in the archive. `name` is POSIX-style and relative to the archive root. */
export interface ZipFile {
  name: string;
  data: Buffer;
}

export type ZipMethod = 0 | 8;

export interface ZipEntryInfo {
  name: string;
  /** 0 = stored, 8 = deflated — the two the format allows without a licence. */
  method: ZipMethod;
  bytes: number;
  compressed: number;
  crc: number;
}

export interface ZipArchive {
  buffer: Buffer;
  entries: ZipEntryInfo[];
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
/** Version 2.0: the oldest that covers deflate and a central directory. */
const VERSION = 20;
/** Bit 11: the file name is UTF-8 rather than CP437. */
const FLAG_UTF8 = 0x0800;

let crcTable: Uint32Array | undefined;

/** CRC-32 (IEEE 802.3), the checksum ZIP stores per entry. */
export function crc32(bytes: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let bit = 0; bit < 8; bit += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** MS-DOS time and date, which is what a ZIP header carries instead of a timestamp. */
export function dosDateTime(at: Date): { time: number; date: number } {
  const year = Math.max(at.getFullYear(), 1980);
  const time = (at.getHours() << 11) | (at.getMinutes() << 5) | Math.floor(at.getSeconds() / 2);
  const date = ((year - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate();
  return { time: time & 0xffff, date: date & 0xffff };
}

function localHeader(entry: ZipEntryInfo, name: Buffer, at: Date): Buffer {
  const { time, date } = dosDateTime(at);
  const header = Buffer.alloc(30);
  header.writeUInt32LE(SIG_LOCAL, 0);
  header.writeUInt16LE(VERSION, 4);
  header.writeUInt16LE(FLAG_UTF8, 6);
  header.writeUInt16LE(entry.method, 8);
  header.writeUInt16LE(time, 10);
  header.writeUInt16LE(date, 12);
  header.writeUInt32LE(entry.crc, 14);
  header.writeUInt32LE(entry.compressed, 18);
  header.writeUInt32LE(entry.bytes, 22);
  header.writeUInt16LE(name.length, 26);
  header.writeUInt16LE(0, 28);
  return header;
}

function centralHeader(entry: ZipEntryInfo, name: Buffer, offset: number, at: Date): Buffer {
  const { time, date } = dosDateTime(at);
  const header = Buffer.alloc(46);
  header.writeUInt32LE(SIG_CENTRAL, 0);
  header.writeUInt16LE(VERSION, 4);
  header.writeUInt16LE(VERSION, 6);
  header.writeUInt16LE(FLAG_UTF8, 8);
  header.writeUInt16LE(entry.method, 10);
  header.writeUInt16LE(time, 12);
  header.writeUInt16LE(date, 14);
  header.writeUInt32LE(entry.crc, 16);
  header.writeUInt32LE(entry.compressed, 20);
  header.writeUInt32LE(entry.bytes, 24);
  header.writeUInt16LE(name.length, 28);
  header.writeUInt16LE(0, 30);
  header.writeUInt16LE(0, 32);
  header.writeUInt16LE(0, 34);
  header.writeUInt16LE(0, 36);
  header.writeUInt32LE(0, 38);
  header.writeUInt32LE(offset, 42);
  return header;
}

function eocd(count: number, size: number, offset: number): Buffer {
  const record = Buffer.alloc(22);
  record.writeUInt32LE(SIG_EOCD, 0);
  record.writeUInt16LE(0, 4);
  record.writeUInt16LE(0, 6);
  record.writeUInt16LE(count, 8);
  record.writeUInt16LE(count, 10);
  record.writeUInt32LE(size, 12);
  record.writeUInt32LE(offset, 16);
  record.writeUInt16LE(0, 20);
  return record;
}

/**
 * Build the archive. `at` stamps every entry, so a caller that wants a byte-identical
 * archive for the same input can pass a fixed date.
 */
export function zipArchive(files: readonly ZipFile[], at: Date = new Date()): ZipArchive {
  const seen = new Set<string>();
  const chunks: Buffer[] = [];
  const entries: ZipEntryInfo[] = [];
  const names: Buffer[] = [];
  const offsets: number[] = [];
  let offset = 0;

  for (const file of files) {
    const name = file.name.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!name || name.endsWith('/')) throw new Error(`zip: "${file.name}" is not a file name`);
    if (seen.has(name)) throw new Error(`zip: "${name}" appears twice in one archive`);
    seen.add(name);
    if (name.length > 0xffff) throw new Error(`zip: "${name}" is too long for a ZIP header`);
    if (file.data.byteLength > 0xfffffffe) throw new Error(`zip: "${name}" is too large for a ZIP entry`);

    const deflated = file.data.byteLength ? deflateRawSync(file.data, { level: 9 }) : Buffer.alloc(0);
    const method: ZipMethod = deflated.length && deflated.length < file.data.byteLength ? 8 : 0;
    const payload = method === 8 ? deflated : file.data;
    const entry: ZipEntryInfo = {
      name,
      method,
      bytes: file.data.byteLength,
      compressed: payload.byteLength,
      crc: crc32(file.data),
    };
    const nameBytes = Buffer.from(name, 'utf8');
    const header = localHeader(entry, nameBytes, at);

    entries.push(entry);
    names.push(nameBytes);
    offsets.push(offset);
    chunks.push(header, nameBytes, payload);
    offset += header.length + nameBytes.length + payload.length;
  }

  const directoryStart = offset;
  for (let i = 0; i < entries.length; i += 1) {
    const header = centralHeader(entries[i]!, names[i]!, offsets[i]!, at);
    chunks.push(header, names[i]!);
    offset += header.length + names[i]!.length;
  }
  chunks.push(eocd(entries.length, offset - directoryStart, directoryStart));

  return { buffer: Buffer.concat(chunks), entries };
}

/** One entry read back out of an archive. */
export interface ZipReadEntry extends ZipFile {
  method: ZipMethod;
}

/**
 * Read a ZIP back into its entries, in archive order.
 *
 * Only the subset `zipArchive` writes is understood — stored and deflated entries, no
 * encryption, no ZIP64 — which is what a generated Office package holds. The point of
 * having a reader next to the writer is that a document's metadata can be rewritten
 * without unpacking the package onto disk and without touching the parts we did not
 * change: those come back byte for byte.
 */
export function readZipArchive(buffer: Buffer): ZipReadEntry[] {
  const eocd = findEocd(buffer);
  if (eocd < 0) throw new Error('not a zip archive: no end-of-central-directory record');
  const count = buffer.readUInt16LE(eocd + 10);
  const dirOffset = buffer.readUInt32LE(eocd + 16);
  const entries: ZipReadEntry[] = [];
  let at = dirOffset;
  for (let i = 0; i < count; i++) {
    if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== SIG_CENTRAL) {
      throw new Error('corrupt zip central directory');
    }
    const method = buffer.readUInt16LE(at + 10) as ZipMethod;
    const compressed = buffer.readUInt32LE(at + 20);
    const nameLen = buffer.readUInt16LE(at + 28);
    const extraLen = buffer.readUInt16LE(at + 30);
    const commentLen = buffer.readUInt16LE(at + 32);
    const localOffset = buffer.readUInt32LE(at + 42);
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLen);
    at += 46 + nameLen + extraLen + commentLen;
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== SIG_LOCAL) {
      throw new Error(`corrupt zip local header for ${name}`);
    }
    const localName = buffer.readUInt16LE(localOffset + 26);
    const localExtra = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localName + localExtra;
    const raw = buffer.subarray(start, start + compressed);
    if (raw.length !== compressed) throw new Error(`truncated zip entry ${name}`);
    if (method === 0) entries.push({ name, data: Buffer.from(raw), method });
    else if (method === 8) entries.push({ name, data: inflateRawSync(raw), method });
    else throw new Error(`unsupported zip compression method ${method} (${name})`);
  }
  return entries;
}

/** Offset of the end-of-central-directory record, which ends the archive. */
function findEocd(buffer: Buffer): number {
  if (buffer.length < 22) return -1;
  const last = Math.max(0, buffer.length - 0xffff - 22);
  for (let at = buffer.length - 22; at >= last; at--) {
    if (buffer.readUInt32LE(at) === SIG_EOCD) return at;
  }
  return -1;
}
