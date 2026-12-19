import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { documentAuthor, FALLBACK_AUTHOR } from './documentAuthor';
import { readZipArchive, zipArchive, type ZipFile } from './zip';

/**
 * Document provenance: a generated Office file belongs to the user, not to the library
 * that produced it.
 *
 * python-pptx, python-docx and openpyxl all start from a template that carries its own
 * author's name — every `Presentation()` copies `docProps/core.xml` from a file written by
 * python-pptx's author in 2013, and a save from real PowerPoint keeps it. The delivered
 * deck then says `Steve Canny` wrote it, and `docProps/app.xml` still claims a 4:3 Mac
 * build with `Slides 0`.
 *
 * So after (or during) any write we rewrite the two metadata parts:
 *
 *   - `docProps/core.xml`: `dc:creator` and `cp:lastModifiedBy` to the user, `dc:title`
 *     from the document's own first heading when absent, `dcterms:created`/`modified` to
 *     now, `cp:revision` 1, and a `dc:description` that is a library fingerprint dropped;
 *   - `docProps/app.xml`: rebuilt — `Application`, `Slides`, `Notes`,
 *     `PresentationFormat` — never the library's stale copy.
 *
 * Every other part of the package is copied through untouched. Rewriting a zip member is
 * cheap, so this runs at write time and again after any shell/python call that produced a
 * document, and needs neither the network nor an installed Office.
 */

export type OfficeKind = 'pptx' | 'docx' | 'xlsx';
export type DocumentKind = OfficeKind | 'pdf';

export interface StampOptions {
  /** The author to write. Resolved through `documentAuthor` when omitted. */
  author?: string;
  /** Explicit title; when omitted the document's own first heading/title is used. */
  title?: string;
  /** Timestamp written into `dcterms:created`/`modified` (tests pin this). */
  at?: Date;
}

export interface StampOutcome {
  path: string;
  kind: DocumentKind;
  /** Whether the file on disk was rewritten at all. */
  changed: boolean;
  author: string;
  title?: string;
  /** The rewritten bytes — the input again when nothing changed. */
  buffer: Buffer;
  /** Library fingerprints that were in the metadata before the stamp. */
  fingerprints: string[];
  /** Fingerprints still present after the stamp. Non-empty only when the repair failed. */
  remaining: string[];
  /** Set when the attempt was skipped rather than failing the write. */
  skipped?: string;
}

/** A document's metadata as read back from disk. */
export interface DocumentMetadata {
  path: string;
  kind: DocumentKind;
  author?: string;
  lastModifiedBy?: string;
  title?: string;
  application?: string;
  /** Library fingerprints still present in the metadata. */
  fingerprints: string[];
}

/** Strings that betray a library template or a foreign author in document metadata. */
const FINGERPRINTS: readonly { label: string; pattern: RegExp }[] = [
  { label: 'python-pptx', pattern: /python-pptx/i },
  { label: 'python-docx', pattern: /python-docx/i },
  { label: 'openpyxl', pattern: /openpyxl/i },
  { label: 'generated using', pattern: /generated\s+using/i },
  { label: 'Steve Canny', pattern: /steve\s+canny/i },
  { label: 'python-pptx template date 2013-01-27', pattern: /2013-01-27/ },
  { label: 'Microsoft Macintosh PowerPoint', pattern: /macintosh\s+powerpoint/i },
];

/** Which fingerprints a block of text (metadata XML) still contains. */
export function findProvenanceFingerprints(text: string): string[] {
  const found: string[] = [];
  for (const { label, pattern } of FINGERPRINTS) {
    if (pattern.test(text) && !found.includes(label)) found.push(label);
  }
  return found;
}

/** The document kind a path claims to be, from its extension. */
export function documentKindOf(path: string): DocumentKind | null {
  switch (extname(path).toLowerCase()) {
    case '.pptx':
      return 'pptx';
    case '.docx':
      return 'docx';
    case '.xlsx':
      return 'xlsx';
    case '.pdf':
      return 'pdf';
    default:
      return null;
  }
}

