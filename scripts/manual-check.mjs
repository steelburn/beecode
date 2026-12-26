#!/usr/bin/env node
// Manual Electron check — the flows only the real app can prove.
//
// Opt-in on purpose: it launches Electron against a scratch home directory, waits for the
// first-run wizard and talks to two local mock servers, so it takes a minute and has no
// place in `npm run check`.
//
//   npm run manual:check            wizard + steps + queue
//   npm run manual:check wizard     sign in through the wizard, the model hand-off
//   npm run manual:check steps      a turn that stops at the step limit, then raising it
//   npm run manual:check queue      raising the limit while another turn still runs
//   npm run manual:check walk       dump the wizard / transcript DOM (harness debugging)
//
// Nothing here is a test seam: the app runs its own code paths and the harness only types
// into the real widgets, then reads config.json and the mock-server logs afterwards.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const exe = join(
  root,
  'node_modules',
  'electron',
  'dist',
  process.platform === 'win32'
    ? 'electron.exe'
    : process.platform === 'darwin'
      ? 'Electron.app/Contents/MacOS/Electron'
      : 'electron',
);
if (!existsSync(exe)) {
  console.error(`[manual] electron binary not found at ${exe} — run "npm install" first`);
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failed = 0;
/** Set when anything in a phase went wrong, so its scratch home is kept for inspection. */
let keepHome = false;
function check(label, ok, detail = '') {
  if (!ok) {
    failed += 1;
    keepHome = true;
  }
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`);
}
const section = (name) => console.log(`\n== ${name}`);

/* ------------------------------------------------------------ mock servers */

/** Serves the endpoints the LLM access portal client expects (see src/service/llm/portal.ts). */
async function mockPortal() {
  const log = [];
  const model = 'mock-portal-model';
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    log.push(`${req.method} ${url.pathname}`);
    const json = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/api/login-key') return json(404, { error: 'no login key published' });
    if (url.pathname === '/api/session' && req.method === 'POST') {
      return json(200, { ok: true }, { 'set-cookie': 'portal_session=mock; Path=/; HttpOnly' });
    }
    if (url.pathname === '/api/me') {
      return json(200, {
        email: 'tester@example.dev',
        name: 'Mock Tester',
        endpoint: `${origin}/v1`,
        access: { tierName: 'mock', models: [{ model }] },
      });
    }
    if (url.pathname === '/api/me/models') return json(200, { models: [{ model }] });
    if (url.pathname === '/api/me/key') {
      return json(200, { key: 'sk-mock-portal-key', endpoint: `${origin}/v1`, expiresAt: null });
    }
    json(404, { error: 'not found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, model, log, close: () => server.close() };
}

/**
 * An OpenAI-compatible endpoint whose model never finishes: every reply is a call to a tool
 * that does not exist, so the loop burns a step, gets `{ error: "unknown tool …" }` back and
 * asks again — until `agent.maxSteps` stops the turn. No side effects, no approvals.
 */
async function mockModel({ delay = 60 } = {}) {
  const log = [];
  let delayMs = delay;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      if (!(req.url ?? '').endsWith('/chat/completions')) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      let payload = {};
      try {
        payload = JSON.parse(body || '{}');
      } catch {
        /* keep the raw-less payload: the log entry is still useful */
      }
      log.push(payload);
      await sleep(delayMs);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const chunk = (delta, finish) =>
        res.write(
          `data: ${JSON.stringify({
            id: 'mock',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta, finish_reason: finish ?? null }],
          })}\n\n`,
        );
      chunk(
        {
          role: 'assistant',
          tool_calls: [
            { index: 0, id: `call_${log.length}`, type: 'function', function: { name: 'burn_step', arguments: '{}' } },
          ],
        },
        null,
      );
      chunk({}, 'tool_calls');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  return {
    baseUrl,
    log,
    setDelay: (ms) => {
      delayMs = ms;
    },
    close: () => server.close(),
  };
}

/* ------------------------------------------------------------- the app */

/**
 * Launches the real app and attaches to its renderer over the DevTools protocol.
 * The env hygiene is the same as scripts/smoke.mjs: an IDE shell injects variables that
 * turn Electron into plain Node or abort its children.
 */
async function launch({ home, port }) {
  const env = { ...process.env, BEECODE_HOME: home };
  for (const key of [
    'ELECTRON_RUN_AS_NODE',
    'VSCODE_NODE_COMPILE_CACHE_ROOT',
    'VSCODE_NODE_COMPILE_CACHE_KIND',
    'CHROME_CRASHPAD_PIPE_NAME',
    'ELECTRON_NO_ATTACH_CONSOLE',
  ]) {
    delete env[key];
  }
  const child = spawn(
    exe,
    [root, `--remote-debugging-port=${port}`, `--user-data-dir=${join(home, 'electron-user-data')}`],
    { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  let stderr = '';
  child.stderr.on('data', (c) => (stderr += c));

  const page = await attach(port, {
    timeout: 60_000,
    onFail: () => stderr.slice(-2000),
  });
  return {
    page,
    stop: async () => {
      page.close();
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      const gone = await Promise.race([exited.then(() => true), sleep(4000).then(() => false)]);
      if (!gone) child.kill('SIGKILL');
      await sleep(300);
    },
  };
}

async function attach(port, { timeout = 45_000, onFail } = {}) {
  const deadline = Date.now() + timeout;
  let target;
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (target) break;
    } catch {
      /* the debugger endpoint is not up yet */
    }
    await sleep(300);
  }
  if (!target) throw new Error(`no devtools page target on :${port}\n${onFail ? onFail() : ''}`);

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error('devtools websocket refused the connection'));
  });

  let nextId = 1;
  const pending = new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.error) entry.reject(new Error(msg.error.message));
    else entry.resolve(msg.result);
  };
  const send = (method, params) =>
    new Promise((resolvePromise, rejectPromise) => {
      const id = nextId++;
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send('Runtime.enable', {});

  return {
    send,
    async evaluate(expression) {
      const result = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (result.exceptionDetails) {
        throw new Error(`page threw: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
      }
      return result.result?.value;
    },
    close: () => ws.close(),
  };
}

