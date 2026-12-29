/**
 * The gallery entries beeCode publishes itself.
 *
 * The snapshot catalog is somebody else's list of ~20k skills and MCP servers, so the two
 * projects beeCode actually integrates with would otherwise only be findable if their authors
 * published them there. These are curated by hand, carry `source: 'beecode'`, and are merged in
 * front of the snapshot's rows: searching "cua" or "desktop" finds them, and clicking one opens
 * the same MCP wizard (and the same `mcp.add` path) any snapshot entry uses.
 *
 * They are also the only entries whose `readOnlyHint` is ignored — `shared/mcpDesktop.ts` flags
 * a desktop-looking server, so both of these arrive with a notice and no auto-approval.
 */
import type { GalleryDetail, GalleryItem, GalleryListResult } from '../shared/protocol';
import {
  filterItems,
  type GalleryListInput,
  type GalleryLog,
  type SkillResolveOptions,
  type SkillResolveResult,
} from './gallery';
import type { GalleryCatalog } from './gallerySnapshot';

/** The bucket name the renderer sends when no chip is selected. */
const ALL = 'all';

interface CuratedEntry {
  item: GalleryItem;
  description: string;
  author: string;
  repo: string;
  /** The command the upstream page prints to get the binary, when there is one. */
  installCommand?: string;
  mcp: GalleryDetail['mcp'];
}

const CURATED: CuratedEntry[] = [
  {
    item: {
      id: 'mcp:cua-driver',
      kind: 'mcp',
      slug: 'cua-driver',
      name: 'Cua Driver',
      summary:
        'Background computer-use driver for macOS, Windows and Linux — the agent acts without taking your pointer.',
      url: 'https://github.com/trycua/cua',
      source: 'beecode',
    },
    author: 'trycua',
    repo: 'trycua/cua',
    description: [
      'Cua Driver is a standalone computer-use driver that speaks MCP over stdio. It drives',
      'native applications on macOS, Windows and Linux, and on platforms that support it the',
      'clicks and keystrokes are delivered in the background, so the agent works without',
      'moving your pointer or stealing focus.',
      '',
      'Installing the entry does nothing but write `mcpServers.cua-driver` to your config:',
      'the binary has to be installed first, and the **cua** entry under Settings → Desktop',
      'hands beeCode\'s own `desktop_*` tools to it instead of the Windows-only driver.',
      '',
      'beeCode does not believe this server about itself. Its tools are recognised as a',
      'desktop driver, so they are never auto-approved and its `readOnlyHint` is ignored',
      'until you set `trustReadOnlyHint: true` on the server by hand.',
    ].join('\n'),
    installCommand: 'curl -fsSL https://cua.ai/driver/install.sh | /bin/bash',
    mcp: {
      transport: 'stdio',
      command: 'cua-driver',
      args: ['mcp', '--foreground', '--grant', 'existing-profile'],
    },
  },
  {
    item: {
      id: 'mcp:deskdive',
      kind: 'mcp',
      slug: 'deskdive',
      name: 'DeskDive',
      summary:
        'Local-first desktop agent with an MCP surface, a deadband pause when you touch the keyboard, and a double-Esc kill switch.',
      url: 'https://github.com/lymvista/DeskDive',
      source: 'beecode',
    },
    author: 'lymvista',
    repo: 'lymvista/DeskDive',
    description: [
      'DeskDive is a single-binary desktop agent that also exposes its tools over MCP:',
      '`desktop_observe`, `desktop_act`, `overlay_annotate` and a `session_*` family.',
      'Its safety behaviour is the reason it is listed here — observations carry a revision',
      'so a stale frame cannot be acted on, a deadband pauses the agent the moment you touch',
      'the mouse or keyboard, and double-Esc is a kill switch.',
      '',
      'Install the entry to add `mcpServers.deskdive` to your config. `deskdive doctor --json`',
      'reports whether the binary can actually see the screen before you trust it with a task.',
      '',
      'As with any desktop driver, its tools are never auto-approved and its own',
      '`readOnlyHint` is ignored unless you opt in with `trustReadOnlyHint: true`.',
    ].join('\n'),
    mcp: { transport: 'stdio', command: 'deskdive', args: ['mcp'] },
  },
];

