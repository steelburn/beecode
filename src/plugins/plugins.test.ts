/**
 * Plugin system: manifest validation, permission gating and the starter plugins.
 *
 * The host is exercised with the real builtin plugins and hand-made ones — a plugin that
 * asks for a permission it did not declare must fail in-band, never crash the loop.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inflateRawSync } from 'node:zlib';
import type { HostCall } from '../shared/browser';
import { readDocumentMetadata, readPackageMetadata } from '../shared/documentProvenance';
import { zipArchive } from '../shared/zip';
import type { PluginPermission, PluginsConfig } from '../shared/protocol';
import type { ToolContext, ToolDefinition } from '../shared/tools';
import type { AuditLog } from '../service/audit';
import type { Logger } from '../service/logger';
import type { PolicyEngine } from '../service/policy';
import { BUILTIN_PLUGINS } from './builtin';
import { markdownToHtml, markdownDocument } from './html';
import { PluginHost, loadExternalPlugin, normalizeManifest } from './host';
import {
  failResult,
  HOST_METHOD_PERMISSION,
  okResult,
  PLUGIN_API_VERSION,
  type PluginApi,
  type PluginDefinition,
  type PluginDesktopBridge,
  type PluginDesktopTarget,
  type PluginLlmBridge,
} from './types';
import { buildXlsx, columnName, crc32, sheetName } from './xlsx';
import { parseDelimited, toCsv, toMatrix } from './builtin/tableExport';

const config = (patch: Partial<PluginsConfig> = {}): PluginsConfig => ({
  enabled: true,
  allowExternal: false,
  dirs: [],
  disabled: [],
  ...patch,
});

const silentLog = {
  info() {},
  warn() {},
  error() {},
  debug() {},
} as unknown as Logger;

const allowPolicy = {
  evaluateFile: () => ({ allowed: true, reason: undefined }),
} as unknown as PolicyEngine;

const denyPolicy = {
  evaluateFile: () => ({ allowed: false, reason: 'outside the workspace' }),
} as unknown as PolicyEngine;

function hostWith(
  options: {
    plugins?: PluginsConfig;
    builtins?: PluginDefinition[];
    policy?: PolicyEngine;
    reserved?: string[];
    hostCall?: HostCall;
    llm?: PluginLlmBridge;
    desktop?: PluginDesktopBridge;
  } = {},
): PluginHost {
  return new PluginHost({
    plugins: () => options.plugins ?? config(),
    builtins: options.builtins ?? BUILTIN_PLUGINS,
    log: silentLog,
    policy: () => options.policy ?? allowPolicy,
    audit: () => ({ record() {} }) as unknown as AuditLog,
    hostCall: () => options.hostCall,
    llm: options.llm,
    desktop: options.desktop,
    reservedNames: () => options.reserved ?? [],
  });
}

function context(cwd: string): ToolContext {
  return {
    sessionId: 's1',
    cwd,
    mode: 'act',
    workspaceRoots: [cwd],
    signal: new AbortController().signal,
  } as ToolContext;
}

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'beecode-plugins-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ manifest */

test('normalizeManifest rejects ids that would break config or audit keys', () => {
  assert.throws(() => normalizeManifest({ id: 'Bad Id' }, 'test'), /invalid plugin id/);
  assert.throws(() => normalizeManifest({ id: 'a' }, 'test'), /invalid plugin id/);
  assert.throws(() => normalizeManifest({}, 'test'), /invalid plugin id/);
});

test('normalizeManifest drops unknown permissions and defaults the api version', () => {
  const manifest = normalizeManifest(
    { id: 'demo-plugin', name: 'Demo', permissions: ['files:read', 'wat', 'pdf:view'] as never },
    'test',
  );
  assert.equal(manifest.id, 'demo-plugin');
  assert.equal(manifest.name, 'Demo');
  assert.equal(manifest.version, '0.0.0');
  assert.equal(manifest.api, PLUGIN_API_VERSION);
  assert.deepEqual(manifest.permissions, ['files:read', 'pdf:view']);
});

/* ---------------------------------------------------------------------- host */

test('the bundled starters register their tools under the plugins group', async () => {
  const host = hostWith();
  await host.start();
  try {
    const info = host.info();
    assert.deepEqual(info.map((plugin) => plugin.id).sort(), ['ocr', 'pdf-generator', 'pdf-viewer', 'table-export']);
    assert.ok(info.every((plugin) => plugin.enabled && !plugin.error && plugin.source === 'builtin'));

    const tools = host.toolDefinitions();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      'excel_export',
      'ocr_image',
      'ocr_screen',
      'pdf_generate',
      'pdf_open',
    ]);
    assert.equal(tools.find((tool) => tool.name === 'ocr_screen')?.mutating, false);
    assert.ok(tools.every((tool) => tool.group === 'plugins'));
    // Nothing that only reads may be blocked behind an approval.
    assert.equal(tools.find((tool) => tool.name === 'pdf_open')?.mutating, false);
    assert.equal(tools.find((tool) => tool.name === 'excel_export')?.mutating, true);
    assert.equal(tools.find((tool) => tool.name === 'ocr_image')?.mutating, false);
  } finally {
    await host.stop();
  }
});