/* -------------------------------------------------------------- page glue */

/** Polls a page expression until it is truthy. */
async function until(page, expression, { timeout = 30_000, label = expression } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    let value;
    try {
      value = await page.evaluate(expression);
    } catch {
      value = undefined;
    }
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(250);
  }
}

/** The whats-new card covers the composer on a fresh home. */
async function dismissWhatsNew(page) {
  await page.evaluate(`(() => {
    const button = document.getElementById('close-whats-new');
    const modal = document.getElementById('whats-new');
    const open = modal && (modal.open === true || (modal.classList.contains('open') && modal.offsetParent !== null));
    if (open && button) { button.click(); return true; }
    return false;
  })()`);
}

/** Types into the composer and presses send, exactly as a user would. */
async function sendPrompt(page, text) {
  // The composer refuses a prompt — and keeps the text — while the workspace gate is up or
  // no model is configured, so wait for the app to finish loading and the gate to come down.
  await until(
    page,
    `(() => {
      const input = document.getElementById('input');
      const send = document.getElementById('send');
      const gate = document.getElementById('workspace-gate');
      const picker = document.getElementById('model-select');
      return (
        !!input && !!send && !!gate && !!picker?.searchSelect &&
        picker.searchSelect.snapshot().options > 0 &&
        gate.classList.contains('hidden') &&
        !input.disabled && !send.disabled
      );
    })()`,
    { timeout: 90_000, label: 'a live composer' },
  );
  const value = await page.evaluate(`(() => {
    const input = document.getElementById('input');
    const proto = Object.getPrototypeOf(input);
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(input, ${JSON.stringify(text)});
    else input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('send').click();
    return input.value;
  })()`);
  if (value !== '') {
    const why = await page.evaluate(`(() => ({
      wizard: !!document.querySelector('.onboarding-wizard'),
      inputDisabled: document.getElementById('input').disabled,
      sendDisabled: document.getElementById('send').disabled,
      hint: document.getElementById('composer-hint').textContent.trim(),
      gateUp: !document.getElementById('workspace-gate').classList.contains('hidden'),
      models: document.getElementById('model-select')?.searchSelect?.snapshot().options ?? 0,
    }))()`);
    throw new Error(`composer did not take the prompt (value: ${JSON.stringify(value)}) ${JSON.stringify(why)}`);
  }
}

