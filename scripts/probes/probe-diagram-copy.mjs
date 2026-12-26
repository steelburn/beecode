// Live proof for the diagram Copy button: render a mermaid fence with the real `renderMarkdown`
// + `decorateCopyables` inside a real Electron renderer that has the app's own stylesheet
// loaded, press the diagram's Copy button the way a reader would, then read the clipboard back
// from the main process and count the pixels. Both themes are run, because the clone has to be
// laid on the surface the block actually sat on — a light page must come back light.
//
// Same shell quirks as scripts/smoke.mjs: ELECTRON_RUN_AS_NODE turns Electron into Node and
// VS Code's compile cache makes Chromium children abort inside V8.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { distTestDir } from '../paths.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const exe = createRequire(import.meta.url)('electron');

const outDir = join(distTestDir, 'probe-diagram-copy');
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const mainBundle = join(outDir, 'main.cjs');
const pageBundle = join(outDir, 'page.js');
const preloadBundle = join(outDir, 'preload.js');

// The page script: the real renderer modules, a mermaid fence, one click.
const pageEntry = `
import { renderMarkdown } from '../../src/renderer/dom';
import { decorateCopyables } from '../../src/renderer/copyables';

const FENCE = '\`\`\`';
const TEXT = ['A small diagram:', '', FENCE + 'mermaid', 'flowchart LR', '  Ask[Ask a question] --> Answer[Get an answer]', FENCE, ''].join('\\n');

window.__probeDiagramCopy = async () => {
  const notices = [];
  // The scheme the reader is looking at: [data-theme='light'] re-points every token.
  if (window.__PROBE_THEME__) document.documentElement.dataset.theme = window.__PROBE_THEME__;

  const body = document.createElement('div');
  body.className = 'body';
  body.innerHTML = renderMarkdown(TEXT);
  document.body.appendChild(body);

  decorateCopyables(body, { source: TEXT, notice: (text, level) => notices.push((level || 'info') + ': ' + text) });

  const figure = body.querySelector('figure.diagram-block');
  // The drawing, not the copy button's own glyph — the bar lives inside the figure and its
  // icon is an svg element too, so the two have to be told apart.
  const svg = figure ? Array.from(figure.querySelectorAll('svg')).find((s) => !s.closest('.copy-bar')) : null;
  const bar = figure ? figure.querySelector('.copy-bar') : null;
  const button = bar ? bar.querySelector('button') : null;
  const kind = bar ? bar.querySelector('.copy-kind') : null;
  const box = svg ? svg.getBoundingClientRect() : null;
  const out = {
    theme: document.documentElement.dataset.theme || 'dark',
    figure: !!figure,
    svg: !!svg,
    shapes: svg ? svg.querySelectorAll('*').length : 0,
    bars: body.querySelectorAll('.copy-bar').length,
    box: box ? { width: Math.round(box.width), height: Math.round(box.height) } : null,
    barKind: kind ? (kind.textContent || '').trim() : '',
    buttonLabel: button ? (button.textContent || '').trim() : '',
    buttonTitle: button ? button.title : '',
    glyphIdle: button ? (button.querySelector('.copy-glyph')?.innerHTML || '') : '',
    painted: '',
    dpr: window.devicePixelRatio,
  };
  if (!button) return out;

  // What the stylesheet really supplies — proof the clone has paint to carry over.
  const shape = svg ? svg.querySelector('path, line, rect') : null;
  if (shape) {
    const style = getComputedStyle(shape);
    out.painted = 'stroke ' + style.stroke + ', fill ' + style.fill;
  }

  button.click();
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (button.classList.contains('copied') || button.classList.contains('failed')) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  out.className = button.className;
  out.labelAfter = (button.textContent || '').trim();
  out.glyphAfter = button.querySelector('.copy-glyph')?.innerHTML || '';
  out.notices = notices;
  return out;
};
`;

// The bridge the renderer's clipboard module talks to in the real app.
const preloadEntry = `
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('beeCode', {
  writeClipboardText: (text) => ipcRenderer.invoke('beecode:clipboard-write-text', text),
  writeClipboardImage: (dataUrl) => ipcRenderer.invoke('beecode:clipboard-write-image', dataUrl),
});
`;

const probesDir = join(root, 'scripts', 'probes');