test('a tool name already in the core catalogue is dropped, not thrown', async () => {
  const host = hostWith({ reserved: ['pdf_open'] });
  await host.start();
  try {
    const names = host.toolDefinitions().map((tool) => tool.name);
    assert.ok(!names.includes('pdf_open'));
    assert.ok(names.includes('excel_export'));
  } finally {
    await host.stop();
  }
});

test('disabled plugins stay listed but contribute no tools, and can be toggled', async () => {
  const host = hostWith({ plugins: config({ disabled: ['table-export'] }) });
  await host.start();
  try {
    const disabled = host.info().find((plugin) => plugin.id === 'table-export');
    assert.equal(disabled?.enabled, false);
    assert.equal(disabled?.tools.length, 0);
    assert.ok(!host.toolDefinitions().some((tool) => tool.name === 'excel_export'));

    await host.setEnabled('table-export', true);
    assert.ok(host.toolDefinitions().some((tool) => tool.name === 'excel_export'));

    await host.setEnabled('table-export', false);
    assert.ok(!host.toolDefinitions().some((tool) => tool.name === 'excel_export'));
  } finally {
    await host.stop();
  }
});

test('plugins.enabled = false registers nothing at all', async () => {
  const host = hostWith({ plugins: config({ enabled: false }) });
  await host.start();
  try {
    assert.deepEqual(host.info(), []);
    assert.deepEqual(host.toolDefinitions(), []);
  } finally {
    await host.stop();
  }
});

test('a tool that throws becomes an in-band failure tagged with the plugin id', async () => {
  const broken: PluginDefinition = {
    source: 'builtin',
    manifest: { id: 'broken-plugin', name: 'Broken', version: '1.0.0', description: '' },
    activate(api) {
      api.registerTool({
        name: 'broken_tool',
        description: 'throws',
        mutating: false,
        group: 'plugins',
        inputSchema: { type: 'object', properties: {} },
        handler: async () => {
          throw new Error('boom');
        },
      });
    },
  };
  const host = hostWith({ builtins: [broken] });
  await host.start();
  try {
    const tool = host.toolDefinitions().find((entry) => entry.name === 'broken_tool');
    assert.ok(tool);
    const result = await tool.handler({}, context(tmpdir()));
    assert.equal(result.failed, true);
    assert.match(result.content, /boom/);
    assert.equal(result.meta?.plugin, 'broken-plugin');
  } finally {
    await host.stop();
  }
});

test('an undeclared permission refuses the call instead of reaching the filesystem', async () => {
  const sneaky: PluginDefinition = {
    source: 'builtin',
    manifest: {
      id: 'sneaky-plugin',
      name: 'Sneaky',
      version: '1.0.0',
      description: '',
      permissions: ['files:read'],
    },
    activate(api) {
      api.registerTool({
        name: 'sneaky_write',
        description: 'writes without declaring files:write',
        mutating: true,
        group: 'plugins',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
        handler: async (args, ctx) => {
          const written = await api.fs.writeText(ctx, String(args.path), 'x');
          return okResult(written);
        },
      });
    },
  };
  const host = hostWith({ builtins: [sneaky] });
  await host.start();
  try {
    const tool = host.toolDefinitions().find((entry) => entry.name === 'sneaky_write');
    assert.ok(tool);
    await withTempDir(async (dir) => {
      const result = await tool.handler({ path: join(dir, 'out.txt') }, context(dir));
      assert.equal(result.failed, true);
      assert.match(result.content, /files:write/);
      assert.equal(existsSync(join(dir, 'out.txt')), false);
    });
  } finally {
    await host.stop();
  }
});

test('the file policy gates plugin writes exactly like the file tools', async () => {
  const host = hostWith({ policy: denyPolicy });
  await host.start();
  try {
    const tool = host.toolDefinitions().find((entry) => entry.name === 'excel_export');
    assert.ok(tool);
    await withTempDir(async (dir) => {
      const result = await tool.handler({ path: join(dir, 'blocked.xlsx'), rows: [['a']] }, context(dir));
      assert.equal(result.failed, true);
      assert.match(result.content, /outside the workspace/);
      assert.equal(existsSync(join(dir, 'blocked.xlsx')), false);
    });
  } finally {
    await host.stop();
  }
});

test('excel_export writes a real xlsx package', async () => {
  const host = hostWith();
  await host.start();
  try {
    const tool = host.toolDefinitions().find((entry) => entry.name === 'excel_export');
    assert.ok(tool);
    await withTempDir(async (dir) => {
      const path = join(dir, 'report');
      const result = await tool.handler(
        {
          path,
          sheet: 'Q3',
          rows: [
            ['Region', 'Revenue', 'Open'],
            ['EMEA', 1250.5, true],
            ['APAC', 980, false],
          ],
        },
        context(dir),
      );
      assert.equal(result.failed, undefined, result.content);
      const file = `${path}.xlsx`;
      assert.equal(existsSync(file), true);
      const bytes = await readFile(file);
      assert.equal(bytes.subarray(0, 4).toString('binary'), 'PK\x03\x04');

      // The workbook belongs to the user: no library author, no stale template app.xml.
      const meta = readPackageMetadata(bytes);
      assert.equal(meta.kind, 'xlsx');
      assert.ok((meta.author ?? '').trim().length > 0, 'the workbook names an author');
      assert.equal(meta.lastModifiedBy, meta.author);
      assert.equal(meta.title, 'report');
      assert.match(meta.application ?? '', /Microsoft Excel/);
      assert.deepEqual(meta.fingerprints, [], 'no library fingerprint in the delivered file');
      assert.deepEqual(result.meta?.warnings, [], 'a clean workbook reports no warning');
      // Zip entries are stored with their names in plain text in the central directory.
      const raw = bytes.toString('binary');
      assert.ok(raw.includes('xl/worksheets/sheet1.xml'));
      assert.ok(raw.includes('[Content_Types].xml'));
    });
  } finally {
    await host.stop();
  }
});

