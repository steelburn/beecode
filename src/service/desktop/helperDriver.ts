/**
 * The Windows desktop driver on the resident helper (`desktop.driver: 'helper'`, the default). It joins the
 * window, input and UI Automation operations and adds the pointer marker.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DESKTOP_POINTER_GLIDE_MS, type DesktopMarkerKind } from '../../shared/browser';
import { HelperClient } from './helperClient';
import { HelperInput } from './helperInput';
import { HelperUi } from './helperUi';
import { HelperWindows } from './helperWindows';
import type {
  DesktopDriver,
  ElementSelector,
  LaunchResult,
  ScreenshotResult,
  TextReadback,
  TypeResult,
  UiTreeResult,
  WindowInfo,
} from './types';

const HELPER_EXE = 'beecode-desktop-helper.exe';
/** The helper's drag step, used only to size how long the marker stays up. */
const DRAG_STEP_PX = 6;
const DRAG_STEP_MS = 6;

interface Point {
  x: number;
  y: number;
}

/**
 * Where the helper binary is: an explicit override, the installed app's resources, or a
 * `cargo build --release` in this checkout.
 */
export interface HelperDriverOptions {
  /**
   * Glide the pointer to the click target instead of teleporting to it, so someone watching
   * the screen can see where the agent is about to act. False restores the instant jump.
   */
  pointerGlide?: boolean;
  /**
   * Draw the AI marker on the click target. The OS pointer itself cannot be restyled, so this is
   * the only thing on the desktop that says where the agent is about to act.
   * `kind` picks the glyph the marker draws, so the shape itself says which action is coming —
   * the default arrow for a click, that same arrow with a dotted trail for a drag, an I-beam for
   * typing, a keycap for a key, a mouse for a scroll.
   */
  marker?: (
    point: { x: number; y: number },
    ms: number,
    kind: DesktopMarkerKind,
    travelMs?: number,
  ) => Promise<void>;
}

export function findDesktopHelper(): string | undefined {
  const override = process.env.BEECODE_DESKTOP_HELPER?.trim();
  if (override) return existsSync(override) ? override : undefined;
  const candidates: string[] = [];
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resources) candidates.push(join(resources, 'desktop-helper', HELPER_EXE));
  let dir = __dirname;
  for (let depth = 0; depth < 6; depth += 1) {
    candidates.push(join(dir, 'native', 'desktop-helper', 'target', 'release', HELPER_EXE));
    if (dirname(dir) === dir) break;
    dir = dirname(dir);
  }
  return candidates.find((candidate) => existsSync(candidate));
}

export class HelperDriver implements DesktopDriver {
  readonly name = 'helper';
  private readonly client: Pick<HelperClient, 'request' | 'dispose'>;
  private readonly windows: HelperWindows;
  private readonly input: HelperInput;
  private readonly ui: HelperUi;
  private readonly glideMs: number;

  constructor(
    private readonly options: HelperDriverOptions = {},
    client?: Pick<HelperClient, 'request' | 'dispose'>,
  ) {
    this.client = client ?? defaultClient();
    this.glideMs = options.pointerGlide === false ? 0 : DESKTOP_POINTER_GLIDE_MS;
    this.windows = new HelperWindows(this.client);
    this.input = new HelperInput(this.client as HelperClient, this.glideMs);
    this.ui = new HelperUi(this.client, (handle) => this.windows.resolveWindow(handle));
  }

  async dispose(): Promise<void> {
    this.client.dispose();
  }

  listWindows(): Promise<WindowInfo[]> {
    return this.windows.listWindows();
  }

  foregroundWindow(): Promise<WindowInfo | undefined> {
    return this.windows.foregroundWindow();
  }

  resolveWindow(handle: string): Promise<WindowInfo | undefined> {
    return this.windows.resolveWindow(handle);
  }

  activate(handle: string): Promise<WindowInfo> {
    return this.windows.activate(handle);
  }

  close(handle: string): Promise<void> {
    return this.windows.close(handle);
  }

  resize(handle: string, width: number, height: number): Promise<{ width: number; height: number }> {
    return this.windows.resize(handle, width, height);
  }

  screenshot(handle: string): Promise<ScreenshotResult> {
    return this.windows.screenshot(handle);
  }

  launch(exePath: string, args: string[], cwd?: string): Promise<LaunchResult> {
    return this.windows.launch(exePath, args, cwd);
  }

  uiTree(handle: string, maxDepth: number, maxNodes: number): Promise<UiTreeResult> {
    return this.ui.uiTree(handle, maxDepth, maxNodes);
  }

  readText(handle: string, selector?: ElementSelector): Promise<TextReadback> {
    return this.ui.readText(handle, selector);
  }

  async invoke(handle: string, selector: ElementSelector): Promise<{ ok: boolean; detail: string }> {
    await this.markTarget('click', handle, selector);
    return this.ui.invoke(handle, selector);
  }

  async setValue(
    handle: string,
    selector: ElementSelector,
    value: string,
  ): Promise<{ ok: boolean; detail: string }> {
    await this.markTarget('type', handle, selector);
    return this.ui.setValue(handle, selector, value);
  }

  async typeText(handle: string, text: string): Promise<TypeResult> {
    await this.markTarget('type', handle);
    return this.ui.typeText(handle, text);
  }

  async sendKeys(handle: string, keys: string): Promise<TypeResult> {
    await this.markTarget('key', handle);
    return this.ui.hotkey(handle, keys);
  }

  async click(handle: string, x: number, y: number): Promise<Point> {
    const at = rounded({ x, y }, 'click coordinates must be numbers');
    await this.mark(at, 'click', this.glideMs + 500);
    return this.input.click(handle, at.x, at.y);
  }

  async drag(handle: string, from: Point, to: Point): Promise<{ from: Point; to: Point; steps: number }> {
    const start = rounded(from, 'a drag needs a point at each end');
    const end = rounded(to, 'a drag needs a point at each end');
    const steps = Math.max(1, Math.ceil(Math.hypot(end.x - start.x, end.y - start.y) / DRAG_STEP_PX));
    await this.mark(start, 'drag', this.glideMs + steps * DRAG_STEP_MS + 400);
    return this.input.drag(handle, start, end);
  }

  /** Marks the selected element, or where a keystroke would land. */
  private async markTarget(kind: DesktopMarkerKind, handle: string, selector?: ElementSelector): Promise<void> {
    if (!this.options.marker) return;
    try {
      const point = await this.client.request<Point | null>('point', { handle, selector });
      if (point) await this.mark(point, kind, this.glideMs + 500);
    } catch {
      /* the marker is a courtesy, not part of the action */
    }
  }

  private async mark(point: Point, kind: DesktopMarkerKind, ms: number): Promise<void> {
    try {
      await this.options.marker?.(point, ms, kind, this.glideMs);
    } catch {
      /* the marker is a courtesy, not part of the action */
    }
  }
}

function rounded(point: Point, message: string): Point {
  const at = { x: Math.round(point.x), y: Math.round(point.y) };
  if (!Number.isFinite(at.x) || !Number.isFinite(at.y)) throw new Error(message);
  return at;
}

export function defaultClient(): Pick<HelperClient, 'request' | 'dispose'> {
  const command = findDesktopHelper();
  if (command) return new HelperClient({ command });
  const missing = () =>
    Promise.reject(
      new Error(
        `the desktop helper (${HELPER_EXE}) was not found. Build it with "cargo build --release" in ` +
          'native/desktop-helper.',
      ),
    );
  return { request: missing, dispose: () => undefined };
}
