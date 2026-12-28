/**
 * Probe (run by `scripts/probes/probe-signin.mjs`): can a login made in an installed
 * Chrome/Edge be moved into an Electron partition? See `docs/browser-external-signin.md`.
 *
 * Per browser and variant: open the browser on a local login page with an empty profile and no
 * debugging flags, close its window, reopen it headless over `--remote-debugging-pipe`, read
 * the cookies, import them into a partition and ask the server whether it recognizes us.
 *
 * The login page issues its cookies only on the first hit, so a restored tab reloading it
 * cannot fake a surviving cookie.
 */
import { app, BrowserWindow, session, type CookiesSetDetails } from 'electron';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { browserUserAgent } from '../../src/shared/browser';

function arg(name: string): string {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  if (!hit) throw new Error(`missing --${name}=…`);
  return hit.slice(name.length + 3);
}

const reportPath = arg('report');
const profilesDir = arg('profiles');
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

const VARIANTS = {
  plain: { pref: false, openFlag: false, readFlag: false },
  'restore-pref': { pref: true, openFlag: false, readFlag: false },
  'restore-flag-both': { pref: false, openFlag: true, readFlag: true },
  'restore-flag-read': { pref: false, openFlag: false, readFlag: true },
  // Reopen with a window (not headless) to restore the session before reading.
  'headed-read': { pref: true, openFlag: true, readFlag: true },
  // Read over a debugging pipe while the window is still open.
  'live-pipe': { pref: false, openFlag: false, readFlag: false },
};
type Variant = keyof typeof VARIANTS;

const EXPECTED = ['sid_session', 'sid_persistent'];

interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  secure: boolean;
  httpOnly: boolean;
  session: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

function optionalArg(name: string): string | undefined {
  return process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
}

