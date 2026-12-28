/**
 * Sign in through an installed Chrome/Edge and bring the cookies back.
 * See `docs/browser-external-signin.md`. No Electron imports, so the rules are testable.
 *
 * The sign-in window gets an empty profile and no debugging or automation flags. Only after the
 * user closes it is the profile reopened headless to read the cookies. Session cookies are gone
 * by then, so only cookies with an expiry can be carried over. Cookie values are never logged.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';

export interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  secure: boolean;
  httpOnly: boolean;
  session: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  partitionKey?: unknown;
}

export interface ImportedCookie {
  url: string;
  name: string;
  value: string;
  domain?: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  expirationDate: number;
  sameSite: 'unspecified' | 'no_restriction' | 'lax' | 'strict';
}

export interface InstalledBrowser {
  name: 'Chrome' | 'Edge';
  path: string;
}

/** Domains whose cookies belong to a sign-in on `siteUrl`. */
export function signInDomains(siteUrl: string): string[] {
  const host = new URL(siteUrl).hostname.replace(/^www\./, '');
  // A Google app's login lives on the parent domain, shared with accounts.google.com.
  return host === 'google.com' || host.endsWith('.google.com') ? ['google.com'] : [host];
}

/** The cookies worth importing for `siteUrl`, in the shape `session.cookies.set` takes. */
export function cookiesToImport(cookies: CdpCookie[], siteUrl: string, now = Date.now()): ImportedCookie[] {
  const domains = signInDomains(siteUrl);
  const sameSite = { None: 'no_restriction', Lax: 'lax', Strict: 'strict' } as const;
  return cookies
    .filter((cookie) => {
      // Partitioned cookies would come back unpartitioned, which widens where they are sent.
      if (cookie.session || cookie.partitionKey || cookie.expires * 1000 <= now) return false;
      const shared = cookie.domain.startsWith('.');
      const domain = cookie.domain.replace(/^\./, '');
      return domains.some(
        (site) => domain === site || domain.endsWith(`.${site}`) || (shared && site.endsWith(`.${domain}`)),
      );
    })
    .map((cookie) => ({
      url: `${cookie.secure ? 'https' : 'http'}://${cookie.domain.replace(/^\./, '')}${cookie.path}`,
      name: cookie.name,
      value: cookie.value,
      // Leaving `domain` out is what keeps a host-only cookie host-only.
      ...(cookie.domain.startsWith('.') ? { domain: cookie.domain } : {}),
      path: cookie.path,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      expirationDate: cookie.expires,
      sameSite: cookie.sameSite ? sameSite[cookie.sameSite] : 'unspecified',
    }));
}

export function findInstalledBrowser(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): InstalledBrowser | undefined {
  const windows = (tail: string): string[] =>
    [env['ProgramFiles'], env['ProgramFiles(x86)'], env['LOCALAPPDATA']]
      .filter((root): root is string => !!root)
      .map((root) => join(root, tail));
  const chrome =
    platform === 'win32'
      ? windows('Google/Chrome/Application/chrome.exe')
      : platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
        : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'];
  const edge =
    platform === 'win32'
      ? windows('Microsoft/Edge/Application/msedge.exe')
      : platform === 'darwin'
        ? ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
        : ['/usr/bin/microsoft-edge'];
  for (const [name, paths] of [['Chrome', chrome], ['Edge', edge]] as const) {
    const path = paths.find(exists);
    if (path) return { name, path };
  }
  return undefined;
}

const PROFILE_PREFIX = 'beecode-signin-';
const REMOVE = { recursive: true, force: true, maxRetries: 10, retryDelay: 300 } as const;

/** Profiles a crashed or killed run left behind. Recent ones may belong to another instance. */
async function sweepStaleProfiles(tempDir: string): Promise<void> {
  for (const entry of await readdir(tempDir)) {
    if (!entry.startsWith(PROFILE_PREFIX)) continue;
    const path = join(tempDir, entry);
    const info = await stat(path).catch(() => undefined);
    if (info && Date.now() - info.mtimeMs > 86_400_000) await rm(path, REMOVE).catch(() => undefined);
  }
}

function finished(child: ChildProcess): Promise<void> {
  return new Promise((done, fail) => {
    child.once('exit', () => done());
    child.once('error', fail);
  });
}

async function readCookies(child: ChildProcess): Promise<CdpCookie[]> {
  const input = child.stdio[3] as Writable;
  const output = child.stdio[4] as Readable;
  const exit = finished(child);
  let buffer = '';
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<CdpCookie[]>((done, fail) => {
      timer = setTimeout(() => fail(new Error('the browser did not hand over its cookies')), 20_000);
      exit.then(() => fail(new Error('the browser closed before handing over its cookies')), fail);
      input.on('error', fail);
      output.setEncoding('utf8');
      output.on('data', (chunk: string) => {
        buffer += chunk;
        let end: number;
        while ((end = buffer.indexOf('\0')) >= 0) {
          const message = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          if (message.id !== 1) continue;
          if (message.error) fail(new Error(message.error.message));
          else done(message.result.cookies);
        }
      });
      input.write(`${JSON.stringify({ id: 1, method: 'Storage.getCookies' })}\0`);
    });
  } finally {
    clearTimeout(timer);
    child.kill();
    await exit.catch(() => undefined);
  }
}

export interface SignInRun {
  /** Resolves once the user has closed the window and the profile is deleted. */
  cookies: Promise<CdpCookie[]>;
  /** Close the browser and delete the profile, synchronously enough to survive app quit. */
  cancel(): void;
}

export function startExternalSignIn(browser: InstalledBrowser, siteUrl: string, tempDir: string): SignInRun {
  // Anything but a web address could be read by the browser as a switch or a local file.
  if (!/^https?:\/\//i.test(siteUrl)) throw new Error('only a web address can be signed into');
  let child: ChildProcess | undefined;
  let profile: string | undefined;
  let cancelled = false;
  const check = (): void => {
    if (cancelled) throw new Error('sign-in cancelled');
  };

  const run = async (): Promise<CdpCookie[]> => {
    await sweepStaleProfiles(tempDir).catch(() => undefined);
    profile = await mkdtemp(join(tempDir, PROFILE_PREFIX));
    try {
      check();
      const common = [`--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check'];
      const started = Date.now();
      child = spawn(browser.path, [...common, '--disable-background-mode', siteUrl], { stdio: 'ignore' });
      await finished(child);
      check();
      if (Date.now() - started < 5_000) throw new Error(`${browser.name} closed at once`);
      // Let the browser's helper processes release the profile.
      await new Promise((done) => setTimeout(done, 1_500));
      check();
      child = spawn(browser.path, [...common, '--headless=new', '--remote-debugging-pipe'], {
        stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
      });
      const cookies = await readCookies(child);
      check();
      return cookies;
    } finally {
      child?.kill();
      await rm(profile, REMOVE).catch(() => undefined);
    }
  };

  return {
    cookies: run(),
    cancel: () => {
      cancelled = true;
      child?.kill();
      try {
        if (profile) rmSync(profile, REMOVE);
      } catch {
        // Still locked by the closing browser; the run's own cleanup or the next sweep gets it.
      }
    },
  };
}