await build({
  entryPoints: [join(probesDir, 'probe-diagram-copy.main.ts')],
  outfile: mainBundle,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
});

await build({
  stdin: { contents: pageEntry, resolveDir: probesDir, sourcefile: 'probe-diagram-copy.page.ts', loader: 'ts' },
  outfile: pageBundle,
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'chrome120',
  loader: { '.css': 'empty' },
});

await build({
  stdin: { contents: preloadEntry, resolveDir: probesDir, sourcefile: 'probe-diagram-copy.preload.js', loader: 'js' },
  outfile: preloadBundle,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
});

const cssHref = pathToFileURL(join(root, 'dist', 'renderer', 'styles.css')).href;

const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (key === 'ELECTRON_RUN_AS_NODE' || key.startsWith('VSCODE_')) delete env[key];
}

/** Bundle a page for one scheme, run it in a real window, hand back the report it wrote. */
function shoot(theme) {
  const pagePath = join(outDir, `page-${theme}.html`);
  const reportPath = join(outDir, `report-${theme}.json`);

  writeFileSync(
    pagePath,
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="${cssHref}" />
    <script>window.__PROBE_THEME__ = '${theme}';</script>
  </head>
  <body>
    <script src="page.js"></script>
  </body>
</html>
`,
    'utf8',
  );

  return new Promise((resolve) => {
    const child = spawn(
      exe,
      [
        mainBundle,
        `--page=${pagePath}`,
        `--preload=${preloadBundle}`,
        `--report=${reportPath}`,
        `--user-data-dir=${join(distTestDir, `probe-diagram-copy-${theme}`)}`,
      ],
      { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));

    const timer = setTimeout(() => child.kill(), 60_000);

    child.on('exit', (code) => {
      clearTimeout(timer);
      const report = existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, 'utf8')) : null;
      resolve({ theme, code, output, report });
    });
  });
}

function judge({ theme, code, output, report }) {
  if (!report || report.error) {
    console.error(output.trim());
    console.error(`[probe-diagram-copy] ${theme}: no report (exit ${code})`, report?.error ?? '');
    return null;
  }

  const shot = report.shot ?? {};
  const pixels = report.pixels ?? null;
  const writes = report.writes ?? [];
  const write = writes[0] ?? {};

  const checks = {
    'the mermaid fence became a diagram svg': shot.figure === true && shot.svg === true,
    'the figure got one copy bar labelled diagram': shot.bars === 1 && shot.barKind === 'diagram',
    'the bar offers Copy image naming the drawing': shot.buttonLabel === 'Copy image' && /flowchart/.test(shot.buttonTitle ?? ''),
    'the stylesheet painted the svg before the clone was taken': /stroke rgb/.test(shot.painted ?? ''),
    'the button reported success': String(shot.className ?? '').includes('copied'),
    'the button swapped its glyph for a check': /<svg/.test(shot.glyphIdle ?? '')
      && /<svg/.test(shot.glyphAfter ?? '')
      && shot.glyphIdle !== shot.glyphAfter,
    'no failure notice was raised': (shot.notices ?? []).length === 0,
    'the bridge received one png data url': writes.length === 1 && String(write.prefix).startsWith('data:image/png;base64') && write.empty === false,
    'a picture landed on the clipboard': !!pixels,
    'the picture has the diagram box in it': !!pixels && pixels.width > 100 && pixels.height > 20,
    'the picture is not blank': !!pixels && pixels.distinct >= 3 && (pixels.ink > 0 || pixels.paper > 0),
    'the picture kept the theme surface': !!pixels && (theme === 'light' ? pixels.paper > pixels.ink : pixels.ink > pixels.paper),
  };

  let ok = true;
  console.log(`\n=== ${theme} (${shot.theme}) ===`);
  console.log(JSON.stringify({ shot, pixels, writes }, null, 2));
  for (const [name, passed] of Object.entries(checks)) {
    if (!passed) ok = false;
    console.log(`${passed ? '  ok' : 'FAIL'}  ${name}`);
  }
  return ok;
}

let ok = true;
for (const theme of ['light', 'dark']) {
  const result = await shoot(theme);
  if (judge(result) !== true) ok = false;
}
console.log(ok ? '\n[probe-diagram-copy] PASS' : '\n[probe-diagram-copy] FAIL');
process.exit(ok ? 0 : 1);
