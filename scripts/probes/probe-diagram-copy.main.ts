/**
 * Probe (run by `scripts/probes/probe-diagram-copy.mjs`): does the Copy button on a mermaid
 * diagram really put a picture on the clipboard, and is that picture a real drawing rather
 * than a blank or black rectangle?
 *
 * `copyables.ts` rasterises an inline `<svg>` by cloning it, copying every paint the stylesheet
 * supplied onto the clone as a presentation attribute, serialising the clone and drawing it
 * through an `<img>` into a canvas. None of that can run in the node test harness — it needs a
 * real layout engine, a real stylesheet and a real canvas — so this probe drives the real
 * module in a real Electron renderer that has the app's own `dist/renderer/styles.css` loaded,
 * then reads the clipboard back from the main process and counts the pixels.
 */
import { app, BrowserWindow, clipboard, ClipboardItem, ipcMain, nativeImage } from 'electron';
import { writeFileSync } from 'node:fs';

/** A `--flag=value` handed over by the runner. */
function arg(name: string): string {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : '';
}

const reportPath = arg('report');
const pagePath = arg('page');
const preloadPath = arg('preload');

interface Write {
  chars: number;
  prefix: string;
  empty: boolean;
}

/** Every image the renderer asked the bridge to write — the same channel `ipc.ts` serves. */
const writes: Write[] = [];

/**
 * The channel the renderer's clipboard module invokes. It mirrors the handler in
 * `src/main/ipc.ts` exactly: decode the data URL, refuse an empty picture, write it out.
 */
ipcMain.handle('beecode:clipboard-write-image', async (_event, dataUrl: string) => {
  const url = String(dataUrl);
  const image = nativeImage.createFromDataURL(url);
  writes.push({ chars: url.length, prefix: url.slice(0, 22), empty: image.isEmpty() });
  if (image.isEmpty()) return false;
  const png = new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' });
  await clipboard.write([new ClipboardItem({ 'image/png': png })]);
  return true;
});

interface Pixels {
  width: number;
  height: number;
  pngBytes: number;
  distinct: number;
  ink: number;
  paper: number;
  transparent: number;
}

/**
 * What actually landed on the clipboard. A diagram is dark strokes and labels over the page
 * surface, so a good picture has several colours, some ink and some paper; a failed
 * rasterisation shows up as one colour (or a hole where the alpha is zero).
 */
async function look(): Promise<Pixels | null> {
  // Electron 44 dropped `readImage`: the clipboard is read as W3C items, so the picture is
  // the PNG blob the write above put there.
  const items = await clipboard.read();
  const picture = items.find((item) => item.types.includes('image/png'));
  if (!picture) return null;
  const blob = await picture.getType('image/png');
  const image = nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer()));
  if (image.isEmpty()) return null;
  const { width, height } = image.getSize();
  const bitmap = image.toBitmap(); // BGRA, four bytes per pixel
  const colors = new Set<number>();
  let ink = 0;
  let paper = 0;
  let transparent = 0;
  const stride = Math.max(1, Math.floor((width * height) / 40000));
  for (let i = 0; i < width * height; i += stride) {
    const at = i * 4;
    const blue = bitmap[at];
    const green = bitmap[at + 1];
    const red = bitmap[at + 2];
    const alpha = bitmap[at + 3];
    if (alpha < 16) {
      transparent++;
      continue;
    }
    colors.add((red << 16) | (green << 8) | blue);
    const luminance = 0.299 * red + 0.587 * green + 0.114 * blue;
    if (luminance < 110) ink++;
    else if (luminance > 190) paper++;
  }
  return {
    width,
    height,
    pngBytes: image.toPNG().length,
    distinct: colors.size,
    ink,
    paper,
    transparent,
  };
}

app
  .whenReady()
  .then(async () => {
    const window = new BrowserWindow({
      show: false,
      width: 900,
      height: 720,
      webPreferences: {
        preload: preloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    await window.loadFile(pagePath);
    // The page script renders the message, decorates it and presses the diagram's Copy button,
    // exactly as a reader would.
    const shot = await window.webContents.executeJavaScript('window.__probeDiagramCopy()', true);
    const pixels = await look();
    writeFileSync(reportPath, `${JSON.stringify({ shot, pixels, writes }, null, 2)}\n`, 'utf8');
    app.exit(0);
  })
  .catch((error: unknown) => {
    writeFileSync(reportPath, `${JSON.stringify({ error: String(error) }, null, 2)}\n`, 'utf8');
    app.exit(1);
  });
