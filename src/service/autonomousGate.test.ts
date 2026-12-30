import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ApprovalRequest, ServiceEvent, SessionSnapshot } from '../shared/protocol';

/**
 * H2: an unattended run may not exceed the policy, and a rule that wants a human still reaches
 * one.
 *
 * Every case boots the real service against a fake openai-compatible endpoint and drives it over
 * the loopback transport. The model is scripted to ask for a command the default policy puts
 * behind an approval card:
 *
 *  - in the desktop app (`transport: 'stdio'`) hands-off mode puts that card to the user and
 *    waits: the answer is what decides, an allowed command runs, a denied one comes back to the
 *    model as a denial it can plan around, and the trail records the answer as `approval`;
 *  - the headless service has no window to ask in, so there the same call has to come back as a
 *    refusal the model can plan around — no `approval.request` event, an `autonomous-refusal`
 *    audit entry, and no card left waiting for an answer that cannot arrive;
 *  - the one sanctioned way to widen an unattended run is a `grants` array hand-written into
 *    `scheduler.json`, and it covers the prefixes it names and nothing else.
 */

const chunk = (delta: unknown, finish: string | null = null) => ({
  choices: [{ delta, finish_reason: finish }],
});

const callChunk = (command: string) => [
  chunk({
    tool_calls: [
      {
        index: 0,
        id: `call_${command}`,
        function: { name: 'shell_run', arguments: JSON.stringify({ command }) },
      },
    ],
  }),
  chunk({}, 'tool_calls'),
];

const textChunks = [chunk({ content: 'nothing further to do' }), chunk({}, 'stop')];

