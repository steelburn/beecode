import type {
  CuaDriverOperation,
  CuaDriverOperationResult,
  CuaDriverProgress,
  CuaDriverStatus,
} from '../shared/protocol';
import { h } from './dom';

/**
 * The cua-driver card in Settings → Desktop.
 *
 * The `cua` desktop driver is a thin adapter over an external binary (service/desktop/
 * cuaRuntime.ts): unless that binary is installed, picking `cua` in the dropdown only makes the
 * `desktop_*` tools fail one call later. So the card carries both halves of the decision in
 * one place — whether the driver is on this machine, and the four operations that change that
 * — and the switch itself is one button: install if needed, then make `cua` the driver.
 */
export interface CuaDriverCallbacks {
  /** What this machine has; offline, so the card may ask on every repaint. */
  cuaDriver?(): Promise<CuaDriverStatus>;
  /** Install, update, reinstall or remove, through upstream's own installer. */
  cuaDriverRun?(operation: CuaDriverOperation): Promise<CuaDriverOperationResult>;
  /** Make `cua` the desktop driver now — persisted and live, no restart. */
  cuaDriverUse?(): Promise<void>;
  /** The driver the config asks for right now, read from the live Settings draft. */
  cuaDriverCurrent?(): 'windows' | 'helper' | 'mock' | 'cua';
}

const handlers = new Set<(progress: CuaDriverProgress) => void>();

/** Called from the renderer's service-event dispatcher (main.ts). */
export function cuaDriverProgress(progress: CuaDriverProgress): void {
  for (const handler of handlers) handler(progress);
}

/** How many installer lines the card keeps on screen — enough to see where it stopped. */
const VISIBLE_LINES = 8;

const OPERATION_LABEL: Record<CuaDriverOperation, string> = {
  install: 'installing',
  update: 'updating',
  reinstall: 'reinstalling',
  remove: 'removing',
};

export function cuaDriverCard(cb: CuaDriverCallbacks): HTMLElement {
  const status = h('p', { class: 'sub', text: 'Checking for cua-driver…' });
  const output = h('pre', { class: 'sub cua-driver-output', text: '' });

  const useButton = h('button', {
    class: 'btn small',
    type: 'button',
    text: 'Use the CUA driver',
  });
  const installButton = h('button', { class: 'btn small', type: 'button', text: 'Install' });
  const reinstallButton = h('button', { class: 'btn small', type: 'button', text: 'Reinstall' });
  const removeButton = h('button', { class: 'btn small', type: 'button', text: 'Remove' });

  const card = h(
    'div',
    { class: 'card cua-driver' },
    h('h4', { text: 'Cua driver' }),
    h('p', {
      class: 'sub',
      text:
        'The cua driver hands the desktop tools to cua-driver, an external program that drives ' +
        'native apps on macOS, Windows and Linux — the only option off Windows, and the one that ' +
        'works in the background instead of taking your pointer. beeCode runs the installer from ' +
        'cua.ai, which keeps its versions side by side and puts the binary on your PATH.',
    }),
    status,
    h('div', { class: 'settings-actions' }, useButton, installButton, reinstallButton, removeButton),
    output,
  );

  let current: CuaDriverStatus | undefined;
  let busy: CuaDriverOperation | undefined;
  let note = '';
  const lines: string[] = [];

  const paint = (): void => {
    const active = cb.cuaDriverCurrent?.() === 'cua';
    const installed = Boolean(current?.installed);
    const canManage = current?.canManage !== false;

    status.textContent = note || current?.summary || 'Checking for cua-driver…';

    useButton.textContent = active ? 'Cua driver in use' : 'Use the CUA driver';
    useButton.disabled = active || Boolean(busy);
    installButton.textContent = installed ? 'Update' : 'Install';
    installButton.disabled = Boolean(busy) || !canManage;
    reinstallButton.disabled = Boolean(busy) || !installed || !canManage;
    removeButton.disabled = Boolean(busy) || !installed || !canManage;
    if (!canManage && current) installButton.title = current.installCommand;
    output.textContent = lines.join('\n');
  };

  const reload = async (): Promise<void> => {
    try {
      current = await cb.cuaDriver?.();
    } catch (error) {
      note = `Could not read the cua driver status: ${(error as Error).message}`;
    }
    paint();
  };

  /** Run one installer operation and report what the machine has afterwards. */
  const run = async (operation: CuaDriverOperation): Promise<boolean> => {
    if (busy) return false;
    busy = operation;
    note = `${OPERATION_LABEL[operation]} — the installer prints every step here`;
    lines.length = 0;
    paint();
    let ok = false;
    try {
      const result = await cb.cuaDriverRun?.(operation);
      if (result) {
        current = result.status;
        ok = result.ok;
        note = result.ok
          ? operation === 'remove'
            ? 'Removed.'
            : `${operation === 'update' ? 'Updated' : 'Installed'} — ${result.status.summary}`
          : `${operation} failed: ${result.error ?? 'unknown error'}`;
      } else {
        note = `${operation} failed: the service did not answer`;
      }
    } catch (error) {
      note = `${operation} failed: ${(error as Error).message}`;
    } finally {
      busy = undefined;
    }
    if (ok) lines.length = 0;
    paint();
    return ok;
  };

  // One click: put the driver on the machine if it is not there, then make it the driver. A
  // failed install leaves the config alone — picking a driver that cannot start would only move
  // the failure to the first desktop_* call.
  const use = async (): Promise<void> => {
    if (busy) return;
    if (!current?.installed && !(await run('install'))) return;
    try {
      await cb.cuaDriverUse?.();
      note = 'The cua driver is now the desktop driver — no restart needed.';
    } catch (error) {
      note = `Could not switch the driver: ${(error as Error).message}`;
    }
    paint();
  };

  useButton.addEventListener('click', () => void use());
  installButton.addEventListener('click', () =>
    void run(current?.installed ? 'update' : 'install'),
  );
  reinstallButton.addEventListener('click', () => void run('reinstall'));
  removeButton.addEventListener('click', () => void run('remove'));

  const onProgress = (progress: CuaDriverProgress): void => {
    lines.push(progress.line);
    if (lines.length > VISIBLE_LINES) lines.shift();
    paint();
  };
  handlers.add(onProgress);

  // The card is rebuilt on every repaint of the Settings page, so the listener is released when
  // it leaves the document rather than when paint() runs again.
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
