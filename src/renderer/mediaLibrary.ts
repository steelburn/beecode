import type { MediaLibraryEntry, MediaLibraryState } from '../shared/protocol';
import { assetUrl } from './assetUrl';
import { clear, h } from './dom';

/**
 * The Media tab: every audio, video and image file the service found in the media folders
 * and in the workspace, as a list that plays where it stands (docs/media-playback.md).
 *
 * Playback happens *in the row* — an `<audio>`/`<video>` element pointed at the same
 * `app://beecode/file` URL the document pane uses, which the main process serves with
 * `Range` support so the player can seek. Nothing is copied, re-encoded or proxied, and
 * nothing is fetched until the reader presses play (`preload="none"`): a library of fifty
 * clips must not download itself the moment the tab opens.
 *
 * Rows cannot be opened in the document pane: `fs.read` is sandboxed to the workspace and
 * the media folders deliberately sit outside it, so the player in the row *is* the viewer.
 *
 * Removing deletes the file from disk, so it takes two clicks — the first arms the button
 * (`Remove?`), the second goes through. The service refuses anything that is not a media
 * file inside a scanned folder, so an armed button cannot be steered at another path.
 */

export interface MediaLibraryCallbacks {
  refresh: () => void;
  remove: (entry: MediaLibraryEntry) => void;
  reveal: (entry: MediaLibraryEntry) => void;
}

/** The row whose remove button is armed: one click arms, the next one deletes. */
let armed: string | undefined;

const KIND_LABEL: Record<MediaLibraryEntry['kind'], string> = {
  audio: 'Audio',
  video: 'Video',
  image: 'Image',
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} kB`;
  if (bytes < 1024 * 1024 * 1024) return `${Math.round(bytes / 104857.6) / 10} MB`;
  return `${Math.round(bytes / 107374182.4) / 10} GB`;
}

/** `2024-05-06T07:08:09.000Z` → `2024-05-06 07:08`, in the reader's own zone. */
function formatWhen(iso: string): string {
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return '';
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ` +
    `${pad(when.getHours())}:${pad(when.getMinutes())}`
  );
}

/** The player (or thumbnail) for one entry, loaded lazily. */
function preview(entry: MediaLibraryEntry): HTMLElement {
  const src = assetUrl(entry.path);
  const title = entry.path;
  if (entry.kind === 'image') {
    return h('img', {
      class: 'media-lib-thumb',
      src,
      alt: entry.name,
      title,
      loading: 'lazy',
    });
  }
  if (entry.kind === 'video') {
    // `playsinline` keeps a clip in its row instead of taking over the window on macOS.
    return h('video', { class: 'media-player media-lib-player', src, controls: true, preload: 'metadata', playsinline: true, title });
  }
  return h('audio', { class: 'media-player media-lib-player', src, controls: true, preload: 'none', title });
}

function row(entry: MediaLibraryEntry, cb: MediaLibraryCallbacks): HTMLElement {
  const isArmed = armed === entry.path;
  const meta = [formatBytes(entry.bytes), formatWhen(entry.modified)].filter(Boolean).join(' · ');
  return h(
    'div',
    { class: 'media-lib-row', 'data-kind': entry.kind },
    preview(entry),
    h(
      'div',
      { class: 'media-lib-info' },
      h('span', { class: 'media-lib-name', text: entry.name, title: entry.path }),
      h('span', { class: 'media-lib-meta', text: `${KIND_LABEL[entry.kind]}${meta ? ` · ${meta}` : ''}` }),
    ),
    h(
      'div',
      { class: 'media-lib-actions' },
      h('button', {
        class: 'btn ghost small',
        text: 'Reveal',
        title: 'Show this file in the system file manager',
        on: { click: () => cb.reveal(entry) },
      }),
      h('button', {
        class: isArmed ? 'btn ghost small media-lib-danger is-armed' : 'btn ghost small media-lib-danger',
        text: isArmed ? 'Remove?' : 'Remove',
        title: isArmed ? 'Click again to delete the file' : 'Delete this file from disk',
        on: {
          click: () => {
            if (armed !== entry.path) {
              armed = entry.path;
              cb.refresh();
              return;
            }
            armed = undefined;
            cb.remove(entry);
          },
        },
      }),
    ),
  );
}

export function renderMediaLibrary(host: HTMLElement, state: MediaLibraryState, cb: MediaLibraryCallbacks): void {
  clear(host);
  const card = h('div', { class: 'card media-lib' });

  const bytes = state.entries.reduce((sum, entry) => sum + (entry.bytes || 0), 0);
  card.append(
    h(
      'div',
      { class: 'media-lib-head' },
      h('span', {
        class: 'media-lib-count',
        text: state.entries.length
          ? `${state.entries.length} file${state.entries.length === 1 ? '' : 's'} · ${formatBytes(bytes)}`
          : 'No media yet',
      }),
      h('button', {
        class: 'btn ghost small',
        text: 'Refresh',
        title: 'Scan the media folders again',
        on: { click: () => cb.refresh() },
      }),
    ),
  );

  if (state.truncated) {
    card.append(
      h('p', {
        class: 'media-lib-note',
        text: 'The list is capped — the newest files are shown. Older files stay on disk.',
      }),
    );
  }

  if (!state.entries.length) {
    card.append(
      h('p', {
        class: 'media-lib-empty',
        text:
          'Nothing to play yet. Generated speech, transcriptions, images and video land in ' +
          'the media folder and show up here.',
      }),
    );
  } else {
    const list = h('div', { class: 'media-lib-list' });
    for (const entry of state.entries) list.append(row(entry, cb));
    card.append(list);
  }

  if (state.roots.length) {
    card.append(
      h('p', {
        class: 'media-lib-roots',
        text: `Watching: ${state.roots.join('  ·  ')}`,
      }),
    );
  }

  host.append(card);
}