const transcriptText = (page) => page.evaluate(`document.getElementById('transcript').innerText`);
const busy = (page) => page.evaluate(`document.getElementById('send')?.getAttribute('aria-label') === 'Steer'`);

/** Clicks the transcript's "Raise step limit to N" button; returns its label or null. */
const clickRaise = (page, next) =>
  page.evaluate(`(() => {
    const button = [...document.querySelectorAll('#transcript button')]
      .find((node) => node.textContent.trim().startsWith('Raise step limit to ${next}'));
    if (!button) return null;
    button.click();
    return button.textContent.trim();
  })()`);

/** The models the top bar offers — the user-visible proof that a model was adopted. */
const topBarModels = (page) =>
  page.evaluate(`(() => {
    const host = document.getElementById('model-select');
    const picker = host && host.searchSelect;
    if (!picker) return null;
    const shot = picker.snapshot();
    return { value: shot.value, labels: shot.choices };
  })()`);

/* -------------------------------------------------------------- scratch home */

function scratchHome(tag) {
  const parent = join(tmpdir(), 'beecode-manual');
  mkdirSync(parent, { recursive: true });
  const home = mkdtempSync(join(parent, `${tag}-`));
  return home;
}

/**
 * A scratch home with a workspace folder seeded (the folder picker is native, so the wizard
 * cannot be driven through it) and the given partial config written over the defaults.
 * Without a workspace root the renderer puts up its setup gate and refuses every prompt.
 */
function seedHome(tag, config = {}) {
  const home = scratchHome(tag);
  const folder = join(home, 'workspace');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(home, 'config.json'), JSON.stringify({ ...config, workspace: { root: folder } }), 'utf8');
  return home;
}

/** Electron's helpers can hold the scratch home for a moment after exit — retry, then warn. */
async function dropHome(home) {
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    try {
      rmSync(home, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 8) {
        console.warn(`  note: the scratch home stayed behind (${error.code}): ${home}`);
        return;
      }
      await sleep(500);
    }
  }
}

/** `.env.llm` in the service's working directory: the model without touching config.json. */
function writeEnvLlm(home, baseUrl) {
  writeFileSync(join(home, '.env.llm'), `API_KEY=sk-mock-model\nURL=${baseUrl}\nMODEL=mock-model\n`, 'utf8');
}

const readConfig = (home) => JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));

/* ------------------------------------------------------------------ phases */

/** What the wizard currently shows — the only clue when the walk stalls on a page. */
async function wizardState(page) {
  return page.evaluate(`(() => {
    const wrap = document.querySelector('.onboarding-wizard');
    if (!wrap) return 'no wizard on screen';
    return JSON.stringify({
      buttons: [...wrap.querySelectorAll('button')].map((b) => b.textContent.trim() + (b.disabled ? ' (disabled)' : '')),
      signInAction: !!wrap.querySelector('.onboarding-action'),
      text: wrap.innerText.replace(/\\s+/g, ' ').slice(0, 200),
    });
  })()`);
}

/**
 * Wizard: sign in to the portal through the wizard and check the whole hand-off — the
 * portal block is on disk, the key and models were folded in, the top bar offers the model,
 * and the model is still there after a restart (the bug the manual run caught).
 */
