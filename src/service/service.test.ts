import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { ToolContext } from '../shared/tools';
import type { ToolRegistry } from './tools/registry';
import type { CuaDriverStatus, FsFile, FsListing, McpListResult, McpRemoveResult, PluginInstallResult, SkillAuthorResult, SkillInstallResult, SkillListResult, SkillReadResult, WorkspaceState } from '../shared/protocol';
import { SlateStore } from './slates';

/** A real stdio MCP server with one read-only and one mutating tool. */
const FAKE_MCP_SERVER = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const NEWLINE = String.fromCharCode(10);
const send = (message) => process.stdout.write(JSON.stringify(message) + NEWLINE);
const tools = [
  { name: 'read_note', description: 'Read a note', inputSchema: { type: 'object', properties: { id: { type: 'string' } } }, annotations: { readOnlyHint: true } },
  { name: 'write_note', description: 'Write a note', inputSchema: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } } } },
];
rl.on('line', (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const reply = (result) => send({ jsonrpc: '2.0', id: message.id, result });
  if (message.method === 'initialize') {
    reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1.0.0' } });
  } else if (message.method === 'tools/list') {
    reply({ tools });
  } else if (message.method === 'tools/call') {
    reply({ content: [{ type: 'text', text: 'ok' }] });
  } else {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unknown method' } });
  }
});
`;

/**
 * A minimal stored (uncompressed) ZIP archive.
 *
 * The installer reads the central directory and inflates method 8 entries; tests build
 * archives with method 0 so the CRC a real writer would compute never matters.
 */
function zipOf(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8');
    const nameBytes = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);
    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    locals.push(local, data);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length, 8);
  end.writeUInt16LE(centrals.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/**
 * End-to-end service test: boots the real background service against a throw-away
 * BEECODE_HOME with the mock desktop driver, exposes it over the loopback HTTP
 * transport and drives it with JSON-RPC — exactly what an external client would do.
 */
/** MCP servers connect behind the ready gate, so a test has to wait for the settle. */
async function eventually<T>(
  check: () => Promise<T>,
  ok: (value: T) => boolean,
  ms = 5000,
): Promise<T> {
  const deadline = Date.now() + ms;
  let seen = await check();
  while (!ok(seen) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    seen = await check();
  }
  return seen;
}

test('background service answers JSON-RPC over loopback HTTP', async () => {
  const home = await mkdtemp(join(tmpdir(), 'beecode-home-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });

  // An MCP server and a workspace skill, so the boot path exercises both surfaces.
  const mcpServerPath = join(home, 'fake-mcp.cjs');
  await writeFile(mcpServerPath, FAKE_MCP_SERVER, 'utf8');
  const skillDir = join(workspace, '.beecode', 'skills', 'release');
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, 'SKILL.md'),
    ['---', 'name: release', 'description: Cut a release', '---', '', '# Release', '', 'Tag, build, publish.', ''].join('\n'),
    'utf8',
  );
  await writeFile(
    join(home, 'config.json'),
    JSON.stringify({
      version: 1,
      defaultModelId: 'claude-sonnet',
      desktop: { enabled: true, driver: 'mock', allowInput: true },
      agent: { defaultMode: 'ask', maxSteps: 4, autoApproveTools: [], workingDir: workspace },
      subagents: { enabled: true, maxConcurrent: 2, cliAgents: [] },
      mcpServers: {
        fake: { enabled: true, transport: 'stdio', command: process.execPath, args: [mcpServerPath] },
      },
    }),
    'utf8',
  );

  const previousHome = process.env.BEECODE_HOME;
  process.env.BEECODE_HOME = home;

  const { BeeCodeService } = await import('./service');
  const { startHttpTransport } = await import('./transports/http');

  const service = await BeeCodeService.create({ transport: 'http', version: 'test', workspace });
  const transport = await startHttpTransport(service, { port: 0, token: 'test-token' });

  const rpc = async (method: string, params: unknown = {}) => {
    const res = await fetch(`http://127.0.0.1:${transport.port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return (await res.json()) as { result?: unknown; error?: { message: string } };
  };

  try {
    const health = await rpc('service.health');
    const healthResult = health.result as { ok: boolean; tools: number; desktopDriver: string };
    assert.equal(healthResult.ok, true);
    assert.equal(healthResult.desktopDriver, 'mock');
    assert.ok(healthResult.tools >= 15, `expected the tool catalogue, got ${healthResult.tools}`);

    const tools = (await rpc('tools.list')).result as Array<{ name: string; group: string }>;
    const names = tools.map((t) => t.name);
    for (const expected of ['desktop_launch', 'desktop_ui_tree', 'desktop_type', 'subagent_delegate', 'shell_run']) {
      assert.ok(names.includes(expected), `missing tool ${expected}`);
    }

    // Builtin plugins activate even when config.json has no `plugins` block, so their tools
    // must reach the catalogue the model sees — not only PluginHost.toolDefinitions().
    const pluginTools = tools.filter((tool) => tool.group === 'plugins').map((tool) => tool.name);
    for (const expected of ['pdf_generate', 'pdf_open', 'excel_export']) {
      assert.ok(pluginTools.includes(expected), `missing plugin tool ${expected}`);
    }

    const policy = (await rpc('policy.get')).result as { allowedApps: Array<{ id: string }> };
    assert.ok(policy.allowedApps.some((a) => a.id === 'notepad'));

    // MCP: the configured server is connected, its tools are exposed as
    // mcp__<server>__<tool>, and only the ones without readOnlyHint need approval.
    const mcp = await eventually(
      async () => (await rpc('mcp.list')).result as McpListResult,
      (list) => list.servers[0]?.state === 'connected',
    );
    assert.equal(mcp.servers.length, 1);
    assert.equal(mcp.servers[0].state, 'connected');
    const mcpTools = new Map(mcp.servers[0].tools.map((tool) => [tool.tool, tool.mutating]));
    assert.deepEqual([...mcpTools.keys()].sort(), ['mcp__fake__read_note', 'mcp__fake__write_note']);
    assert.equal(mcpTools.get('mcp__fake__read_note'), false);
    assert.equal(mcpTools.get('mcp__fake__write_note'), true);

    // Skills: the workspace playbook is listed and its body is loaded on demand.
    const listed = (await rpc('skill.list', { cwd: workspace })).result as SkillListResult;
    assert.deepEqual(
      listed.skills.map((skill) => skill.name),
      ['release'],
    );
    assert.equal(listed.skills[0].source, 'project');
    const detail = (await rpc('skill.read', { name: 'release', cwd: workspace })).result as SkillReadResult;
    assert.match(detail.content, /^# Release/);
    assert.match(detail.content, /Tag, build, publish\./);

    // Authoring from the renderer: it sends the markdown, the service picks the file. A project
    // skill is rewritten in the workspace and the answer already carries the re-scanned list.
    const authored = (
      await rpc('skill.author', {
        name: 'release',
        body: '# Release\n\nTag, build, publish and announce.',
        description: 'Cut and announce a release',
        cwd: workspace,
      })
    ).result as SkillAuthorResult;
    assert.equal(authored.created, false);
    assert.equal(authored.skill.source, 'project');
    assert.equal(authored.skill.path, join(workspace, '.beecode', 'skills', 'release', 'SKILL.md'));
    assert.equal(authored.skill.description, 'Cut and announce a release');
    assert.deepEqual(
      authored.skills.map((skill) => skill.name),
      ['release'],
    );
    assert.match(await readFile(authored.skill.path, 'utf8'), /^---\nname: release\n/);
    const reread = (await rpc('skill.read', { name: 'release', cwd: workspace })).result as SkillReadResult;
    assert.match(reread.content, /announce/);

    // Skills drag-and-drop: a dropped SKILL.md installs as a user skill, and a ZIP installs
    // every folder inside it that carries a SKILL.md — scripts included.
    const fromFile = (
      await rpc('skill.install', {
        fileName: 'deploy.md',
        text: '---\nname: deploy\ndescription: Ship it\n---\n\n# Deploy\n\nTag, build, publish.\n',
      })
    ).result as SkillInstallResult;
    assert.deepEqual(fromFile.installed, ['deploy']);
    assert.ok(
      fromFile.skills.some((skill) => skill.name === 'deploy' && skill.source === 'user'),
      'the installed skill is listed without a reload',
    );

    const archive = zipOf({
      'pack/SKILL.md': '---\nname: pack\ndescription: Bundle it\n---\n\n# Pack\n',
      'pack/scripts/run.sh': '#!/bin/sh\necho pack\n',
      'README.md': 'not a skill',
    });
    const fromZip = (
      await rpc('skill.install', { fileName: 'pack.zip', base64: archive.toString('base64') })
    ).result as SkillInstallResult;
    assert.deepEqual(fromZip.installed, ['pack']);
    assert.equal(
      await readFile(join(home, 'skills', 'pack', 'scripts', 'run.sh'), 'utf8'),
      '#!/bin/sh\necho pack\n',
      'the files next to the SKILL.md are installed with it',
    );

    const notAZip = await rpc('skill.install', { fileName: 'broken.zip', base64: 'bm90IGEgemlw' });
    assert.ok(notAZip.error, 'a corrupt archive is refused instead of half installed');

    // Installing from a URL: the service downloads the artifact itself, so a link behaves
    // exactly like a dropped file — and a URL it refuses to fetch fails up front.
    const served = createServer((request, response) => {
      if (request.url === '/remote/SKILL.md') {
        response.setHeader('content-type', 'text/markdown');
        response.end('---\nname: from-url\ndescription: Installed from a URL.\n---\nFetch it.');
        return;
      }
      if (request.url === '/remote/pack.zip') {
        response.setHeader('content-type', 'application/zip');
        response.end(zipOf({ 'pack/SKILL.md': '---\nname: url-pack\ndescription: Zip from a URL.\n---\nUnpack me.' }));
        return;
      }
      response.statusCode = 404;
      response.end('missing');
    });
    await new Promise<void>((resolve) => served.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + (served.address() as AddressInfo).port;
    try {
      const fromUrl = (await rpc('skill.install', { url: origin + '/remote/SKILL.md' })).result as SkillInstallResult;
      assert.deepEqual(fromUrl.installed, ['from-url']);
      assert.match(
        await readFile(join(home, 'skills', 'from-url', 'SKILL.md'), 'utf8'),
        /Fetch it/,
      );
      const zipFromUrl = (await rpc('skill.install', { url: origin + '/remote/pack.zip' })).result as SkillInstallResult;
      assert.deepEqual(zipFromUrl.installed, ['url-pack']);

      const plainHttp = await rpc('skill.install', { url: 'http://example.com/SKILL.md' });
      assert.match(plainHttp.error?.message ?? '', /only https/);
      const missing = await rpc('skill.install', { url: origin + '/remote/nope.md' });
      assert.match(missing.error?.message ?? '', /HTTP 404/);
    } finally {
      await new Promise<void>((resolve) => served.close(() => resolve()));
    }

    // Installing from a pasted install line: `npx skills add owner/repo@slug` names a repo, not
    // a file, so the service reads repo and skill out of the line and walks the gallery
    // resolver's SKILL.md candidates in order â€” the order the gallery's own button uses.
    const github = createServer((request, response) => {
      if (request.url === '/gh/skills/from-cli/SKILL.md') {
        response.setHeader('content-type', 'text/markdown');
        response.end('---\nname: from-cli\ndescription: Installed from an npx line.\n---\nRun it.');
        return;
      }
      response.statusCode = 404;
      response.end('missing');
    });
    await new Promise<void>((resolve) => github.listen(0, '127.0.0.1', resolve));
    const ghOrigin = 'http://127.0.0.1:' + (github.address() as AddressInfo).port;
    const realFetch = globalThis.fetch;
    const rawPrefix = 'https://raw.githubusercontent.com/owner/repo/HEAD/';
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return realFetch(url.startsWith(rawPrefix) ? ghOrigin + '/gh/' + url.slice(rawPrefix.length) : url, init);
    }) as typeof fetch;
    try {
      const fromCommand = (await rpc('skill.install', { command: 'npx skills add owner/repo@from-cli' }))
        .result as SkillInstallResult;
      assert.deepEqual(fromCommand.installed, ['from-cli']);
      assert.match(await readFile(join(home, 'skills', 'from-cli', 'SKILL.md'), 'utf8'), /Run it/);

      const notALine = await rpc('skill.install', { command: 'npm install left-pad' });
      assert.match(notALine.error?.message ?? '', /npx skills add/);
      const nowhere = await rpc('skill.install', { command: 'npx skills add owner/repo@missing' });
      assert.match(nowhere.error?.message ?? '', /no installable SKILL\.md in owner\/repo/);
    } finally {
      globalThis.fetch = realFetch;
      await new Promise<void>((resolve) => github.close(() => resolve()));
    }
    // Workspace explorer: the renderer gets the tree from the service, so the listing has to
    // describe folders and files and every path has to stay inside the roots.
    await writeFile(join(workspace, 'notes.txt'), 'hello explorer', 'utf8');
    await mkdir(join(workspace, 'nested'), { recursive: true });
    const listing = (await rpc('fs.list', { path: '.' })).result as FsListing;
    const entries = new Map(listing.entries.map((entry) => [entry.name, entry]));
    assert.equal(entries.get('notes.txt')?.dir, false);
    assert.equal(entries.get('notes.txt')?.size, 14);
    assert.equal(entries.get('nested')?.dir, true);
    assert.equal(listing.parent, undefined, 'the root has no parent to walk up to');

    const preview = (await rpc('fs.read', { path: 'notes.txt' })).result as FsFile;
    assert.equal(preview.name, 'notes.txt');
    assert.equal(preview.truncated, false);
    assert.match(preview.text ?? '', /hello explorer/);

    const escaped = await rpc('fs.list', { path: '../..' });
    assert.match(escaped.error?.message ?? '', /outside the workspace/);
    const escapedRead = await rpc('fs.read', { path: '../../etc/passwd' });
    assert.match(escapedRead.error?.message ?? '', /outside the workspace/);

    // Shared knowledge folders: readable from the explorer, never writable by the agent, and
    // only the user puts content in (attach, create a subfolder, copy a workspace file in).
    const shelf = join(home, 'knowledge');
    await mkdir(shelf, { recursive: true });
    const attached = (await rpc('knowledge.add', { path: shelf })).result as WorkspaceState;
    assert.equal(attached.knowledge.length, 1);
    assert.equal(attached.knowledge[0].path, shelf);
    assert.equal(attached.knowledge[0].label, 'knowledge');

    // A knowledge folder is browsable although it lives outside the workspace root, while a
    // folder that is neither workspace nor knowledge stays refused.
    const shelfListing = (await rpc('fs.list', { path: shelf })).result as FsListing;
    assert.equal(shelfListing.path, shelf);
    const outsideListing = await rpc('fs.list', { path: home });
    assert.match(outsideListing.error?.message ?? '', /outside the workspace/);

    const made = (await rpc('knowledge.mkdir', { path: shelf, name: 'inbox' })).result as {
      path: string;
    };
    assert.equal(made.path, join(shelf, 'inbox'));

    const copied = (
      await rpc('knowledge.copy', { from: join(workspace, 'notes.txt'), to: made.path })
    ).result as { path: string };
    assert.equal(copied.path, join(made.path, 'notes.txt'));
    const copiedFile = (await rpc('fs.read', { path: copied.path })).result as FsFile;
    assert.match(copiedFile.text ?? '', /hello explorer/);

    // Copies refuse to clobber, and a knowledge folder never feeds another one.
    const again = await rpc('knowledge.copy', { from: join(workspace, 'notes.txt'), to: made.path });
    assert.match(again.error?.message ?? '', /already exists/);
    const sideways = await rpc('knowledge.copy', { from: copied.path, to: shelf });
    assert.match(sideways.error?.message ?? '', /already inside a knowledge folder/);

    // Subfolders only exist inside a knowledge folder.
    const strayMkdir = await rpc('knowledge.mkdir', { path: workspace, name: 'nope' });
    assert.match(strayMkdir.error?.message ?? '', /not inside a knowledge folder/);

    // Detaching stops the read grant: the folder is outside the workspace again.
    const detached = (await rpc('knowledge.remove', { path: shelf })).result as WorkspaceState;
    assert.equal(detached.knowledge.length, 0);
    const blocked = await rpc('fs.list', { path: shelf });
    assert.match(blocked.error?.message ?? '', /outside the workspace/);

    // A SharePoint library mirrors through Graph, so it refuses to start without a credential
    // that can produce a token — and says which credential would.
    const noWallet = await rpc('knowledge.addSource', {
      kind: 'sharepoint',
      url: 'https://contoso.sharepoint.com/sites/team/Shared Documents',
    });
    assert.match(noWallet.error?.message ?? '', /create one in Settings/);
    const listUrl = await rpc('knowledge.addSource', {
      kind: 'sharepoint',
      url: 'https://contoso.sharepoint.com/sites/team/Lists/Tasks/AllItems.aspx',
    });
    assert.match(listUrl.error?.message ?? '', /SharePoint list, not a document library/);

    // Remote sources: a URL is mirrored into beeCode's own cache, then readable like any other
    // knowledge folder, and the entry keeps where it came from.
    const pages = createServer((request, response) => {
      if (request.url === '/guide.html') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end('<html><head><title>Guide</title></head><body><h1>Deploy</h1></body></html>');
        return;
      }
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('missing');
    });
    await new Promise<void>((resolve) => pages.listen(0, '127.0.0.1', resolve));
    const pagesUrl = `http://127.0.0.1:${(pages.address() as AddressInfo).port}`;
    const closePages = () => new Promise<void>((resolve) => pages.close(() => resolve()));
    try {
      const mirrored = (
        await rpc('knowledge.addSource', {
          kind: 'url',
          url: `${pagesUrl}/guide.html`,
          label: 'Guide page',
        })
      ).result as WorkspaceState;
      assert.equal(mirrored.knowledge.length, 1);
      const mirror = mirrored.knowledge[0];
      assert.equal(mirror.label, 'Guide page');
      assert.equal(mirror.source?.kind, 'url');
      assert.equal(mirror.source?.url, `${pagesUrl}/guide.html`);
      assert.match(mirror.path, /knowledge-cache/, 'the mirror lives in the cache, not at the source');
      assert.ok(mirror.syncedAt);

      const mirroredFile = (await rpc('fs.read', { path: join(mirror.path, 'guide.md') })).result as FsFile;
      assert.match(mirroredFile.text ?? '', /# Deploy/);

      // A mirror is beeCode's copy: creating content inside it would vanish on the next sync.
      const insideMirror = await rpc('knowledge.mkdir', { path: mirror.path, name: 'draft' });
      assert.match(insideMirror.error?.message ?? '', /replaced on the next sync/);

      const synced = (await rpc('knowledge.sync', { path: mirror.path })).result as WorkspaceState;
      assert.equal(synced.knowledge[0].syncError, undefined);

      // An unreachable source records the failure and keeps the last good snapshot.
      await closePages();
      const failed = (await rpc('knowledge.sync', { path: mirror.path })).result as WorkspaceState;
      assert.ok(failed.knowledge[0].syncError, 'the failure is reported on the entry');
      const stillThere = (await rpc('fs.read', { path: join(mirror.path, 'guide.md') })).result as FsFile;
      assert.match(stillThere.text ?? '', /# Deploy/);

      // Detaching a mirror deletes the copy beeCode made and nothing else.
      const removedMirror = (await rpc('knowledge.remove', { path: mirror.path })).result as WorkspaceState;
      assert.equal(removedMirror.knowledge.length, 0);
      const gone = await rpc('fs.list', { path: mirror.path });
      assert.ok(gone.error, 'the mirror is gone from disk');
    } finally {
      await closePages();
    }

    // Config editing: the integrations panel writes mcpServers through config.set, so a
    // saved edit has to reconnect right there and the tool catalogue has to follow.
    const config = (await rpc('config.get')).result as Record<string, unknown> & {
      mcpServers: Record<string, unknown>;
    };
    const saved = await rpc('config.set', {
      config: {
        ...config,
        mcpServers: {
          ...config.mcpServers,
          second: { enabled: true, transport: 'stdio', command: process.execPath, args: [mcpServerPath] },
          broken: { enabled: true, transport: 'stdio', command: join(home, 'missing-binary'), args: [] },
        },
      },
    });
    assert.equal(saved.error, undefined, saved.error?.message);
    const afterAdd = (await rpc('mcp.list')).result as McpListResult;
    assert.deepEqual(
      afterAdd.servers.map((server) => server.name).sort(),
      ['broken', 'fake', 'second'],
    );
    assert.equal(afterAdd.servers.find((server) => server.name === 'second')?.state, 'connected');
    // A server that cannot be spawned is reported in its status — never fatal to the save.
    assert.equal(afterAdd.servers.find((server) => server.name === 'broken')?.state, 'error');
    const afterAddTools = ((await rpc('tools.list')).result as Array<{ name: string }>).map(
      (tool) => tool.name,
    );
    assert.ok(afterAddTools.includes('mcp__second__read_note'), 'registry rebuilt with the new server');
    // A rebuild (config change, MCP or plugin reload) must not lose the plugin tools: the
    // core names are reserved for the host, so a plugin tool never reserves its own name.
    assert.ok(afterAddTools.includes('pdf_generate'), 'plugin tools survive a registry rebuild');
    assert.ok(!afterAddTools.includes('mcp__broken__read_note'));

    // Removing it again drops the connection *and* the tools it contributed.
    await rpc('config.set', { config: { ...config, mcpServers: config.mcpServers } });
    const afterRemove = (await rpc('mcp.list')).result as McpListResult;
    assert.deepEqual(
      afterRemove.servers.map((server) => server.name),
      ['fake'],
    );
    const afterRemoveTools = ((await rpc('tools.list')).result as Array<{ name: string }>).map(
      (tool) => tool.name,
    );
    assert.ok(!afterRemoveTools.includes('mcp__second__read_note'), 'removed server tools dropped');
    assert.ok(afterRemoveTools.includes('mcp__fake__read_note'), 'untouched server kept its tools');

    // mcp.remove is the panel's Remove: it drops the definition, stops the child and rebuilds the
    // registry, so a server added from the wizard can go away without editing config.json by hand.
    const readded = await rpc('config.set', {
      config: {
        ...config,
        mcpServers: {
          ...config.mcpServers,
          second: { enabled: true, transport: 'stdio', command: process.execPath, args: [mcpServerPath] },
        },
      },
    });
    assert.equal(readded.error, undefined, readded.error?.message);
    const dropped = (await rpc('mcp.remove', { name: 'second' })).result as McpRemoveResult;
    assert.equal(dropped.removed, 'second');
    assert.deepEqual(
      dropped.servers.map((server) => server.name),
      ['fake'],
    );
    const persisted = (await rpc('config.get')).result as { mcpServers: Record<string, unknown> };
    assert.ok(!('second' in persisted.mcpServers), 'definition is gone from config.json');
    const ghost = await rpc('mcp.remove', { name: 'second' });
    assert.match(ghost.error?.message ?? '', /no MCP server named "second"/);

    // Per-tool switches (Settings → Tools): the name stays registered so the panel can list it
    // as off, but it stops being advertised to the model and refuses to run.
    const switchedOn = { ...config, tools: { disabled: ['shell_run', 'fs_write', 'ghost_tool'] } };
    const switchSave = await rpc('config.set', { config: switchedOn });
    assert.equal(switchSave.error, undefined, switchSave.error?.message);
    const switched = (await rpc('tools.list')).result as Array<{ name: string; enabled: boolean }>;
    assert.equal(switched.find((tool) => tool.name === 'shell_run')?.enabled, false);
    assert.equal(switched.find((tool) => tool.name === 'fs_write')?.enabled, false);
    assert.equal(switched.find((tool) => tool.name === 'fs_read')?.enabled, true);
    assert.equal(
      switched.filter((tool) => tool.enabled === false).length,
      2,
      'only the tools actually listed are off',
    );
    // An unknown name is kept: it can be a plugin or MCP tool that is merely not installed
    // right now, so dropping it on save would silently lose the user's choice.
    const savedTools = ((await rpc('config.get')).result as { tools: { disabled: string[] } }).tools;
    assert.deepEqual(savedTools.disabled, ['fs_write', 'ghost_tool', 'shell_run']);
    await rpc('config.set', { config: { ...config, tools: { disabled: [] } } });
    const restored = (await rpc('tools.list')).result as Array<{ enabled: boolean }>;
    assert.ok(restored.every((tool) => tool.enabled), 'clearing the list turns every tool back on');

    // Media (docs/media.md) is opt-in per capability, and the tool catalogue is where that
    // gate shows: a capability that is off registers nothing, and one that is on only once
    // its preset still resolves. Rebuilding on config.set makes the round trip work.
    const mediaBase = (await rpc('config.get')).result as {
      models: Array<Record<string, unknown>>;
    };
    const mediaBefore = (await rpc('tools.list')).result as Array<{ name: string }>;
    assert.ok(
      !mediaBefore.some((tool) => tool.name.startsWith('media_')),
      'no media tool is offered while every capability is off',
    );
    const mediaPreset = {
      id: 'media-preset',
      label: 'Media preset',
      provider: 'openai',
      model: 'gpt-4o-mini',
    };
    const mediaOn = {
      ...mediaBase,
      models: [...mediaBase.models, mediaPreset],
      media: {
        asr: { enabled: true, presetId: mediaPreset.id },
        tts: { enabled: true, presetId: 'ghost-preset' },
        image: { enabled: false },
        video: { enabled: false },
      },
    };
    const mediaSave = await rpc('config.set', { config: mediaOn });
    assert.equal(mediaSave.error, undefined, mediaSave.error?.message);
    const withMedia = (await rpc('tools.list')).result as Array<{ name: string; group: string }>;
    assert.deepEqual(
      withMedia.filter((tool) => tool.name.startsWith('media_')).map((tool) => `${tool.group}:${tool.name}`),
      ['media:media_transcribe'],
      'speech to text is on and its preset resolves; a dangling preset registers nothing',
    );
    const mediaOff = await rpc('config.set', {
      config: { ...mediaOn, media: { ...mediaOn.media, asr: { enabled: false } } },
    });
    assert.equal(mediaOff.error, undefined, mediaOff.error?.message);
    const afterMediaOff = (await rpc('tools.list')).result as Array<{ name: string }>;
    assert.ok(
      !afterMediaOff.some((tool) => tool.name.startsWith('media_')),
      'turning the capability back off removes the tool again',
    );

    const created = (await rpc('session.create', { title: 'e2e' })).result as { id: string; mode: string };
    assert.ok(created.id.startsWith('s_'));
    assert.equal(created.mode, 'ask');

    // Per-session working directory: a session can be moved to another folder, a bogus one is rejected.
    const otherDir = join(home, 'other-project');
    await mkdir(otherDir, { recursive: true });
    const moved = (await rpc('session.setCwd', { sessionId: created.id, cwd: otherDir })).result as { cwd: string };
    assert.equal(moved.cwd, otherDir);
    const movedSnapshot = (await rpc('session.get', { sessionId: created.id })).result as { cwd: string };
    assert.equal(movedSnapshot.cwd, otherDir);
    const bogus = await rpc('session.setCwd', { sessionId: created.id, cwd: join(home, 'does-not-exist') });
    assert.ok(bogus.error, 'a missing working directory must be rejected');

    // A slate lives in its session's folder, which is outside the workspace roots once the
    // session moved there. Packaging and promoting must trust that folder the way the file
    // tools already do, or the session could write its slate but never export it.
    const relocated = await new SlateStore().create({
      cwd: otherDir,
      sessionId: created.id,
      title: 'Relocated slate',
      kind: 'markdown',
      content: '# Relocated\n',
    });
    const packedAway = await rpc('slate.package', { sessionId: created.id, id: relocated.id });
    assert.equal(packedAway.error, undefined, packedAway.error?.message);
    const promotedAway = await rpc('slate.promote', { sessionId: created.id, id: relocated.id });
    assert.equal(promotedAway.error, undefined, promotedAway.error?.message);

    // Forking branches the conversation: a new session carrying the parent's transcript,
    // titled after it and pointing back at it — which is what threads it under the parent.
    const forked = (await rpc('session.fork', { sessionId: created.id })).result as {
      id: string;
      title: string;
      forkOf?: string;
    };
    assert.notEqual(forked.id, created.id);
    assert.equal(forked.forkOf, created.id);
    assert.equal(forked.title, 'e2e (fork)');
    const secondFork = (await rpc('session.fork', { sessionId: created.id })).result as {
      id: string;
      title: string;
    };
    assert.equal(secondFork.title, 'e2e (fork 2)', 'a second fork of one session is numbered');
    assert.equal((await rpc('session.delete', { sessionId: forked.id })).error, undefined);
    assert.equal((await rpc('session.delete', { sessionId: secondFork.id })).error, undefined);

    const sessions = (await rpc('session.list')).result as Array<{ id: string; slates?: number }>;
    assert.ok(sessions.some((s) => s.id === created.id));
    // The rail marks a row that has slates, so every row carries a count even when it is 0.
    assert.equal(
      typeof sessions.find((s) => s.id === created.id)?.slates,
      'number',
      'session.list answers a slate count per session',
    );

    const agents = (await rpc('agents.list')).result as Array<{ id: string; available: boolean }>;
    const internal = agents.find((a) => a.id === 'internal');
    assert.equal(internal?.available, true, 'internal subagent runner must be wired');

    // `pi` is a preset, so Settings can offer it instead of the user typing the command.
    const catalogue = (await rpc('agents.detect', { probe: false })).result as {
      agents: Array<{ id: string; enabled: boolean }>;
    };
    assert.ok(catalogue.agents.some((agent) => agent.id === 'pi'), 'pi must be a listed preset');

    // A custom command that is switched off stays in the config as `enabled: false`;
    // the UI used to drop it, which deleted the command on the next unrelated save.
    const savedAgents = (await rpc('agents.save', {
      agents: [
        { id: 'mine', label: 'mine', command: 'my-agent', args: [], enabled: false, custom: true },
      ],
    })).result as { agents: Array<{ id: string; enabled: boolean }> };
    const mine = savedAgents.agents.find((agent) => agent.id === 'mine');
    assert.equal(mine?.enabled, false, 'a disabled custom command must survive a save');

// Plugin install: one step from a folder on disk to a loaded plugin. The service copies
    // it under the plugin root, switches external plugins on when they were off and lists
    // the result, so nobody has to hand-place files and reload the host.
    const pluginSource = join(home, 'drop-hello');
    await mkdir(pluginSource, { recursive: true });
    await writeFile(
      join(pluginSource, 'plugin.json'),
      JSON.stringify({ id: 'hello-plugin', name: 'Hello', version: '1.2.3', description: 'Says hello' }),
      'utf8',
    );
    await writeFile(join(pluginSource, 'index.js'), 'exports.activate = () => {};', 'utf8');
    const pluginInstalled = (await rpc('plugin.install', { paths: [pluginSource] })).result as PluginInstallResult;
    assert.deepEqual(pluginInstalled.installed, ['hello-plugin']);
    assert.deepEqual(pluginInstalled.skipped, []);
    assert.equal(
      pluginInstalled.allowExternal,
      true,
      'installing an external plugin turns plugins.allowExternal on',
    );
    const listedPlugin = pluginInstalled.plugins.find((plugin) => plugin.id === 'hello-plugin');
    assert.ok(listedPlugin, 'the installed plugin is listed straight away');
    assert.equal(listedPlugin.source, 'user');
    assert.match(
      await readFile(join(home, 'plugins', 'hello-plugin', 'plugin.json'), 'utf8'),
      /hello-plugin/,
      'the plugin lands under the default plugin root',
    );

    // A folder without a manifest is refused by path, and the refusal does not abort the
    // rest of the same drop.
    const bareDrop = join(home, 'drop-bare');
    await mkdir(bareDrop, { recursive: true });
    const refusedDrop = (await rpc('plugin.install', { paths: [bareDrop, pluginSource] }))
      .result as PluginInstallResult;
    assert.deepEqual(refusedDrop.installed, ['hello-plugin']);
    assert.equal(refusedDrop.skipped.length, 1);
    assert.match(refusedDrop.skipped[0].reason, /no plugin\.json/);
    const noSources = await rpc('plugin.install', { paths: [] });
    assert.ok(noSources.error, 'plugin.install without a source must fail');

    // Skill deletion: the whole skill folder goes, sidecar files included, and a name that
    // is no longer on disk is refused instead of being reported as deleted.
    const doomed = join(workspace, '.beecode', 'skills', 'scratch');
    await mkdir(doomed, { recursive: true });
    await writeFile(
      join(doomed, 'SKILL.md'),
      ['---', 'name: scratch', 'description: Temporary playbook', '---', '', '# Scratch', ''].join('\n'),
      'utf8',
    );
    await writeFile(join(doomed, 'notes.txt'), 'sidecar', 'utf8');
    await rpc('skill.reload', { cwd: workspace });
    const deleted = (await rpc('skill.remove', { name: 'scratch', cwd: workspace })).result as SkillListResult & {
      removed: string;
    };
    assert.equal(deleted.removed, doomed);
    assert.ok(!deleted.skills.some((skill) => skill.name === 'scratch'), 'the deleted skill left the listing');
    await assert.rejects(readFile(join(doomed, 'notes.txt'), 'utf8'), 'the sidecar file goes with the skill');
    const deleteAgain = await rpc('skill.remove', { name: 'scratch', cwd: workspace });
    assert.ok(deleteAgain.error, 'removing a skill that is already gone must fail');

    const unknown = await rpc('session.explode');
    assert.match(unknown.error?.message ?? '', /unknown method/);

    const unauthorized = await fetch(`http://127.0.0.1:${transport.port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'service.health', params: {} }),
    });
    assert.equal(unauthorized.status, 401);
  } finally {
    await transport.close();
    await service.shutdown();
    if (previousHome === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previousHome;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a pinned agent working directory survives a workspace switch', async () => {
  const home = await mkdtemp(join(tmpdir(), 'beecode-pin-home-'));
  const pinned = join(home, 'pinned');
  const first = join(home, 'first');
  const second = join(home, 'second');
  for (const dir of [pinned, first, second]) await mkdir(dir, { recursive: true });

  // A skill in each folder, so `skill.list` says which folder was scanned.
  const folders: Array<[string, string]> = [
    [pinned, 'pinned-skill'],
    [second, 'second-skill'],
  ];
  for (const [dir, name] of folders) {
    const skillDir = join(dir, '.beecode', 'skills', name);
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, 'SKILL.md'),
      ['---', `name: ${name}`, `description: ${name}`, '---', '', `# ${name}`, ''].join('\n'),
      'utf8',
    );
  }

  await writeFile(
    join(home, 'config.json'),
    JSON.stringify({
      version: 1,
      defaultModelId: 'claude-sonnet',
      desktop: { enabled: false, driver: 'mock' },
      workspace: { root: first, recent: [] },
      agent: { defaultMode: 'ask', maxSteps: 4, autoApproveTools: [], workingDir: pinned },
    }),
    'utf8',
  );

  const previousHome = process.env.BEECODE_HOME;
  process.env.BEECODE_HOME = home;
  const { BeeCodeService } = await import('./service');
  // No `workspace` option: passing one overwrites the workingDir this test is about.
  const service = await BeeCodeService.create({ transport: 'http', version: 'test' });
  try {
    const moved = (await service.handle('workspace.set', { path: second })) as WorkspaceState;
    assert.equal(moved.root, second);

    // An explicit agent.workingDir is the user's choice: the switch must not drag it along.
    const config = (await service.handle('config.get', {})) as { agent: { workingDir: string } };
    assert.equal(config.agent.workingDir, pinned);

    // ...and the skills that count are the pinned folder's, not the new root's.
    const listed = (await service.handle('skill.list', {})) as SkillListResult;
    assert.deepEqual(listed.skills.map((skill) => skill.name), ['pinned-skill']);
  } finally {
    await service.shutdown();
    if (previousHome === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previousHome;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a session folder outside the live workspace can be walked up and is browsable', async () => {
  const home = await mkdtemp(join(tmpdir(), 'beecode-scoped-home-'));
  // The folder the session is created in, and the workspace the app moves to afterwards.
  const sessionRoot = join(home, 'voice-samples');
  const movedTo = join(home, 'elsewhere');
  for (const dir of [join(sessionRoot, 'fixed'), movedTo]) await mkdir(dir, { recursive: true });

  const previousHome = process.env.BEECODE_HOME;
  process.env.BEECODE_HOME = home;
  const { BeeCodeService } = await import('./service');
  const service = await BeeCodeService.create({
    transport: 'http',
    version: 'test',
    workspace: sessionRoot,
  });
  try {
    const session = (await service.handle('session.create', { title: 'scoped' })) as {
      id: string;
      workspace: string;
    };
    assert.equal(session.workspace, sessionRoot, 'a session belongs to the folder it was created in');

    // Switching the workspace leaves the session where it was, so the Files tab — which follows
    // the session — now lists a folder the live workspace does not cover.
    await service.handle('workspace.set', { path: movedTo });

    const top = (await service.handle('fs.list', {
      sessionId: session.id,
      path: '.',
    })) as FsListing;
    assert.equal(top.path, sessionRoot);
    assert.equal(top.parent, undefined, 'the session folder is the top of its own tree');

    // A folder below it can still be walked back up, or the panel is a one-way trip downwards.
    const deep = (await service.handle('fs.list', {
      sessionId: session.id,
      path: join(sessionRoot, 'fixed'),
    })) as FsListing;
    assert.equal(deep.parent, sessionRoot);

    // ...but the walk stops at the root the session belongs to.
    await assert.rejects(
      () => service.handle('fs.list', { sessionId: session.id, path: '..' }),
      /outside the workspace/,
    );

    // The host asks the service for the same folders before it serves a file to a viewer or
    // opens Explorer: without them the session folder can neither play media nor be revealed.
    const browsable = (await service.handle('workspace.browseRoots', {})) as { roots: string[] };
    assert.ok(browsable.roots.includes(resolve(sessionRoot)), 'browseRoots names the session folder');
    assert.ok(browsable.roots.includes(resolve(movedTo)), 'browseRoots names the live workspace');
  } finally {
    await service.shutdown();
    if (previousHome === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previousHome;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a sharepoint sign-in files a Microsoft 365 wallet entry the user never has to fill in', async () => {
  const home = await mkdtemp(join(tmpdir(), 'beecode-ms-'));
  const previousHome = process.env.BEECODE_HOME;
  process.env.BEECODE_HOME = home;
  const { BeeCodeService } = await import('./service');
  // Answers both legs of the OAuth device code flow: the code request and the token exchange.
  const fetch = async (url: string) => {
    const body = url.endsWith('/devicecode')
      ? {
          device_code: 'device-secret',
          user_code: 'WXYZ-9876',
          verification_uri: 'https://microsoft.com/devicelogin',
          expires_in: 900,
        }
      : { access_token: 'graph-token', refresh_token: 'refresh-token', expires_in: 3600 };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const service = await BeeCodeService.create({ transport: 'http', version: 'test', fetch: fetch as never });
  try {
    const prompt = (await service.handle('sharepoint.signInStart', {})) as {
      flowId: string;
      userCode: string;
      verificationUri: string;
    };
    assert.equal(prompt.userCode, 'WXYZ-9876');
    assert.equal(prompt.verificationUri, 'https://microsoft.com/devicelogin');

    const done = (await service.handle('sharepoint.signInPoll', { flowId: prompt.flowId })) as {
      status: string;
      id?: string;
      entries?: Array<{ id: string; kind: string; settings: Record<string, string>; secretNames: string[] }>;
    };
    assert.equal(done.status, 'done');
    const entry = (done.entries ?? []).find((candidate) => candidate.id === done.id);
    assert.equal(entry?.kind, 'sharepoint');
    // Exactly the shape the SharePoint mirror reads — the user saw none of it.
    assert.equal(entry?.settings.mode, 'graph');
    assert.equal(entry?.settings.tenantId, 'organizations');
    assert.deepEqual([...(entry?.secretNames ?? [])].sort(), ['refreshToken', 'token']);
    // The tokens stay in the secrets file; only the entry's shape travels to the renderer.
    assert.doesNotMatch(JSON.stringify(done), /refresh-token|graph-token|device-secret/);
  } finally {
    await service.shutdown();
    if (previousHome === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previousHome;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('the sign-in runs as the app registration id the form sends, and the wallet entry keeps it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'beecode-ms-app-'));
  const previousHome = process.env.BEECODE_HOME;
  process.env.BEECODE_HOME = home;
  const { BeeCodeService } = await import('./service');
  const appId = '11111111-2222-3333-4444-555555555555';
  const deviceRequests: string[] = [];
  const fetch = async (url: string, init?: { body?: string }) => {
    if (url.endsWith('/devicecode')) deviceRequests.push(String(init?.body ?? ''));
    const body = url.endsWith('/devicecode')
      ? {
          device_code: 'device-secret',
          user_code: 'WXYZ-9876',
          verification_uri: 'https://microsoft.com/devicelogin',
          expires_in: 900,
        }
      : { access_token: 'graph-token', refresh_token: 'refresh-token', expires_in: 3600 };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const service = await BeeCodeService.create({
    transport: 'http',
    version: 'test',
    fetch: fetch as never,
  });
  try {
    const prompt = (await service.handle('sharepoint.signInStart', { clientId: appId })) as {
      flowId: string;
      clientId: string;
    };
    assert.equal(prompt.clientId, appId);
    assert.match(deviceRequests[0] ?? '', new RegExp('client_id=' + appId));

    const done = (await service.handle('sharepoint.signInPoll', { flowId: prompt.flowId })) as {
      status: string;
      id?: string;
      entries?: Array<{ id: string; kind: string; settings: Record<string, string> }>;
    };
    assert.equal(done.status, 'done');
    const entry = (done.entries ?? []).find((candidate) => candidate.id === done.id);
    assert.equal(entry?.settings.clientId, appId);
  } finally {
    await service.shutdown();
    if (previousHome === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previousHome;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

/**
 * The seam between the service and the renderer: the Media rows pick their models out of
 * `models.list`, so the modalities the service reads off a catalogue have to survive the RPC.
 * Without them `openai/gpt-audio` is just another chat model id and the Audio row stays empty
 * (docs/media.md), which is the bug this pins down.
 */
test('models.list hands the renderer the modalities the catalogue declares', async () => {
  const home = await mkdtemp(join(tmpdir(), 'beecode-modalities-'));
  const previousHome = process.env.BEECODE_HOME;
  process.env.BEECODE_HOME = home;
  const { BeeCodeService } = await import('./service');
  // An OpenRouter-shaped endpoint: the plain listing is the text catalogue, and a media model
  // only shows up under the modality filter that names it.
  const listings: Record<string, unknown[]> = {
    '': [
      { id: 'openai/gpt-x', architecture: { input_modalities: ['text'], output_modalities: ['text'] } },
      { id: 'legacy/no-architecture' },
    ],
    image: [{ id: 'black-forest-labs/flux-2', architecture: { input_modalities: ['text'], output_modalities: ['image'] } }],
    video: [{ id: 'google/veo-4', architecture: { input_modalities: ['text', 'image'], output_modalities: ['video'] } }],
    audio: [{ id: 'openai/gpt-audio', architecture: { input_modalities: ['text', 'audio'], output_modalities: ['text', 'audio'] } }],
  };
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const filter = url.searchParams.get('output_modalities') ?? '';
    asked.push(`${url.pathname}${url.search}`);
    return new Response(JSON.stringify({ data: listings[filter] ?? [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  const service = await BeeCodeService.create({ transport: 'http', version: 'test' });
  try {
    // baseUrl is the only OpenRouter signal here: the hostname is what turns the merge on.
    const result = (await service.handle('models.list', {
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-test',
    })) as { models: string[]; modalities?: Record<string, { input?: string[]; output?: string[] }> };
    // All four listings are merged, so the ids the text catalogue never carries are listed.
    assert.deepEqual(result.models, [
      'black-forest-labs/flux-2',
      'google/veo-4',
      'legacy/no-architecture',
      'openai/gpt-audio',
      'openai/gpt-x',
    ]);
    assert.deepEqual(asked, [
      '/api/v1/models',
      '/api/v1/models?output_modalities=image',
      '/api/v1/models?output_modalities=video',
      '/api/v1/models?output_modalities=audio',
    ]);
    // Each id arrives with the modalities it was listed under: nothing in `openai/gpt-audio`'s
    // name tells it apart from `openai/gpt-x`.
    assert.deepEqual(result.modalities?.['openai/gpt-audio'], { input: ['text', 'audio'], output: ['text', 'audio'] });
    assert.deepEqual(result.modalities?.['google/veo-4'], { input: ['text', 'image'], output: ['video'] });
    assert.deepEqual(result.modalities?.['openai/gpt-x'], { input: ['text'], output: ['text'] });
    // An entry that declares nothing claims nothing, rather than being read as text-only.
    assert.equal(result.modalities?.['legacy/no-architecture'], undefined);
  } finally {
    globalThis.fetch = realFetch;
    await service.shutdown();
    if (previousHome === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previousHome;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('signing in with Microsoft unblocks a pasted SharePoint URL — a list is refused, a library mirrors with the wallet token', async () => {
  const home = await mkdtemp(join(tmpdir(), 'beecode-ms-url-'));
  const previousHome = process.env.BEECODE_HOME;
  process.env.BEECODE_HOME = home;
  const { BeeCodeService } = await import('./service');
  const { WalletStore } = await import('./wallet');
  const { resolveRemoteAuth } = await import('./remoteAuth');
  const { mirrorKnowledgeSource } = await import('./knowledgeMirror');
  type FetchLike = import('./knowledgeMirror').FetchLike;
  const LIBRARY = 'https://contoso.sharepoint.com/sites/team/Shared Documents';
  const SITE_ID = 'contoso.sharepoint.com,site-1,web-1';
  // Answers both legs of the device code flow: the code request and the token exchange.
  const oauth = async (url: string) => {
    const body = url.endsWith('/devicecode')
      ? {
          device_code: 'device-secret',
          user_code: 'WXYZ-9876',
          verification_uri: 'https://microsoft.com/devicelogin',
          expires_in: 900,
        }
      : { access_token: 'graph-token', refresh_token: 'refresh-token', expires_in: 3600 };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const service = await BeeCodeService.create({ transport: 'http', version: 'test', fetch: oauth as never });
  try {
    const prompt = (await service.handle('sharepoint.signInStart', {})) as { flowId: string };
    const signedIn = (await service.handle('sharepoint.signInPoll', { flowId: prompt.flowId })) as {
      status: string;
      id?: string;
    };
    assert.equal(signedIn.status, 'done');

    // Pasting a SharePoint *list* URL now fails for the URL's own reason — a list is not a
    // document library — instead of the "no Safe Wallet entry produces a Graph token" wall.
    await assert.rejects(
      () =>
        service.handle('knowledge.addSource', {
          kind: 'sharepoint',
          url: 'https://contoso.sharepoint.com/sites/team/Lists/Tasks/AllItems.aspx',
          auth: signedIn.id,
        }),
      (error: Error) => {
        assert.match(error.message, /SharePoint list, not a document library/);
        assert.doesNotMatch(error.message, /Safe Wallet entry/);
        return true;
      }
    );

    // The entry the sign-in filed is what a pasted library URL mirrors with: it resolves to the
    // Microsoft Graph token, and that token is what Graph sees on the walk.
    const store = new WalletStore();
    const view = store.list().find((candidate) => candidate.kind === 'sharepoint');
    assert.ok(view, 'the sign-in filed a SharePoint wallet entry');
    const entry = store.load(view.id);
    assert.ok(entry, 'the entry loads its sealed secrets');
    const auth = await resolveRemoteAuth(entry, { wallet: store, fetch: oauth as never });
    assert.equal(auth.token, 'graph-token');

    const routes: Record<string, string> = {
      'https://graph.microsoft.com/v1.0/sites/contoso.sharepoint.com:/sites/team': JSON.stringify({ id: SITE_ID }),
      ['https://graph.microsoft.com/v1.0/sites/' + SITE_ID + '/drives']: JSON.stringify({
        value: [{ id: 'drive-1', driveType: 'documentLibrary', webUrl: LIBRARY }],
      }),
      'https://graph.microsoft.com/v1.0/drives/drive-1/items/root/children?$top=200': JSON.stringify({
        value: [{ id: 'item-1', name: 'policy.md', file: { mimeType: 'text/markdown' } }],
      }),
      'https://graph.microsoft.com/v1.0/drives/drive-1/items/item-1/content':
        '# Policy\n\nEvery change needs a review.\n',
    };
    let graphCalls = 0;
    const graph: FetchLike = async (url, init) => {
      graphCalls += 1;
      const body = routes[url];
      if (body === undefined) {
        return {
          ok: false,
          status: 404,
          headers: { get: () => null },
          text: async () => '',
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      assert.equal(init?.headers?.authorization, 'Bearer graph-token');
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => body,
        arrayBuffer: async () => new TextEncoder().encode(body).buffer as ArrayBuffer,
      };
    };
    const outcome = await mirrorKnowledgeSource({
      source: { kind: 'sharepoint', url: LIBRARY },
      dest: join(home, 'library'),
      auth,
      fetchImpl: graph,
    });
    assert.equal(outcome.files, 1);
    assert.ok(graphCalls >= 3, 'the mirror walked Graph with the token the sign-in obtained');
    assert.match(await readFile(join(home, 'library', 'policy.md'), 'utf8'), /Every change needs a review/);
  } finally {
    await service.shutdown();
    if (previousHome === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previousHome;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

/**
 * Run one desktop tool the way the agent does — through the registry, so a test can see which
 * driver the *registered* tool ends up calling rather than what the service reports.
 */
async function callDesktopTool(
  service: { handle(method: string, params?: Record<string, unknown>): Promise<unknown> },
  workspace: string,
  name: string,
): Promise<Record<string, unknown>> {
  const registry = (service as unknown as { registry: ToolRegistry }).registry;
  const result = await registry.execute(
    name,
    {},
    {
      sessionId: 's_desktop_switch',
      cwd: workspace,
      mode: 'act',
      workspaceRoots: [workspace],
      signal: new AbortController().signal,
      depth: 0,
    } satisfies ToolContext,
  );
  const payload = JSON.parse(result.content) as Record<string, unknown>;
  assert.equal(payload.error, undefined, `${name} answered: ${result.content}`);
  return payload;
}

test('the desktop driver switches to cua through config.set, and the binary is managed over RPC', async () => {
  const home = await mkdtemp(join(tmpdir(), 'beecode-cua-'));
  const workspace = join(home, 'work');
  await mkdir(workspace, { recursive: true });
  await writeFile(
    join(home, 'config.json'),
    JSON.stringify({
      version: 1,
      defaultModelId: 'claude-sonnet',
      desktop: { enabled: true, driver: 'mock', allowInput: true },
      agent: { defaultMode: 'ask', maxSteps: 4, autoApproveTools: [], workingDir: workspace },
    }),
    'utf8',
  );

  const previousHome = process.env.BEECODE_HOME;
  process.env.BEECODE_HOME = home;
  const { BeeCodeService } = await import('./service');
  const service = await BeeCodeService.create({ transport: 'http', version: 'test', workspace });

  try {
    // What Settings → Desktop opens on: the state of the external binary, read offline. This
    // suite never runs an installer — the operations are asserted at the boundary only.
    const status = (await service.handle('desktop.cua', {})) as CuaDriverStatus;
    assert.equal(typeof status.installed, 'boolean', 'installed is a plain yes/no');
    assert.equal(typeof status.canManage, 'boolean', 'the card needs to know if it may offer a run');
    assert.equal(status.busy, false, 'nothing is running yet');
    assert.equal(status.running, undefined);
    assert.ok(status.installDir.length > 0, 'the status names the folder the installer writes to');
    assert.match(status.installCommand, /cua\.ai\/driver/, "the fallback is upstream's own one-liner");
    assert.ok(status.summary.length > 0, 'the card has a sentence to show');
    if (status.installed) assert.ok(status.path, 'an installed status names the executable');

    // An operation nobody offers is refused at the boundary — it never reaches an installer.
    await assert.rejects(
      () => service.handle('desktop.cua.run', { operation: 'frobnicate' }),
      /unknown operation "frobnicate"/,
    );

    const before = (await service.handle('service.health', {})) as { desktopDriver: string };
    assert.equal(before.desktopDriver, 'mock', 'the config starts on the mock driver');

    // The point of the card: one save switches the driver. config.set swaps the driver inside
    // the controller the tools already hold, so the next desktop_* call starts cua-driver — no
    // restart.
    const config = (await service.handle('config.get', {})) as Record<string, unknown> & {
      desktop: Record<string, unknown>;
    };
    await service.handle('config.set', {
      config: { ...config, desktop: { ...config.desktop, driver: 'cua' } },
    });

    const switched = (await service.handle('service.health', {})) as { desktopDriver: string };
    assert.equal(switched.desktopDriver, 'cua', 'the driver changed without a restart');

    // service.health is not the thing the agent calls. The registry captured the controller
    // when it was built, so a switch has to reach the desktop_* tools that are already
    // registered — the bug was Settings reporting `cua` while those tools still drove Windows.
    const listed = await callDesktopTool(service, workspace, 'desktop_list_apps');
    assert.equal(listed.driver, 'cua', 'the registered desktop_* tools follow the switch');

    // And back again: a save must not leave the previous controller claiming to be current.
    await service.handle('config.set', {
      config: { ...config, desktop: { ...config.desktop, driver: 'mock' } },
    });
    const restored = (await service.handle('service.health', {})) as { desktopDriver: string };
    assert.equal(restored.desktopDriver, 'mock', 'switching away from cua is just as immediate');
    const relisted = await callDesktopTool(service, workspace, 'desktop_list_apps');
    assert.equal(relisted.driver, 'mock', 'and the tools follow that switch too');

    // The status is still readable with the driver back on mock.
    const after = (await service.handle('desktop.cua', {})) as CuaDriverStatus;
    assert.equal(after.busy, false, 'a finished run never leaves the card locked');
  } finally {
    await service.shutdown();
    if (previousHome === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previousHome;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a desktop block written straight into config.json is adopted without a restart', async () => {
  const home = await mkdtemp(join(tmpdir(), 'beecode-configedit-'));
  const workspace = join(home, 'work');
  await mkdir(workspace, { recursive: true });
  const configFile = join(home, 'config.json');
  const doc = {
    version: 1,
    defaultModelId: 'claude-sonnet',
    desktop: { enabled: true, driver: 'mock', allowInput: true },
    agent: { defaultMode: 'ask', maxSteps: 4, autoApproveTools: [], workingDir: workspace },
  };
  await writeFile(configFile, JSON.stringify(doc), 'utf8');

  const previousHome = process.env.BEECODE_HOME;
  process.env.BEECODE_HOME = home;
  const { BeeCodeService } = await import('./service');
  const service = await BeeCodeService.create({ transport: 'http', version: 'test', workspace });

  try {
    const before = (await service.handle('service.health', {})) as { desktopDriver: string };
    assert.equal(before.desktopDriver, 'mock', 'the config starts on the mock driver');

    // What a hand edit — or another tool rewriting the file — does: no RPC is sent. Before the
    // watch this looked applied (the file said cua) while the controller kept the mock driver
    // until the next start. The desktop block is the one part of the file adopted here.
    await writeFile(
      configFile,
      JSON.stringify({ ...doc, desktop: { ...doc.desktop, driver: 'cua' } }),
      'utf8',
    );

    const adopted = await eventually(
      async () => (await service.handle('service.health', {})) as { desktopDriver: string },
      (health) => health.desktopDriver === 'cua',
      4000,
    );
    assert.equal(adopted.desktopDriver, 'cua', 'the edit rebuilt the controller in place');

    // The adopted block is the config of record now: reading it back must not show the old one.
    const current = (await service.handle('config.get', {})) as {
      desktop: { driver: string };
    };
    assert.equal(current.desktop.driver, 'cua');

    // A save from Settings still wins afterwards, so the watch did not take the driver over.
    await service.handle('config.set', {
      config: { ...(await service.handle('config.get', {})) as object, desktop: { ...current.desktop, driver: 'mock' } },
    });
    const restored = (await service.handle('service.health', {})) as { desktopDriver: string };
    assert.equal(restored.desktopDriver, 'mock');

    // ...and the watcher settling afterwards must not undo that save. It reads config.json
    // 250 ms after the last change, so a save landing in that window once left it holding the
    // previous document: adopting that put the driver back on `cua`, and the save in flight
    // then compared against the reverted block, saw no change and skipped its rebuild —
    // "switching away from cua is just as immediate" failed on CI's Windows runner. The block
    // is therefore read when it is adopted, and not taken from the watcher.
    await writeFile(
      configFile,
      JSON.stringify({ ...doc, desktop: { ...doc.desktop, driver: 'cua' } }),
      'utf8',
    );
    await service.handle('config.set', {
      config: {
        ...((await service.handle('config.get', {})) as object),
        desktop: { enabled: true, driver: 'mock', allowInput: true },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    const settled = (await service.handle('service.health', {})) as { desktopDriver: string };
    assert.equal(
      settled.desktopDriver,
      'mock',
      'a hand edit the watcher read before the save cannot undo it',
    );
  } finally {
    await service.shutdown();
    if (previousHome === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previousHome;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
