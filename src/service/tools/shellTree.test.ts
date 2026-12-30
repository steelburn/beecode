import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { defaultPolicy } from '../../shared/defaults';
import type { ToolContext, ToolDefinition } from '../../shared/tools';
import { AuditLog } from '../audit';
import { PolicyEngine } from '../policy';
import { shellTools } from './shell';

/**
 * A node script that starts a grandchild which outlives it, and records that grandchild's
 * pid. Both processes stay up for a minute, so the tree is still there when the tool kills
 * the shell — which is the whole point: killing `cmd.exe` alone would leave both behind.
 */
const SPAWNER = `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
console.log('spawner started');
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
writeFileSync(process.argv[2], String(child.pid));
setTimeout(() => {}, 60000);
`;

interface Harness {
  workspace: string;
  ctx: ToolContext;
  tools: Map<string, ToolDefinition>;
}

async function harness(t: TestContext): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'bee-shell-tree-'));
  const workspace = join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  const audit = new AuditLog(join(root, 'audit.jsonl'));
  // This suite is about the process tree, so the command it runs is granted here: the shipped
  // allow-list does not hand an interpreter a script on its own.
  const base = defaultPolicy();
  const policy = new PolicyEngine(
    { ...base, shell: { ...base.shell, allowedCommands: [...base.shell.allowedCommands, 'node'] } },
    [workspace],
  );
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
    await audit.flush();
    await rm(root, { recursive: true, force: true });
  });
  return { workspace, ctx, tools };
}

interface ShellPayload {
  /** null when no exit code can be trusted: killed, or a child still held the pipes open. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

async function shellRun(
  h: Harness,
  command: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ShellPayload> {
  const args = options.timeoutMs === undefined ? { command } : { command, timeoutMs: options.timeoutMs };
  const ctx = options.signal ? { ...h.ctx, signal: options.signal } : h.ctx;
  const result = await h.tools.get('shell_run')!.handler(args, ctx);
  return JSON.parse(result.content) as ShellPayload;
}

/** True while `pid` is a live process; signal 0 asks without touching it. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function goneWithin(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !alive(pid);
}

/** Best-effort cleanup so a failing assertion does not leave a 60-second node behind. */
function reap(pid: number): void {
  if (pid && alive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone between the check and the kill */
    }
  }
}

/** node spawns a grandchild that outlives it; both stay up for a minute. */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function spawnerPid(workspace: string, pidFile: string): Promise<number> {
  return Number(await readFile(join(workspace, pidFile), 'utf8')) || 0;
}

test('a timed-out command takes the processes it started with it', async (t) => {
  const h = await harness(t);
  await writeFile(join(h.workspace, 'spawner.mjs'), SPAWNER, 'utf8');
  let pid = 0;
  try {
    const payload = await shellRun(h, 'node spawner.mjs pid.txt', { timeoutMs: 2_000 });
    pid = await spawnerPid(h.workspace, 'pid.txt');
    assert.ok(pid > 0, 'the grandchild recorded its pid before the timeout');
    assert.equal(payload.timedOut, true);
    assert.notEqual(payload.exitCode, 0, 'a killed command must not report success');
    assert.match(payload.stdout, /spawner started/, 'output written before the kill is kept');
    assert.equal(await goneWithin(pid, 1_000), true, `grandchild ${pid} survived the timeout`);
  } finally {
    reap(pid);
  }
});

test('an aborted command takes the processes it started with it', async (t) => {
  const h = await harness(t);
  await writeFile(join(h.workspace, 'spawner.mjs'), SPAWNER, 'utf8');
  const controller = new AbortController();
  let pid = 0;
  try {
    const running = shellRun(h, 'node spawner.mjs pid.txt', { timeoutMs: 60_000, signal: controller.signal });
    // Abort only once the grandchild exists, so an empty tree cannot pass the assertion.
    for (let i = 0; i < 200 && !pid; i += 1) {
      await sleep(25);
      pid = await spawnerPid(h.workspace, 'pid.txt').catch(() => 0);
    }
    assert.ok(pid > 0, 'the grandchild recorded its pid before the abort');
    controller.abort();
    const payload = await running;
    assert.notEqual(payload.exitCode, 0, 'an aborted command must not report success');
    assert.equal(await goneWithin(pid, 1_000), true, `grandchild ${pid} survived the abort`);
  } finally {
    reap(pid);
  }
});

test('a command that finishes on its own is left alone and keeps its output', async (t) => {
  const h = await harness(t);
  const payload = await shellRun(h, 'echo shell-tree-ok', { timeoutMs: 30_000 });
  assert.equal(payload.exitCode, 0);
  assert.equal(payload.timedOut, false);
  assert.match(payload.stdout, /shell-tree-ok/);
});
