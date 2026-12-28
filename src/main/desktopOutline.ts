/**
 * The screen-edge outline shown while the agent is using the desktop.
 *
 * One transparent, click-through, unfocusable window per display. It is excluded from screen
 * capture (Windows and macOS), so the agent's own screenshots do not contain it. The windows
 * are destroyed rather than hidden, so they never keep the app alive or linger after a run.
 */
import { BrowserWindow, screen } from 'electron';

const PAGE =
  '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">' +
  '<style>html,body{margin:0;height:100%;background:transparent;overflow:hidden}' +
  'body{box-sizing:border-box;border:4px solid #ff9f1a;box-shadow:inset 0 0 14px #ff9f1a}</style>';

export class DesktopOutline {
  private windows: BrowserWindow[] = [];
  private listening = false;
  private readonly redraw = (): void => {
    if (this.windows.length === 0) return;
    this.hide();
    this.show();
  };

  show(): void {
    if (this.windows.length > 0) return;
    if (!this.listening) {
      // `screen` is only usable once the app is ready, so subscribe on first use.
      screen.on('display-added', this.redraw);
      screen.on('display-removed', this.redraw);
      screen.on('display-metrics-changed', this.redraw);
      this.listening = true;
    }
    this.windows = screen.getAllDisplays().map((display) => this.create(display.bounds));
  }

  hide(): void {
    for (const win of this.windows) if (!win.isDestroyed()) win.destroy();
    this.windows = [];
  }

  private create(bounds: Electron.Rectangle): BrowserWindow {
    const win = new BrowserWindow({
      ...bounds,
      show: false,
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: false,
      skipTaskbar: true,
      enableLargerThanScreen: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    win.setIgnoreMouseEvents(true);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.setContentProtection(true);
    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return;
      // Set again: a window created on a display with another scale factor can be mis-sized.
      win.setBounds(bounds);
      win.showInactive();
    });
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`).catch(() => {
      /* destroyed before it finished loading */
    });
    return win;
  }
}
