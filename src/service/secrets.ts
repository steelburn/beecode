import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { SecretsState } from '../shared/protocol';
import { paths } from '../shared/tools';
import { setSecretResolver } from './llm/types';
import { isSealedValue, SealingKey } from './sealing';

export interface SecretsOptions {
  /** Fallback sealing-key file; defaults to `<beeCodeHome>/wallet.key`, the wallet's own key. */
  keyFile?: string;
  /** Injected for tests: the clock that names a quarantine copy. */
  now?: () => number;
  /** Where a migration, a quarantine or a skipped entry is reported. */
  warn?: (message: string) => void;
}

/** How many `secrets.json.corrupt-*` copies are kept: the newest few, never a growing pile. */
const QUARANTINE_KEEP = 3;

/**
 * Write-only store for LLM API keys, keyed by model-preset id.
 *
 * `config.json` is plain user state — it gets shared in bug reports and sits in a
 * world-readable directory — so a key must never live there. The renderer may *send*
 * a key (it is typed into Settings in clear text by necessity), but the service never
 * returns one: `config.get` exposes only a `hasKey` flag.
 *
 * At rest every value is sealed with the same AES-256-GCM construction the Safe Wallet uses
 * (src/service/sealing.ts) under the same key, so `secrets.json` no longer holds readable key
 * material. A value without the `enc:v1:` prefix is read as legacy plain text and sealed
 * in place on that same load.
 */

/** Build a store and make it the source that `resolveApiKey` consults. */
export function installSecrets(file?: string, options: SecretsOptions = {}): SecretsStore {
  const store = new SecretsStore(file, options);
  setSecretResolver((preset) => store.get(preset.id));
  return store;
}

export class SecretsStore {
  private data: Record<string, string> = {};
  /**
   * Sealed values that would not open: a vanished or rotated key, or a damaged line. Kept
   * verbatim and written back unchanged, so no later save can destroy the only copy, and
   * reported — a value that cannot be read is never silently an empty string.
   */
  private unreadable: Record<string, string> = {};
  private sealing!: SealingKey;
  private loaded = false;
  /** False once the file existed and could not be parsed: nothing is written or pruned after. */
  private readable = true;
  /** Values still on disk as plain text — a migration waiting for a key to seal them with. */
  private plainCount = 0;
  private quarantinePath: string | undefined;
  private readonly file: string;
  private readonly keyFile: string | undefined;
  private readonly now: () => number;
  private readonly warn: (message: string) => void;

  constructor(file: string = paths().secrets, options: SecretsOptions = {}) {
    this.file = file;
    this.keyFile = options.keyFile;
    this.now = options.now ?? (() => Date.now());
    this.warn = options.warn ?? (() => {});
  }

  get(presetId: string): string | undefined {
    this.ensure();
    return this.data[presetId];
  }

  has(presetId: string): boolean {
    this.ensure();
    return Boolean(this.data[presetId]);
  }

  /**
   * Store a key, or delete it when the value is empty. Answers `true` when the file was
   * written, `false` when the write was refused — the file could not be read this run, or
   * there is no sealing key. A refused write leaves the file exactly as it was.
   */
  set(presetId: string, key: string | null | undefined): boolean {
    this.ensure();
    if (!this.readable) {
      this.warn(`key for "${presetId}" was not saved: secrets.json could not be read this run`);
      return false;
    }
    const value = (key ?? '').trim();
    const keyProblem = value ? this.sealing.unavailable() : undefined;
    if (keyProblem) {
      this.warn(`key for "${presetId}" was not saved: ${keyProblem}`);
      return false;
    }
    const before = { data: this.data[presetId], unreadable: this.unreadable[presetId] };
    if (value) this.data[presetId] = value;
    else delete this.data[presetId];
    delete this.unreadable[presetId];
    try {
      this.writeSealed();
      return true;
    } catch (error) {
      // Nothing reached the disk, so memory goes back to what the file still says.
      if (before.data === undefined) delete this.data[presetId];
      else this.data[presetId] = before.data;
      if (before.unreadable !== undefined) this.unreadable[presetId] = before.unreadable;
      this.warn(`key for "${presetId}" was not saved: ${message(error)}`);
      return false;
    }
  }

  /**
   * Drop keys for presets that no longer exist, so removed models leave no secret behind.
   * Refused after an unreadable file: the keep list comes from the config, and a config that
   * failed to load must never be able to empty the store.
   */
  prune(keepIds: readonly string[]): boolean {
    this.ensure();
    if (!this.readable) {
      this.warn('prune skipped: secrets.json could not be read this run');
      return false;
    }
    const keep = new Set(keepIds);
    const data = { ...this.data };
    const unreadable = { ...this.unreadable };
    let changed = false;
    for (const id of Object.keys(this.data)) {
      if (!keep.has(id)) {
        delete this.data[id];
        changed = true;
      }
    }
    for (const id of Object.keys(this.unreadable)) {
      if (!keep.has(id)) {
        delete this.unreadable[id];
        changed = true;
      }
    }
    if (!changed) return true;
    try {
      this.writeSealed();
      return true;
    } catch (error) {
      this.data = data;
      this.unreadable = unreadable;
      this.warn(`prune was not written: ${message(error)}`);
      return false;
    }
  }

