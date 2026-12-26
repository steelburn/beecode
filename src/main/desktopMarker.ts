/**
 * The desktop AI marker: "the agent is about to act here".
 *
 * The pointer the user sees on the desktop is the real OS cursor, and Windows gives no way to
 * restyle it. So the marker is a separate window: small, transparent, always on top and
 * click-through, placed on the target for as long as the pointer takes to travel there. It is
 * raised *before* the click, which is the whole point — a marker that arrives with the click
 * explains nothing.
 *
 * The window is created once and reused, because a fresh window per click would cost more than
 * the travel it announces. It never takes focus, never shows on the taskbar and ignores the
 * mouse: a marker that swallowed a click would change what the agent is measuring.
 */
import { BrowserWindow, screen } from 'electron';
import type { DesktopMarkerParams, DesktopMarkerResult } from '../shared/browser';

/** The window's size in DIP: room for the ring, its glow and the label under it. */
const SIZE = 148;
/** How long the marker stays up when the caller does not say. */
const DEFAULT_MS = 900;

/** Same accents as the browser cursor, so the two read as one system. */
const ACCENTS: Record<string, string> = {
  click: '#ff4d6d',
  type: '#22d3a6',
  key: '#a78bfa',
};

const PAGE = `<!doctype html><meta charset="utf-8"><style>
  html,body{margin:0;width:100%;height:100%;background:transparent;overflow:hidden;
    font:600 12px/1.35 "Segoe UI",Roboto,sans-serif;pointer-events:none;user-select:none}
  #root{position:absolute;left:50%;top:50%;width:0;height:0;--accent:#ff4d6d}
  .ring{position:absolute;left:-30px;top:-30px;width:60px;height:60px;border-radius:50%;
    border:3px solid var(--accent);box-shadow:0 0 16px var(--accent),0 0 3px rgba(0,0,0,.8);opacity:.95}
  .pulse{position:absolute;left:-30px;top:-30px;width:60px;height:60px;border-radius:50%;
    border:3px solid var(--accent);animation:pulse 900ms ease-out infinite}
  @keyframes pulse{0%{opacity:.85;transform:scale(.55)}100%{opacity:0;transform:scale(1.45)}}
  .dot{position:absolute;left:-5px;top:-5px;width:10px;height:10px;border-radius:50%;
    background:var(--accent);box-shadow:0 0 10px var(--accent),0 0 2px #000}
  .tick{position:absolute;background:var(--accent);box-shadow:0 0 2px rgba(0,0,0,.9)}
  .label{position:absolute;left:0;top:44px;transform:translateX(-50%);white-space:nowrap;
    max-width:140px;overflow:hidden;text-overflow:ellipsis;color:#fff;background:rgba(11,14,22,.96);
    border:1px solid var(--accent);border-left:4px solid var(--accent);border-radius:7px;
    padding:3px 8px;box-shadow:0 6px 18px rgba(0,0,0,.55)}
  .label.off{display:none}
</style>
<div id="root">
  <div class="pulse"></div>
  <div class="ring"></div>
  <div class="tick" style="left:-17px;top:-1.5px;width:7px;height:3px"></div>
  <div class="tick" style="left:10px;top:-1.5px;width:7px;height:3px"></div>
  <div class="tick" style="left:-1.5px;top:-17px;width:3px;height:7px"></div>
  <div class="tick" style="left:-1.5px;top:10px;width:3px;height:7px"></div>
  <div class="dot"></div>
  <div class="label off" id="label"></div>
</div>
<script>
  window.setMarker = function (kind, label) {
    var root = document.getElementById('root');
    var accent = (${JSON.stringify(ACCENTS)})[kind] || '#4c8dff';
    root.style.setProperty('--accent', accent);
    var el = document.getElementById('label');
    el.textContent = label || '';
    el.className = label ? 'label' : 'label off';
  };
</script>`;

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
