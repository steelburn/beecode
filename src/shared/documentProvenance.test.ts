import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FALLBACK_AUTHOR, documentAuthor, rememberSignedInAccount } from './documentAuthor';
import {
  findProvenanceFingerprints,
  leakedAuthorWarnings,
  provenanceWarnings,
  readDocumentMetadata,
  readPackageMetadata,
  stampDocumentFile,
  stampDocumentsSince,
  stampOfficePackage,
  stampPdfMetadata,
} from './documentProvenance';
import { readZipArchive, zipArchive } from './zip';

/**
 * A generated document belongs to the user. These tests start from a package shaped like
 * the one python-pptx hands out (its own author in `docProps/core.xml`, its stale
 * `app.xml` claiming Macintosh PowerPoint) and check that the stamp replaces the identity
 * without disturbing a single other byte of the package.
 */

const AT = new Date('2026-03-04T05:06:07Z');
const USER = 'Rita Jansen';

const PYTHON_PPTX_CORE = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title/><dc:subject/><dc:creator>Steve Canny</dc:creator><cp:keywords/><dc:description>generated using python-pptx</dc:description><cp:lastModifiedBy>Steve Canny</cp:lastModifiedBy><cp:revision>2</cp:revision><dcterms:created xsi:type="dcterms:W3CDTF">2013-01-27T09:14:16Z</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">2013-01-27T09:14:16Z</dcterms:modified></cp:coreProperties>`;

const PYTHON_PPTX_APP = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><TotalTime>0</TotalTime><Words>0</Words><Application>Microsoft Macintosh PowerPoint</Application><PresentationFormat>On-screen Show (4:3)</PresentationFormat><Paragraphs>0</Paragraphs><Slides>0</Slides><Notes>0</Notes><HiddenSlides>0</HiddenSlides><MMClips>0</MMClips><ScaleCrop>false</ScaleCrop><AppVersion>14.0000</AppVersion></Properties>`;

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`;

const RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`;

const PRESENTATION = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`;

function slideXml(title: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
}

interface Part {
  name: string;
  data: Buffer;
}

function deckLikePythonPptx(): Part[] {
  return [
    { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(RELS, 'utf8') },
    { name: 'docProps/core.xml', data: Buffer.from(PYTHON_PPTX_CORE, 'utf8') },
    { name: 'docProps/app.xml', data: Buffer.from(PYTHON_PPTX_APP, 'utf8') },
    { name: 'ppt/presentation.xml', data: Buffer.from(PRESENTATION, 'utf8') },
    { name: 'ppt/slides/slide1.xml', data: Buffer.from(slideXml('Quarterly Review'), 'utf8') },
    { name: 'ppt/slides/slide2.xml', data: Buffer.from(slideXml('Next Steps'), 'utf8') },
    { name: 'ppt/media/pixel.bin', data: Buffer.from([0, 1, 2, 250, 251, 252]) },
  ];
}

function zipParts(parts: readonly Part[]): Buffer {
  return zipArchive(parts, AT).buffer;
}

function partOf(buffer: Buffer, name: string): Buffer | undefined {
  return readZipArchive(buffer).find((entry) => entry.name === name)?.data;
}

test('the stamp replaces python-pptx’s author with the user and rebuilds app.xml', () => {
  const stamped = stampOfficePackage(zipParts(deckLikePythonPptx()), { author: USER, at: AT });

  assert.equal(stamped.changed, true);
  assert.equal(stamped.author, USER);
  assert.ok(stamped.fingerprints.length > 0, 'the package was leaking before the stamp');

  const meta = readPackageMetadata(stamped.buffer);
  assert.equal(meta.author, USER);
  assert.equal(meta.lastModifiedBy, USER);
  assert.equal(meta.title, 'Quarterly Review', 'dc:title comes from the deck’s own first slide');
  assert.deepEqual(meta.fingerprints, [], 'no library author survives the stamp');

  const core = meta.coreXml;
  assert.match(core, /<cp:revision>1<\/cp:revision>/);
  assert.match(core, /<dcterms:created[^>]*>2026-03-04T05:06:07Z<\/dcterms:created>/);
  assert.match(core, /<dcterms:modified[^>]*>2026-03-04T05:06:07Z<\/dcterms:modified>/);
  assert.ok(!core.includes('Steve Canny'), 'the template author is gone');
  assert.ok(!/dc:description[^>]*>\s*generated using/.test(core), 'a library description is dropped');
  assert.ok(!core.includes('2013-01-27'), 'the template date is gone');

  const app = meta.appXml;
  assert.ok(!/macintosh/i.test(app), 'app.xml no longer claims Mac PowerPoint');
  assert.match(app, /<Application>Microsoft Office PowerPoint<\/Application>/);
  assert.match(app, /<Slides>2<\/Slides>/);
  assert.match(app, /<PresentationFormat>Widescreen<\/PresentationFormat>/);
  assert.match(app, /<AppVersion>16\.0000<\/AppVersion>/);
});