/** Answers the n-th request with `script[n]` — a shell command, or null for a plain answer. */
function answer(res: ServerResponse, payloads: unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const payload of payloads) res.write(`data: ${JSON.stringify(payload)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

interface Booted {
  rpc: (method: string, params?: unknown) => Promise<never>;
  events: ServiceEvent[];
  home: string;
  close: () => Promise<void>;
}

async function boot(
  port: number,
  home: string,
  channel: 'stdio' | 'http' = 'http',
): Promise<Booted> {
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  await writeFile(
    join(home, 'config.json'),
    JSON.stringify({
      version: 1,
      models: [
        {
          id: 'gate',
          label: 'Gate',
          provider: 'openai-compatible',
          model: 'gate-model',
          baseUrl: `http://127.0.0.1:${port}/v1`,
          apiKeyEnv: 'BEE_TEST_KEY',
        },
      ],
      defaultModelId: 'gate',
      agent: { defaultMode: 'autonomous', maxSteps: 6, autoApproveTools: [], workingDir: workspace },
      subagents: { enabled: true, maxConcurrent: 2, cliAgents: [] },
    }),
    'utf8',
  );

  process.env.BEECODE_HOME = home;
  process.env.BEE_TEST_KEY = 'test-key';
  process.env.BEECODE_LLM_ENV_FILE = join(home, 'absent.env.llm');

  const { BeeCodeService } = await import('./service');
  const { startHttpTransport } = await import('./transports/http');
  const service = await BeeCodeService.create({ transport: channel, version: 'test', workspace });
  const events: ServiceEvent[] = [];
  service.onEvent((event: ServiceEvent) => events.push(event));
  const transport = await startHttpTransport(service, { port: 0, token: 'test-token' });

  const rpc = async (method: string, params: unknown = {}) => {
    const res = await fetch(`http://127.0.0.1:${transport.port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const payload = (await res.json()) as { result?: unknown; error?: { message: string } };
    if (payload.error) throw new Error(`${method}: ${payload.error.message}`);
    return payload.result as never;
  };

  return {
    rpc,
    events,
    home,
    close: async () => {
      await transport.close();
      await service.shutdown();
    },
  };
}

/** Waits for the approval card a hands-off desktop run puts up, and returns it. */
async function awaitCard(rpc: Booted['rpc'], sessionId: string): Promise<ApprovalRequest> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const snapshot = (await rpc('session.get', { sessionId })) as unknown as SessionSnapshot;
    if (snapshot.pendingApproval) return snapshot.pendingApproval;
    if (Date.now() > deadline) throw new Error(`no approval card was raised for ${sessionId}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function untilIdle(rpc: Booted['rpc'], sessionId: string): Promise<SessionSnapshot> {
  const deadline = Date.now() + 20_000;
  let snapshot = (await rpc('session.get', { sessionId })) as unknown as SessionSnapshot;
  while (snapshot.status !== 'idle' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    snapshot = (await rpc('session.get', { sessionId })) as unknown as SessionSnapshot;
  }
  assert.equal(snapshot.status, 'idle', 'the session should settle');
  return snapshot;
}

interface AuditLine {
  sessionId?: string;
  tool?: string;
  action?: string;
  outcome?: string;
  detail?: string;
}

async function auditFor(home: string, sessionId: string): Promise<AuditLine[]> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const raw = await readFile(join(home, 'audit.jsonl'), 'utf8');
      const lines = raw
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as AuditLine)
        .filter((entry) => entry.sessionId === sessionId);
      if (lines.length) return lines;
    } catch {
      // Not written yet.
    }
    if (Date.now() > deadline) throw new Error(`no audit entry for ${sessionId}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('the headless service refuses a hands-off call that needs approval, with no card', async () => {
  let requests = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (data) => (body += data));
    req.on('end', () => {
      requests += 1;
      answer(res, requests === 1 ? callChunk('node --version') : textChunks);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  const home = await mkdtemp(join(tmpdir(), 'beecode-autonomous-gate-'));
  const booted = await boot(port, home);
  try {
    const session = (await booted.rpc('session.create', { title: 'unattended' })) as unknown as {
      id: string;
    };
    await booted.rpc('session.prompt', { sessionId: session.id, text: 'check the node version' });
    const snapshot = await untilIdle(booted.rpc, session.id);

    const toolEntries = snapshot.entries.filter((entry) => entry.role === 'tool');
    assert.equal(toolEntries.length, 1, 'the refused call still reaches the transcript');
    const refused = toolEntries[0].toolResult ?? toolEntries[0].text;
    assert.match(
      refused,
      /needs a human's approval/,
      'the model is told what stopped the call and can plan around it',
    );
    assert.ok(!/policy|allow-?list|autoRun/i.test(refused), 'no policy internals leak');

    assert.ok(
      !booted.events.some((event) => event.type === 'approval.request'),
      'nobody can answer a card, so no card is raised',
    );
    assert.ok(requests >= 2, 'the refusal is fed back and the run continues');

    const audit = await auditFor(home, session.id);
    const refusal = audit.find((entry) => entry.action === 'autonomous-refusal');
    assert.ok(refusal, 'the refusal is audited');
    assert.equal(refusal?.outcome, 'denied');
    assert.equal(refusal?.tool, 'shell_run');
    assert.match(refusal?.detail ?? '', /autonomous mode/, 'the detail names the mode');
  } finally {
    await booted.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});

test('a hand-written schedule grant runs the interpreter it names and nothing else', async () => {
  const commands = ['node --version', 'python --version'];
  let requests = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (data) => (body += data));
    req.on('end', () => {
      const command = commands[requests];
      requests += 1;
      answer(res, command ? callChunk(command) : textChunks);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  const home = await mkdtemp(join(tmpdir(), 'beecode-schedule-grant-'));
  // The store is the file: a grant is written by the user, never by a tool or a panel.
  await writeFile(
    join(home, 'scheduler.json'),
    JSON.stringify({
      version: 1,
      schedules: [
        {
          id: 'nightly',
          name: 'Nightly check',
          prompt: 'check both runtimes',
          kind: 'daily',
          time: '03:00',
          mode: 'autonomous',
          grants: ['node'],
          enabled: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
    }),
    'utf8',
  );

  const booted = await boot(port, home);
  try {
    const { sessionId } = (await booted.rpc('scheduler.run', { id: 'nightly' })) as unknown as {
      sessionId: string;
    };
    const snapshot = await untilIdle(booted.rpc, sessionId);

    const toolEntries = snapshot.entries
      .filter((entry) => entry.role === 'tool')
      .map((entry) => entry.toolResult ?? entry.text);
    assert.equal(toolEntries.length, 2, 'both calls reach the transcript');

    assert.match(toolEntries[0], /v\d+\./, 'the granted interpreter actually ran');
    assert.match(
      toolEntries[1],
      /needs a human's approval/,
      'a grant for one prefix does not open the other interpreters',
    );

    const audit = await auditFor(home, sessionId);
    const refusals = audit.filter((entry) => entry.action === 'autonomous-refusal');
    assert.equal(refusals.length, 1, 'only the ungranted call is refused');
  } finally {
    await booted.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});

test('desktop hands-off asks the user, and runs the command they allow', async () => {
  let requests = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (data) => (body += data));
    req.on('end', () => {
      requests += 1;
      answer(res, requests === 1 ? callChunk('node --version') : textChunks);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  const home = await mkdtemp(join(tmpdir(), 'beecode-hands-off-ask-'));
  const booted = await boot(port, home, 'stdio');
  try {
    const session = (await booted.rpc('session.create', { title: 'hands-off' })) as unknown as {
      id: string;
    };
    await booted.rpc('session.prompt', { sessionId: session.id, text: 'check the node version' });

    const card = await awaitCard(booted.rpc, session.id);
    assert.equal(card.toolName, 'shell_run', 'the card names the call it is asking about');
    await booted.rpc('approval.respond', {
      sessionId: session.id,
      approvalId: card.id,
      decision: 'allow',
    });

    const snapshot = await untilIdle(booted.rpc, session.id);
    const toolEntries = snapshot.entries.filter((entry) => entry.role === 'tool');
    assert.equal(toolEntries.length, 1, 'the allowed call reaches the transcript');
    assert.match(toolEntries[0].text, /v\d+\./, 'the allowed command actually ran');
    assert.ok(
      booted.events.some(
        (event) =>
          event.type === 'approval.request' && event.payload.sessionId === session.id,
      ),
      'the card went out as a real approval request',
    );

    const audit = await auditFor(home, session.id);
    const approvals = audit.filter((entry) => entry.action === 'approval');
    assert.equal(approvals.length, 1, 'the escalation is on the audit trail');
    assert.equal(approvals[0].outcome, 'allowed');
    assert.ok(
      !audit.some((entry) => entry.action === 'autonomous-refusal'),
      'nothing was refused behind the user',
    );
  } finally {
    await booted.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});

test('desktop hands-off hands the refusal to the user instead of the loop', async () => {
  let requests = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (data) => (body += data));
    req.on('end', () => {
      requests += 1;
      answer(res, requests === 1 ? callChunk('node --version') : textChunks);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  const home = await mkdtemp(join(tmpdir(), 'beecode-hands-off-deny-'));
  const booted = await boot(port, home, 'stdio');
  try {
    const session = (await booted.rpc('session.create', { title: 'hands-off' })) as unknown as {
      id: string;
    };
    await booted.rpc('session.prompt', { sessionId: session.id, text: 'check the node version' });

    const card = await awaitCard(booted.rpc, session.id);
    await booted.rpc('approval.respond', {
      sessionId: session.id,
      approvalId: card.id,
      decision: 'deny',
    });

    const snapshot = await untilIdle(booted.rpc, session.id);
    const toolEntries = snapshot.entries.filter((entry) => entry.role === 'tool');
    assert.equal(toolEntries.length, 1, 'the denied call still reaches the transcript');
    assert.match(toolEntries[0].text, /denied/, 'the model is told what happened');
    assert.ok(!/v\d+\./.test(toolEntries[0].text), 'the denied command did not run');

    const audit = await auditFor(home, session.id);
    const approvals = audit.filter((entry) => entry.action === 'approval');
    assert.equal(approvals.length, 1, 'the answered card is on the audit trail');
    assert.equal(approvals[0].outcome, 'denied');
  } finally {
    await booted.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});
