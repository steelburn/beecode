/**
 * The download half of "there is a newer beeCode". Until now the Download button handed the
 * asset URL to the browser and the rest was the user's problem; this does the whole job in the
 * background: stream the installer into `<userData>/updates` with progress of its own, then
 * start it and step out of the way so it can replace the files it was launched from.
 *
 * Nothing here knows about Electron beyond what it is handed (open a stream, launch a file,
 * quit), so the interesting part — a download that dies half way, a file left by an earlier
 * run, an installer that must be started exactly once — is testable without a window.
 */

import { chmod, copyFile, mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { formatUpdateSize, type UpdateAsset, type UpdateDownloadState, type UpdateRelease } from '../shared/update';

/** The asset body, as Electron's `net.fetch` hands it over. */
export type OpenAsset = (url: string) => Promise<ReadableStream<Uint8Array> | null>;

export interface UpdateDownloadOptions {
  /** `<userData>/updates` — where the installer waits between download and install. */
  dir: () => string;
  open: OpenAsset;
  /** Start the downloaded installer. Detached in the app, a spy in a test. */
  launch: (file: string) => void;
  /**
   * The AppImage this copy was started from, when it was. Linux has no installer to run: the
   * downloaded file takes that one's place and is started instead.
   */
  appImage?: () => string | undefined;
  /** Leave the app, so the installer is not fighting a running copy of itself. */
  quit: () => void;
  /** A release with no installer attached is opened in the browser instead. */
  openExternal: (url: string) => void;
  onChange?: (state: UpdateDownloadState) => void;
  /** Progress is reported once per this many bytes; a chunk count is not a percentage. */
  stepBytes?: number;
  /** How long "starting the installer" stays on screen before the app leaves. */
  quitDelayMs?: number;
}

export class UpdateDownloader {
  #options: UpdateDownloadOptions;
  #state: UpdateDownloadState = { state: 'idle' };
  #running = false;

  constructor(options: UpdateDownloadOptions) {
    this.#options = options;
  }

  /** The last thing this downloader did — what a window that missed an event asks for. */
  status(): UpdateDownloadState {
    return this.#state;
  }

  /**
   * Fetch the installer for `release` and run it. Returns at once with the state the caller
   * should paint: the work continues in the background, and a second click joins the first
   * download instead of starting another.
   */
  start(release: UpdateRelease): UpdateDownloadState {
    if (this.#running) return this.#state;
    const asset = release.asset;
    if (!asset) {
      // Nothing to fetch: this release publishes no `.exe`. Say so and leave the release page
      // open in the browser, which is the only place the person can still get at it.
      this.#set({ state: 'error', version: release.version, message: 'this release publishes no installer' });
      this.#options.openExternal(release.url);
      return this.#state;
    }
    this.#running = true;
    this.#set({ state: 'downloading', version: release.version, received: 0, total: asset.size || 0 });
    void this.#run(release, asset).finally(() => {
      this.#running = false;
    });
    return this.#state;
  }

  /**
   * Run an installer that is already on disk — the second chance after the launch itself
   * failed. Anything else (a download still running, a failed fetch) is left alone.
   */
  install(): UpdateDownloadState {
    const state = this.#state;
    if (state.state !== 'ready') return state;
    return this.#launch(state);
  }

  async #run(release: UpdateRelease, asset: UpdateAsset): Promise<void> {
    const dir = this.#options.dir();
    const file = join(dir, safeName(asset.name));
    try {
      await mkdir(dir, { recursive: true });
      // An installer of this exact size is the one this run would fetch: the asset name
      // carries the version, so a byte count that matches means the download is done.
      if (await alreadyThere(file, asset.size)) {
        this.#set({ state: 'ready', version: release.version, file });
        this.#launch({ state: 'ready', version: release.version, file });
        return;
      }
      const body = await this.#options.open(asset.url);
      if (!body) throw new Error('the download returned no body');
      const received = await this.#write(body, file, release.version, asset.size || 0);
      if (asset.size > 0 && received !== asset.size) {
        throw new Error(`stopped at ${formatUpdateSize(received)} of ${formatUpdateSize(asset.size)}`);
      }
      this.#set({ state: 'ready', version: release.version, file });
      this.#launch({ state: 'ready', version: release.version, file });
    } catch (err) {
      // A half-written file must not be mistaken for a finished one by the size check above.
      await rm(file, { force: true }).catch(() => undefined);
      this.#set({ state: 'error', version: release.version, message: describe(err) });
    }
  }

  /** Stream the body to disk without ever holding the installer in memory. */
  async #write(body: ReadableStream<Uint8Array>, file: string, version: string, total: number): Promise<number> {
    const handle = await open(file, 'w');
    const reader = body.getReader();
    const step = this.#options.stepBytes ?? 512 * 1024;
    let received = 0;
    let reported = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;
        await handle.write(value);
        received += value.length;
        if (received - reported >= step) {
          reported = received;
          this.#set({ state: 'downloading', version, received, total });
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      await handle.close();
    }
    return received;
  }

  #launch(state: { state: 'ready'; version: string; file: string }): UpdateDownloadState {
    const appImage = this.#options.appImage?.();
    if (appImage) return this.#replaceAppImage(state, appImage);
    this.#set({ state: 'installing', version: state.version, file: state.file });
    try {
      this.#options.launch(state.file);
    } catch (err) {
      this.#set({ state: 'error', version: state.version, message: describe(err) });
      return this.#state;
    }
    this.#restart();
    return this.#state;
  }

  /**
   * Linux: the download *is* the app, so it takes the running AppImage's place and starts in
   * its stead. Nothing is started until the swap has landed, so a folder that refuses the
   * write leaves the running AppImage untouched and the download still on disk.
   */
  #replaceAppImage(
    state: { state: 'ready'; version: string; file: string },
    target: string,
  ): UpdateDownloadState {
    this.#set({ state: 'installing', version: state.version, file: state.file });
    void (async () => {
      try {
        await swapAppImage(state.file, target);
      } catch (err) {
        this.#set({
          state: 'error',
          version: state.version,
          message: `could not replace ${target}: ${describe(err)} — the download is at ${state.file}`,
        });
        return;
      }
      try {
        this.#options.launch(target);
      } catch (err) {
        this.#set({ state: 'error', version: state.version, message: describe(err) });
        return;
      }
      this.#restart();
    })();
    return this.#state;
  }

  // The app quits itself rather than waiting for the installer to insist: an NSIS wizard
  // cannot replace a binary that is still running, and the person just asked to install.
  #restart(): void {
    const timer = setTimeout(() => this.#options.quit(), this.#options.quitDelayMs ?? 800);
    timer.unref?.();
  }

  #set(state: UpdateDownloadState): void {
    this.#state = state;
    this.#options.onChange?.(state);
  }
}

/** The asset name is remote input: keep the file inside the download folder. */
function safeName(name: string): string {
  const base = basename(name).replace(/[^\w.\- ]+/g, '_');
  return base && base !== '.' && base !== '..' ? base : 'beeCode-setup.exe';
}

async function alreadyThere(file: string, size: number): Promise<boolean> {
  if (size <= 0) return false;
  try {
    return (await stat(file)).size === size;
  } catch {
    return false;
  }
}

/**
 * Put the downloaded AppImage where the running one is. Staged in the target's own folder so
 * the last step is a rename: the one write that cannot leave half an AppImage behind, and one
 * that succeeds while the old file is still mounted and running.
 */
async function swapAppImage(source: string, target: string): Promise<void> {
  const staged = `${target}.new`;
  try {
    await copyFile(source, staged);
    await chmod(staged, 0o755);
    await rename(staged, target);
  } catch (err) {
    await rm(staged, { force: true }).catch(() => undefined);
    throw err;
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
