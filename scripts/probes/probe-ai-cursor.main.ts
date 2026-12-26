/**
 * Probe (run by `scripts/probes/probe-ai-cursor.mjs`): does every browser action show its own
 * AI-cursor glyph, in its own accent, on the point it is about to hit?
 *
 * Shape and colour are the whole point of the icon set, so a check that only read the source
 * would prove nothing. This drives each action through the real host and then asks the page,
 * over CDP, which glyph is actually *displayed* (the overlay lives in a closed shadow root, so
 * CDP is the only way in) and what computed colour that glyph paints in.
 *
 * Pixels were the first plan, but `capturePage()` here fails with "Current display surface not
 * available for capture" for a WebContentsView in this environment, including in a shown
 * window — measured, not assumed. Computed style is the next best thing and is what decides
 * what the compositor draws.
 */
import { createServer } from 'node:http';
import { AGENT_WORLD_ID } from '../../src/main/browser/agentScript';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { app, BrowserWindow, webContents, type WebContents } from 'electron';
import { BrowserHost } from '../../src/main/browser/host';
import { defaultConfig } from '../../src/shared/defaults';

const flag = (name: string): string => {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : '';
};
const reportPath = flag('report') || 'probe-ai-cursor.json';
const workspace = flag('workspace') || process.cwd();

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(probe: () => T | Promise<T>, timeoutMs: number): Promise<T | null> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > until) return null;
    await sleep(120);
  }
}

/** Past the 640 ms pulse, so the glyph measured is the resting one. */
const SETTLE_MS = 820;

type Kind = 'move' | 'click' | 'type' | 'scroll' | 'key' | 'drag';

/** Must match CURSOR_ACCENTS in src/main/browser/agentScript.ts. */
const ACCENTS: Record<Kind, { hex: string; rgb: string }> = {
  move: { hex: '#4c8dff', rgb: 'rgb(76, 141, 255)' },
  click: { hex: '#ff4d6d', rgb: 'rgb(255, 77, 109)' },
  type: { hex: '#22d3a6', rgb: 'rgb(34, 211, 166)' },
  scroll: { hex: '#ffb020', rgb: 'rgb(255, 176, 32)' },
  key: { hex: '#a78bfa', rgb: 'rgb(167, 139, 250)' },
  drag: { hex: '#a3e635', rgb: 'rgb(163, 230, 53)' },
};
const KINDS = Object.keys(ACCENTS) as Kind[];

const PAGE = `<!doctype html><meta charset="utf-8"><title>AI cursor probe</title>
<style>
  html,body{margin:0;height:1400px;background:#f7f8fa;font:16px "Segoe UI",sans-serif}
  #btn{position:absolute;left:120px;top:120px;width:160px;height:44px;font:16px "Segoe UI",sans-serif}
  #field{position:absolute;left:120px;top:220px;width:220px;height:34px;font:16px "Segoe UI",sans-serif}
  #hover{position:absolute;left:420px;top:120px;width:140px;height:80px;background:#dfe3ea}
</style>
<button id="btn">Press me</button>
<input id="field">
<div id="hover">hover me</div>`;

async function startServer(): Promise<{ server: ReturnType<typeof createServer>; url: string }> {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, url: `http://127.0.0.1:${port}/` };
}

/** A node from CDP's DOM domain, with just the parts this probe reads. */
interface CdpNode {
  nodeId: number;
  attributes?: string[];
  children?: CdpNode[];
  shadowRoots?: CdpNode[];
}

const attribute = (node: CdpNode, name: string): string => {
  const list = node.attributes ?? [];
  for (let i = 0; i + 1 < list.length; i += 2) if (list[i] === name) return list[i + 1];
  return '';
};

const descendants = (node: CdpNode): CdpNode[] => {
  const out: CdpNode[] = [];
  const walk = (current: CdpNode): void => {
    for (const child of [...(current.children ?? []), ...(current.shadowRoots ?? [])]) {
      out.push(child);
      walk(child);
    }
  };
  walk(node);
  return out;
};

async function computedStyle(page: WebContents, nodeId: number): Promise<Record<string, string>> {
  const { computedStyle: list } = (await page.debugger.sendCommand('CSS.getComputedStyleForNode', {
    nodeId,
  })) as { computedStyle: { name: string; value: string }[] };
  const out: Record<string, string> = {};
  for (const entry of list) out[entry.name] = entry.value;
  return out;
}

interface Snapshot {
  pointerKind: string;
  accent: string;
  transform: string;
  pointerStyleAttribute: string;
  haloBorder: string;
  overlays: number;
  displayed: string[];
  glyphAccents: Record<string, string[]>;
  label: string;
  ripplePulsing: boolean;
}