test('stamping leaves every other part of the package byte-identical and in order', () => {
  const original = deckLikePythonPptx();
  const stamped = stampOfficePackage(zipParts(original), { author: USER, at: AT });

  const before = readZipArchive(zipParts(original));
  const after = readZipArchive(stamped.buffer);
  assert.deepEqual(
    after.map((entry) => entry.name),
    before.map((entry) => entry.name),
    'entry order is preserved',
  );

  const metadata = new Set(['docProps/core.xml', 'docProps/app.xml']);
  for (const entry of before) {
    const rewritten = after.find((candidate) => candidate.name === entry.name);
    assert.ok(rewritten, `${entry.name} is still in the package`);
    if (metadata.has(entry.name)) {
      assert.notEqual(Buffer.compare(rewritten.data, entry.data), 0, `${entry.name} was rewritten`);
    } else {
      assert.equal(
        Buffer.compare(rewritten.data, entry.data),
        0,
        `${entry.name} must come back byte for byte`,
      );
    }
  }
});

test('a package with no docProps at all gets them, declared in content types and rels', () => {
  const parts: Part[] = [
    {
      name: '[Content_Types].xml',
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>',
        'utf8',
      ),
    },
    {
      name: '_rels/.rels',
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>',
        'utf8',
      ),
    },
    {
      name: 'xl/workbook.xml',
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Budget" sheetId="1" r:id="rId1" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></sheets></workbook>',
        'utf8',
      ),
    },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from('<worksheet/>', 'utf8') },
  ];

  const stamped = stampOfficePackage(zipParts(parts), { author: USER, at: AT, title: 'Q1 Budget' });
  const meta = readPackageMetadata(stamped.buffer);

  assert.equal(meta.kind, 'xlsx');
  assert.equal(meta.author, USER);
  assert.equal(meta.lastModifiedBy, USER);
  assert.equal(meta.title, 'Q1 Budget');
  assert.match(meta.application ?? '', /Microsoft Excel/);
  assert.deepEqual(meta.fingerprints, []);

  assert.ok(partOf(stamped.buffer, 'docProps/core.xml'), 'core.xml is added');
  assert.ok(partOf(stamped.buffer, 'docProps/app.xml'), 'app.xml is added');

  const contentTypes = partOf(stamped.buffer, '[Content_Types].xml')?.toString('utf8') ?? '';
  assert.match(contentTypes, /PartName="\/docProps\/core\.xml"/);
  assert.match(contentTypes, /PartName="\/docProps\/app\.xml"/);
  const rels = partOf(stamped.buffer, '_rels/.rels')?.toString('utf8') ?? '';
  assert.match(rels, /Target="docProps\/core\.xml"/);
  assert.match(rels, /Target="docProps\/app\.xml"/);

  // The parts the writer wrote are untouched — only the two declaration files were
  // extended so the new metadata parts are reachable.
  const declarations = new Set(['[Content_Types].xml', '_rels/.rels']);
  for (const part of parts) {
    if (declarations.has(part.name)) continue;
    assert.equal(
      Buffer.compare(partOf(stamped.buffer, part.name) ?? Buffer.alloc(0), part.data),
      0,
      `${part.name} is untouched`,
    );
  }
});

test('an explicit title wins over the document’s own first heading', () => {
  const stamped = stampOfficePackage(zipParts(deckLikePythonPptx()), {
    author: USER,
    at: AT,
    title: 'Board pack',
  });
  assert.equal(readPackageMetadata(stamped.buffer).title, 'Board pack');
});

