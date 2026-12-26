/**
 * Flushing a parked browser tab to disk.
 *
 * A `WebContentsView` costs a renderer process for as long as it exists, and the app keeps one
 * tab set per workspace — so three workspaces with a few tabs each is several Chromium
 * renderers idling in the background, which is most of beeCode's memory bill for a feature the
 * user is not even looking at. This module is the store behind the alternative: write the tab's
 * restorable state to a small JSON file, destroy the view, and rebuild it when something
 * actually needs the page.
 *
 * What survives is deliberately honest — url, title, zoom, scroll offset — and nothing else. A
 * page's DOM, form contents and JS heap cannot be serialised out of Chromium, so a restored tab
 * is a fresh load of the same url that says so (`restored: true` in `tabs.ts`) instead of
 * pretending the page was never gone. That is the same trade every browser makes when it
 * discards a background tab.
 *
 * Kept free of `electron` imports so the round trip can be tested on a temp folder.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { workspaceKey } from './workspaceScope';

/** One flushed tab, exactly as it comes back off disk. */
export interface HibernatedTab {
  /** Kept so the tab comes back as the tab the agent already has a ref to. */
  id: string;
  url: string;
  title: string;
  /** Zoom factor at the flush, reapplied on restore. */
  zoom: number;
  /** Scroll offset at the flush, applied once the restored page has loaded. */
  scroll?: { x: number; y: number };
  /** Chat session that opened the tab, carried so the rail still traces it to a run. */
  sessionId?: string;
  /** When the flush happened, ms since the epoch — also the restore order. */
  at: number;
}

/** A tab id is a file name here, so it has to look like one. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Where one workspace's flushed tabs live.
 *
 * The key is a path, and a path is not a file name: it can be any length, contain separators,
 * and two spellings of the same folder must land in the same place — which is exactly what
 * `workspaceKey` normalises and what the digest hashes.
 */
export function hibernateFolder(root: string, workspace?: string): string {
  const key = workspaceKey(workspace);
  const digest = createHash('sha1').update(key).digest('hex').slice(0, 16);
  return join(root, digest);
}

/** Trust nothing that came off disk: a corrupt or hand-edited record is simply not a tab. */
function asRecord(raw: unknown): HibernatedTab | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  const id = typeof value.id === 'string' ? value.id : '';
  const url = typeof value.url === 'string' ? value.url : '';
  if (!SAFE_ID.test(id) || !url) return undefined;
  const zoom = Number(value.zoom);
  const scrollRaw = value.scroll as { x?: unknown; y?: unknown } | undefined;
  const scrollX = Number(scrollRaw?.x);
  const scrollY = Number(scrollRaw?.y);
  const at = Number(value.at);
  return {
    id,
    url,
    title: typeof value.title === 'string' ? value.title : '',
    zoom: Number.isFinite(zoom) && zoom >= 0.25 && zoom <= 5 ? zoom : 1,
    ...(Number.isFinite(scrollX) && Number.isFinite(scrollY)
      ? { scroll: { x: Math.max(0, scrollX), y: Math.max(0, scrollY) } }
      : {}),
    ...(typeof value.sessionId === 'string' && value.sessionId ? { sessionId: value.sessionId } : {}),
    at: Number.isFinite(at) ? at : 0,
  };
}

/**
 * The on-disk side of hibernation. One JSON file per tab, so a crash costs at most the tab
 * being written rather than the whole set.
 */
export class HibernateStore {
  constructor(private readonly root: string) {}

  folder(workspace?: string): string {
    return hibernateFolder(this.root, workspace);
  }

  /** Write one tab. Best effort: failing to flush must never take the running tab down. */
  save(workspace: string | undefined, tab: HibernatedTab): void {
    if (!SAFE_ID.test(tab.id)) return;
    try {
      const dir = this.folder(workspace);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${tab.id}.json`), `${JSON.stringify(tab, null, 2)}\n`, 'utf8');
    } catch {
      /* a read-only profile dir is not a reason to lose the tab that is still in memory */
    }
  }

  /** Everything flushed for a workspace, most recently flushed first. */
  list(workspace?: string): HibernatedTab[] {
    const dir = this.folder(workspace);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return [];
    }
    const tabs: HibernatedTab[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const record = asRecord(JSON.parse(readFileSync(join(dir, name), 'utf8')));
        if (record) tabs.push(record);
      } catch {
        /* one unreadable record must not hide the others */
      }
    }
    return tabs.sort((a, b) => b.at - a.at);
  }

  remove(workspace: string | undefined, tabId: string): void {
    if (!SAFE_ID.test(tabId)) return;
    try {
      unlinkSync(join(this.folder(workspace), `${tabId}.json`));
    } catch {
      /* already gone, which is the state we wanted */
    }
  }

  /** Drop a workspace's whole set — the store's half of "clear browsing data". */
  clear(workspace?: string): void {
    try {
      rmSync(this.folder(workspace), { recursive: true, force: true });
    } catch {
      /* nothing to clear */
    }
  }
}
