/**
 * Copying text and pictures out of the renderer.
 *
 * `navigator.clipboard` is the API that actually maintains the clipboard, but it needs a
 * secure context — and a sandboxed `file://` renderer does not always get one. The
 * hidden-textarea + `execCommand` path is the fallback, deprecated as it is, so a Copy
 * button never silently does nothing on a platform that refuses both. Pictures take the
 * Electron path only — there is no legacy fallback for image data, so an image copy reports
 * failure rather than pretending it worked.
 */

/** Put `text` on the clipboard; false when the renderer refused every path. */
export async function copyText(text: string): Promise<boolean> {
  // Electron's clipboard first: under WSL the renderer's own clipboard paths are often refused.
  try {
    const bridge = window.beeCode;
    // An absent bridge must throw, so it reaches the browser fallbacks instead of reporting success.
    if (!bridge?.writeClipboardText) throw new Error('no clipboard bridge');
    await bridge.writeClipboardText(text);
    return true;
  } catch {
    // Not available, or the main process refused — fall through to the browser paths.
  }
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // A refused permission is not a hard failure — try the legacy path.
  }
  return copyWithTextarea(text);
}

function copyWithTextarea(text: string): boolean {
  if (typeof document === 'undefined') return false;
  const area = document.createElement('textarea');
  area.value = text;
  // Off-screen rather than hidden: a `display: none` field cannot be selected.
  area.setAttribute('readonly', 'readonly');
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
}

/**
 * Put a PNG on the clipboard, given as a `data:` URL. False when the main process could not
 * decode it or the bridge is missing — the caller turns that into a notice instead of a
 * silent no-op.
 */
export async function copyImage(dataUrl: string): Promise<boolean> {
  try {
    const bridge = window.beeCode;
    if (!bridge?.writeClipboardImage) return false;
    return await bridge.writeClipboardImage(dataUrl);
  } catch {
    return false;
  }
}
