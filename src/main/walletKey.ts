import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { app, safeStorage } from 'electron';

/** The child-process environment that carries the wallet key, or nothing when there is none. */
export async function walletEnv(log?: (level: 'info' | 'warn', message: string) => void): Promise<Record<string, string>> {
  const key = await walletKey(log);
  return key ? { BEECODE_WALLET_KEY: key } : {};
}

/**
 * The Safe Wallet's sealing key, handed to the service as `BEECODE_WALLET_KEY`.
 *
 * The key itself never sits on disk in the clear: Electron's `safeStorage` wraps it with the
 * OS keychain (DPAPI on Windows, Keychain on macOS, libsecret on Linux), so another account on
 * the same machine cannot read the wallet even though both files live in the same folder.
 * Where the platform has no keychain the key is written with owner-only permissions and the
 * service still seals every secret with it — weaker, but no worse than the plain secrets file.
 *
 * Electron 45 deprecated the synchronous `isEncryptionAvailable` / `encryptString` /
 * `decryptString` triple in favour of the async one used here; the sealed blobs are the same.
 */
export async function walletKey(log?: (level: 'info' | 'warn', message: string) => void): Promise<string | undefined> {
  const file = join(app.getPath('userData'), 'wallet.key');
  try {
    if (existsSync(file)) {
      const stored = readFileSync(file, 'utf8').trim();
      if (stored.startsWith('safe:')) {
        const opened = await safeStorage.decryptStringAsync(Buffer.from(stored.slice(5), 'base64'));
        // Sealed under a backend the OS has since replaced (basic_text → keyring): re-wrap it
        // now, so the next launch reads it directly instead of translating it again.
        if (opened.shouldReEncrypt && (await safeStorage.isAsyncEncryptionAvailable())) {
          const rewrapped = await safeStorage.encryptStringAsync(opened.result);
          writeFileSync(file, `safe:${rewrapped.toString('base64')}\n`, { encoding: 'utf8', mode: 0o600 });
        }
        if (opened.result) return opened.result;
      } else if (stored) return stored;
    }
    const fresh = randomBytes(32).toString('hex');
    const sealed = (await safeStorage.isAsyncEncryptionAvailable())
      ? `safe:${(await safeStorage.encryptStringAsync(fresh)).toString('base64')}`
      : fresh;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${sealed}\n`, { encoding: 'utf8', mode: 0o600 });
    log?.('info', sealed.startsWith('safe:') ? 'safe wallet key created in the OS keychain' : 'safe wallet key created (no OS keychain available)');
    return fresh;
  } catch (error) {
    log?.('warn', `safe wallet key unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}