function findBrowsers(): { name: string; path: string }[] {
  const roots = [process.env['ProgramFiles'], process.env['ProgramFiles(x86)'], process.env['LOCALAPPDATA']];
  const candidates =
    process.platform === 'win32'
      ? [
          ['chrome', 'Google/Chrome/Application/chrome.exe'],
          ['edge', 'Microsoft/Edge/Application/msedge.exe'],
        ].flatMap(([name, rel]) => roots.filter(Boolean).map((root) => ({ name: name!, path: join(root!, rel!) })))
      : process.platform === 'darwin'
        ? [
            { name: 'chrome', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
            { name: 'edge', path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
          ]
        : [
            { name: 'chrome', path: '/usr/bin/google-chrome' },
            { name: 'edge', path: '/usr/bin/microsoft-edge' },
          ];
  const found = new Map<string, string>();
  for (const c of candidates) if (!found.has(c.name) && existsSync(c.path)) found.set(c.name, c.path);
  return [...found].map(([name, path]) => ({ name, path }));
}

const exited = (child: ChildProcess, ms: number) =>
  new Promise<boolean>((done) => {
    if (child.exitCode !== null || child.signalCode !== null) return done(true);
    const timer = setTimeout(() => done(false), ms);
    child.once('exit', () => {
      clearTimeout(timer);
      done(true);
    });
  });

/** What clicking the window's X does: a polite close, never a forced kill. */
function closeWindow(child: ChildProcess): void {
  if (process.platform === 'win32') execFile('taskkill', ['/PID', String(child.pid)], () => {});
  else child.kill('SIGTERM');
}

/** Read every cookie from a browser over its CDP pipe, then ask it to close. */
async function readCookies(child: ChildProcess): Promise<CdpCookie[]> {
  const input = child.stdio[3] as Writable;
  const output = child.stdio[4] as Readable;
  let buffer = '';
  const pending = new Map<number, (result: any) => void>();
  output.on('data', (chunk) => {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf('\0')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      pending.get(message.id)?.(message);
    }
  });
  let id = 0;
  const send = (method: string) =>
    new Promise<any>((done, fail) => {
      const mine = ++id;
      const timer = setTimeout(() => fail(new Error(`CDP ${method} timed out`)), 15_000);
      pending.set(mine, (message) => {
        clearTimeout(timer);
        if (message.error) fail(new Error(message.error.message));
        else done(message.result);
      });
      input.write(`${JSON.stringify({ id: mine, method })}\0`);
    });
  try {
    // Give a restored session time to load, so any traffic it causes is observed.
    await sleep(2_000);
    const { cookies } = await send('Storage.getCookies');
    await send('Browser.close').catch(() => {});
    return cookies;
  } finally {
    if (!(await exited(child, 10_000))) child.kill();
  }
}

function toElectronCookie(c: CdpCookie): CookiesSetDetails {
  const host = c.domain.replace(/^\./, '');
  return {
    url: `${c.secure ? 'https' : 'http'}://${host}${c.path}`,
    name: c.name,
    value: c.value,
    path: c.path,
    secure: c.secure,
    httpOnly: c.httpOnly,
    // A host-only cookie must be set without `domain`, or it widens to subdomains.
    ...(c.domain.startsWith('.') ? { domain: c.domain } : {}),
    ...(c.session ? {} : { expirationDate: c.expires }),
    sameSite: c.sameSite === 'Strict' ? 'strict' : c.sameSite === 'Lax' ? 'lax' : c.sameSite === 'None' ? 'no_restriction' : 'unspecified',
  };
}

async function main(): Promise<unknown> {
  const hits: { run: string; phase: string; path: string }[] = [];
  const issued = new Set<string>();
  let phase = 'open';
  const webdriver = new Map<string, boolean>();
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const run = url.searchParams.get('run') ?? '';
    hits.push({ run, phase, path: url.pathname });
    if (url.pathname === '/webdriver') {
      webdriver.set(run, url.searchParams.get('value') === 'true');
      response.end();
      return;
    }
    if (url.pathname === '/login' && !issued.has(run)) {
      issued.add(run);
      response.setHeader('set-cookie', [
        `sid_session=${run}; Path=/; HttpOnly; SameSite=Lax`,
        `sid_persistent=${run}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600`,
      ]);
    }
    if (url.pathname === '/me') {
      const cookie = request.headers.cookie ?? '';
      response.end(JSON.stringify(EXPECTED.filter((name) => cookie.includes(`${name}=${run}`))));
      return;
    }
    response.setHeader('content-type', 'text/html');
    response.end('<title>beeCode sign-in probe</title><p>Test login. This window closes by itself.</p>' +
        `<script>fetch('/webdriver?run=' + new URLSearchParams(location.search).get('run') + '&value=' + navigator.webdriver)</script>`);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const results: Record<string, unknown>[] = [];
  for (const browser of findBrowsers()) {
    for (const variant of Object.keys(VARIANTS) as Variant[]) {
      const run = `${browser.name}-${variant}`;
      const options = VARIANTS[variant];
      const profile = join(profilesDir, run);
      const result: Record<string, unknown> = { browser: browser.name, variant };
      results.push(result);
      let child: ChildProcess | undefined;
      try {
        rmSync(profile, { recursive: true, force: true });
        mkdirSync(join(profile, 'Default'), { recursive: true });
        if (options.pref) {
          writeFileSync(join(profile, 'Default', 'Preferences'), JSON.stringify({ session: { restore_on_startup: 1 } }));
        }

        phase = 'open';
        const live = variant === 'live-pipe';
        child = spawn(
          browser.path,
          [
            ...(live ? ['--remote-debugging-pipe'] : []),
            `--user-data-dir=${profile}`,
            '--no-first-run',
            '--no-default-browser-check',
            ...(options.openFlag ? ['--restore-last-session'] : []),
            `${origin}/login?run=${run}`,
          ],
          { stdio: live ? ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] : 'ignore' },
        );
        const deadline = Date.now() + 20_000;
        while (!issued.has(run) && Date.now() < deadline) await sleep(200);
        if (!issued.has(run)) throw new Error('browser never loaded the login page');
        await sleep(3_000);
        result.pageSawWebdriver = webdriver.get(run);
        let reader = child;
        if (!live) {
          closeWindow(child);
          result.closedPolitely = await exited(child, 15_000);
          if (!result.closedPolitely) child.kill();
          await sleep(1_500);
          reader = spawn(
            browser.path,
            [
              ...(variant === 'headed-read' ? [] : ['--headless=new']),
              '--remote-debugging-pipe',
              `--user-data-dir=${profile}`,
              '--no-first-run',
              ...(options.readFlag ? ['--restore-last-session'] : []),
            ],
            { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
          );
        }

        phase = 'read';
        const cookies = await readCookies(reader);
        const ours = cookies.filter((c) => c.domain === '127.0.0.1' && EXPECTED.includes(c.name));
        result.read = ours.map((c) => c.name).sort();
        result.siteContactedWhileReading = hits.some((h) => h.run === run && h.phase === 'read');

        phase = 'verify';
        const partition = session.fromPartition(`signin-probe-${run}`);
        for (const cookie of ours) await partition.cookies.set(toElectronCookie(cookie));
        const win = new BrowserWindow({ show: false, webPreferences: { session: partition, sandbox: true } });
        try {
          await win.loadURL(`${origin}/me?run=${run}`);
          result.recognizedInElectron = JSON.parse(await win.webContents.executeJavaScript('document.body.innerText'));
        } finally {
          win.destroy();
        }
      } catch (error) {
        result.error = error instanceof Error ? error.message : String(error);
      } finally {
        if (child && !(await exited(child, 0))) child.kill();
        await sleep(500);
        try {
          rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
        } catch {
          // Reported below: a profile that cannot be deleted is a finding.
        }
        result.profileDeleted = !existsSync(profile);
      }
    }
  }
  server.close();
  return { platform: process.platform, results };
}

/** Host, parent or subdomain match. No public suffix list: `--domain` widens it by hand. */
function belongsTo(cookieDomain: string, hosts: string[]): boolean {
  const domain = cookieDomain.replace(/^\./, '');
  return hosts.some(
    (host) => host === domain || domain.endsWith(`.${host}`) || (cookieDomain.startsWith('.') && host.endsWith(cookieDomain)),
  );
}

/** With `--keep`, the imported login survives the run so `--reopen` can check it later. */
const KEPT_PARTITION = 'persist:signin-probe-kept';
const keptPath = join(dirname(profilesDir), 'kept.json');

interface Kept {
  url: string;
  hosts: string[];
  importedAt: string;
  checks: unknown[];
}

function openPartition(name: string): Electron.Session {
  const partition = session.fromPartition(name);
  partition.setPermissionRequestHandler((_contents, _permission, allow) => allow(false));
  partition.setUserAgent(browserUserAgent('chrome', app.userAgentFallback));
  return partition;
}

async function lookAround(partition: Electron.Session, url: string): Promise<void> {
  const win = new BrowserWindow({
    width: 1200,
    height: 850,
    title: 'beeCode probe: are you signed in? Close this window when done.',
    webPreferences: { session: partition, sandbox: true },
  });
  const closed = new Promise<void>((done) => win.once('closed', () => done()));
  // A redirect can reject the load even though the page arrives, so the window stays open.
  win.loadURL(url).catch(() => {});
  await closed;
}

/** Names, domains and expiry of the kept cookies. Never values. */
async function describe(partition: Electron.Session, hosts: string[]): Promise<unknown[]> {
  const cookies = await partition.cookies.get({});
  return cookies
    .filter((c) => belongsTo(c.domain ?? '', hosts))
    .map((c) => ({
      name: c.name,
      domain: c.domain,
      expires: c.expirationDate ? new Date(c.expirationDate * 1000).toISOString() : 'session',
    }));
}

/** Open the kept login again, in a new process and without signing in. */
async function reopen(): Promise<unknown> {
  if (!existsSync(keptPath)) throw new Error('nothing kept: sign in first with --url=… --keep');
  const kept = JSON.parse(readFileSync(keptPath, 'utf8')) as Kept;
  const partition = openPartition(KEPT_PARTITION);
  const openedAt = new Date();
  const hoursSinceImport = Number(((openedAt.getTime() - Date.parse(kept.importedAt)) / 3_600_000).toFixed(2));
  const cookiesAtOpen = await describe(partition, kept.hosts);
  await lookAround(partition, kept.url);
  const cookiesAtClose = await describe(partition, kept.hosts);
  await partition.cookies.flushStore();
  kept.checks.push({ at: openedAt.toISOString(), hoursSinceImport, cookies: cookiesAtOpen.length });
  writeFileSync(keptPath, JSON.stringify(kept, null, 2));
  return { url: kept.url, importedAt: kept.importedAt, hoursSinceImport, checks: kept.checks, cookiesAtOpen, cookiesAtClose };
}

/**
 * A real sign-in, done by the person running the probe. Cookie values are never written to the
 * report or the console: only names, domains and expiry.
 */
async function manual(url: string): Promise<unknown> {
  const wanted = optionalArg('browser');
  const browser = findBrowsers().find((b) => !wanted || b.name === wanted);
  if (!browser) throw new Error(`no ${wanted ?? 'Chrome or Edge'} installation found`);
  const hosts = [new URL(url).hostname, ...(optionalArg('domain')?.split(',') ?? [])];
  const profile = join(profilesDir, 'manual');
  const result: Record<string, unknown> = { browser: browser.name, hosts };
  let child: ChildProcess | undefined;
  try {
    rmSync(profile, { recursive: true, force: true });
    mkdirSync(profile, { recursive: true });
    const started = Date.now();
    // No debugging or automation flags: the sign-in page must see an ordinary browser.
    child = spawn(
      browser.path,
      [`--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-background-mode', url],
      { stdio: 'ignore' },
    );
    await new Promise<void>((done, fail) => {
      child!.once('exit', () => done());
      child!.once('error', fail);
    });
    if (Date.now() - started < 5_000) throw new Error('the browser exited at once, so there was no time to sign in');
    await sleep(1_500);

    child = spawn(
      browser.path,
      ['--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-first-run'],
      { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
    );
    const cookies = await readCookies(child);
    // The cookies are in memory now, so the login need not stay on disk while you look around.
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    const ours = cookies.filter((c) => belongsTo(c.domain, hosts));
    result.leftBehindDomains = [...new Set(cookies.filter((c) => !ours.includes(c)).map((c) => c.domain))].sort();

    const keep = process.argv.includes('--keep');
    const partition = openPartition(keep ? KEPT_PARTITION : 'signin-probe-manual');
    if (keep) await partition.clearStorageData();
    const copied: unknown[] = [];
    for (const cookie of ours) {
      const entry: Record<string, unknown> = {
        name: cookie.name,
        domain: cookie.domain,
        expires: cookie.session ? 'session' : new Date(cookie.expires * 1000).toISOString(),
      };
      try {
        await partition.cookies.set(toElectronCookie(cookie));
      } catch (error) {
        entry.rejected = error instanceof Error ? error.message : String(error);
      }
      copied.push(entry);
    }
    result.cookies = copied;

    const importedAt = new Date().toISOString();
    await lookAround(partition, url);
    if (keep) {
      await partition.cookies.flushStore();
      writeFileSync(keptPath, JSON.stringify({ url, hosts, importedAt, checks: [] } satisfies Kept, null, 2));
      result.kept = 'check later with --reopen, delete with --forget';
    } else {
      await partition.clearStorageData();
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  } finally {
    if (child && !(await exited(child, 0))) child.kill();
    await sleep(500);
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    } catch {
      // Reported below.
    }
    result.profileDeleted = !existsSync(profile);
  }
  return result;
}

app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  try {
    const url = optionalArg('url');
    writeFileSync(reportPath, JSON.stringify(await (process.argv.includes('--reopen') ? reopen() : url ? manual(url) : main()), null, 2));
  } catch (error) {
    writeFileSync(reportPath, JSON.stringify({ error: String(error) }));
  }
  app.quit();
});