/**
 * The snapshot once the pointer has come to rest. The 240 ms cursor transition runs on the
 * compositor, and a window that is never shown has it throttled: the fixed settle sleep alone was
 * occasionally short and the reading caught the pointer halfway there (a landed position that was
 * neither the previous target nor this one). Polling until two readings agree is the real test of
 * "it has arrived".
 */
async function resting(page: WebContents, timeoutMs = 3000): Promise<Snapshot> {
  let shot = await snapshot(page);
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    await sleep(140);
    const next = await snapshot(page);
    if (next.transform === shot.transform) return next;
    shot = next;
  }
  return shot;
}

/** What the page is actually showing: which glyph is displayed, in what colour, where. */
async function snapshot(page: WebContents): Promise<Snapshot> {
  const document = (await page.debugger.sendCommand('DOM.getDocument', { depth: -1, pierce: true })) as {
    root: CdpNode;
  };
  const host = descendants(document.root).find((node) => attribute(node, 'id') === 'beecode-ai-cursor');
  if (!host) throw new Error('the AI cursor overlay is not in the page');
  const overlays = descendants(document.root).filter((node) => attribute(node, 'id') === 'beecode-ai-cursor').length;
  // The shadow root is closed, so it only comes out of describeNode with pierce.
  const described = (await page.debugger.sendCommand('DOM.describeNode', {
    nodeId: host.nodeId,
    depth: -1,
    pierce: true,
  })) as { node: CdpNode };
  const inside = descendants(described.node);
  const pointer = inside.find((node) => attribute(node, 'class').split(' ').includes('pointer'));
  if (!pointer) throw new Error('no .pointer in the cursor overlay');

  const pointerStyle = await computedStyle(page, pointer.nodeId);
  const displayed: string[] = [];
  const glyphAccents: Record<string, string[]> = {};
  for (const node of inside) {
    const kind = attribute(node, 'data-k');
    if (!kind) continue;
    const style = await computedStyle(page, node.nodeId);
    if (style.display !== 'none') displayed.push(kind);
    // The stroke/fill that lands on screen is on the shape children, not on the svg element.
    const painted: string[] = [];
    for (const child of descendants(node)) {
      const childStyle = await computedStyle(page, child.nodeId);
      for (const key of ['stroke', 'fill']) {
        const value = childStyle[key];
        if (value && value !== 'none' && !painted.includes(value)) painted.push(value);
      }
    }
    glyphAccents[kind] = painted;
  }
  const ripple = inside.find((node) => attribute(node, 'class').split(' ').includes('ripple'));
  const halo = inside.find((node) => attribute(node, 'class').split(' ').includes('halo'));
  const label = inside.find((node) => attribute(node, 'class').split(' ').includes('label'));
  return {
    pointerKind: attribute(pointer, 'data-kind'),
    accent: pointerStyle['--accent'] ?? '',
    transform: pointerStyle.transform ?? '',
    pointerStyleAttribute: attribute(pointer, 'style'),
    haloBorder: halo ? (await computedStyle(page, halo.nodeId))['border-top-color'] : '',
    overlays,
    displayed,
    glyphAccents,
    label: label?.children?.length ? attribute(label, 'class') : '',
    ripplePulsing: (attribute(ripple ?? { nodeId: 0 }, 'class') ?? '').split(' ').includes('pulse'),
  };
}

async function centreOf(page: WebContents, selector: string): Promise<{ x: number; y: number }> {
  return (await page.executeJavaScript(
    `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
       return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`,
  )) as { x: number; y: number };
}

/** The translation of a `matrix(1, 0, 0, 1, tx, ty)` transform. */
function translationOf(transform: string): { x: number; y: number } | null {
  const match = /matrix\(([^)]+)\)/.exec(transform);
  if (!match) return null;
  const parts = match[1].split(',').map((value) => Number(value.trim()));
  if (parts.length < 6 || parts.some((value) => Number.isNaN(value))) return null;
  return { x: parts[4], y: parts[5] };
}

interface CaseReport {
  kind: Kind;
  actionOk: boolean;
  aimedAt: string;
  point: { x: number; y: number };
  pointerKind: string;
  accent: string;
  displayed: string[];
  glyphAccents: string[];
  landedAt: { x: number; y: number } | null;
  ripplePulsing: boolean;
  pointerStyleAttribute: string;
  haloBorder: string;
  overlays: number;
  ok: boolean;
}