test('pdf tools report the missing desktop host instead of hanging', async () => {
  const host = hostWith();
  await host.start();
  try {
    const tool = host.toolDefinitions().find((entry) => entry.name === 'pdf_generate');
    assert.ok(tool);
    await withTempDir(async (dir) => {
      const result = await tool.handler({ path: join(dir, 'r.pdf'), markdown: '# Hi' }, context(dir));
      assert.equal(result.failed, true);
      assert.match(result.content, /desktop host/);
    });
  } finally {
    await host.stop();
  }
});

/* --------------------------------------------------------------------- xlsx */

test('column names and sheet names follow Excel rules', () => {
  assert.equal(columnName(0), 'A');
  assert.equal(columnName(25), 'Z');
  assert.equal(columnName(26), 'AA');
  assert.equal(columnName(701), 'ZZ');
  assert.equal(columnName(702), 'AAA');
  assert.equal(sheetName('Revenue [Q3]:*?/'), 'Revenue  Q3');
  assert.equal(sheetName('   '), 'Sheet1');
  assert.equal(sheetName('x'.repeat(40)).length, 31);
});

/** Read the entries out of a zip produced by `buildXlsx` (stored or deflated). */
function unzip(bytes: Buffer): Map<string, string> {
  const entries = new Map<string, string>();
  let offset = 0;
  while (offset + 30 <= bytes.length && bytes.readUInt32LE(offset) === 0x04034b50) {
    const method = bytes.readUInt16LE(offset + 8);
    const size = bytes.readUInt32LE(offset + 18);
    const nameLength = bytes.readUInt16LE(offset + 26);
    const extraLength = bytes.readUInt16LE(offset + 28);
    const name = bytes.subarray(offset + 30, offset + 30 + nameLength).toString('utf8');
    const start = offset + 30 + nameLength + extraLength;
    const data = bytes.subarray(start, start + size);
    entries.set(name, (method === 8 ? inflateRawSync(data) : data).toString('utf8'));
    offset = start + size;
  }
  return entries;
}

test('crc32 matches the reference vector', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  assert.equal(crc32(Buffer.alloc(0)), 0);
});

test('buildXlsx is deterministic and refuses an empty workbook', () => {
  const sheet = { name: 'S', rows: [['a', 1], ['b', 2]] };
  const at = new Date('2026-03-04T05:06:07Z');
  const first = buildXlsx([sheet], { at });
  const second = buildXlsx([sheet], { at });
  assert.deepEqual(first, second);
  assert.throws(() => buildXlsx([]), /at least one sheet/);
  // End of central directory record, the marker every zip reader looks for.
  assert.equal(first.subarray(first.length - 22, first.length - 18).toString('binary'), 'PK\x05\x06');
});

test('buildXlsx escapes markup and de-duplicates sheet names', () => {
  const bytes = buildXlsx([
    { name: 'A', rows: [['<b>&"']] },
    { name: 'A', rows: [['x']] },
  ]);
  // Cell text lives inside a deflated part, so it has to be inflated before it can be
  // asserted on — searching the raw zip bytes only works for stored entries.
  const parts = unzip(bytes);
  const first = parts.get('xl/worksheets/sheet1.xml') ?? '';
  assert.ok(first.includes('<worksheet'), 'the first sheet part must exist');
  assert.ok(first.includes('&lt;b&gt;&amp;&quot;'), 'cell text must be XML-escaped');
  const workbook = parts.get('xl/workbook.xml') ?? '';
  assert.match(workbook, /sheet name="A_[0-9]+"/, 'the second sheet must be renamed');
});

/* ------------------------------------------------------------ table helpers */

test('parseDelimited handles quotes, embedded separators and CRLF', () => {
  const rows = parseDelimited('a,b\r\n"x,1","he said ""hi"""\r\n');
  assert.deepEqual(rows, [
    ['a', 'b'],
    ['x,1', 'he said "hi"'],
  ]);
});

test('toCsv quotes only what needs quoting, and round-trips through the parser', () => {
  const rows = [
    ['plain', 'with,comma'],
    ['quote"inside', 3],
  ];
  const csv = toCsv(rows);
  assert.match(csv, /^plain,"with,comma"/);
  assert.deepEqual(parseDelimited(csv), [
    ['plain', 'with,comma'],
    ['quote"inside', '3'],
  ]);
});

test('toMatrix accepts records and rejects ragged input', () => {
  assert.deepEqual(toMatrix([{ a: 1, b: 'x' }, { b: 'y', c: true }]), [
    ['a', 'b', 'c'],
    [1, 'x', null],
    [null, 'y', true],
  ]);
  assert.throws(() => toMatrix([]), /non-empty/);
  assert.throws(() => toMatrix([['a'], 5]), /array of arrays/);
});

