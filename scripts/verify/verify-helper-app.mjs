// End-to-end check of the helper driver inside the real app: a scripted local model asks for
// desktop actions on Calculator, and the marker window is watched over DevTools while they run.
// Needs `npm run build` and a release build of native/desktop-helper. Moves the real pointer.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const scratch = join(root, '.local', 'dist-test', 'helper-app');
const home = join(scratch, 'home');
const workspace = join(scratch, 'workspace');
const PORT = 9377;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const results = [];
let finished = false;
let handle = '';
let clickPoint = null;

function findBounds(text, automationId) {
  // A node's bounds follow its automationId in the tool's reply.
  const at = text.indexOf(JSON.stringify(automationId));
  const found = at < 0 ? null : /"bounds":(\{[^}]*\})/.exec(text.slice(at));
  return found ? JSON.parse(found[1]) : null;
}

const readDisplay = () => ['desktop_ui_tree', { handle }];
const STEPS = [
  () => ['desktop_launch', { app: 'calculator' }],
  (last) => {
    handle = String(/"handle":\s*"?(\w+)/.exec(last)?.[1] ?? '');
    return ['desktop_ui_tree', { handle }];
  },
  (last) => {
    const bounds = findBounds(last, 'num7Button');
    if (!bounds) return null;
    clickPoint = {
      x: Math.round(bounds.x + bounds.width / 2),
      y: Math.round(bounds.y + bounds.height / 2),
    };
    return ['desktop_click', { handle, ...clickPoint }];
  },
  readDisplay,
  () => ['desktop_invoke', { handle, automationId: 'num8Button' }],
  readDisplay,
  () => ['desktop_hotkey', { handle, keys: '{ESC}' }],
  readDisplay,
  () => ['desktop_close', { handle }],
];
const nextStep = (done, last) => STEPS[done]?.(last) ?? null;

const model = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', async () => {
    const request = body ? JSON.parse(body) : {};
    const scripted = request.tools?.some((tool) => tool.function.name === 'desktop_click');
    let step = null;
    if (scripted) {
      const answers = request.messages.filter((m) => m.role === 'tool');
      const last = String(answers.at(-1)?.content ?? '');
      if (answers.length) results[answers.length - 1] = last;
      try {
        step = nextStep(answers.length, last);
      } catch (error) {
        console.log('script error:', error.message, last.slice(0, 500));
      }
      // Leave the marker time to fade, so each action is sampled on its own.
      await sleep(1500);
      if (!step) finished = true;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const delta = step
      ? {
          tool_calls: [
            {
              index: 0,
              id: `call_${results.length}`,
              type: 'function',
              function: { name: step[0], arguments: JSON.stringify(step[1]) },
            },
          ],
        }
      : { content: 'done' };
    const reason = step ? 'tool_calls' : 'stop';
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: reason }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
});

const sockets = new Map();
async function evaluate(target, expression) {
  let socket = sockets.get(target.id);
  if (!socket) {
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((done, fail) => {
      ws.onopen = done;
      ws.onerror = fail;
    });
    socket = { ws, id: 0, waiting: new Map() };
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      socket.waiting.get(message.id)?.(message);
    };
    sockets.set(target.id, socket);
  }
  const id = ++socket.id;
  const reply = await new Promise((done) => {
    socket.waiting.set(id, done);
    socket.ws.send(
      JSON.stringify({
        id,
        method: 'Runtime.evaluate',
        params: { expression, awaitPromise: true, returnByValue: true },
      }),
    );
  });
  if (reply.result?.exceptionDetails) {
    throw new Error(reply.result.exceptionDetails.exception?.description ?? 'evaluate failed');
  }
  return reply.result?.result?.value;
}

const targets = async () => {
  try {
    return await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  } catch {
    return [];
  }
};

async function main() {
  await new Promise((done) => model.listen(0, '127.0.0.1', done));
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      version: 1,
      models: [
        {
          id: 'fake',
          label: 'Fake',
          provider: 'openai-compatible',
          model: 'fake-model',
          baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
          supportsTools: true,
        },
      ],
      defaultModelId: 'fake',
      desktop: { enabled: true, driver: 'helper', allowInput: true, pointerGlide: true },
    }),
  );

  const env = { ...process.env, BEECODE_HOME: home, BEECODE_WORKSPACE: workspace };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_COMPILE_CACHE;
  const app = spawn(
    createRequire(import.meta.url)('electron'),
    ['.', `--user-data-dir=${join(scratch, 'profile')}`, `--remote-debugging-port=${PORT}`],
    { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let appLog = '';
  app.stdout.on('data', (chunk) => (appLog += chunk));
  app.stderr.on('data', (chunk) => (appLog += chunk));

  const samples = [];
  try {
    let page;
    for (let i = 0; i < 100 && !page; i++) {
      await sleep(300);
      page = (await targets()).find((t) => t.type === 'page' && t.url.startsWith('app:'));
    }
    if (!page) throw new Error('the app window never appeared');
    await sleep(3000);
    const invoke = (method, params) =>
      evaluate(page, `window.beeCode.invoke(${JSON.stringify(method)}, ${JSON.stringify(params)})`);
    const config = await invoke('config.get', {});
    console.log('driver in force:', JSON.stringify(config?.desktop ?? config));
    const session = await invoke('session.create', { mode: 'autonomous', model: 'fake' });
    const sessionId = session?.summary?.id ?? session?.id ?? session?.result?.summary?.id;
    await invoke('session.prompt', { sessionId, text: 'Run the Calculator check.' });

    const deadline = Date.now() + 90_000;
    while (!finished && Date.now() < deadline) {
      const marker = (await targets()).find((t) => t.url.startsWith('data:text/html'));
      if (marker) {
        const sample = await evaluate(
          marker,
          `({ x: screenX + outerWidth / 2,
              y: screenY + outerHeight / 2, dpr: devicePixelRatio, kind: document.getElementById('root')?.dataset.kind })`,
        );
        samples.push({ step: results.length, ...sample });
      }
      await sleep(60);
    }
  } finally {
    spawn('taskkill', ['/pid', String(app.pid), '/T', '/F'], { stdio: 'ignore' });
    model.close();
    for (const { ws } of sockets.values()) ws.close();
    writeFileSync(join(scratch, 'app.log'), appLog);
    writeFileSync(join(scratch, 'report.json'), JSON.stringify({ results, samples }, null, 2));
  }

  console.log('finished:', finished, 'click point (pixels):', JSON.stringify(clickPoint));
  results.forEach((text, i) => {
    const display = /Display is [^"]*/.exec(text)?.[0];
    console.log(`result ${i + 1}:`, display ?? text.slice(0, 160));
  });
  let previous = '';
  for (const sample of samples.filter((x) => x.kind)) {
    const key = `call ${sample.step + 1} ${sample.kind} (${Math.round(sample.x)}, ${Math.round(sample.y)}) dpr ${sample.dpr}`;
    if (key !== previous) console.log('marker', key);
    previous = key;
  }
}

main().catch((error) => {
  console.log('FAILED:', error.stack ?? error);
  process.exitCode = 1;
  model.close();
});
