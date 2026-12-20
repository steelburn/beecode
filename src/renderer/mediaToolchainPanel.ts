import type {
  MediaToolchainInstallResult,
  MediaToolchainProgress,
  MediaToolchainState,
} from '../shared/protocol';
import { clear, h } from './dom';

/**
 * The local media toolchain card in Settings → General (docs/media-playback.md).
 *
 * Everything the players need is *not* here: a browser decodes audio and video itself, so
 * viewing and playing has no dependency at all. What this card installs is the pair of
 * executables that turn speech into sound (piper), sound into text (whisper.cpp) and one
 * media format into another (ffmpeg). Two of them are `first-run`: their licences do not
 * allow shipping them inside the installer, so the app fetches them on demand, on a click.
 */
export interface MediaToolchainCallbacks {
  mediaToolchain?(): Promise<MediaToolchainState[]>;
  mediaToolchainInstall?(id: string): Promise<MediaToolchainInstallResult>;
  mediaToolchainRemove?(id: string): Promise<{ removed: boolean }>;
}

/** Live listeners for `media.toolchain.progress`; the card registers one while mounted. */
const handlers = new Set<(progress: MediaToolchainProgress) => void>();

/** Called from the renderer's service-event dispatcher (main.ts). */
export function mediaToolchainProgress(progress: MediaToolchainProgress): void {
  for (const handler of handlers) handler(progress);
}

function megabyte(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}

export function mediaToolchainCard(cb: MediaToolchainCallbacks): HTMLElement {
  const list = h('div', { class: 'media-toolchain-list' });
  const note = h('p', { class: 'sub', text: '' });

  const card = h(
    'div',
    { class: 'card media-toolchain' },
    h('h4', { text: 'Media toolchain (local speech and sound)' }),
    h('p', {
      class: 'sub',
      text:
        'Executables beeCode runs on this machine to transcribe speech, read text aloud or ' +
        'convert between media formats. Viewing and playing media needs none of them — the ' +
        'window decodes audio and video itself. A component marked "first run" is not in the ' +
        'installer because its licence or its codec patents do not allow shipping it: it is ' +
        'downloaded into your user folder the first time you ask for it.',
    }),
    list,
    note,
  );

  /** Per-component live state: the row's own note, so a repaint does not lose the message. */
  const status = new Map<string, string>();
  const busy = new Set<string>();

  const paint = async (): Promise<void> => {
    const states = (await cb.mediaToolchain?.()) ?? [];
    clear(list);
    if (states.length === 0) {
      note.textContent = 'No media component is declared by this build.';
      return;
    }
    note.textContent = '';
    for (const state of states) paintRow(state);
  };

  const paintRow = (state: MediaToolchainState): void => {
    const line = h('p', {
      class: 'sub',
      text:
        `Licence: ${state.license.name}` +
        (state.license.redistributable ? ' (redistributable)' : ' (not redistributable)') +
        ` · ${state.delivery === 'bundled' ? 'ships with the installer' : 'installed on first run'}` +
        (state.models.total > 0
          ? ` · weights ${state.models.present}/${state.models.total} on disk`
          : '') +
        (state.downloadBytes > 0 ? ` · about ${megabyte(state.downloadBytes)}` : '') +
        (state.pinned ? '' : ' · download not pinned'),
    });
    const where = h('p', {
      class: 'sub',
      text: state.ready
        ? `${state.source === 'bundled' ? 'Bundled' : state.source === 'system' ? 'Found on PATH' : 'Installed'}: ${state.executable ?? state.label}`
        : state.missing ?? 'Not installed.',
    });
    const rowNote = h('p', { class: 'sub', text: status.get(state.id) ?? '' });

    const install = h('button', {
      class: 'btn small',
      text: busy.has(state.id) ? 'Installing…' : state.ready ? 'Reinstall' : 'Install',
      on: {
        click: () => {
          if (busy.has(state.id)) return;
          busy.add(state.id);
          status.set(state.id, 'starting the download…');
          render();
          void run(state);
        },
      },
    });
    if (busy.has(state.id)) install.setAttribute('disabled', 'disabled');

    const remove = h('button', {
      class: 'btn small',
      text: 'Remove',
      on: {
        click: () => {
          if (busy.has(state.id)) return;
          busy.add(state.id);
          render();
          void uninstall(state);
        },
      },
    });
    // Only a component this app put in the user folder can be removed from here.
    if (state.source !== 'installed' || busy.has(state.id)) {
      remove.setAttribute('disabled', 'disabled');
    }

    const row = h(
      'div',
      { class: 'media-toolchain-row' },
      h('div', { class: 'media-toolchain-head' }, h('strong', { text: state.label }), install, remove),
      h('p', { class: 'sub', text: state.summary || state.purpose }),
      line,
      where,
      rowNote,
    );
    list.append(row);
  };

  /** Repaint from the last known states, then refresh from the service. */
  let last: MediaToolchainState[] = [];
  const render = (): void => {
    clear(list);
    for (const state of last) paintRow(state);
  };

  const reload = async (): Promise<void> => {
    last = (await cb.mediaToolchain?.()) ?? [];
    render();
    if (last.length === 0) note.textContent = 'No media component is declared by this build.';
  };

  const run = async (state: MediaToolchainState): Promise<void> => {
    try {
      const result = await cb.mediaToolchainInstall?.(state.id);
      status.set(
        state.id,
        result?.ok
          ? `Installed${result.verified ? ' (checksum verified)' : ' (checksum NOT verified — the manifest pins no hash for this release)'}.`
          : `Install failed: ${result?.error ?? 'unknown error'}`,
      );
    } catch (error) {
      status.set(state.id, `Install failed: ${(error as Error).message}`);
    } finally {
      busy.delete(state.id);
      await reload();
    }
  };

  const uninstall = async (state: MediaToolchainState): Promise<void> => {
    try {
      const result = await cb.mediaToolchainRemove?.(state.id);
      status.set(state.id, result?.removed ? 'Removed.' : 'Nothing to remove.');
    } catch (error) {
      status.set(state.id, `Remove failed: ${(error as Error).message}`);
    } finally {
      busy.delete(state.id);
      await reload();
    }
  };

  const onProgress = (progress: MediaToolchainProgress): void => {
    if (progress.stage === 'download') {
      const share =
        progress.total && progress.received
          ? ` — ${Math.round((progress.received / progress.total) * 100)}%`
          : '';
      status.set(progress.id, `${progress.message ?? 'downloading'}${share}`);
    } else if (progress.stage === 'verify' || progress.stage === 'extract') {
      status.set(progress.id, progress.message ?? progress.stage);
    } else if (progress.stage === 'failed') {
      status.set(progress.id, `Install failed: ${progress.message ?? 'download error'}`);
    }
    render();
  };
  handlers.add(onProgress);

  // The row list outlives a repaint of the card, so the listener is released when the card
  // leaves the document rather than when paint() runs again.
  const observer = new MutationObserver(() => {
    if (!card.isConnected) {
      handlers.delete(onProgress);
      observer.disconnect();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  void reload();
  return card;
}