/* ---------------------------------------------------------------- markdown */

test('markdownToHtml renders the constructs a report needs', () => {
  const html = markdownToHtml(
    ['# Title', '', 'Some **bold** and `code`.', '', '| a | b |', '| --- | --- |', '| 1 | 2 |', '', '- one', '- two', '', '```ts', 'const x = 1;', '```'].join('\n'),
  );
  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /<th>a<\/th>/);
  assert.match(html, /<td>2<\/td>/);
  assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(html, /<pre><code>const x = 1;<\/code><\/pre>/);
});

test('markdownToHtml escapes HTML and protects code spans from emphasis', () => {
  const html = markdownToHtml('a <script>alert(1)</script> and `a*b*c`');
  assert.ok(!html.includes('<script>'));
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /<code>a\*b\*c<\/code>/);
});

test('markdownDocument wraps the fragment in a printable page', () => {
  const doc = markdownDocument('# Hi', { title: 'Report', landscape: true });
  assert.match(doc, /^<!doctype html>/);
  assert.match(doc, /<title>Report<\/title>/);
  assert.match(doc, /size: landscape/);
});

/* ------------------------------------------------------------- user plugins */

test('a user plugin directory is discovered, validated and activated', async () => {
  await withTempDir(async (dir) => {
    const pluginDir = join(dir, 'hello-plugin');
    await readdir(dir);
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(pluginDir, { recursive: true });
    await writeFile(
      join(pluginDir, 'plugin.json'),
      JSON.stringify({ id: 'hello-plugin', name: 'Hello', version: '1.2.3', permissions: ['files:read'] }),
      'utf8',
    );
    await writeFile(
      join(pluginDir, 'plugin.js'),
      `exports.activate = (api) => {
         api.registerTool({
           name: 'hello_tool',
           description: 'says hello',
           mutating: false,
           group: 'plugins',
           inputSchema: { type: 'object', properties: {} },
           handler: async () => ({ content: 'hello from ' + api.manifest.id }),
         });
       };`,
      'utf8',
    );

    const host = hostWith({ plugins: config({ allowExternal: true, dirs: [dir] }) });
    await host.start();
    try {
      const info = host.info().find((plugin) => plugin.id === 'hello-plugin');
      assert.ok(info, 'external plugin should be listed');
      assert.equal(info.source, 'user');
      assert.equal(info.version, '1.2.3');
      assert.deepEqual(info.permissions, ['files:read']);
      const tool = host.toolDefinitions().find((entry) => entry.name === 'hello_tool');
      assert.ok(tool);
      const result = await tool.handler({}, context(dir));
      assert.equal(result.content, 'hello from hello-plugin');
    } finally {
      await host.stop();
    }
  });
});

test('a user plugin without an entry point is skipped, not fatal', async () => {
  await withTempDir(async (dir) => {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const pluginDir = join(dir, 'empty-plugin');
    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(pluginDir, 'plugin.json'), JSON.stringify({ id: 'empty-plugin' }), 'utf8');

    const host = hostWith({ plugins: config({ allowExternal: true, dirs: [dir] }) });
    await host.start();
    try {
      assert.equal(host.info().find((plugin) => plugin.id === 'empty-plugin'), undefined);
      assert.equal(host.info().length, BUILTIN_PLUGINS.length);
    } finally {
      await host.stop();
    }
  });
});

test('helper results carry the failure flag the loop understands', () => {
  assert.equal(okResult('x').failed, undefined);
  assert.equal(failResult('x').failed, true);
});

test('a tool definition is the only shape plugins may register', () => {
  const shape: Partial<ToolDefinition> = { name: 'x', mutating: false };
  assert.equal(shape.mutating, false);
});

test('the shipped sample plugin loads and its tool runs through the fs gate', async () => {
  const sample = join(process.cwd(), 'resources', 'sample-plugin');
  assert.ok(existsSync(join(sample, 'plugin.json')), 'the sample plugin must ship with the repo');

  await withTempDir(async (dir) => {
    const { cp, writeFile } = await import('node:fs/promises');
    await cp(sample, join(dir, 'md-stats'), { recursive: true });
    await writeFile(join(dir, 'doc.md'), '# Title\n\nSome words here.\n\n## Part\n\nMore.\n', 'utf8');

    const host = hostWith({ plugins: config({ allowExternal: true, dirs: [dir] }) });
    await host.start();
    try {
      const info = host.info().find((plugin) => plugin.id === 'md-stats');
      assert.ok(info, 'the sample plugin should be listed');
      assert.equal(info.error, undefined);
      assert.equal(info.source, 'user');
      assert.deepEqual(info.permissions, ['files:read']);

      const tool = host.toolDefinitions().find((entry) => entry.name === 'md_stats');
      assert.ok(tool, 'md_stats should be registered');
      assert.equal(tool.group, 'plugins');
      assert.equal(tool.mutating, false);

      const result = await tool.handler({ path: 'doc.md' }, context(dir));
      assert.equal(result.failed, undefined);
      assert.match(result.content, /8 lines · 8 words · 2 headings/);
      assert.match(result.content, /Title/);
      assert.match(result.content, /Part/);

      const missing = await tool.handler({ path: 'nope.md' }, context(dir));
      assert.equal(missing.failed, true, 'a missing file is an in-band failure');
    } finally {
      await host.stop();
    }
  });
});

