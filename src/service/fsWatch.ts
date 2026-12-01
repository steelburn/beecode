import { watch, type FSWatcher } from 'node:fs';
import type { FsChange } from '../shared/protocol';
import type { Logger } from './logger';

/**
 * A recursive, debounced watch over the workspace roots.
 *
 * The Files tab has to notice a file that appeared without the app's help — a build wrote
 * it, another program moved it, the user dragged it in Explorer. Polling a directory one
 * folder at a time would be both late and expensive, so the service watches the roots with
 * one native handle each and tells the renderer "something here changed"; the listener then
 * re-lists whatever it is showing and skips the repaint when nothing it displays moved.
 *
 * Two deliberate limitations: the watch is not recursive on Linux (node only supports that
 * on macOS and Windows, so there the top folder is watched and a deeper change may be
 * missed), and events are never trusted as a description of the change — only as a hint
 * that re-listing is worthwhile.
 */

export interface WorkspaceWatchOptions {
  /** Absolute folders to watch; duplicates and blanks are ignored. */
  roots: string[];
  /** Called with at most one batch per `debounceMs`, never after `dispose()`. */
  onChange: (change: FsChange) => void;
  log?: Logger;
  /** Coalescing window. A build writing 500 files must produce one event, not 500. */
  debounceMs?: number;
  /** Cap on the paths carried by one batch; beyond it the batch is marked truncated. */
  maxPaths?: number;
}

export interface WorkspaceWatch {
  /** Roots actually being watched. */
  roots: string[];
  /** Stop watching everything; safe to call twice. */
  dispose(): void;
  /** Send anything pending immediately (tests and shutdown). */
  flush(): void;
}

const DEFAULT_DEBOUNCE = 400;
const DEFAULT_MAX_PATHS = 64;

export function watchWorkspace(options: WorkspaceWatchOptions): WorkspaceWatch {
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE;
  const maxPaths = options.maxPaths ?? DEFAULT_MAX_PATHS;
  const roots = [...new Set(options.roots.map((root) => root.trim()).filter(Boolean))];
  const watchers: FSWatcher[] = [];
  const pending = new Map<string, FsChange>();
  let timer: NodeJS.Timeout | undefined;
  let disposed = false;

  const flush = () => {
    timer = undefined;
    const batches = [...pending.values()];
    pending.clear();
    for (const batch of batches) {
      if (disposed) return;
      try {
        options.onChange(batch);
      } catch (error) {
        // A listener that throws must not kill the watcher.
        options.log?.warn('workspace watch listener failed', { error: String(error) });
      }
    }
  };

  const schedule = (root: string, path: string) => {
    const batch = pending.get(root) ?? {
      root,
      paths: [],
      truncated: false,
      at: new Date().toISOString(),
    };
    if (!batch.paths.includes(path)) {
      if (batch.paths.length >= maxPaths) batch.truncated = true;
      else batch.paths.push(path);
    }
    batch.at = new Date().toISOString();
    pending.set(root, batch);
    if (!timer) timer = setTimeout(flush, debounceMs);
    // Never hold the process open just to flush a batch.
    timer.unref?.();
  };

  for (const root of roots) {
    try {
      const watcher = watch(root, { recursive: true, persistent: false }, (event, file) => {
        // A rename covers create, delete and move — the three cases that change a listing.
        const name = typeof file === 'string' ? file : '';
        schedule(root, name ? name : '');
      });
      watcher.on('error', (error) => {
        options.log?.warn('workspace watch stopped', { root, error: String(error) });
      });
      watchers.push(watcher);
    } catch (error) {
      // A missing or unreadable root is not an error worth failing a boot over.
      options.log?.debug('workspace watch skipped', { root, error: String(error) });
    }
  }

  return {
    roots,
    flush,
    dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      pending.clear();
      for (const watcher of watchers.splice(0)) {
        try {
          watcher.close();
        } catch {
          /* a closed watcher is the state we wanted anyway */
        }
      }
    },
  };
}
