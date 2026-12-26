/**
 * The desktop AI marker: "the agent is about to act here".
 *
 * The pointer the user sees on the desktop is the real OS cursor, and Windows gives no way to
 * restyle it. So the marker is a separate window: small, transparent, always on top and
 * click-through, placed on the target for as long as the pointer takes to travel there. It is
 * raised *before* the click, which is the whole point — a marker that arrives with the click
 * explains nothing.
 *
 * What it draws is the page in `desktopMarkerPage.ts`: a ring in the kind's accent plus one
 * glyph per action kind, so the shape — not just the colour — says click, type, key or scroll.
 *
 * The window is created once and reused, because a fresh window per click would cost more than
 * the travel it announces. It never takes focus, never shows on the taskbar and ignores the
 * mouse: a marker that swallowed a click would change what the agent is measuring.
 */
import { BrowserWindow, screen } from 'electron';
import type { DesktopMarkerParams, DesktopMarkerResult } from '../shared/browser';
import { MARKER_PAGE as PAGE } from './desktopMarkerPage';

/** The window's size in DIP: room for the ring, its glow and the label under it. */
const SIZE = 148;
/** How long the marker stays up when the caller does not say. */
const DEFAULT_MS = 900;

export class DesktopMarker {
  private win: BrowserWindow | null = null;
  private loading: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;

  /** Raise the marker on a screen point (virtual-desktop pixels) and hide it after `ms`. */
  async show(spot: DesktopMarkerParams): Promise<DesktopMarkerResult> {
    try {
      const win = await this.ensure();
      const point = screen.screenToDipPoint({ x: Math.round(Number(spot.x) || 0), y: Math.round(Number(spot.y) || 0) });
      win.setBounds({
        x: Math.round(point.x - SIZE / 2),
        y: Math.round(point.y - SIZE / 2),
        width: SIZE,
        height: SIZE,
      });
      // Set before the window is up, so the first frame already carries the right accent.
      await win.webContents
        .executeJavaScript(`window.setMarker(${JSON.stringify(spot.kind ?? 'click')}, ${JSON.stringify(spot.label ?? '')})`)
        .catch(() => undefined);
      win.showInactive();
      this.arm(Number(spot.ms) > 0 ? Number(spot.ms) : DEFAULT_MS);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  hide(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const win = this.win;
    if (win && !win.isDestroyed() && win.isVisible()) win.hide();
  }

  dispose(): void {
    this.hide();
    const win = this.win;
    this.win = null;
    this.loading = null;
    if (win && !win.isDestroyed()) win.destroy();
  }

  private arm(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.hide(), ms);
    this.timer.unref?.();
  }

  private async ensure(): Promise<BrowserWindow> {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const win = new BrowserWindow({
      show: false,
      width: SIZE,
      height: SIZE,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      focusable: false,
      skipTaskbar: true,
      acceptFirstMouse: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
    });
    win.setIgnoreMouseEvents(true);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    this.win = win;
    this.loading = new Promise<void>((resolve) => {
      win.webContents.once('did-finish-load', () => resolve());
      win.webContents.once('did-fail-load', () => resolve());
    });
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`);
    await this.loading;
    return win;
  }
}