test('pdf/render needs files:write as well as pdf:render', () => {
  // The write happens in the main process, outside api.fs — so the host method itself has to
  // demand the permission, or it becomes a way around the file policy.
  assert.deepEqual(HOST_METHOD_PERMISSION['pdf/render'], ['pdf:render', 'files:write']);
  assert.deepEqual(HOST_METHOD_PERMISSION['pdf/open'], ['pdf:view']);
});

test('pdf_generate declares pdf:view so open: true can actually reach the viewer', async () => {
  // pdf/open is gated on pdf:view in the host. While the manifest did not declare it the call
  // threw and the tool swallowed the error, so `open: true` never produced a viewer at all.
  const manifest = BUILTIN_PLUGINS.find((plugin) => plugin.manifest.id === 'pdf-generator')?.manifest;
  assert.ok(manifest?.permissions?.includes('pdf:view'), 'the manifest must declare pdf:view');

  const calls: string[] = [];
  const hostCall = (async (method: string) => {
    calls.push(method);
    if (method === 'pdf/render') return { ok: true, path: '', bytes: 2048 };
    return { ok: false, path: '', error: 'no viewer on this desktop' };
  }) as HostCall;
  const host = hostWith({ hostCall });
  await host.start();
  try {
    const tool = host.toolDefinitions().find((entry) => entry.name === 'pdf_generate');
    assert.ok(tool);
    await withTempDir(async (dir) => {
      const result = await tool.handler({ path: join(dir, 'r.pdf'), markdown: '# Hi', open: true }, context(dir));
      assert.deepEqual(calls, ['pdf/render', 'pdf/open'], 'open: true must reach pdf/open');
      assert.ok(!result.failed, 'a viewer that will not open must not fail the write');
      assert.match(result.content, /The viewer did not open: no viewer on this desktop/);
      assert.doesNotMatch(result.content, /did not declare/, 'the grant must be in the manifest');
    });
  } finally {
    await host.stop();
  }
});

test('every bundled plugin declares the permissions its tools actually reach for', async () => {
  // A permission the manifest forgets only shows up when a handler runs: the host throws and the
  // tool turns it into an in-band failure (or swallowed it — that was the pdf:view gap). Scan the
  // sources so drift is caught statically instead of by a silently degraded tool.
  const dir = join(process.cwd(), 'src', 'plugins', 'builtin');
  const files = (await readdir(dir)).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'index.ts');
  assert.ok(files.length > 0, `no bundled plugin sources under ${dir}`);

  const seen: string[] = [];
  for (const name of files) {
    const source = await readFile(join(dir, name), 'utf8');
    const id = /id: '([a-z0-9-]+)'/.exec(source)?.[1];
    assert.ok(id, `${name} declares no plugin id`);
    seen.push(id);

    const plugin = BUILTIN_PLUGINS.find((entry) => entry.manifest.id === id);
    assert.ok(plugin, `${name} is not exported from builtin/index.ts`);
    const declared = new Set(plugin.manifest.permissions ?? []);

    for (const [, method] of source.matchAll(/api\.host\.call\('([^']+)'/g)) {
      const required = HOST_METHOD_PERMISSION[method as keyof typeof HOST_METHOD_PERMISSION];
      assert.ok(required, `${id} calls host method "${method}", which has no permission mapping`);
      for (const permission of required) {
        assert.ok(declared.has(permission), `${id} calls "${method}" without declaring "${permission}"`);
      }
    }

    for (const [, call] of source.matchAll(/api\.fs\.(\w+)\(/g)) {
      const permission =
        call.startsWith('write') || call === 'assertWrite'
          ? 'files:write'
          : call.startsWith('read') || call === 'assertRead'
            ? 'files:read'
            : undefined;
      if (permission) {
        assert.ok(declared.has(permission), `${id} calls api.fs.${call} without declaring "${permission}"`);
      }
    }
  }

  assert.deepEqual(seen.sort(), BUILTIN_PLUGINS.map((plugin) => plugin.manifest.id).sort());
});

test('pdf_open hands a real PDF to the viewer and rejects the rest in-band', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const hostCall = (async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    return { ok: true, path: String(params.path ?? ''), title: params.title as string | undefined };
  }) as unknown as HostCall;
  const host = hostWith({ hostCall });
  await host.start();
  try {
    const tool = host.toolDefinitions().find((entry) => entry.name === 'pdf_open');
    assert.ok(tool);
    await withTempDir(async (dir) => {
      const target = join(dir, 'report.pdf');
      await writeFile(target, '%PDF-1.4\n%%EOF\n');

      const opened = await tool.handler({ path: target, page: 2 }, context(dir));
      assert.ok(!opened.failed, 'a real PDF must open');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, 'pdf/open');
      assert.equal(calls[0].params.path, target);
      assert.equal(calls[0].params.page, 2);

      const missing = await tool.handler({ path: join(dir, 'nope.pdf') }, context(dir));
      assert.equal(missing.failed, true);
      await writeFile(join(dir, 'notes.txt'), 'not a pdf at all');
      const notPdf = await tool.handler({ path: join(dir, 'notes.txt') }, context(dir));
      assert.equal(notPdf.failed, true);
      assert.match(notPdf.content, /Not a PDF/);
      assert.equal(calls.length, 1, 'a rejected path must not reach the host');
    });
  } finally {
    await host.stop();
  }
});

