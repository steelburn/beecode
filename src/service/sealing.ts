import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { paths } from '../shared/tools';

/**
 * One sealing key and one sealed-value format for every credential store in the service.
 *
 * `WalletStore` introduced AES-256-GCM under a key the Electron main process hands over as
 * `BEECODE_WALLET_KEY` (protected by Electron `safeStorage`, src/main/walletKey.ts), with a
 * 0600 random key file as the fallback. `SecretsStore` — LLM API keys, the portal password,
 * knowledge secrets — seals with the same key and the same construction, so one module
 * resolves the key and one module knows the wire format.
 *
 * A sealed value is self-describing: `enc:v1:<iv>:<tag>:<ciphertext>`, three base64 fields,
 * with a fresh random 12-byte IV per value (never per file, never reused). A value without
 * that prefix is legacy plaintext — which is what makes migration a read path, not a script.
 */
export const SEALED_PREFIX = 'enc:v1:';

/** `64 hex`, a base64 key, or any passphrase (hashed) — whatever the host had to offer. */
export function keyFromText(text: string): Buffer | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (/^[0-9a-f]{64}$/i.test(trimmed)) return Buffer.from(trimmed, 'hex');
  const base64 = Buffer.from(trimmed, 'base64');
  if (base64.length === 32) return base64;
  return createHash('sha256').update(trimmed, 'utf8').digest();
}

export interface SealingKeyOptions {
  /** Where the fallback key file lives; defaults to `<beeCodeHome>/wallet.key`. */
  keyFile?: string;
  /**
   * Mint a key file when there is none. Only `WalletStore` may: it always owned that file,
   * and a second store minting a second key would make the first one's values unreadable.
   */
  createIfMissing?: boolean;
  /** Injected for tests: where the host's key comes from. */
  env?: Record<string, string | undefined>;
}

/** Resolves the sealing key once and seals/opens values with it. */
export class SealingKey {
  private readonly keyFile: string;
  private readonly createIfMissing: boolean;
  private readonly env: Record<string, string | undefined>;
  private cached: Buffer | undefined;
  private resolved = false;
  private missing: string | undefined;

  constructor(options: SealingKeyOptions = {}) {
    this.keyFile = options.keyFile ?? paths().walletKey;
    this.createIfMissing = options.createIfMissing === true;
    this.env = options.env ?? process.env;
  }

  /** The 32 key bytes, or `undefined` when the host passed none and there is no key file. */
  key(): Buffer | undefined {
    if (this.resolved) return this.cached;
    this.resolved = true;
    const fromEnv = this.env.BEECODE_WALLET_KEY ? keyFromText(this.env.BEECODE_WALLET_KEY) : undefined;
    this.cached = fromEnv ?? this.readKeyFile() ?? (this.createIfMissing ? this.createKeyFile() : undefined);
    if (!this.cached) {
      this.missing = `the wallet key is unavailable (no BEECODE_WALLET_KEY and no usable ${this.keyFile})`;
    }
    return this.cached;
  }

  /** Why there is no key, as a clause for a status line; `undefined` when there is one. */
  unavailable(): string | undefined {
    this.key();
    return this.missing;
  }

  /** Where the fallback key file is read from, so a message can name it. */
  path(): string {
    return this.keyFile;
  }

  /** `enc:v1:<iv>:<tag>:<ciphertext>` with a fresh IV. Throws when there is no key. */
  seal(plain: string): string {
    const key = this.key();
    if (!key) throw new Error(`cannot seal: ${this.missing}`);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const fields = [iv.toString('base64'), cipher.getAuthTag().toString('base64'), body.toString('base64')];
    return `${SEALED_PREFIX}${fields.join(':')}`;
  }

  /** The plaintext of a sealed value. Accepts the wallet's older unprefixed `v1:` form too. */
  open(sealed: string): string {
    const key = this.key();
    if (!key) throw new Error(`cannot open: ${this.missing}`);
    const body = sealed.startsWith('enc:') ? sealed.slice('enc:'.length) : sealed;
    const [version, iv, tag, data] = body.split(':');
    if (version !== 'v1' || !iv || !tag || !data) throw new Error('unknown sealed format');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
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
}

/** True for a value sealed by this module (`enc:v1:`); everything else is legacy plaintext. */
export function isSealedValue(value: string): boolean {
  return value.startsWith(SEALED_PREFIX);
}