function detailOf(entry: CuratedEntry): GalleryDetail {
  return {
    item: { ...entry.item },
    name: entry.item.name,
    summary: entry.item.summary ?? '',
    description: entry.description,
    author: entry.author,
    repo: entry.repo,
    installCommand: entry.installCommand,
    mcp: entry.mcp,
  };
}

/**
 * Serves the curated entries in front of another catalog.
 *
 * The wrapper owns the window, because the curated rows sit at the head of the filtered list:
 * the first page starts inside them, a later page is the snapshot's page shifted by their
 * count, and `total` always counts both. They belong to no snapshot bucket, so a category
 * filter hides them and a search or the "all" view shows them.
 */
export class CuratedGalleryCatalog implements GalleryCatalog {
  private readonly entries = new Map(CURATED.map((entry) => [entry.item.id, entry]));

  constructor(
    private readonly inner: GalleryCatalog,
    private readonly log?: GalleryLog,
  ) {}

  async list(input: GalleryListInput = {}): Promise<GalleryListResult> {
    const scope = (input.category ?? '').trim();
    const curated = scope === '' || scope === ALL ? filterItems(CURATED.map((e) => e.item), input) : [];
    const offset = Math.max(0, input.offset ?? 0);

    let rest: GalleryListResult;
    try {
      rest = await this.inner.list(
        offset >= curated.length
          ? { ...input, offset: offset - curated.length }
          : { ...input, offset: 0, limit: remaining(input.limit, curated.length - offset) },
      );
    } catch (error) {
      if (!curated.length) throw error;
      // The snapshot is unreachable — usually the first run with no network. The curated
      // entries are local, so the card still has something to show and says what went wrong.
      const message = error instanceof Error ? error.message : String(error);
      this.log?.warn?.('gallery snapshot unavailable, serving curated entries only', {
        error: message,
      });
      return {
        items: page(curated, offset, input.limit),
        total: curated.length,
        offset,
        category: scope || ALL,
        fetchedAt: new Date().toISOString(),
        error: message,
      };
    }

    const total = (rest.total ?? rest.items.length) + curated.length;
    if (offset >= curated.length) return { ...rest, total };

    // The window starts inside the curated block, so it ends somewhere in the snapshot's page.
    const head = page(curated, offset, input.limit);
    return { ...rest, items: [...head, ...rest.items], total };
  }

  async detail(id: string): Promise<GalleryDetail> {
    const entry = this.entries.get(id);
    return entry ? detailOf(entry) : this.inner.detail(id);
  }

  async resolveSkill(
    detail: GalleryDetail,
    options?: SkillResolveOptions,
  ): Promise<SkillResolveResult> {
    return this.entries.has(detail.item.id)
      ? { urls: [], failure: 'no-repository' }
      : this.inner.resolveSkill(detail, options);
  }

  async resolveSkillUrls(detail: GalleryDetail): Promise<string[]> {
    return this.entries.has(detail.item.id) ? [] : this.inner.resolveSkillUrls(detail);
  }

  async resolveSkillUrl(detail: GalleryDetail): Promise<string | undefined> {
    return this.entries.has(detail.item.id) ? undefined : this.inner.resolveSkillUrl(detail);
  }
}

/** How much of the caller's page is left once `taken` rows were served. */
function remaining(limit: number | undefined, taken: number): number | undefined {
  return limit === undefined ? undefined : Math.max(0, limit - taken);
}

/** One page of a plain array, using the same rules as `pageOf`. */
function page(items: GalleryItem[], offset: number, limit: number | undefined): GalleryItem[] {
  return limit === undefined
    ? items.slice(offset)
    : items.slice(offset, offset + Math.max(0, limit));
}
