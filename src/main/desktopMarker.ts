/**
 * The desktop AI marker: "the agent is about to act here".
 *
 * The pointer the user sees on the desktop is the real OS cursor, and Windows gives no way to
 * restyle it. So the marker is a separate window: small, transparent, always on top and
 * click-through, placed on the target for as long as the pointer takes to travel there. It is
 * raised *before* the click, which is the whole point — a marker that arrives with the click
 * explains nothing.
 *
 * The marker is the agent's own cursor, so it is not dropped on the target: it travels there.
 * The window walks from wherever it was left (the real pointer, the first time) to the target on
 * the pointer glide's curve and budget, drawing the move arrow, and only then swaps to the glyph
 * of the action about to happen.
 *
 * What it draws is the page in `desktopMarkerPage.ts`: a ring in the kind's accent plus one
 * glyph per action kind, so the shape — not just the colour — says click, type, key or scroll.
 *
 * The window is created once and reused, because a fresh window per click would cost more than
 * the travel it announces. It never takes focus, never shows on the taskbar and ignores the
 * mouse: a marker that swallowed a click would change what the agent is measuring.
 */
import { BrowserWindow, screen } from 'electron';
import type { DesktopMarkerKind, DesktopMarkerParams, DesktopMarkerResult } from '../shared/browser';
import { markerTravelMs } from '../shared/browser';
import { MARKER_PAGE as PAGE } from './desktopMarkerPage';

/** The window's size in DIP: room for the ring, its glow and the label under it. */
const SIZE = 148;
/** How long the marker stays up when the caller does not say. */
const DEFAULT_MS = 900;
/** About 60 frames a second — enough to read as one smooth crossing. */
const FRAME_MS = 16;
export class DesktopMarker {
  private win: BrowserWindow | null = null;
  private loading: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** Where the AI cursor was left, in DIP — the point its next journey starts from. */
  private at: { x: number; y: number } | null = null;
  private travel: NodeJS.Timeout | null = null;

  /**
   * Raise the marker on a screen point (virtual-desktop pixels) and hide it after `ms`.
   *
   * With a starting point the marker first *travels* to the target: the window itself crosses the
   * screen drawing the move arrow, then swaps to the glyph of the action about to happen. That is
   * the half a pointer glide cannot show, because the OS cursor cannot be restyled — the marker is
   * the agent's own cursor, so it has to arrive from somewhere rather than appear on the spot.
   */
  async show(spot: DesktopMarkerParams): Promise<DesktopMarkerResult> {
    try {
      const win = await this.ensure();
      const target = screen.screenToDipPoint({
        x: Math.round(Number(spot.x) || 0),
        y: Math.round(Number(spot.y) || 0),
      });
      const kind: DesktopMarkerKind = spot.kind ?? 'click';
      const label = spot.label ?? '';
      const stay = Number(spot.ms) > 0 ? Number(spot.ms) : DEFAULT_MS;
      // Where the AI cursor comes from: what the caller names, else where this marker was left,
      // else the real pointer — so the very first journey starts from the user's own cursor.
      const origin = spot.from
        ? screen.screenToDipPoint({
            x: Math.round(Number(spot.from.x) || 0),
            y: Math.round(Number(spot.from.y) || 0),
          })
        : (this.at ?? screen.getCursorScreenPoint());
      const distance = Math.hypot(target.x - origin.x, target.y - origin.y);
      const travelMs = this.travelMs(spot.travelMs, distance);
      this.at = { x: target.x, y: target.y };
      this.stopTravel();

      if (travelMs > 0) {
        // Set before the window is up, so the first frame already carries the right accent.
        this.place(win, origin);
        await this.setMarker(win, 'move', '');
        win.showInactive();
        this.glide(win, origin, target, travelMs, kind, label, stay);
        return { ok: true };
      }

      this.place(win, target);
      await this.setMarker(win, kind, label);
      win.showInactive();
      this.arm(stay);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  hide(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.stopTravel();
    const win = this.win;
    if (win && !win.isDestroyed() && win.isVisible()) win.hide();
  }

  dispose(): void {
    this.hide();
    const win = this.win;
    this.win = null;
    this.at = null;
    this.loading = null;
    if (win && !win.isDestroyed()) win.destroy();
  }

  /**
   * How long the travel takes: the pointer glide's own rule — 0.9 ms a pixel, at least 160 ms, at
   * most the budget the driver hands over (520 by default). 0 means "snap to the target".
   */
  private travelMs(budget: number | undefined, distance: number): number {
    return markerTravelMs(budget, distance);
  }

  /** Put the window, centred, on a DIP point. */
  private place(win: BrowserWindow, point: { x: number; y: number }): void {
    win.setBounds({
      x: Math.round(point.x - SIZE / 2),
      y: Math.round(point.y - SIZE / 2),
      width: SIZE,
      height: SIZE,
    });
  }

  private async setMarker(win: BrowserWindow, kind: string, label: string): Promise<void> {
    await win.webContents
      .executeJavaScript(`window.setMarker(${JSON.stringify(kind)}, ${JSON.stringify(label)})`)
      .catch(() => undefined);
  }

  /**
   * Walk the window from `origin` to `target` over `ms`, on the smoothstep curve the pointer glide
   * uses, and hand over to the action's glyph when it lands.
   */
  private glide(
    win: BrowserWindow,
    origin: { x: number; y: number },
    target: { x: number; y: number },
    ms: number,
    kind: DesktopMarkerKind,
    label: string,
    stay: number,
  ): void {
    const started = Date.now();
    const dx = target.x - origin.x;
    const dy = target.y - origin.y;
    const frame = (): void => {
      if (!this.win || this.win.isDestroyed() || this.win !== win) {
        this.stopTravel();
        return;
      }
      const t = Math.min(1, (Date.now() - started) / ms);
      // Slow away, fast across, slow in — the curve BeeMouse.Glide walks.
      const eased = t * t * (3 - 2 * t);
      this.place(win, { x: origin.x + dx * eased, y: origin.y + dy * eased });
      if (t < 1) return;
      this.stopTravel();
      this.place(win, target);
      void this.setMarker(win, kind, label);
      this.arm(stay);
    };
    this.travel = setInterval(frame, FRAME_MS);
    this.travel.unref?.();
    frame();
  }

  private stopTravel(): void {
    if (!this.travel) return;
    clearInterval(this.travel);
    this.travel = null;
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
