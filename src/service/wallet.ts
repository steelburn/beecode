import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { WalletEntryInput, WalletEntryKind, WalletEntryView } from '../shared/protocol';
import { paths } from '../shared/tools';

/**
 * The Safe Wallet: one encrypted place for every credential a remote needs.
 *
 * `config.json` is plain user state and `secrets.json` is plain text, so neither may hold a
 * password the user types for a remote folder. Values here are sealed with AES-256-GCM before
 * they touch the disk, under a key the host supplies from the OS keychain (Electron
 * `safeStorage`, passed in as `BEECODE_WALLET_KEY`) or, when there is none, a random key file
 * only this user can read. The renderer never receives a secret value — `list()` returns the
 * field NAMES, and a save that leaves a field out keeps what is already stored, so reusing an
 * entry never requires re-typing its password.
 */

/** What is on disk per entry: the view fields plus the sealed values. */
interface StoredEntry {
  id: string;
  label: string;
  kind: WalletEntryKind;
  settings: Record<string, string>;
  /** `seal(JSON.stringify(secrets))` — never plain text. */
  sealed: string;
  /** `seal(JSON.stringify(session))`: a token or cookie obtained at runtime. */
  sealedSession?: string;
  sessionExpiresAt?: string;
  updatedAt: string;
}

interface FileShape {
  version: 1;
  entries: StoredEntry[];
}

/** A decrypted entry. Stays inside the service — the renderer only ever sees the view. */
export interface WalletEntry {
  id: string;
  label: string;
  kind: WalletEntryKind;
  settings: Record<string, string>;
  secrets: Record<string, string>;
  /** Runtime token/cookie cached for reuse, with the moment it stops being usable. */
  session?: { values: Record<string, string>; expiresAt?: string };
  updatedAt: string;
}

export interface WalletOptions {
  /** Where the entries live; defaults to `<beeCodeHome>/wallet.json`. */
  file?: string;
  /** Fallback key file, used when the host passed no `BEECODE_WALLET_KEY`. */
  keyFile?: string;
  /** Injected for tests: the clock. */
  now?: () => number;
  warn?: (message: string) => void;
}

export class WalletStore {
  private entries = new Map<string, WalletEntry>();
  private key?: Buffer;
  private loaded = false;
  private readonly file: string;
  private readonly keyFile: string;
  private readonly now: () => number;
  private readonly warn: (message: string) => void;

  constructor(options: WalletOptions = {}) {
    this.file = options.file ?? paths().wallet;
    this.keyFile = options.keyFile ?? paths().walletKey;
    this.now = options.now ?? (() => Date.now());
    this.warn = options.warn ?? (() => undefined);
  }

  /** The file is read on first use, so the service can hand in a logger after construction. */
  private ready(): void {
    if (this.loaded) return;
    this.loaded = true;
    this.readFromDisk();
  }

