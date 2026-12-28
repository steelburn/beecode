// Builds the native desktop helper that the Windows installer carries (electron-builder.yml,
// win.extraResources). Other platforms have no helper, so this does nothing there.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') process.exit(0);

const crate = join(dirname(fileURLToPath(import.meta.url)), '..', 'native', 'desktop-helper');

// A runner started as a service often has no ~/.cargo/bin on PATH.
const installed = join(homedir(), '.cargo', 'bin', 'cargo.exe');
const cargo = existsSync(installed) ? installed : 'cargo';

const result = spawnSync(cargo, ['build', '--release', '--locked'], { cwd: crate, stdio: 'inherit' });
if (result.error) {
  console.error(
    `Cannot run cargo (${result.error.message}). The Windows installer carries the desktop helper, ` +
      'so packaging needs Rust: install it from https://rustup.rs',
  );
  process.exit(1);
}
process.exit(result.status ?? 1);