async function phaseWizard() {
  section('wizard sign-in');
  const portal = await mockPortal();
  const home = seedHome('wizard');
  const port = 9411;
  let app;
  try {
    app = await launch({ home, port });
    const { page } = app;

    await until(page, `!!document.querySelector('.onboarding-wizard')`, { label: 'the setup wizard' });
    await dismissWhatsNew(page);

    // The wizard picks its first page from the state it sees when it opens, and that state
    // can land after the wizard is drawn — so keep walking forward until the sign-in action
    // shows, waiting out the gap instead of giving up on the first missing Continue button.
    const onModelPage = async () =>
      Boolean(await page.evaluate(`!!document.querySelector('.onboarding-wizard .onboarding-action')`));
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (await onModelPage()) break;
      await page.evaluate(`(() => {
        const next = [...document.querySelectorAll('.onboarding-wizard button')].find(
          (button) => !button.disabled && /continue|next/i.test(button.textContent.trim()),
        );
        if (next) next.click();
      })()`);
      await sleep(600);
    }

    // The model page is the one that carries the sign-in action.
    await until(page, `!!document.querySelector('.onboarding-wizard .onboarding-action')`, {
      timeout: 15_000,
      label: 'the wizard model page',
    });

    const wizard = await page.evaluate(`(() => {
      const wrap = document.querySelector('.onboarding-wizard');
      if (!wrap) return null;
      return {
        step: wrap.querySelector('.onboarding-steps .active, .onboarding-steps [aria-current="true"]')?.textContent?.trim() ?? '',
        lead: wrap.querySelector('.onboarding-lead')?.textContent?.trim() ?? '',
        inputs: [...wrap.querySelectorAll('input')].map((i) => ({
          type: i.type, placeholder: i.placeholder, value: i.value, label: i.closest('label, .onboarding-field')?.textContent?.trim() ?? '',
        })),
        buttons: [...wrap.querySelectorAll('button')].map((b) => ({
          text: b.textContent.trim(),
          disabled: b.disabled,
          action: b.classList.contains('onboarding-action'),
        })),
      };
    })()`);

    const defaultEndpoint = wizard?.inputs.find((i) => /^https?:/i.test(i.value))?.value ?? '';
    check('the endpoint defaults to enter.ne1.dev', defaultEndpoint === 'https://enter.ne1.dev', defaultEndpoint);

    // Two buttons say "Sign in": the tab that opens the page and the action that submits it.
    const signIn = wizard?.buttons.find((b) => b.action) ?? null;
    check('Sign in is offered on the model page', signIn !== null);
    check('Sign in is disabled until the fields are filled', signIn?.disabled === true);

    // Fill the portal fields: the endpoint is read at submit time, not when the page was drawn.
    const typed = await page.evaluate(`((origin, email) => {
      const wrap = document.querySelector('.onboarding-wizard');
      const set = (input, value) => {
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
        if (setter) setter.call(input, value);
        else input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      };
      const describe = (input) =>
        ((input.closest('label, .onboarding-field')?.textContent ?? '') +
          ' ' + (input.placeholder ?? '') + ' ' + (input.name ?? '') + ' ' + (input.id ?? '')).toLowerCase();
      for (const input of [...wrap.querySelectorAll('input')]) {
        const text = describe(input);
        if (/mail/.test(text)) set(input, email);
        else if (input.type === 'password') set(input, 'mock-password');
        else if (/https?:|endpoint|portal|url/.test(text) || /^https?:/i.test(input.value)) set(input, origin);
      }
      return [...wrap.querySelectorAll('input')].map((i) => (i.type === 'password' ? '***' : i.value));
    })(${JSON.stringify(portal.origin)}, ${JSON.stringify('tester@example.dev')})`);
    check('the wizard took the endpoint, e-mail and password', typed.length >= 3, JSON.stringify(typed));

    const ready = await page.evaluate(`(() => {
      const button = document.querySelector('.onboarding-wizard .onboarding-action');
      return button ? { enabled: !button.disabled, text: button.textContent.trim() } : null;
    })()`);
    check('Sign in re-enables once the fields are filled', ready?.enabled === true);

    await page.evaluate(`(() => {
      document.querySelector('.onboarding-wizard .onboarding-action')?.click();
      return true;
    })()`);

    await until(
      page,
      `(document.querySelector('.onboarding-wizard')?.innerText ?? '').includes('Configured:')`,
      { timeout: 30_000, label: 'the wizard to report the portal model' },
    );
    check('the wizard reports the portal model as configured', true);

    check('the portal was called: POST /api/session', portal.log.includes('POST /api/session'), portal.log.join(', '));
    check('the portal issued a key: GET /api/me/key', portal.log.includes('GET /api/me/key'));

    const saved = readConfig(home);
    check('portal.enabled is written to config.json', saved.portal?.enabled === true, String(saved.portal?.enabled));
    check('portal.origin is the endpoint typed in the wizard', saved.portal?.origin === portal.origin, String(saved.portal?.origin));
    check('portal.email is recorded', saved.portal?.email === 'tester@example.dev', String(saved.portal?.email));
    // The models live in the top-level list, not inside the portal block: the sync folds
    // the preset into config.models and points defaultModelId at it.
    const preset = (saved.models ?? []).find((entry) => entry.model === portal.model);
    check(
      'the portal preset reached the disk',
      !!preset && saved.defaultModelId === preset.id,
      JSON.stringify({
        models: (saved.models ?? []).map((entry) => entry.id),
        defaultModelId: saved.defaultModelId,
      }),
    );
    // Close the wizard: walk to the last step and start.
    for (let guard = 0; guard < 8; guard += 1) {
      const done = await page.evaluate(`(() => {
        const wrap = document.querySelector('.onboarding-wizard');
        if (!wrap) return 'gone';
        const next = [...wrap.querySelectorAll('.modal-foot button')].pop();
        if (!next || next.disabled) return 'stuck';
        next.click();
        return next.textContent.trim();
      })()`);
      if (done === 'gone') break;
      await sleep(400);
    }

    await until(page, `!document.querySelector('.onboarding-wizard')`, { label: 'the wizard to close' });
    const after = await topBarModels(page);
    check(
      'the top bar offers the portal model right after the wizard closes',
      (after?.labels ?? []).some((label) => label.includes(portal.model)),
      JSON.stringify(after),
    );

    // The next launch has to find the same model — the preset must survive on disk.
    const keyCalls = portal.log.filter((line) => line === 'GET /api/me/key').length;
    await app.stop();
    app = await launch({ home, port });
    await dismissWhatsNew(app.page);
    await until(app.page, `!!document.getElementById('model-select')?.searchSelect`, {
      label: 'the model picker',
    });
    // The picker element is in the markup from the start; its options only arrive once the
    // renderer has finished its bulk load, which it announces on body.dataset.ready.
    await until(app.page, `document.body.dataset.ready === 'true'`, {
      timeout: 30_000,
      label: 'the renderer load after the restart',
    });
    const restarted = await topBarModels(app.page);
    // An empty picker has two very different causes — nothing on disk, or the renderer
    // never read what is on disk — so the failure detail shows both views.
    const seen = await app.page.evaluate(`(async () => {
      const config = await window.beeCode.getConfig();
      return {
        models: (config?.models ?? []).map((m) => m.id),
        defaultModelId: config?.defaultModelId,
        portalEnabled: config?.portal?.enabled ?? null,
      };
    })()`);
    check(
      'the model is still adopted after a restart',
      (restarted?.labels ?? []).some((label) => label.includes(portal.model)),
      JSON.stringify({ picker: restarted, renderer: seen }),
    );
    const keyCallsAfter = portal.log.filter((line) => line === 'GET /api/me/key').length;
    check(
      'the restarted app synced the portal again on its own',
      keyCallsAfter > keyCalls,
      `${keyCalls} → ${keyCallsAfter} key calls`,
    );
  } catch (error) {
    keepHome = true;
    if (app) {
      const state = await wizardState(app.page).catch((err) => `unavailable (${err.message})`);
      console.log(`  wizard was showing: ${state}`);
    }
    throw error;
  } finally {
    if (app) await app.stop();
    portal.close();
    if (!keepHome) await dropHome(home);
    else console.log(`  kept the scratch home: ${home}`);
  }
}