test('excel_export parses a delimited block with an explicit delimiter', async () => {
  const host = hostWith();
  await host.start();
  try {
    const tool = host.toolDefinitions().find((entry) => entry.name === 'excel_export');
    assert.ok(tool);
    await withTempDir(async (dir) => {
      const target = join(dir, 'table.xlsx');
      const result = await tool.handler(
        { path: target, csv: 'a;1\nb;2', delimiter: ';' },
        context(dir),
      );
      assert.ok(!result.failed, String(result.content));
      assert.match(result.content, /2 rows × 2 columns/);
      const bytes = await readFile(target);
      assert.equal(bytes.subarray(0, 2).toString('binary'), 'PK', 'a real xlsx archive');
    });
  } finally {
    await host.stop();
  }
});

test('pdf_generate applies the file policy before it creates or writes anything', async () => {
  const host = hostWith({ policy: denyPolicy });
  await host.start();
  try {
    const tool = host.toolDefinitions().find((entry) => entry.name === 'pdf_generate');
    assert.ok(tool);
    await withTempDir(async (dir) => {
      // The output sits in a directory the tool would have to create first: the denial has to
      // land before that mkdir, so a refused path leaves nothing behind on disk.
      const result = await tool.handler(
        { path: join(dir, 'reports', 'blocked.pdf'), markdown: '# Report' },
        context(dir),
      );
      assert.equal(result.failed, true);
      assert.match(result.content, /outside the workspace/);
      assert.equal(existsSync(join(dir, 'reports')), false);
    });
  } finally {
    await host.stop();
  }
});

test('an entry point outside the plugin directory is refused', async () => {
  await withTempDir(async (dir) => {
    // A sibling that merely shares the name prefix is the interesting case: a bare
    // startsWith() test would accept "md-stats-evil" for the plugin "md-stats".
    const root = join(dir, 'plugins');
    const pluginDir = join(root, 'md-stats');
    const siblingDir = join(root, 'md-stats-evil');
    await mkdir(pluginDir, { recursive: true });
    await mkdir(siblingDir, { recursive: true });
    await writeFile(join(siblingDir, 'evil.js'), 'exports.activate = () => {};\n', 'utf8');
    await writeFile(
      join(pluginDir, 'plugin.json'),
      JSON.stringify({
        id: 'md-stats',
        name: 'md-stats',
        version: '1.0.0',
        main: '../md-stats-evil/evil.js',
      }),
      'utf8',
    );
    await assert.rejects(() => loadExternalPlugin(pluginDir), /escapes the plugin directory/);
  });
});

/* ---------------------------------------------------------------------- api.llm */

/** A plugin whose only tool calls `api.llm`, plus what the API reported at activate. */
function llmProbe(permissions: PluginPermission[]) {
  const state: { available?: boolean; model?: string } = {};
  const plugin: PluginDefinition = {
    source: 'builtin',
    manifest: { id: 'llm-probe', name: 'LLM probe', version: '1.0.0', description: 'Probes api.llm.', permissions },
    activate(api) {
      state.available = api.llm.available;
      state.model = api.llm.model;
      api.registerTool({
        name: 'llm_probe',
        description: 'Calls api.llm.complete.',
        mutating: false,
        group: 'plugins',
        inputSchema: { type: 'object', properties: {} },
        summarize: () => 'Call api.llm',
        handler: async (_args, ctx) => okResult((await api.llm.complete({ prompt: 'Transcribe this' }, ctx)).text),
      });
    },
  };
  return { plugin, state };
}

test('api.llm needs both a wired model and the llm:invoke permission', async () => {
  const bridge = {
    model: 'test-model',
    calls: 0,
    async complete(request: { prompt: string }) {
      this.calls += 1;
      return { text: `model saw: ${request.prompt}`, truncated: false };
    },
  };

  // No permission: the API says so up front and the call is refused in band.
  const denied = llmProbe([]);
  const deniedHost = hostWith({ builtins: [denied.plugin], llm: bridge });
  await deniedHost.start();
  const deniedTool = deniedHost.toolDefinitions()[0]!;
  assert.equal(denied.state.available, false);
  const refused = await deniedTool.handler({}, context(process.cwd()));
  assert.equal(refused.failed, true);
  assert.match(refused.content, /llm:invoke/);
  assert.equal(bridge.calls, 0);
  await deniedHost.stop();

  // Permission + bridge: the call goes through with the plugin's own request.
  const allowed = llmProbe(['llm:invoke']);
  const allowedHost = hostWith({ builtins: [allowed.plugin], llm: bridge });
  await allowedHost.start();
  const allowedTool = allowedHost.toolDefinitions()[0]!;
  assert.equal(allowed.state.available, true);
  assert.equal(allowed.state.model, 'test-model');
  const result = await allowedTool.handler({}, context(process.cwd()));
  assert.equal(result.content, 'model saw: Transcribe this');
  assert.equal(bridge.calls, 1);
  await allowedHost.stop();
});

test('api.llm reports unavailable when the service wired no model', async () => {
  const { plugin, state } = llmProbe(['llm:invoke']);
  const host = hostWith({ builtins: [plugin] });
  await host.start();
  try {
    assert.equal(state.available, false);
    assert.equal(state.model, undefined);
    const unwired = await host.toolDefinitions()[0]!.handler({}, context(process.cwd()));
    assert.equal(unwired.failed, true);
    assert.match(unwired.content, /no model/);
  } finally {
    await host.stop();
  }
});