/** A document kind from the parts a package holds — never trust the extension alone. */
function sniffKind(names: readonly string[]): OfficeKind | null {
  const has = (name: string): boolean => names.some((entry) => entry.toLowerCase() === name);
  if (has('ppt/presentation.xml')) return 'pptx';
  if (has('word/document.xml')) return 'docx';
  if (has('xl/workbook.xml')) return 'xlsx';
  return null;
}

// ---------------------------------------------------------------- Office packages ----

const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

const CORE_NAMESPACES =
  'xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
  'xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
  'xmlns:dcterms="http://purl.org/dc/terms/" ' +
  'xmlns:dcmitype="http://purl.org/dc/dcmitype/" ' +
  'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"';

const CORE_CONTENT_TYPE = 'application/vnd.openxmlformats-package.core-properties+xml';
const APP_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.extended-properties+xml';
const CORE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties';
const APP_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties';

export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
}

export function xmlUnescape(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Text of a namespaced element, unescaped, or undefined when it is not there. */
function elementText(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xml);
  if (!match) return undefined;
  const text = xmlUnescape(match[1]).replace(/\s+/g, ' ').trim();
  return text || undefined;
}

/** `2026-02-04T09:12:00Z` — the W3CDTF shape Office writes (no milliseconds). */
function w3cdtf(at: Date): string {
  return at.toISOString().replace(/\.\d+Z$/, 'Z');
}

