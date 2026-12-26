/**
 * Trusted input for the internal browser.
 *
 * Synthetic events from the injected page script are indistinguishable from script, so a page
 * that checks `event.isTrusted` (or a framework that ignores untrusted clicks) cannot be driven
 * that way. These helpers go through the debugger protocol instead, which is why the browser is
 * allowed to be "hardened" — the capability lives here, not in the page.
 *
 * Electron-free on purpose: `KEY_CODES` and the key normalisation are unit-tested.
 */

/** Minimal structural type for `webContents.debugger`, which is only used for `sendCommand`. */
export interface CdpClient {
  sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

export interface KeyInfo {
  key: string;
  code: string;
  vk: number;
  text?: string;
}

export const KEY_CODES: Record<string, KeyInfo> = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
};

/** Common aliases an agent reaches for; the agent cannot see the table. */
const KEY_ALIASES: Record<string, string> = {
  return: 'Enter',
  esc: 'Escape',
  del: 'Delete',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  pageup: 'PageUp',
  pagedown: 'PageDown',
};

/**
 * Resolve a key name from the tool call. Case- and alias-tolerant, because "ENTER", "esc" and
 * "ArrowDown" are all reasonable things for a model to send, and a silent no-op is worse than an
 * error: `undefined` tells the caller to report an unsupported key.
 */
export function keyInfo(name: string | undefined, fallback = 'Enter'): KeyInfo | undefined {
  const raw = (name ?? '').trim();
  const wanted = raw || fallback;
  if (KEY_CODES[wanted]) return KEY_CODES[wanted];
  const lower = wanted.toLowerCase();
  const canonical = KEY_ALIASES[lower] ?? Object.keys(KEY_CODES).find((k) => k.toLowerCase() === lower);
  return canonical ? KEY_CODES[canonical] : undefined;
}

/** Send a full key press (down + up) to the page through the debugger. */
export async function sendKey(client: CdpClient, info: KeyInfo): Promise<void> {
  const base = {
    key: info.key,
    code: info.code,
    windowsVirtualKeyCode: info.vk,
    nativeVirtualKeyCode: info.vk,
  };
  await client.sendCommand('Input.dispatchKeyEvent', {
    type: 'keyDown',
    ...base,
    ...(info.text ? { text: info.text, unmodifiedText: info.text } : {}),
  });
  await client.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

/** Move the real mouse pointer to a point and click it — a full press/release pair. */
export async function sendClick(client: CdpClient, point: { x: number; y: number }): Promise<void> {
  const base = { x: Math.round(point.x), y: Math.round(point.y), button: 'left', clickCount: 1 };
  await client.sendCommand('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: base.x,
    y: base.y,
    button: 'none',
  });
  await client.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
  await client.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
}