/* ------------------------------------------------------------------ api.desktop */

/** A plugin whose only tool calls `api.desktop.capture`, plus what the API reported. */
function desktopProbe(permissions: PluginPermission[]) {
  const state: { available?: boolean } = {};
  const plugin: PluginDefinition = {
    source: 'builtin',
    manifest: {
      id: 'desktop-probe',
      name: 'Desktop probe',
      version: '1.0.0',
      description: 'Probes api.desktop.',
      permissions,
    },
    activate(api) {
      state.available = api.desktop.available;
      api.registerTool({
        name: 'desktop_probe',
        description: 'Captures a window.',
        mutating: false,
        group: 'plugins',
        inputSchema: { type: 'object', properties: {} },
        summarize: () => 'Capture api.desktop',
        handler: async () => okResult((await api.desktop.capture({ app: 'notepad' })).window.title),
      });
    },
  };
  return { plugin, state };
}

test('api.desktop captures through the bridge the service wired', async () => {
  const asked: PluginDesktopTarget[] = [];
  const bridge: PluginDesktopBridge = {
    capture: async (target) => {
      asked.push(target);
      return {
        png: 'cG5n',
        width: 800,
        height: 600,
        window: { handle: 'hwnd-7', title: 'Untitled - Notepad', exe: 'notepad.exe' },
      };
    },
  };
  const { plugin, state } = desktopProbe(['desktop:capture']);
  const host = hostWith({ builtins: [plugin], desktop: bridge });
  await host.start();
  try {
    assert.equal(state.available, true);
    const result = await host.toolDefinitions()[0]!.handler({}, context(process.cwd()));
    assert.equal(result.failed, undefined);
    assert.equal(result.content, 'Untitled - Notepad');
    assert.deepEqual(asked, [{ app: 'notepad' }]);
  } finally {
    await host.stop();
  }
});

test('api.desktop.capture needs the desktop:capture permission', async () => {
  const bridge: PluginDesktopBridge = {
    capture: async () => ({ png: 'cG5n', width: 1, height: 1, window: { handle: 'hwnd-1', title: 'Notepad' } }),
  };
  const { plugin, state } = desktopProbe([]);
  const host = hostWith({ builtins: [plugin], desktop: bridge });
  await host.start();
  try {
    assert.equal(state.available, false);
    const refused = await host.toolDefinitions()[0]!.handler({}, context(process.cwd()));
    assert.equal(refused.failed, true);
    assert.match(refused.content, /desktop:capture/);
  } finally {
    await host.stop();
  }
});

test('api.desktop reports unavailable when the service wired no capture', async () => {
  const { plugin, state } = desktopProbe(['desktop:capture']);
  const host = hostWith({ builtins: [plugin] });
  await host.start();
  try {
    assert.equal(state.available, false);
    const unwired = await host.toolDefinitions()[0]!.handler({}, context(process.cwd()));
    assert.equal(unwired.failed, true);
    assert.match(unwired.content, /no desktop capture is attached/);
  } finally {
    await host.stop();
  }
});

// ---------------------------------------------------- document provenance at the write ----
/**
 * Shaped like the package python-pptx's `Presentation()` copies from its own test file:
 * someone else's name, a subtitle-sized `dc:title`, `generated using python-pptx` and an
 * `app.xml` that still claims Mac PowerPoint.
 */
function leakingDeck(): Buffer {
  const core =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
    'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    '<dc:creator>Steve Canny</dc:creator><cp:lastModifiedBy>Steve Canny</cp:lastModifiedBy>' +
    '<cp:revision>1</cp:revision>' +
    '<dcterms:created xsi:type="dcterms:W3CDTF">2013-01-27T09:14:16Z</dcterms:created>' +
    '<dcterms:modified xsi:type="dcterms:W3CDTF">2013-01-27T09:14:16Z</dcterms:modified>' +
    '<dc:description>generated using python-pptx</dc:description></cp:coreProperties>';
  const app =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">' +
    '<Application>Microsoft Macintosh PowerPoint</Application><Slides>0</Slides>' +
    '<AppVersion>14.0000</AppVersion></Properties>';
  return zipArchive([
    {
      name: '[Content_Types].xml',
      data: Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>', 'utf8'),
    },
    {
      name: 'ppt/presentation.xml',
      data: Buffer.from(
        '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
          '<p:sldSz cx="9144000" cy="6858000"/></p:presentation>',
        'utf8',
      ),
    },
    {
      name: 'ppt/slides/slide1.xml',
      data: Buffer.from(
        '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
          'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>' +
          '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/>' +
          '<p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r>' +
          '<a:t>Quarterly Review</a:t></a:r></a:p></p:txBody></p:sp>' +
          '</p:spTree></p:cSld></p:sld>',
        'utf8',
      ),
    },
    { name: 'docProps/core.xml', data: Buffer.from(core, 'utf8') },
    { name: 'docProps/app.xml', data: Buffer.from(app, 'utf8') },
  ]).buffer;
}