/**
 * Steps: a turn that runs into the step limit, then raising it — the note must be followed
 * by an immediate resume without the user typing "continue".
 */
async function phaseSteps() {
  section('step limit — raising it resumes the stopped turn');
  const model = await mockModel();
  // A limit small enough to trip on the way to the end of a task.
  const home = seedHome('steps', { agent: { maxSteps: 2 } });
  const port = 9412;
  let app;
  try {
    writeEnvLlm(home, model.baseUrl);
    app = await launch({ home, port });
    const { page } = app;
    await dismissWhatsNew(page);
    await until(page, `!!document.getElementById('input')`, { label: 'the composer' });

    // A small limit, set through the settings the app reads on every turn.
    await page.evaluate(`(() => true)()`);
    await sendPrompt(page, 'work');
    await until(page, `document.getElementById('transcript').innerText.includes('Stopped after')`, {
      timeout: 60_000,
      label: 'the step-limit stop note',
    });
    const before = await transcriptText(page);
    check('the stop note names the limit', /Stopped after \d+ steps without finishing/.test(before));
    check('the transcript offers to raise the limit', /Raise step limit to \d+/.test(before));

    const raised = await clickRaise(page, 4);
    check('the raise button was clickable', raised !== null, String(raised));

    await until(page, `document.getElementById('transcript').innerText.includes('Step limit raised to 4')`, {
      timeout: 20_000,
      label: 'the raised note',
    });
    const saved = readConfig(home);
    check('agent.maxSteps is persisted', saved.agent?.maxSteps === 4, String(saved.agent?.maxSteps));

    const resumed = model.log.some((body) => JSON.stringify(body.messages ?? []).includes('continue'));
    check('the resumed turn reached the model with "continue"', resumed, `${model.log.length} model calls`);
    await until(page, `document.getElementById('transcript').innerText.includes('continue')`, {
      timeout: 20_000,
      label: 'the continue entry in the transcript',
    });
  } catch (error) {
    keepHome = true;
    throw error;
  } finally {
    if (app) await app.stop();
    model.close();
    if (!keepHome) await dropHome(home);
    else console.log(`  kept the scratch home: ${home}`);
  }
}