  /** Every entry as the renderer may see it: settings and field names, never a value. */
  list(): WalletEntryView[] {
    this.ready();
    return [...this.entries.values()]
      .map((entry) => ({
        id: entry.id,
        label: entry.label,
        kind: entry.kind,
        settings: { ...entry.settings },
        secretNames: Object.keys(entry.secrets).sort(),
        updatedAt: entry.updatedAt,
        session: Boolean(entry.session),
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }

  /** Full entry for the service's own use (auth resolution). */
  load(id: string): WalletEntry | undefined {
    this.ready();
    const entry = this.entries.get(id);
    return entry ? { ...entry, settings: { ...entry.settings }, secrets: { ...entry.secrets } } : undefined;
  }

  get(id: string): WalletEntry | undefined {
    return this.load(id);
  }

  /** Create or update an entry. A secret passed as `undefined` keeps the stored value. */
  save(input: WalletEntryInput): WalletEntryView {
    this.ready();
    const label = input.label.trim();
    if (!label) throw new Error('a Safe Wallet entry needs a label');
    const existing = input.id ? this.entries.get(input.id) : undefined;
    if (input.id && !existing) throw new Error(`no Safe Wallet entry with id "${input.id}"`);

    const secrets: Record<string, string> = { ...(existing?.secrets ?? {}) };
    let credentialsChanged = false;
    for (const [name, value] of Object.entries(input.secrets ?? {})) {
      if (value === undefined) continue;
      const trimmed = value.trim();
      if (trimmed) {
        if (secrets[name] !== trimmed) credentialsChanged = true;
        secrets[name] = trimmed;
      } else if (name in secrets) {
        delete secrets[name];
        credentialsChanged = true;
      }
    }

    const settings: Record<string, string> = {};
    for (const [name, value] of Object.entries(input.settings ?? {})) {
      const trimmed = typeof value === 'string' ? value.trim() : '';
      if (trimmed) settings[name] = trimmed;
    }

    const entry: WalletEntry = {
      id: existing?.id ?? this.uniqueId(slugify(label)),
      label,
      kind: input.kind,
      settings,
      secrets,
      // A cached token belongs to the credentials that obtained it: new ones invalidate it.
      session: existing && !credentialsChanged ? existing.session : undefined,
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.entries.set(entry.id, entry);
    this.persist();
    return this.list().find((view) => view.id === entry.id)!;
  }

  remove(id: string): void {
    this.ready();
    if (!this.entries.delete(id)) throw new Error(`no Safe Wallet entry with id "${id}"`);
    this.persist();
  }

  /** Cache a token/cookie obtained at runtime so the next request reuses it. */
  setSession(id: string, values: Record<string, string>, expiresAt?: string): void {
    this.ready();
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.session = { values, expiresAt };
    this.persist();
  }

  /** The cached session while it is still valid; `undefined` once it expired. */
  session(id: string): { values: Record<string, string>; expiresAt?: string } | undefined {
    this.ready();
    const session = this.entries.get(id)?.session;
    if (!session) return undefined;
    const until = session.expiresAt ? Date.parse(session.expiresAt) : NaN;
    if (Number.isFinite(until) && until - 30_000 <= this.now()) return undefined;
    return session;
  }

  clearSession(id: string): void {
    const entry = this.entries.get(id);
    if (!entry?.session) return;
    entry.session = undefined;
    this.persist();
  }

  // ------------------------------------------------------------------ storage

  private readFromDisk(): void {
    if (!existsSync(this.file)) return;
    let parsed: FileShape;
    try {
      parsed = JSON.parse(readFileSync(this.file, 'utf8')) as FileShape;
    } catch (error) {
      this.warn(`Safe Wallet file is unreadable (${error instanceof Error ? error.message : error}); starting empty`);
      return;
    }
    for (const stored of parsed.entries ?? []) {
      try {
        const secrets = JSON.parse(this.open(stored.sealed)) as Record<string, string>;
        const session = stored.sealedSession
          ? (JSON.parse(this.open(stored.sealedSession)) as Record<string, string>)
          : undefined;
        this.entries.set(stored.id, {
          id: stored.id,
          label: stored.label,
          kind: stored.kind,
          settings: stored.settings ?? {},
          secrets,
          session: session ? { values: session, expiresAt: stored.sessionExpiresAt } : undefined,
          updatedAt: stored.updatedAt,
        });
      } catch (error) {
        // One unreadable entry (key rotated, file edited by hand) must not sink the others.
        this.warn(`Safe Wallet entry "${stored.id}" could not be decrypted: ${error instanceof Error ? error.message : error}`);
      }
    }
  }

  private persist(): void {
    const entries: StoredEntry[] = [...this.entries.values()].map((entry) => ({
      id: entry.id,
      label: entry.label,
      kind: entry.kind,
      settings: entry.settings,
      sealed: this.seal(JSON.stringify(entry.secrets)),
      sealedSession: entry.session ? this.seal(JSON.stringify(entry.session.values)) : undefined,
      sessionExpiresAt: entry.session?.expiresAt,
      updatedAt: entry.updatedAt,
    }));
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, `${JSON.stringify({ version: 1, entries } satisfies FileShape, null, 2)}\n`, 'utf8');
    try {
      chmodSync(this.file, 0o600);
    } catch {
      /* Windows relies on the per-user profile ACL */
    }
  }

  /** The sealing key: the host's OS-protected key when there is one, else our own key file. */
  private sealingKey(): Buffer {
    if (this.key) return this.key;
    const fromEnv = process.env.BEECODE_WALLET_KEY ? keyFromText(process.env.BEECODE_WALLET_KEY) : undefined;
    this.key = fromEnv ?? this.readKeyFile() ?? this.createKeyFile();
    return this.key;
  }

  private readKeyFile(): Buffer | undefined {
    if (!existsSync(this.keyFile)) return undefined;
    const raw = readFileSync(this.keyFile, 'utf8').trim();
    return raw ? keyFromText(raw) : undefined;
  }

  private createKeyFile(): Buffer {
    const fresh = randomBytes(32);
    mkdirSync(dirname(this.keyFile), { recursive: true });
    writeFileSync(this.keyFile, `${fresh.toString('base64')}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(this.keyFile, 0o600);
    } catch {
      /* Windows relies on the per-user profile ACL */
    }
    return fresh;
  }

  private seal(value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.sealingKey(), iv);
    const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), body.toString('base64')].join(':');
  }

  private open(sealed: string): string {
    const [version, iv, tag, body] = sealed.split(':');
    if (version !== 'v1' || !iv || !tag || !body) throw new Error('unknown entry format');
    const decipher = createDecipheriv('aes-256-gcm', this.sealingKey(), Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString('utf8');
  }

  private uniqueId(base: string): string {
    if (!this.entries.has(base)) return base;
    for (let n = 2; ; n += 1) {
      const candidate = `${base}-${n}`;
      if (!this.entries.has(candidate)) return candidate;
    }
  }
}

/** `24 hex`, a base64 key, or any passphrase (hashed) — whatever the host had to offer. */
function keyFromText(text: string): Buffer | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (/^[0-9a-f]{64}$/i.test(trimmed)) return Buffer.from(trimmed, 'hex');
  const base64 = Buffer.from(trimmed, 'base64');
  if (base64.length === 32) return base64;
  return createHash('sha256').update(trimmed, 'utf8').digest();
}

/** Entry ids are readable slugs of the label: `sharepoint-finance`. */
function slugify(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || 'entry';
}
