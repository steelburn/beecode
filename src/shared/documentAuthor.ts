import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { paths } from './tools';

/**
 * Who a generated document belongs to.
 *
 * Every Office package carries `dc:creator` and `cp:lastModifiedBy`, and a document that
 * names its *library* as the author (python-pptx ships a template written by its own
 * author; Excel writers used to ship no `docProps` at all) is not the user's document —
 * it is a stranger's. This module answers "whose document is this?" once, so every writer
 * and every post-write stamp asks the same question:
 *
 *   1. the signed-in Microsoft account's display name, when we have one;
 *   2. `documentAuthor` in `~/.beecode/config.json`, when the user set it;
 *   3. the OS account (its full name where the platform exposes one, else the login name);
 *   4. an explicit caller-supplied fallback — `beeCode` — and nothing else. It is never a
 *      silent default for Word/Excel/PowerPoint metadata; only `pdf_generate` asks for it.
 *
 * Offline by construction: nothing here touches the network, and each step degrades to the
 * next on any error.
 */

export type AuthorSource = 'microsoft' | 'config' | 'os' | 'fallback';

export interface DocumentAuthor {
  /** The name that goes into the document metadata. Never a library name. */
  name: string;
  source: AuthorSource;
}

/** The explicit, last-resort name — used only where a caller asks for it. */
export const FALLBACK_AUTHOR = 'beeCode';

/** What a completed Microsoft sign-in tells us about the account. */
export interface SignedInAccount {
  displayName?: string;
  /** UPN / e-mail, kept so the Integrations panel can show which account signed in. */
  username?: string;
  /** ISO instant of the sign-in that produced this record. */
  signedInAt?: string;
}

/** `~/.beecode/identity.json` — written when a sign-in completes, read by every writer. */
export function identityFile(): string {
  return join(paths().home, 'identity.json');
}

export function readSignedInAccount(): SignedInAccount | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(identityFile(), 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    const account: SignedInAccount = {};
    if (typeof record.displayName === 'string' && record.displayName.trim()) {
      account.displayName = record.displayName.trim();
    }
    if (typeof record.username === 'string' && record.username.trim()) {
      account.username = record.username.trim();
    }
    if (typeof record.signedInAt === 'string' && record.signedInAt.trim()) {
      account.signedInAt = record.signedInAt.trim();
    }
    return account.displayName || account.username ? account : null;
  } catch {
    return null;
  }
}

/**
 * Remember who signed in, so a document written tomorrow still names the user.
 *
 * Fields are merged over whatever is there: a sign-in that only reports the UPN must not
 * wipe the display name an earlier one captured.
 */
export function rememberSignedInAccount(account: SignedInAccount, at: Date = new Date()): SignedInAccount {
  const previous = readSignedInAccount() ?? {};
  const merged: SignedInAccount = {
    ...previous,
    ...(account.displayName ? { displayName: account.displayName } : {}),
    ...(account.username ? { username: account.username } : {}),
    signedInAt: at.toISOString(),
  };
  const file = identityFile();
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  } catch {
    /* a read-only home must not break the document we were about to write */
  }
  return merged;
}

/** Names already looked up in the OS, so a stamp does not spawn a shell every time. */
const osNameCache = new Map<string, string | undefined>();

/** The OS account name: the account's full name where the platform exposes it, else the login. */
export function osAccountName(): string | undefined {
  let login: string;
  try {
    login = userInfo().username;
  } catch {
    return undefined;
  }
  if (!login) return undefined;
  if (!osNameCache.has(login)) osNameCache.set(login, platformFullName(login));
  return osNameCache.get(login) ?? login;
}

/**
 * A best-effort full name. Localised Windows prints a localised label, so the lookup
 * simply fails on a non-English install and the login name is used instead — never a
 * reason to fail a write.
 */
function platformFullName(login: string): string | undefined {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('net', ['user', login], {
        encoding: 'utf8',
        timeout: 1500,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const named = /^[ \t]*Full Name[ \t]+(\S.*)$/im.exec(out);
      return tidy(named?.[1]);
    }
    if (process.platform === 'darwin') {
      const out = execFileSync('id', ['-F', login], {
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return tidy(out);
    }
    const out = execFileSync('getent', ['passwd', login], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const gecos = out.split(':')[4];
    return tidy(gecos?.split(',')[0]);
  } catch {
    return undefined;
  }
}

function tidy(value: string | undefined): string | undefined {
  const trimmed = (value ?? '').replace(/\s+/g, ' ').trim();
  return trimmed && trimmed.toLowerCase() !== 'none' ? trimmed : undefined;
}

/** `documentAuthor` from `~/.beecode/config.json`, if the user configured one. */
export function configuredAuthor(): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(paths().config, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return undefined;
    const value = (parsed as Record<string, unknown>).documentAuthor;
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the document author. The fallback is only used when a caller passes one: with
 * no signed-in account, no configured name and no OS account there is nothing truthful to
 * write, and a caller that must write something (the PDF writer) says so explicitly.
 */
export function documentAuthor(fallback?: string): DocumentAuthor {
  const signedIn = readSignedInAccount()?.displayName;
  if (signedIn) return { name: signedIn, source: 'microsoft' };
  const configured = configuredAuthor();
  if (configured) return { name: configured, source: 'config' };
  const os = osAccountName();
  if (os) return { name: os, source: 'os' };
  return { name: fallback?.trim() || FALLBACK_AUTHOR, source: 'fallback' };
}