function clip(value: string, limit = 240): string {
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

/** The document's own first heading / slide title / sheet name, used when `dc:title` is absent. */
function deriveTitle(kind: OfficeKind, parts: ReadonlyMap<string, Buffer>): string | undefined {
  const text = (name: string): string => parts.get(name)?.toString('utf8') ?? '';
  if (kind === 'pptx') {
    // The title shape only: a slide's subtitle and body text are not its title. The slide
    // parts are matched shape by shape because a bare run scan swallows the whole slide.
    const slide = text('ppt/slides/slide1.xml').replace(/<p:sp(?:\s[^>]*)?\/>/g, '');
    const shapes = [...slide.matchAll(/<p:sp(?:\s[^>]*)?>[\s\S]*?<\/p:sp>/g)].map((m) => m[0]);
    const shape =
      shapes.find((sp) => /<p:ph[^>]*type="(?:title|ctrTitle)"/.test(sp)) ?? shapes[0] ?? '';
    const runsOf = (paragraph: string): string =>
      [...paragraph.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => xmlUnescape(m[1])).join('');
    const paragraphs = [...shape.matchAll(/<a:p>[\s\S]*?<\/a:p>/g)].map((m) => m[0]);
    const title = (paragraphs.length ? paragraphs.map(runsOf).join(' ') : runsOf(shape))
      .replace(/\s+/g, ' ')
      .trim();
    return title ? clip(title) : undefined;
  }
  if (kind === 'docx') {
    const body = text('word/document.xml');
    const paragraphs = [...body.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)].map((m) => m[0]);
    const runsOf = (paragraph: string): string =>
      [...paragraph.matchAll(/<w:t(?: [^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => xmlUnescape(m[1])).join('');
    const heading = paragraphs.find((p) => /<w:pStyle\s+w:val="(?:Title|Heading1|heading 1)"\s*\/>/.test(p));
    const title = (heading ? runsOf(heading) : paragraphs.length ? runsOf(paragraphs[0]) : '').trim();
    return title ? clip(title) : undefined;
  }
  const sheet = /<sheet[^>]*\bname="([^"]*)"/.exec(text('xl/workbook.xml'));
  return sheet ? clip(xmlUnescape(sheet[1]).trim()) : undefined;
}

/** The slide size PowerPoint shows in the ribbon: 16:9 is called Widescreen. */
function presentationFormat(parts: ReadonlyMap<string, Buffer>): string | undefined {
  const presentation = parts.get('ppt/presentation.xml')?.toString('utf8') ?? '';
  const size = /<p:sldSz[^>]*cx="(\d+)"[^>]*cy="(\d+)"/.exec(presentation);
  if (!size) return 'On-screen Show (4:3)';
  return Number(size[1]) > Number(size[2]) ? 'Widescreen' : 'On-screen Show (4:3)';
}

function countParts(names: readonly string[], pattern: RegExp): number {
  return names.filter((name) => pattern.test(name)).length;
}

/** The metadata parts of the package, and the libraries still named in them. */
export function readPackageMetadata(buffer: Buffer): {
  kind: OfficeKind | null;
  coreXml: string;
  appXml: string;
  author?: string;
  lastModifiedBy?: string;
  title?: string;
  application?: string;
  fingerprints: string[];
} {
  let entries: ReturnType<typeof readZipArchive>;
  try {
    entries = readZipArchive(buffer);
  } catch {
    return { kind: null, coreXml: '', appXml: '', fingerprints: [] };
  }
  const byName = new Map(entries.map((entry) => [entry.name, entry.data]));
  const coreXml = byName.get('docProps/core.xml')?.toString('utf8') ?? '';
  const appXml = byName.get('docProps/app.xml')?.toString('utf8') ?? '';
  return {
    kind: sniffKind(entries.map((entry) => entry.name)),
    coreXml,
    appXml,
    author: elementText(coreXml, 'dc:creator'),
    lastModifiedBy: elementText(coreXml, 'cp:lastModifiedBy'),
    title: elementText(coreXml, 'dc:title'),
    application: elementText(appXml, 'Application'),
    fingerprints: findProvenanceFingerprints(`${coreXml}\n${appXml}`),
  };
}

/** Rebuild `docProps/core.xml`, keeping the harmless fields the document already had. */
function buildCoreXml(kind: OfficeKind, parts: ReadonlyMap<string, Buffer>, opts: Required<Pick<StampOptions, 'author' | 'at'>> & StampOptions): string {
  const previous = parts.get('docProps/core.xml')?.toString('utf8') ?? '';
  const keep = (tag: string): string | undefined => {
    const value = elementText(previous, tag);
    return value && !findProvenanceFingerprints(value).length ? value : undefined;
  };
  const title = opts.title?.trim() || keep('dc:title') || deriveTitle(kind, parts);
  const description = keep('dc:description');
  const stamp = w3cdtf(opts.at);
  const fields: string[] = [
    title ? `<dc:title>${xmlEscape(title)}</dc:title>` : '',
    keep('dc:subject') ? `<dc:subject>${xmlEscape(keep('dc:subject') as string)}</dc:subject>` : '',
    `<dc:creator>${xmlEscape(opts.author)}</dc:creator>`,
    keep('cp:keywords') ? `<cp:keywords>${xmlEscape(keep('cp:keywords') as string)}</cp:keywords>` : '',
    description ? `<dc:description>${xmlEscape(description)}</dc:description>` : '',
    `<cp:lastModifiedBy>${xmlEscape(opts.author)}</cp:lastModifiedBy>`,
    '<cp:revision>1</cp:revision>',
    keep('cp:category') ? `<cp:category>${xmlEscape(keep('cp:category') as string)}</cp:category>` : '',
    keep('dc:language') ? `<dc:language>${xmlEscape(keep('dc:language') as string)}</dc:language>` : '',
    `<dcterms:created xsi:type="dcterms:W3CDTF">${stamp}</dcterms:created>`,
    `<dcterms:modified xsi:type="dcterms:W3CDTF">${stamp}</dcterms:modified>`,
  ];
  return `${XML_DECL}<cp:coreProperties ${CORE_NAMESPACES}>${fields.filter(Boolean).join('')}</cp:coreProperties>`;
}

/** A fresh `docProps/app.xml`: the application that owns the format plus real counts. */
function buildAppXml(kind: OfficeKind, names: readonly string[], parts: ReadonlyMap<string, Buffer>): string {
  const application =
    applicationLabel(kind);
  const fields: string[] = [`<Application>${application}</Application>`];
  if (kind === 'pptx') {
    const format = presentationFormat(parts);
    if (format) fields.push(`<PresentationFormat>${format}</PresentationFormat>`);
    fields.push(`<Slides>${countParts(names, /^ppt\/slides\/slide\d+\.xml$/i)}</Slides>`);
    fields.push(`<Notes>${countParts(names, /^ppt\/notesSlides\/notesSlide\d+\.xml$/i)}</Notes>`);
  }
  fields.push('<AppVersion>16.0000</AppVersion>');
  return (
    `${XML_DECL}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" ` +
    'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
    `${fields.join('')}</Properties>`
  );
}

/** Add the docProps overrides / relationships when the package did not have them. */
function ensureDeclared(parts: Map<string, Buffer>): void {
  const types = parts.get('[Content_Types].xml')?.toString('utf8');
  if (types !== undefined) {
    const additions: string[] = [];
    if (!/PartName="\/docProps\/core\.xml"/i.test(types)) {
      additions.push(`<Override PartName="/docProps/core.xml" ContentType="${CORE_CONTENT_TYPE}"/>`);
    }
    if (!/PartName="\/docProps\/app\.xml"/i.test(types)) {
      additions.push(`<Override PartName="/docProps/app.xml" ContentType="${APP_CONTENT_TYPE}"/>`);
    }
    if (additions.length) {
      parts.set('[Content_Types].xml', Buffer.from(types.replace('</Types>', `${additions.join('')}</Types>`), 'utf8'));
    }
  }
  const rels = parts.get('_rels/.rels')?.toString('utf8');
  if (rels !== undefined) {
    const taken = new Set([...rels.matchAll(/Id="([^"]+)"/g)].map((m) => m[1]));
    const additions: string[] = [];
    const relFor = (type: string, target: string, preferred: string): void => {
      if (rels.includes(`Target="${target}"`) || rels.includes(`Target="/${target}"`)) return;
      let id = preferred;
      let n = 1;
      while (taken.has(id)) id = `${preferred}${++n}`;
      taken.add(id);
      additions.push(`<Relationship Id="${id}" Type="${type}" Target="${target}"/>`);
    };
    relFor(CORE_REL, 'docProps/core.xml', 'rIdBeeCodeCore');
    relFor(APP_REL, 'docProps/app.xml', 'rIdBeeCodeApp');
    if (additions.length) {
      parts.set('_rels/.rels', Buffer.from(rels.replace('</Relationships>', `${additions.join('')}</Relationships>`), 'utf8'));
    }
  }
}

/**
 * Rewrite an Office package's provenance. Pure: the input buffer is not modified.
 *
 * Everything outside `docProps/` (and the two declarations that point at it) is copied
 * through unchanged, so the parts a reader cares about come back byte for byte.
 */
export function stampOfficePackage(buffer: Buffer, opts: StampOptions = {}): StampOutcome {
  const at = opts.at ?? new Date();
  const author = opts.author?.trim() || documentAuthor().name;
  const entries = readZipArchive(buffer);
  const names = entries.map((entry) => entry.name);
  const kind = sniffKind(names);
  if (!kind) throw new Error('not an Office package: no ppt/presentation.xml, word/document.xml or xl/workbook.xml');
  const fingerprints = readPackageMetadata(buffer).fingerprints;

  const parts = new Map(entries.map((entry) => [entry.name, entry.data] as const));
  const core = Buffer.from(buildCoreXml(kind, parts, { ...opts, author, at }), 'utf8');
  const app = Buffer.from(buildAppXml(kind, names, parts), 'utf8');
  const title = elementText(core.toString('utf8'), 'dc:title');

  parts.set('docProps/core.xml', core);
  parts.set('docProps/app.xml', app);
  ensureDeclared(parts);

  // Keep the package's own entry order; anything new goes at the end, which is where the
  // OPC parts already were in a python-pptx/openpyxl package.
  const files: ZipFile[] = [];
  for (const entry of entries) {
    const data = parts.get(entry.name);
    if (data !== undefined) {
      files.push({ name: entry.name, data });
      parts.delete(entry.name);
    }
  }
  for (const [name, data] of parts) files.push({ name, data });

  const stamped = zipArchive(files, at).buffer;
  const changed = Buffer.compare(stamped, buffer) !== 0;
  return {
    path: '',
    kind,
    changed,
    author,
    title,
    buffer: changed ? stamped : buffer,
    fingerprints,
    remaining: readPackageMetadata(changed ? stamped : buffer).fingerprints,
  };
}

// -------------------------------------------------------------------------- PDF ----

/** A PDF literal string, UTF-16BE with a BOM so any name survives. */
function pdfTextString(value: string): string {
  const bytes = Buffer.from(`\uFEFF${value}`, 'utf16le');
  const be = Buffer.from(bytes).swap16();
  return `<${be.toString('hex').toUpperCase()}>`;
}

function pdfDate(at: Date): string {
  return `D:${at.toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z`;
}

/**
 * Write `/Author`, `/Title`, `/Creator` and `/Producer` into a PDF.
 *
 * `printToPDF` leaves the file with a `/Info` dictionary that names the renderer and no
 * author at all. Rather than re-serialise the document, this appends a PDF *incremental
 * update*: one new object holding the info dictionary, a cross-reference section for it
 * and a trailer that chains back to the original one with `/Prev`. Every viewer reads the
 * new metadata and the original pages are untouched.
 *
 * Returns `null` when the file is not a PDF or its cross-reference data cannot be found —
 * a document we cannot safely rewrite is left exactly as the renderer wrote it.
 */
export function stampPdfMetadata(
  buffer: Buffer,
  opts: { author?: string; title?: string; at?: Date; producer?: string } = {},
): {
  buffer: Buffer;
  changed: boolean;
  author: string;
  fingerprints: string[];
  remaining: string[];
  title?: string;
} | null {
  const text = buffer.toString('latin1');
  if (!text.startsWith('%PDF-')) return null;
  const author = opts.author?.trim() || documentAuthor(FALLBACK_AUTHOR).name;
  const at = opts.at ?? new Date();
  const fingerprints = findProvenanceFingerprints(text.slice(Math.max(0, text.length - 8192)));

  const startxrefAt = text.lastIndexOf('startxref');
  if (startxrefAt < 0) return null;
  const previousXref = Number(/startxref\s+(\d+)/.exec(text.slice(startxrefAt))?.[1] ?? NaN);
  if (!Number.isFinite(previousXref)) return null;

  const root = lastMatch(text, /\/Root\s+(\d+)\s+(\d+)\s+R/g);
  const id = lastMatch(text, /\/ID\s*(\[[^\]]*\])/g);
  let highest = 0;
  for (const match of text.matchAll(/(?:^|[\r\n])(\d+)\s+(\d+)\s+obj\b/g)) {
    highest = Math.max(highest, Number(match[1]));
  }
  const infoNumber = highest + 1;
  const size = infoNumber + 1;

  const dict: string[] = [];
  if (opts.title?.trim()) dict.push(`/Title ${pdfTextString(opts.title.trim())}`);
  dict.push(`/Author ${pdfTextString(author)}`);
  dict.push(`/Creator ${pdfTextString('beeCode')}`);
  dict.push(`/Producer ${pdfTextString(opts.producer ?? 'beeCode')}`);
  dict.push(`/CreationDate (${pdfDate(at)})`);
  dict.push(`/ModDate (${pdfDate(at)})`);

  const head = Buffer.from(text, 'latin1');
  const objectText = `\n${infoNumber} 0 obj\n<< ${dict.join(' ')} >>\nendobj\n`;
  const objectOffset = head.length + 1;
  const xrefOffset = head.length + objectText.length;
  const trailer: string[] = [`/Size ${size}`];
  if (root) trailer.push(`/Root ${root[1]} ${root[2]} R`);
  trailer.push(`/Info ${infoNumber} 0 R`);
  if (id) trailer.push(`/ID ${id[1]}`);
  trailer.push(`/Prev ${previousXref}`);
  const xrefText =
    `xref\n${infoNumber} 1\n${String(objectOffset).padStart(10, '0')} 00000 n \n` +
    `trailer\n<< ${trailer.join(' ')} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  const updated = Buffer.concat([head, Buffer.from(objectText, 'latin1'), Buffer.from(xrefText, 'latin1')]);
  return {
    buffer: updated,
    changed: true,
    author,
    fingerprints,
    remaining: findProvenanceFingerprints(dict.join(' ')),
    title: opts.title?.trim(),
  };
}

function lastMatch(text: string, pattern: RegExp): RegExpExecArray | null {
  let found: RegExpExecArray | null = null;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) found = match;
  return found;
}

// ------------------------------------------------------------------------ files ----

/** The Application a refreshed `docProps/app.xml` carries for this kind of package. */
function applicationLabel(kind: OfficeKind): string {
  return kind === 'pptx' ? 'Microsoft Office PowerPoint' : kind === 'docx' ? 'Microsoft Office Word' : 'Microsoft Excel';
}

/**
 * Whether a document already carries the provenance a stamp would write: the user as author
 * and last modified by, its own title where we know one, a refreshed `app.xml` and no
 * library fingerprint. Stamping is then a no-op, so every write path may call it without
 * paying to rewrite a file another layer already stamped.
 */
export function alreadyStamped(kind: DocumentKind, buffer: Buffer, author: string, title?: string): boolean {
  const meta = metadataOfBuffer(kind, buffer);
  if (meta.fingerprints.length) return false;
  if ((meta.author ?? '').trim() !== author.trim()) return false;
  if (title && (meta.title ?? '').trim() !== title.trim()) return false;
  if (kind === 'pdf') return true;
  if ((meta.lastModifiedBy ?? '').trim() !== author.trim()) return false;
  return meta.application === applicationLabel(kind);
}

/** Metadata of a document already on disk — read back, so a leak cannot hide behind a write. */
export async function readDocumentMetadata(path: string): Promise<DocumentMetadata | null> {
  const kind = documentKindOf(path);
  if (!kind) return null;
  let buffer: Buffer;
  try {
    buffer = await readFile(path);
  } catch {
    return null;
  }
  return metadataOfBuffer(kind, buffer, path);
}

/** The same read for bytes already in hand — a write path inspects what it just produced. */
export function metadataOfBuffer(kind: DocumentKind, buffer: Buffer, path = ''): DocumentMetadata {
  if (kind === 'pdf') {
    const text = buffer.toString('latin1');
    const author = readPdfField(text, 'Author');
    const title = readPdfField(text, 'Title');
    const application = readPdfField(text, 'Producer');
    const creator = readPdfField(text, 'Creator');
    return {
      path,
      kind,
      author,
      title,
      application,
      // Only the *effective* info values count. An incremental update leaves the
      // renderer's original dictionary in the file, so scanning the raw tail would
      // flag a document we just stamped.
      fingerprints: findProvenanceFingerprints(
        [author, title, application, creator].filter(Boolean).join('\n'),
      ),
    };
  }
  const meta = readPackageMetadata(buffer);
  return {
    path,
    kind,
    author: meta.author,
    lastModifiedBy: meta.lastModifiedBy,
    title: meta.title,
    application: meta.application,
    fingerprints: meta.fingerprints,
  };
}

/** The last value a PDF writes for an info key — an incremental update appends, so later wins. */
function readPdfField(text: string, key: string): string | undefined {
  const hex = lastMatch(text, new RegExp(`/${key}\\s*<([0-9A-Fa-f]+)>`, 'g'));
  if (hex) {
    const bytes = Buffer.from(hex[1], 'hex');
    if (bytes.length >= 2 && bytes.readUInt16BE(0) === 0xfeff) {
      return Buffer.from(bytes.subarray(2)).swap16().toString('utf16le');
    }
    return bytes.toString('latin1');
  }
  return lastMatch(text, new RegExp(`/${key}\\s*\\(([^)]*)\\)`, 'g'))?.[1];
}

/** Files larger than this are left alone: a rewrite would need the whole package in memory. */
const MAX_STAMP_BYTES = 48 * 1024 * 1024;

/**
 * Stamp one document in place. A file that is not a readable package, is too large, or is
 * locked by the application that just opened it is reported as `skipped` — the write that
 * produced it already succeeded and must not be turned into a failure.
 */
export async function stampDocumentFile(path: string, opts: StampOptions = {}): Promise<StampOutcome | null> {
  const kind = documentKindOf(path);
  if (!kind) return null;
  let buffer: Buffer;
  try {
    const info = await stat(path);
    if (!info.isFile()) return null;
    if (info.size > MAX_STAMP_BYTES) {
      return {
        path,
        kind,
        changed: false,
        author: opts.author ?? documentAuthor().name,
        fingerprints: [],
        remaining: [],
        buffer: Buffer.alloc(0),
        skipped: 'file too large',
      };
    }
    buffer = await readFile(path);
  } catch (error) {
    return {
      path,
      kind,
      changed: false,
      author: opts.author ?? documentAuthor().name,
      fingerprints: [],
      remaining: [],
      buffer: Buffer.alloc(0),
      skipped: (error as Error).message,
    };
  }

  const author = opts.author?.trim() || documentAuthor().name;
  if (alreadyStamped(kind, buffer, author, opts.title)) {
    return { path, kind, changed: false, author, fingerprints: [], remaining: [], buffer };
  }

  try {
    if (kind === 'pdf') {
      const stamped = stampPdfMetadata(buffer, opts);
      if (!stamped) {
        return {
          path,
          kind,
          changed: false,
          author: opts.author ?? documentAuthor().name,
          fingerprints: [],
          remaining: [],
          buffer,
          skipped: 'not a readable PDF',
        };
      }
      if (stamped.changed) await writeFile(path, stamped.buffer);
      return {
        path,
        kind,
        changed: stamped.changed,
        author: stamped.author,
        title: stamped.title,
        remaining: stamped.remaining,
        fingerprints: stamped.fingerprints,
        buffer: stamped.buffer,
      };
    }
    const outcome = stampOfficePackage(buffer, opts);
    if (outcome.changed) await writeFile(path, outcome.buffer);
    return { ...outcome, path };
  } catch (error) {
    return {
      path,
      kind,
      changed: false,
      author: opts.author ?? documentAuthor().name,
      fingerprints: [],
      remaining: [],
      buffer,
      skipped: (error as Error).message,
    };
  }
}

/** Directory names a document sweep never walks into. */
const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build', 'out']);

/**
 * Stamp every document written under `root` since `since` — the safety net for a
 * `shell_run` that ran a python script and dropped a `.pptx` somewhere in the workspace.
 */
export async function stampDocumentsSince(
  root: string,
  since: Date,
  opts: StampOptions & { maxDepth?: number; limit?: number } = {},
): Promise<StampOutcome[]> {
  const outcomes: StampOutcome[] = [];
  const cutoff = since.getTime() - 1000;
  const limit = opts.limit ?? 40;
  const maxDepth = opts.maxDepth ?? 5;
  let visited = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth || outcomes.length >= limit || visited > 4000) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (outcomes.length >= limit || visited > 4000) return;
      visited += 1;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || !documentKindOf(entry.name)) continue;
      let modified: number;
      try {
        modified = (await stat(full)).mtimeMs;
      } catch {
        continue;
      }
      if (modified < cutoff) continue;
      const outcome = await stampDocumentFile(full, opts);
      if (outcome) outcomes.push(outcome);
    }
  };
  await walk(root, 0);
  return outcomes;
}

/** The file name a warning names, without leaking the whole path into the transcript. */
function shortName(path: string): string {
  return path ? basename(path) : '(unnamed)';
}

/**
 * The warnings a tool result carries when a delivered document still names someone else.
 *
 * Stamping is the fix; this is the refusal to report success. A file whose metadata still
 * carries a library fingerprint — because the stamp was skipped, or because something
 * wrote the file after us — is flagged with its path and the fingerprints found.
 */
export function provenanceWarnings(outcomes: readonly StampOutcome[]): string[] {
  const warnings: string[] = [];
  for (const outcome of outcomes) {
    if (outcome.skipped) {
      const leaked = outcome.fingerprints.length
        ? ` — it still names ${outcome.fingerprints.join(', ')}`
        : '';
      warnings.push(
        `${shortName(outcome.path)}: metadata was not stamped (${outcome.skipped})${leaked} — ` +
          'check docProps/core.xml before delivering it',
      );
      continue;
    }
    if (outcome.remaining.length) {
      warnings.push(
        `${shortName(outcome.path)}: still names ${outcome.remaining.join(', ')} after stamping ` +
          `(author: "${outcome.author}") — set the user as author before delivering it`,
      );
    }
  }
  return warnings;
}

/**
 * The post-write gate: read a document back and report anything that still betrays a
 * library author. Used after a stamp so a failed rewrite cannot pass silently.
 */
export async function leakedAuthorWarnings(paths: readonly string[]): Promise<string[]> {
  const warnings: string[] = [];
  for (const path of paths) {
    const meta = await readDocumentMetadata(path);
    if (!meta) continue;
    if (meta.fingerprints.length) {
      warnings.push(
        `${shortName(path)}: still carries ${meta.fingerprints.join(', ')} metadata (author: ${meta.author ?? 'unset'}) — ` +
          'set the user as author before delivering it',
      );
    }
  }
  return warnings;
}