app.whenReady().then(async () => {
  const { server, url } = await startServer();
  const window = new BrowserWindow({ show: false, width: 900, height: 600 });
  const logs: string[] = [];
  const config = defaultConfig().browser;
  const host = new BrowserHost({
    getWindow: () => window,
    config: () => config,
    workspaceRoot: () => workspace,
    onState: () => undefined,
    log: (level, message) => logs.push(`${level} ${message}`),
  });
  host.setBounds({ x: 0, y: 0, width: 900, height: 600 });

  const opened = await host.exec({ action: 'open', url });
  if (!opened?.ok) throw new Error(`open ${url} failed: ${JSON.stringify(opened)}`);
  const page = await waitFor(() => webContents.getAllWebContents().find((entry) => entry.getURL() === url), 10_000);
  if (!page) throw new Error('the page never appeared');
  await waitFor(
    () => page.executeJavaScript('document.readyState === "complete"').catch(() => false),
    10_000,
  );
  page.debugger.attach('1.3');
  await page.debugger.sendCommand('DOM.enable');
  await page.debugger.sendCommand('CSS.enable');

  const cases: { kind: Kind; aim: string | null; run: () => Promise<{ ok?: boolean } | undefined> }[] = [
    { kind: 'move', aim: '#hover', run: () => host.exec({ action: 'hover', selector: '#hover' }) },
    { kind: 'click', aim: '#btn', run: () => host.exec({ action: 'click', selector: '#btn' }) },
    { kind: 'type', aim: '#field', run: () => host.exec({ action: 'type', selector: '#field', text: 'beecode' }) },
    // Typing above leaves the field focused, which is what a keystroke aims at.
    { kind: 'key', aim: '#field', run: () => host.exec({ action: 'key', key: 'End' }) },
    { kind: 'scroll', aim: null, run: () => host.exec({ action: 'scroll', deltaY: 240 }) },
    // A drag is a desktop gesture (desktop_drag), so no browser action raises this glyph. It is
    // shown the way the page itself shows it — the same call the host makes — so the sixth shape
    // is still proved live: displayed, in its own accent, on the point it names.
    {
      kind: 'drag',
      // Past the scroll, so #btn is above the viewport: the point is the viewport centre, the
      // same place the scroll case aims at.
      aim: null,
      run: async () => {
        const spot = { x: 450, y: 300, label: 'drag', kind: 'drag' };
        const shown = await page.executeJavaScriptInIsolatedWorld(AGENT_WORLD_ID, [
          {
            code: `(function(){var B=globalThis.__beeCodeBrowser;return B.cursor.move(${JSON.stringify(spot)});})()`,
          },
        ]);
        return { ok: shown === true };
      },
    },
  ];

  const results: CaseReport[] = [];
  for (const entry of cases) {
    const result = await entry.run();
    await sleep(SETTLE_MS);
    const shot = await resting(page);
    const point = entry.aim ? await centreOf(page, entry.aim) : { x: 450, y: 300 };
    const landedAt = translationOf(shot.transform);
    const expected = ACCENTS[entry.kind];
    const painted = shot.glyphAccents[entry.kind] ?? [];
    results.push({
      kind: entry.kind,
      actionOk: result?.ok === true,
      aimedAt: entry.aim ?? 'viewport centre',
      point,
      pointerKind: shot.pointerKind,
      accent: shot.accent,
      displayed: shot.displayed,
      glyphAccents: painted,
      landedAt,
      ripplePulsing: shot.ripplePulsing,
      pointerStyleAttribute: shot.pointerStyleAttribute,
      haloBorder: shot.haloBorder,
      overlays: shot.overlays,
      ok:
        result?.ok === true &&
        // exactly the glyph for this action is displayed, and it is the only one
        shot.displayed.length === 1 &&
        shot.displayed[0] === entry.kind &&
        // the pointer carries this action's accent and paints it on the glyph's shapes
        shot.accent.trim().toLowerCase() === expected.hex &&
        // the accent actually reaches painted pixels — on the halo every kind carries, and on
        // the glyph itself: every glyph is drawn in the accent of the action it announces, the
        // two arrows included (the same pointer shape, in two colours)
        shot.haloBorder.replace(/\s+/g, ' ') === expected.rgb &&
        painted.some((value) => value.replace(/\s+/g, ' ') === expected.rgb) &&
        // and the glyph sits on the point the action hits
        landedAt !== null &&
        Math.abs(landedAt.x - point.x) <= 1 &&
        Math.abs(landedAt.y - point.y) <= 1,
    });
  }

  const report = {
    results,
    kinds: KINDS,
    logs: logs.slice(-20),
  };
  mkdirSync(workspace, { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  window.destroy();
  server.close();
  app.exit(results.every((entry) => entry.ok) ? 0 : 1);
});

/** Nothing here should take this long; exiting beats hanging until the runner is killed. */
const watchdog = setTimeout(() => {
  writeFileSync(reportPath, `${JSON.stringify({ error: 'probe timed out after 60s' }, null, 2)}\n`, 'utf8');
  app.exit(1);
}, 60_000);
watchdog.unref?.();

process.on('uncaughtException', (error) => {
  writeFileSync(reportPath, `${JSON.stringify({ error: String(error) }, null, 2)}\n`, 'utf8');
  app.exit(1);
});
process.on('unhandledRejection', (error) => {
  writeFileSync(reportPath, `${JSON.stringify({ error: String(error) }, null, 2)}\n`, 'utf8');
  app.exit(1);
});