/**
 * Queue: raising the limit while another turn is still running. `resumeStoppedTurn` must
 * queue the resume behind that turn instead of steering it into the middle of its step.
 */
async function phaseQueue() {
  section('step limit — raising it while a turn still runs queues the resume');
  const model = await mockModel({ delay: 900 });
  const home = seedHome('queue', { agent: { maxSteps: 2 } });
  const port = 9413;
  let app;
  try {
    writeEnvLlm(home, model.baseUrl);
    app = await launch({ home, port });
    const { page } = app;
    await dismissWhatsNew(page);
    await until(page, `!!document.getElementById('input')`, { label: 'the composer' });

    // Get a stop note first: it is the button the user raises the limit with.
    await sendPrompt(page, 'work');
    await until(page, `document.getElementById('transcript').innerText.includes('Stopped after')`, {
      timeout: 90_000,
      label: 'the step-limit stop note',
    });

    // Then start another turn and raise the limit while it is still running.
    await sendPrompt(page, 'again');
    await until(page, `document.getElementById('send')?.getAttribute('aria-label') === 'Steer'`, {
      timeout: 20_000,
      label: 'the turn to be running',
    });
    check('a turn is running when the limit is raised', true);

    const raised = await clickRaise(page, 4);
    check('the raise button works mid-turn', raised !== null, String(raised));
    await until(
      page,
      `document.getElementById('transcript').innerText.includes('Step limit raised to 4')`,
      { timeout: 20_000, label: 'the raised note' },
    );
    const saved = readConfig(home);
    check('agent.maxSteps is persisted mid-turn', saved.agent?.maxSteps === 4, String(saved.agent?.maxSteps));

    // The queued resume has to run as its own turn once the running one unwinds.
    await until(
      page,
      `(() => {
        const entries = [...document.querySelectorAll('#transcript .entry, #transcript [data-role], #transcript .msg')];
        return entries.some((e) => e.textContent.includes('continue'));
      })() || document.getElementById('transcript').innerText.includes('continue')`,
      { timeout: 60_000, label: 'the queued continue prompt' },
    );

    const shape = await page.evaluate(`(() => {
      const steerTags = [...document.querySelectorAll('#transcript .steer-tag')].map((n) => n.textContent.trim());
      const text = document.getElementById('transcript').innerText;
      return { steerTags, continueCount: (text.match(/continue/g) ?? []).length };
    })()`);
    check(
      'the resume was queued, not steered into the running turn',
      shape.steerTags.length === 0,
      JSON.stringify(shape.steerTags),
    );

    // The resume has to arrive as its own user prompt, not folded into the running turn.
    const continueCall = model.log.findIndex((body) =>
      JSON.stringify(body.messages ?? []).includes('continue'),
    );
    const asOwnPrompt =
      continueCall >= 0 &&
      JSON.stringify(model.log[continueCall].messages?.at(-1)?.content ?? '').includes('continue');
    check(
      'the queued resume reached the model as its own user prompt',
      asOwnPrompt,
      `${model.log.length} model calls, first carrying "continue" is #${continueCall + 1}`,
    );
  } catch (error) {
    keepHome = true;
    throw error;
  } finally {
    if (app) await app.stop();
    model.close();
    if (!keepHome) await dropHome(home);
    else console.log(`  kept the scratch home: ${home}`);
  }
}