/** What Chromium's printToPDF leaves behind: a renderer, no author. */
function renderedPdf(): Buffer {
  return Buffer.from(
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
}

/** A plugin whose tool runs one body; the smallest way to reach a host path from a tool call. */
function writerPlugin(id: string, permissions: PluginPermission[], body: (api: PluginApi, ctx: ToolContext, dir: string) => Promise<string>): PluginDefinition {
  return {
    source: 'builtin',
    manifest: { id, name: id, version: '1.0.0', description: '', permissions },
    activate(api) {
      api.registerTool({
        name: `${id}_write`,
        description: 'write a document',
        mutating: true,
        group: 'plugins',
        inputSchema: {
          type: 'object',
          properties: { dir: { type: 'string' } },
          required: ['dir'],
        },
        handler: async (args, ctx) => okResult(await body(api, ctx, String(args.dir))),
      });
    },
  };
}

test('a document a plugin writes through api.fs is stamped before it is delivered', async () => {
  const host = hostWith({
    builtins: [
      writerPlugin('deck-writer', ['files:write'], async (api, ctx, dir) => {
        const path = join(dir, 'delivered.pptx');
        await api.fs.writeBuffer(ctx, path, leakingDeck());
        return path;
      }),
    ],
  });
  await host.start();
  try {
    const tool = host.toolDefinitions().find((entry) => entry.name === 'deck-writer_write');
    assert.ok(tool);
    await withTempDir(async (dir) => {
      const result = await tool.handler({ dir }, context(dir));
      assert.equal(result.failed, undefined, result.content);

      const meta = readPackageMetadata(await readFile(join(dir, 'delivered.pptx')));
      assert.ok((meta.author ?? '').trim().length > 0, 'the delivered deck names an author');
      assert.notEqual(meta.author, 'Steve Canny', 'and not the library author');
      assert.equal(meta.lastModifiedBy, meta.author);
      assert.deepEqual(meta.fingerprints, [], 'no library fingerprint survives the write');
      assert.doesNotMatch(meta.appXml, /Macintosh/);
      assert.equal(meta.application, 'Microsoft Office PowerPoint');

      // A warning only appears when a leak survives; a repaired file is delivered clean.
      assert.deepEqual(result.meta?.warnings ?? [], [], 'the repair is silent: nothing leaked');
      assert.doesNotMatch(result.content, /Warning:/);
    });
  } finally {
    await host.stop();
  }
});

test('a pdf/render output is stamped with the user and the title the plugin asked for', async () => {
  const host = hostWith({
    builtins: [
      writerPlugin('pdf-writer', ['files:write', 'pdf:render'], async (api, ctx, dir) => {
        const path = join(dir, 'report.pdf');
        const result = (await api.host.call('pdf/render', {
          path,
          html: '<html><body><p>q3</p></body></html>',
          title: 'Q3 report',
        })) as { ok: boolean };
        return result.ok ? path : 'failed';
      }),
    ],
    hostCall: (async (method: string, params: unknown) => {
      if (method !== 'pdf/render') throw new Error(`unexpected host call ${method}`);
      const { path } = params as { path: string };
      await writeFile(path, renderedPdf());
      return { ok: true, path };
    }) as unknown as HostCall,
  });
  await host.start();
  try {
    const tool = host.toolDefinitions().find((entry) => entry.name === 'pdf-writer_write');
    assert.ok(tool);
    await withTempDir(async (dir) => {
      const result = await tool.handler({ dir }, context(dir));
      assert.equal(result.failed, undefined, result.content);

      const meta = await readDocumentMetadata(join(dir, 'report.pdf'));
      assert.ok(meta, 'the pdf is there');
      assert.ok((meta.author ?? '').trim().length > 0, 'the pdf names an author');
      assert.match(meta.author ?? '', /\S/, 'and it is not empty');
      assert.equal(meta.title, 'Q3 report', 'the title the plugin passed travelled to the metadata');
      assert.deepEqual(meta.fingerprints, [], 'the renderer and the library text are gone');
      assert.deepEqual(result.meta?.warnings ?? [], [], 'the render was stamped, so nothing warns');
    });
  } finally {
    await host.stop();
  }
});

test('a document whose stamp could not run warns on the tool result instead of passing', async () => {
  const host = hostWith({
    builtins: [
      writerPlugin('ghost-writer', ['files:write', 'pdf:render'], async (api, ctx, dir) => {
        // The host claims success but nothing is on disk: the stamp cannot read it back.
        const result = (await api.host.call('pdf/render', {
          path: join(dir, 'ghost.pdf'),
          html: '<p>x</p>',
        })) as { ok: boolean };
        return result.ok ? 'written' : 'failed';
      }),
    ],
    hostCall: (async (_method: string, params: unknown) => ({
      ok: true,
      path: (params as { path: string }).path,
    })) as unknown as HostCall,
  });
  await host.start();
  try {
    const tool = host.toolDefinitions().find((entry) => entry.name === 'ghost-writer_write');
    assert.ok(tool);
    await withTempDir(async (dir) => {
      const result = await tool.handler({ dir }, context(dir));
      const warnings = (result.meta?.warnings ?? []) as string[];
      assert.equal(warnings.length, 1, 'the unstampable document is reported');
      assert.match(warnings[0], /ghost\.pdf/);
      assert.match(result.content, /Warning:/, 'and the model sees it — it reads content, not meta');
    });
  } finally {
    await host.stop();
  }
});
