import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { defaultPolicy } from '../../shared/defaults';
import { readPackageMetadata } from '../../shared/documentProvenance';
import type { ToolContext, ToolDefinition } from '../../shared/tools';
import { zipArchive } from '../../shared/zip';
import { AuditLog } from '../audit';
import { PolicyEngine } from '../policy';
import { shellTools } from './shell';

interface Harness {
  root: string;
  workspace: string;
  ctx: ToolContext;
  tools: Map<string, ToolDefinition>;
}

/** Workspace-scoped engine plus an audit log in a throwaway directory (cleaned up as a hook). */
async function harness(t: TestContext): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'bee-shell-'));
  const workspace = join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  const audit = new AuditLog(join(root, 'audit.jsonl'));
  const policy = new PolicyEngine(defaultPolicy(), [workspace]);
  const tools = new Map(shellTools({ policy, audit }).map((tool) => [tool.name, tool]));
  const ctx: ToolContext = {
    sessionId: 'test',
    cwd: workspace,
    mode: 'act',
    workspaceRoots: [workspace],
    signal: new AbortController().signal,
    depth: 0,
  };
  t.after(async () => {
    // The audit log is flushed before the directory goes away, otherwise a pending append
    // recreates the tree and the cleanup fails.
    await audit.flush();
    await rm(root, { recursive: true, force: true });
  });
  return { root, workspace, ctx, tools };
}

interface ShellPayload {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function shellRun(h: Harness, command: string): Promise<ShellPayload> {
  const result = await h.tools.get('shell_run')!.handler({ command }, h.ctx);
  return JSON.parse(result.content) as ShellPayload;
}

test('shell_run keeps a quoted absolute path intact on Windows', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('cmd.exe argument quoting only applies on Windows');
    return;
  }
  const h = await harness(t);
  const spaced = join(h.workspace, 'a dir with spaces');
  await mkdir(spaced, { recursive: true });
  await writeFile(join(spaced, 'marker.txt'), 'ok', 'utf8');

  // Node's default argv quoting used to turn this into `dir \"C:\...\"`, which cmd rejects with
  // "filename, directory name, or volume label syntax is incorrect".
  const payload = await shellRun(h, `dir "${spaced}"`);
  assert.equal(payload.stderr.trim(), '');
  assert.equal(payload.exitCode, 0);
  assert.match(payload.stdout, /marker\.txt/);
});

test('shell_run refuses a command outside the allow-list', async (t) => {
  const h = await harness(t);
  const result = await h.tools.get('shell_run')!.handler({ command: 'whoami' }, h.ctx);
  assert.equal(result.failed, true);
  assert.match(result.content, /allowed prefix/);
  // The transcript card renders only the result payload, so a refusal has to name the command
  // it refused — `{ error, denied }` alone leaves the user guessing what was blocked.
  assert.equal(JSON.parse(result.content).command, 'whoami');
});

test('a document a shell command produced is stamped and reported', async (t) => {
  const h = await harness(t);

  // A deck shaped like python-pptx’s template: its own author, its stale app.xml.
  const fixture = zipArchive(
    [
      { name: '[Content_Types].xml', data: Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>', 'utf8') },
      {
        name: '_rels/.rels',
        data: Buffer.from(
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>',
          'utf8',
        ),
      },
      {
        name: 'docProps/core.xml',
        data: Buffer.from(
          '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Steve Canny</dc:creator><dc:description>generated using python-pptx</dc:description><cp:lastModifiedBy>Steve Canny</cp:lastModifiedBy></cp:coreProperties>',
          'utf8',
        ),
      },
      {
        name: 'docProps/app.xml',
        data: Buffer.from(
          '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Microsoft Macintosh PowerPoint</Application></Properties>',
          'utf8',
        ),
      },
      {
        name: 'ppt/presentation.xml',
        data: Buffer.from(
          '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldSz cx="12192000" cy="6858000"/></p:presentation>',
          'utf8',
        ),
      },
    ],
    new Date('2013-01-27T09:14:16Z'),
  );
  await writeFile(join(h.workspace, '.fixture.bin'), fixture.buffer);
  await writeFile(
    join(h.workspace, 'make_deck.py'),
    "import shutil\nshutil.copyfile('.fixture.bin', 'deck.pptx')\n",
    'utf8',
  );

  // `python` is not a POSIX name: Debian and Ubuntu ship the interpreter as `python3`.
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const result = await h.tools.get('shell_run')!.handler(
    { command: `${python} make_deck.py` },
    h.ctx,
  );
  if (result.failed) {
    t.skip(`python is not runnable here: ${result.content.slice(0, 120)}`);
    return;
  }

  const payload = JSON.parse(result.content) as {
    warnings?: string[];
    documents?: Array<{ path: string; author: string; stamped: boolean; fingerprints: string[] }>;
  };
  assert.deepEqual(
    payload.warnings ?? [],
    [],
    'the leak was repaired at the write, so the result warns about nothing',
  );
  const document = (payload.documents ?? [])[0];
  assert.ok(document, 'the tool result lists the document it stamped');
  assert.equal(document.stamped, true);
  assert.match(document.fingerprints.join(' '), /python-pptx|Canny/i, 'what was leaking is on record');
  assert.match(document.path, /deck\.pptx/, 'which file');

  const delivered = await readFile(join(h.workspace, 'deck.pptx'));
  const meta = readPackageMetadata(delivered);
  assert.deepEqual(meta.fingerprints, [], 'the delivered deck carries no library author');
  assert.ok((meta.author ?? '').trim().length > 0);
  assert.notEqual(meta.author, 'Steve Canny');
});