/** Dumps the DOM the harness drives — for when a page gets restructured. */
async function phaseWalk() {
  section('walk');
  const portal = await mockPortal();
  const home = scratchHome('walk');
  const port = 9414;
  let app;
  try {
    const folder = join(home, 'workspace');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ workspace: { root: folder } }), 'utf8');
    app = await launch({ home, port });
    const { page } = app;
    await until(page, `!!document.querySelector('.onboarding-wizard')`, { label: 'the setup wizard' });
    await dismissWhatsNew(page);

    // Page by page: what a user sees and which footer button moves on.
    for (let step = 1; step <= 5; step += 1) {
      const dump = await page.evaluate(`(() => {
        const wrap = document.querySelector('.onboarding-wizard');
        if (!wrap) return null;
        return {
          lead: wrap.querySelector('.onboarding-lead')?.textContent?.trim() ?? '',
          steps: [...wrap.querySelectorAll('.onboarding-steps *')].map((n) => ({
            text: n.textContent.trim(), cls: n.className,
          })),
          inputs: [...wrap.querySelectorAll('input')].map((i) => ({
            type: i.type, id: i.id, name: i.name, placeholder: i.placeholder, value: i.value,
            label: i.closest('label, .onboarding-field')?.textContent?.trim() ?? null,
          })),
          buttons: [...wrap.querySelectorAll('button')].map((b) => ({ text: b.textContent.trim(), cls: b.className, disabled: b.disabled })),
          foot: [...wrap.querySelectorAll('.modal-foot button')].map((b) => ({ text: b.textContent.trim(), disabled: b.disabled })),
        };
      })()`);
      console.log(`-- page ${step}`);
      console.log(JSON.stringify(dump, null, 2));
      const moved = await page.evaluate(`(() => {
        const wrap = document.querySelector('.onboarding-wizard');
        const next = [...(wrap?.querySelectorAll('.modal-foot button') ?? [])].pop();
        if (!next || next.disabled) return next ? next.textContent.trim() : 'no footer button';
        next.click();
        return 'clicked';
      })()`);
      console.log(`   next: ${moved}`);
      if (moved !== 'clicked') break;
      await sleep(600);
    }
    console.log('model picker:', JSON.stringify(await topBarModels(page)));
  } catch (error) {
    keepHome = true;
    throw error;
  } finally {
    if (app) await app.stop();
    portal.close();
    if (!keepHome) await dropHome(home);
    else console.log(`  kept the scratch home: ${home}`);
  }
}

/* ------------------------------------------------------------------ runner */

const phases = { wizard: phaseWizard, steps: phaseSteps, queue: phaseQueue, walk: phaseWalk };
const asked = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const names = asked.length ? asked : ['wizard', 'steps', 'queue'];
const unknown = names.filter((n) => !phases[n]);
if (unknown.length) {
  console.error(`[manual] unknown phase(s): ${unknown.join(', ')} — known: ${Object.keys(phases).join(', ')}`);
  process.exit(2);
}

for (const name of names) {
  keepHome = false;
  try {
    await phases[name]();
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

console.log(`\n${failed === 0 ? 'all manual checks passed' : `${failed} manual check(s) failed`}`);
process.exit(failed === 0 ? 0 : 1);
