import { watch, type FSWatcher } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

/**
 * Quiet period before the file is read: one save emits several events, and the document has to
 * be complete before it is parsed.
 */
const SETTLE_MS = 250;

/**
 * Watch `config.json` for a write that did not come through `config.set` — a hand edit, or
 * another tool rewriting the file — and hand the parsed document to `onChange`.
 *
 * The directory is watched rather than the file: an editor that saves by writing a temporary
 * file and renaming it over the original leaves a watch on the file itself pointing at the
 * replaced inode and silent from then on. A half-written document (the writer has not closed
 * it yet) fails to parse and is skipped — the next event brings the complete one. A failure
 * to watch at all is reported once and never propagates: the app's own save path, which needs
 * no watch, must still work on a machine where the watch cannot be established.
 *
 * Returns the disposer.
 */
export function watchConfigFile<T>(
  file: string,
  onChange: (raw: T) => void | Promise<void>,
  onUnavailable?: (message: string) => void,
): () => void {
  const name = basename(file);
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let watcher: FSWatcher | undefined;
  try {
    watcher = watch(dirname(file), { persistent: false }, (_event, changed) => {
      if (closed) return;
      if (changed && String(changed) !== name) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void readFile(file, 'utf8')
          .then((text) => JSON.parse(text) as T)
          .then((raw) => (closed ? undefined : onChange(raw)))
          .catch(() => undefined);
      }, SETTLE_MS);
      timer.unref?.();
    });
    watcher.on('error', (error) => onUnavailable?.(`config watch error: ${String(error)}`));
  } catch (error) {
    onUnavailable?.(`config file watch unavailable: ${String(error)}`);
  }
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
    try {
      watcher?.close();
    } catch {
      /* a closed watcher is the state we wanted anyway */
    }
  };
}