test('library fingerprints are detected in metadata text', () => {
  assert.deepEqual(findProvenanceFingerprints('<dc:creator>Rita Jansen</dc:creator>'), []);
  for (const text of [
    PYTHON_PPTX_CORE,
    '<dc:description>generated using python-docx</dc:description>',
    '<dc:creator>openpyxl</dc:creator>',
    '<Application>Microsoft Macintosh PowerPoint</Application>',
  ]) {
    assert.ok(
      findProvenanceFingerprints(text).length > 0,
      `expected a fingerprint in ${text.slice(0, 60)}`,
    );
  }
  const found = findProvenanceFingerprints(PYTHON_PPTX_CORE);
  assert.ok(found.some((name) => /python-pptx/i.test(name)), `named python-pptx: ${found.join(', ')}`);
  assert.ok(found.some((name) => /canny/i.test(name)), `named Steve Canny: ${found.join(', ')}`);
});

test('the author comes from the signed-in account, then config, and the fallback is explicit', () => {
  const home = mkdtempSync(join(tmpdir(), 'beecode-author-home-'));
  const previousHome = process.env.BEECODE_HOME;
  const previousPath = process.env.PATH;
  try {
    process.env.BEECODE_HOME = home;

    // With an empty home the OS account wins — or, where the OS exposes none, only an
    // explicit fallback is used. Never a library name.
    const bare = documentAuthor();
    assert.ok(bare.source === 'os' || bare.source === 'fallback', bare.source);
    assert.ok(bare.name.trim().length > 0);
    if (bare.source === 'fallback') assert.equal(bare.name, FALLBACK_AUTHOR);

    rememberSignedInAccount({ displayName: USER, username: 'rita@example.com' }, AT);
    const signedIn = documentAuthor();
    assert.deepEqual(signedIn, { name: USER, source: 'microsoft' });

    writeFileSync(
      join(home, 'config.json'),
      JSON.stringify({ documentAuthor: 'Rita J.' }),
      'utf8',
    );
    assert.deepEqual(documentAuthor(), { name: USER, source: 'microsoft' }, 'the signed-in name still wins');

    rmSync(join(home, 'identity.json'));
    assert.deepEqual(documentAuthor(), { name: 'Rita J.', source: 'config' });
  } finally {
    if (previousHome === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previousHome;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    rmSync(home, { recursive: true, force: true });
  }
});

test('a PDF gains an incremental update naming the user, leaving the original bytes intact', async () => {
  const original = Buffer.from(
    [
      '%PDF-1.4',
      '1 0 obj',
      '<< /Type /Catalog /Pages 2 0 R >>',
      'endobj',
      '2 0 obj',
      '<< /Type /Pages /Kids [] /Count 0 >>',
      'endobj',
      '3 0 obj',
      '<< /Producer (Skia/PDF m120) /Creator (generated using python-pptx) >>',
      'endobj',
      'xref',
      '0 4',
      '0000000000 65535 f ',
      '0000000009 00000 n ',
      '0000000058 00000 n ',
      '0000000115 00000 n ',
      'trailer',
      '<< /Size 4 /Root 1 0 R >>',
      'startxref',
      '186',
      '%%EOF',
      '',
    ].join('\n'),
    'latin1',
  );

  const stamped = stampPdfMetadata(original, { author: USER, title: 'Board pack', at: AT });
  assert.ok(stamped, 'the info dictionary could be rewritten');
  assert.equal(stamped.author, USER);
  assert.ok(stamped.changed);
  assert.ok(stamped.fingerprints.length > 0, 'the library fingerprint in /Creator was seen');

  const updated = stamped.buffer.toString('latin1');
  const hex = (value: string): string =>
    Buffer.from(`\uFEFF${value}`, 'utf16le').swap16().toString('hex').toUpperCase();
  assert.ok(updated.includes(`/Author <${hex(USER)}>`), 'Author names the user');
  assert.ok(updated.includes(`/Title <${hex('Board pack')}>`));
  assert.match(updated, /\/Prev\s+186/, 'the new trailer chains to the original xref');
  assert.match(updated, /startxref/);
  assert.equal(
    Buffer.compare(stamped.buffer.subarray(0, original.length), original),
    0,
    'the original document bytes are untouched — the update is appended',
  );

  // Read back the way a recipient would: the renderer's old dictionary is still in the
  // bytes, but the document's *effective* metadata is clean.
  const dir = mkdtempSync(join(tmpdir(), 'beecode-provenance-pdf-'));
  try {
    const path = join(dir, 'report.pdf');
    writeFileSync(path, stamped.buffer);
    const meta = await readDocumentMetadata(path);
    assert.equal(meta?.author, USER);
    assert.equal(meta?.title, 'Board pack');
    assert.deepEqual(meta?.fingerprints, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  assert.equal(stampPdfMetadata(Buffer.from('not a pdf', 'latin1')), null);
});

test('a leak the sweep repaired is recorded as a repair, not raised as a warning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'beecode-provenance-'));
  try {
    const path = join(dir, 'deck.pptx');
    writeFileSync(path, zipParts(deckLikePythonPptx()));

    const outcomes = await stampDocumentsSince(dir, new Date(0), { author: USER, at: AT });
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].path, path);
    assert.equal(outcomes[0].changed, true, 'the leak was repaired at the write');
    assert.ok(outcomes[0].fingerprints.length > 0, 'the leak is on the record');
    assert.match(outcomes[0].fingerprints.join(' '), /python-pptx|Canny/i);
    assert.deepEqual(outcomes[0].remaining, [], 'nothing leaked past the stamp');

    assert.deepEqual(
      provenanceWarnings(outcomes),
      [],
      'a repaired file is delivered clean, so the result carries no warning',
    );

    assert.equal(readPackageMetadata(readFileSync(path)).author, USER);
    assert.deepEqual(await leakedAuthorWarnings([path]), [], 'the file on disk is clean now');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A title slide carries a subtitle under the title. Only the title placeholder names the
 * document — scanning every run on slide 1 concatenates the two into one nonsense title.
 */
const SUBTITLE_SLIDE = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Quarterly Review</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Subtitle"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Generated for the operations review</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;

test('dc:title is the slide title, not the title plus the subtitle', () => {
  const parts = deckLikePythonPptx().map((part) =>
    part.name === 'ppt/slides/slide1.xml' ? { name: part.name, data: Buffer.from(SUBTITLE_SLIDE, 'utf8') } : part,
  );
  const stamped = stampOfficePackage(zipParts(parts), { author: USER, at: AT });
  assert.equal(readPackageMetadata(stamped.buffer).title, 'Quarterly Review');
});

test('a document the stamp could not rewrite keeps its leak and the result says so', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'beecode-provenance-'));
  try {
    const path = join(dir, 'broken.pptx');
    writeFileSync(path, 'this is not a zip archive at all');

    const outcomes = await stampDocumentsSince(dir, new Date(0), { author: USER, at: AT });
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].changed, false);
    assert.ok(outcomes[0].skipped, 'the stamp reports why it could not run');

    const warnings = provenanceWarnings(outcomes);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /broken\.pptx/, 'the file is named');
    assert.match(warnings[0], /not stamped/i, 'and the reason');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a fingerprint that survives the stamp is a warning, not a success', () => {
  const warnings = provenanceWarnings([
    {
      path: join(tmpdir(), 'deck.pptx'),
      kind: 'pptx',
      changed: true,
      author: USER,
      buffer: Buffer.alloc(0),
      fingerprints: ['python-pptx'],
      remaining: ['generated using python-pptx'],
    },
  ]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /deck\.pptx/);
  assert.match(warnings[0], /still names generated using python-pptx after stamping/);
  assert.match(warnings[0], new RegExp(USER));
});