  /** Is the file sealed, and when not, why — one line in Settings, no switch. */
  state(): SecretsState {
    this.ensure();
    if (!this.readable) {
      const where = this.quarantinePath
        ? `it was moved to ${this.quarantinePath}`
        : 'it could not be moved aside';
      return {
        sealed: false,
        reason: `secrets.json could not be read; ${where} and this run will not save keys`,
        ...(this.quarantinePath ? { quarantine: this.quarantinePath } : {}),
      };
    }
    const keyProblem = this.sealing.unavailable();
    if (keyProblem && this.plainCount > 0) {
      return { sealed: false, reason: `${keyProblem}, and ${this.plainCount} value(s) are still plain text` };
    }
    if (keyProblem) return { sealed: false, reason: keyProblem };
    if (this.plainCount > 0) {
      return { sealed: false, reason: `${this.plainCount} value(s) are still plain text in secrets.json` };
    }
    return { sealed: true };
  }

  /** Read the file once, on first use — by then the service logger exists (see WalletStore). */
  private ensure(): void {
    if (this.loaded) return;
    this.loaded = true;
    this.load();
  }

  private load(): void {
    if (!existsSync(this.file)) {
      // First ever run: nothing on disk to orphan, so the store may mint the wallet key file
      // the way WalletStore does. With entries present it may not — see below.
      this.sealing = this.sealer(true);
      return;
    }
    let parsed: Record<string, unknown>;
    try {
      const raw: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not a JSON object');
      parsed = raw as Record<string, unknown>;
    } catch (error) {
      this.quarantine(error);
      this.sealing = this.sealer(false);
      return;
    }
    const entries: Array<[string, string]> = [];
    for (const [presetId, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.trim()) entries.push([presetId, value]);
    }
    // A fresh key while entries exist would make every sealed one unreadable, so the key file
    // is minted only for an empty document.
    this.sealing = this.sealer(entries.length === 0);
    let plain = 0;
    for (const [presetId, value] of entries) {
      const text = value.trim();
      if (!isSealedValue(text)) {
        this.data[presetId] = text;
        plain += 1;
        continue;
      }
      try {
        this.data[presetId] = this.sealing.open(text);
      } catch (error) {
        this.unreadable[presetId] = text;
        this.warn(
          `secrets.json entry "${presetId}" could not be opened (${message(error)}); it is kept as it is and skipped for this run`,
        );
      }
    }
    this.plainCount = plain;
    if (plain > 0) this.sealInPlace();
    // The plain-text backup a migration left behind is a second copy of every key, so it goes
    // on the next start that finds the file sealed (never in the same run that made it).
    if (plain === 0) this.dropPlainBackup();
  }

  private sealer(createIfMissing: boolean): SealingKey {
    return new SealingKey({ keyFile: this.keyFile, createIfMissing });
  }

  /**
   * Migration: seal every plain-text value in one pass. The rewrite is atomic (a temp file in
   * the same directory, renamed over the target), and the plain-text original is first copied
   * to `secrets.json.plain.bak` — 0600 where a mode means anything. Replacing the only copy of
   * the user's keys with something that might not open them is not worth the tidiness.
   * With no key to seal with, the file is left exactly as it is and the state says so.
   */
  private sealInPlace(): void {
    const keyProblem = this.sealing.unavailable();
    if (keyProblem) {
      this.warn(`secrets.json still holds ${this.plainCount} plain-text value(s): ${keyProblem}`);
      return;
    }
    const backup = `${this.file}.plain.bak`;
    try {
      copyFileSync(this.file, backup);
      try {
        chmodSync(backup, 0o600);
      } catch {
        /* Windows relies on the per-user profile ACL */
      }
      this.writeSealed();
      this.plainCount = 0;
      this.warn(
        `secrets.json migrated to sealed values; a plain-text copy is at ${backup} and is removed on the next start`,
      );
    } catch (error) {
      this.warn(`secrets.json could not be migrated to sealed values (${message(error)}); it is left as it was`);
    }
  }

  /** Seal `data` and write the file atomically; `unreadable` entries go back byte for byte. */
  private writeSealed(): void {
    const out: Record<string, string> = { ...this.unreadable };
    for (const [presetId, value] of Object.entries(this.data)) out[presetId] = this.sealing.seal(value);
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp-${process.pid}`;
    // `mode` is honoured only when the file is created, and that is the point: a brand-new
    // secrets file must never be world-readable; Windows relies on the per-user profile ACL.
    writeFileSync(temp, `${JSON.stringify(out, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(temp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      /* ignore */
    }
  }

  /**
   * An unparseable file is moved out of the way, never overwritten: those bytes are the only
   * copy of the user's keys. The newest few copies are kept, older ones removed so that a
   * store that keeps failing cannot fill the directory.
   */
  private quarantine(error: unknown): void {
    this.readable = false;
    const target = `${this.file}.corrupt-${Math.floor(this.now())}`;
    try {
      renameSync(this.file, target);
      this.quarantinePath = target;
      this.capQuarantine(target);
      this.warn(
        `secrets.json could not be parsed (${message(error)}); the file was moved to ${target} and this run will not write keys`,
      );
    } catch (moveError) {
      this.warn(
        `secrets.json could not be parsed (${message(error)}) and could not be moved aside (${message(moveError)}); this run will not write keys`,
      );
    }
  }

  private capQuarantine(keep: string): void {
    try {
      const dir = dirname(this.file);
      const prefix = `${basename(this.file)}.corrupt-`;
      const copies = readdirSync(dir)
        .filter((name) => name.startsWith(prefix))
        .sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)));
      for (const name of copies.slice(QUARANTINE_KEEP)) {
        const path = join(dir, name);
        if (path === keep) continue;
        unlinkSync(path);
      }
    } catch {
      /* a leftover copy is not a reason to fail the load */
    }
  }

  private dropPlainBackup(): void {
    const backup = `${this.file}.plain.bak`;
    if (!existsSync(backup)) return;
    try {
      unlinkSync(backup);
      this.warn(`removed ${backup}: the keys it held are sealed in ${this.file} now`);
    } catch (error) {
      this.warn(`${backup} could not be removed (${message(error)})`);
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