test('stamping a document twice is a no-op the second time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'beecode-provenance-again-'));
  try {
    const path = join(dir, 'deck.pptx');
    writeFileSync(path, zipParts(deckLikePythonPptx()));

    const first = await stampDocumentFile(path, { author: USER, at: AT });
    assert.ok(first);
    assert.equal(first.changed, true, 'the leaked package is rewritten');
    const once = readFileSync(path);

    // Every write path may call the stamp; a file another layer already stamped must cost nothing.
    const second = await stampDocumentFile(path, { author: USER, at: new Date() });
    assert.ok(second);
    assert.equal(second.changed, false, 'nothing left to do');
    assert.deepEqual(second.fingerprints, []);
    assert.deepEqual(second.remaining, []);
    assert.equal(Buffer.compare(once, readFileSync(path)), 0, 'the file is untouched');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a different title is still written on an already-stamped package', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'beeecode-provenance-title-'));
  try {
    const path = join(dir, 'report.pptx');
    writeFileSync(path, zipParts(deckLikePythonPptx()));
    await stampDocumentFile(path, { author: USER, at: AT });

    const withTitle = await stampDocumentFile(path, { author: USER, title: 'Board pack', at: AT });
    assert.ok(withTitle);
    assert.equal(withTitle.changed, true, 'the caller asked for a title the file did not have');
    assert.equal(readPackageMetadata(readFileSync(path)).title, 'Board pack');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
