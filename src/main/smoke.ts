// The end-to-end boot gate, in its own bundle.
//
// `src/main/main.ts` requires `dist/smoke.js` by path at runtime when `--smoke` is on the
// command line, so nothing in here — probe string, fixture, assertion — is part of
// `dist/main.js`, which is the one file that boots the app for every user.
//
// A run is self-contained: it points BEECODE_HOME and BEECODE_WORKSPACE at throwaway dirs
// (both removed afterwards, failure included) and refuses to pass if any of the user's own
// slates changed. `scripts/smoke.mjs` already did that from the outside; this does it in
// the gate itself, so a plain `electron . --smoke` is safe too.
import { removeSmokeRun, smokeRunProblems, type SmokeRun } from './smokeRun';
import { Menu } from 'electron';
import type { BrowserWindow } from 'electron';
import { mkdirSync, readFileSync as readFileSyncNode } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import type { BrowserState } from '../shared/browser';
import { WINDOW_BACKGROUND } from '../shared/theme';
import type { BrowserHost } from './browser/host';
import type { ServiceSupervisor } from './serviceSupervisor';
import type { SlateLiveHost } from './slate/host';
import type { WorkspaceTerminal } from './terminal';

/**
 * What the harness needs from `main.ts` — the app's live objects, not copies of them. The
 * renderer's workspace root is a getter/setter pair because the harness moves the window to a
 * scratch workspace for part of the run and puts it back afterwards.
 */
export interface SmokeContext {
  /** The window that was just created; null when it is already gone. */
  window: () => BrowserWindow | null;
  browserHost: BrowserHost | null;
  terminal: WorkspaceTerminal;
  supervisor: ServiceSupervisor;
  slateLiveHost: () => SlateLiveHost | null;
  workspace: { value: string };
  /** `quitting = true` in main.ts: the slate host must not resurrect a window on close. */
  setQuitting: () => void;
}

// The isolation helpers live in `smokeRun.ts` so they can be unit-tested without Electron.
export { openSmokeRun, removeSmokeRun, smokeRunProblems } from './smokeRun';
export type { GuardedDir, SmokeRun, SmokeRunOptions } from './smokeRun';

/**
 * The gate's entry point. A throw inside a probe still has to clean up and say so, so the
 * body is wrapped rather than left to unwind through main.ts.
 */
export async function runSmokeCheck(serviceReady: boolean, ctx: SmokeContext, run: SmokeRun): Promise<number> {
  try {
    return await runSmokeBody(serviceReady, ctx, run);
  } catch (err) {
    process.stderr.write(`[smoke] ${(err as Error)?.stack ?? String(err)}\n`);
    removeSmokeRun(run);
    return 1;
  }
}

async function runSmokeBody(serviceReady: boolean, ctx: SmokeContext, run: SmokeRun): Promise<number> {
  const { browserHost, terminal, supervisor, workspace: workspaceRef } = ctx;
  const win = ctx.window();
  const loaded = await new Promise<boolean>((resolve) => {
    if (!win) return resolve(false);
    if (!win.webContents.isLoading()) return resolve(true);
    win.webContents.once('did-finish-load', () => resolve(true));
    setTimeout(() => resolve(false), 10_000);
  });

  // Give the renderer a beat to run its boot sequence (service status poll + first render).
  await new Promise((r) => setTimeout(r, 2500));

  // A throwaway shelf outside the workspace: the knowledge probe attaches it, drives it
  // through the panel and detaches it again, so nothing of the user's is touched.
  const smokeShelf = join(run.temp ?? tmpdir(), 'beecode-smoke-knowledge');
  await rm(smokeShelf, { recursive: true, force: true }).catch(() => undefined);
  await mkdir(smokeShelf, { recursive: true }).catch(() => undefined);

  // A slate exactly where the tools write one: the layout on disk is the contract between
  // SlateStore and the UI, so the probe seeds two versions and reads them back through the
  // RPCs and the panel. Nothing here is a placeholder — it is the same meta.json shape.
  const smokeConfig = await supervisor.request('config.get', {}).catch(() => undefined);
  const smokeSlateRoot = (smokeConfig?.workspace.root ?? '').trim();
  const smokeSlateDir = smokeSlateRoot
    ? join(smokeSlateRoot, '.beecode', 'slates', 'smoke-slate', 'smoke-demo')
    : '';
  if (smokeSlateDir) {
    const stamp = new Date().toISOString();
    const first = '# Smoke slate\n\nFirst version.\n';
    const second = '# Smoke slate\n\nSecond version.\n';
    await mkdir(smokeSlateDir, { recursive: true }).catch(() => undefined);
    await writeFile(join(smokeSlateDir, '001-smoke-demo.md'), first, 'utf8').catch(() => undefined);
    await writeFile(join(smokeSlateDir, '002-smoke-demo.md'), second, 'utf8').catch(() => undefined);
    await writeFile(
      join(smokeSlateDir, 'meta.json'),
      `${JSON.stringify(
        {
          id: 'smoke-demo',
          title: 'Smoke slate',
          kind: 'markdown',
          current: 2,
          versions: [
            { n: 1, file: '001-smoke-demo.md', bytes: Buffer.byteLength(first), createdAt: stamp },
            { n: 2, file: '002-smoke-demo.md', bytes: Buffer.byteLength(second), createdAt: stamp },
          ],
          createdAt: stamp,
          updatedAt: stamp,
        },
        null,
        2,
      )}\n`,
      'utf8',
    ).catch(() => undefined);
  }

  // A *live* slate adds the one thing a Tier A version never has: a page that runs. Seeded
  // in its own session folder, with the on-disk shape the consent switch persists, so the
  // probe below drives the real IPC channel, host, protocol handler and WebContentsView.
  if (smokeSlateRoot) {
    const sessionDir = join(smokeSlateRoot, '.beecode', 'slates', 'smoke-live');
    const page = '<!doctype html><html><head><title>Smoke live</title></head><body><h1>Live</h1></body></html>\n';
    const stamp = new Date().toISOString();
    const seedOne = async (id: string, title: string, live: boolean): Promise<void> => {
      const dir = join(sessionDir, id);
      await mkdir(dir, { recursive: true }).catch(() => undefined);
      await writeFile(join(dir, `001-${id}.html`), page, 'utf8').catch(() => undefined);
      const meta = {
        id,
        title,
        kind: 'html',
        current: 1,
        versions: [{ n: 1, file: `001-${id}.html`, bytes: page.length, createdAt: stamp }],
        origins: live ? ['https://api.example.com'] : [],
        live,
        createdAt: stamp,
        updatedAt: stamp,
      };
      await writeFile(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8').catch(
        () => undefined,
      );
    };
    await seedOne('smoke-demo', 'Smoke live', true);
    await seedOne('smoke-inert', 'Smoke inert', false);
  }

  // The explorer previews whatever the working directory holds, and a real workspace can
  // contain no Markdown or HTML at all. Without a file to open the preview, main-area and
  // send-to-knowledge probes silently reported null, so seed the two names they look for
  // and remove them again below.
  const smokePreviewMd = smokeSlateRoot ? join(smokeSlateRoot, 'beecode-smoke-preview.md') : '';
  const smokePreviewHtml = smokeSlateRoot
    ? join(smokeSlateRoot, 'beecode-smoke-preview.html')
    : '';
  const smokePreviewFiles = [smokePreviewMd, smokePreviewHtml].filter(Boolean);
  if (smokePreviewMd && smokePreviewHtml) {
    await writeFile(
      smokePreviewMd,
      '# Smoke preview\n\nA Markdown file that exists only while the smoke runs.\n',
      'utf8',
    ).catch(() => undefined);
    await writeFile(
      smokePreviewHtml,
      '<!doctype html>\n<html><head><title>Smoke preview</title>'
        + '<style>body { color: rgb(1, 2, 3); }</style>'
        + '<script>window.beecodeSmokeInjected = true;</script></head>'
        + '<body><h1>Smoke preview</h1>'
        + '<p>An HTML file that exists only while the smoke runs.</p></body></html>\n',
      'utf8',
    ).catch(() => undefined);
  }

  let dom: Record<string, unknown> = { error: 'window unavailable' };
  try {
    dom = (await win?.webContents.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const waitFor = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(100); } return false; };
        // The panel lost its topbar chevron: it folds away by being unpinned and clicked away
        // from, and comes back from the edge handle it leaves on the window edge. Probes that
        // need the panel out of the layout go through these two, which put the pin back as
        // they go, so a probe can pair them and leave the shell as it found it.
        const appEl = () => document.getElementById('app');
        const panelAway = async () => {
          if (appEl().classList.contains('panel-hidden')) return true;
          if (!appEl().classList.contains('panel-float')) document.getElementById('panel-pin')?.click();
          document.querySelector('.workspace')
            ?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
          return waitFor(() => appEl().classList.contains('panel-hidden'), 8000);
        };
        const panelBack = async () => {
          if (appEl().classList.contains('panel-hidden')) {
            document.getElementById('reveal-panel')?.click();
          }
          const ok = await waitFor(() => !appEl().classList.contains('panel-hidden'), 8000);
          if (appEl().classList.contains('panel-float')) document.getElementById('panel-pin')?.click();
          await waitFor(() => !appEl().classList.contains('panel-float'), 8000);
          return ok;
        };
        return {
        bridge: typeof window.beeCode === 'object',
        sessions: document.querySelectorAll('.session-item').length,
        // The rail rolls sessions up per workspace: two sample folders must produce two
        // headers, the open one expanded and the other collapsed.
        rail: window.__renderRailSample ? window.__renderRailSample() : { missing: true },
        status: document.getElementById('service-text')?.textContent ?? '',
        title: document.getElementById('session-title')?.textContent ?? '',
        // The build is named in the title bar, and beside the brand name in the rail.
        version: {
          documentTitle: document.title,
          chip: document.getElementById('app-version')?.textContent ?? '',
        },
        composer: Boolean(document.getElementById('input')),
        // The chat controls are meant to be icons floating inside the input box: a text
        // label or a stray empty hint row quietly gives the space back to the layout.
        composerUi: (() => {
          const tools = Array.from(document.querySelectorAll('.composer-tools .tool-btn'));
          const hint = document.getElementById('composer-hint');
          return {
            ids: tools.map((b) => b.id),
            insideBox: tools.length > 0 && tools.every((b) => Boolean(b.closest('.composer-box'))),
            iconOnly:
              tools.length > 0 &&
              tools.every((b) => Boolean(b.querySelector('svg')) && (b.textContent || '').trim() === ''),
            labelled: tools.every((b) => Boolean(b.getAttribute('aria-label'))),
            hintRow: hint ? window.getComputedStyle(hint).display : 'missing',
            // The input's text — the placeholder included — has to fit the scroll area
            // above the strip the tools float in. A wrapped placeholder used to paint its
            // second line straight across the attach and send buttons.
            textClearOfStrip: (() => {
              const input = document.getElementById('input');
              const strip = document.querySelector('.composer-tools');
              if (!input || !strip) return false;
              const pad = parseFloat(window.getComputedStyle(input).paddingBottom);
              return (
                input.scrollHeight <= input.clientHeight &&
                strip.getBoundingClientRect().height <= pad
              );
            })(),
          };
        })(),
        // The side panel keeps the session surfaces only (subagents, activity, files):
        // configuration lives in the settings dialog and the terminal in its own tab, so
        // report the strip as it is.
        // The colour scheme is one attribute re-pointing the tokens: the ◐ button opens a
        // card per scheme, a press on a card really repaints, and the walk ends on the scheme
        // it started from — otherwise the light palette is only dead CSS, and a scheme the
        // panel has no card for is unreachable from the one control that picks them.
        theme: await (async () => {
          const root = document.documentElement;
          const toggle = document.getElementById('theme-toggle');
          // A floating surface has to follow the same attribute: sample a menu while the
          // scheme is on, so a card that kept the dark palette fails here instead of in a
          // screenshot nobody can read.
          const menuSurface = () => {
            const probe = document.createElement('div');
            probe.className = 'workspace-menu';
            probe.style.visibility = 'hidden';
            document.body.append(probe);
            const bg = window.getComputedStyle(probe).backgroundColor;
            probe.remove();
            return bg;
          };
          const snap = () => ({
            mode: root.dataset.themeMode || '',
            theme: root.dataset.theme || '',
            bg: window.getComputedStyle(document.body).backgroundColor,
            menu: menuSurface(),
            // A palette may switch a paint effect on (liquid-glass and frost do). What lands
            // in the DOM is a flag, two numbers, and — if 36-glass.css is wired in — a real
            // backdrop-filter on the chrome. The walk below checks the last of those, because
            // a flag nobody answers is a theme that silently stays flat.
            effects: root.dataset.effects || '',
            // A palette also names the faces it recommends. The stack lands as an inline custom
            // property on the root, so a step can be told apart from a bare mode: the walk below
            // checks the themes disagree about type as well as colour.
            fonts: root.dataset.fonts || '',
            sans: root.style.getPropertyValue('--sans').trim(),
            glassBlur: root.style.getPropertyValue('--glass-blur'),
            glassFilter:
              window.getComputedStyle(document.querySelector('.rail') || document.body)
                .backdropFilter || '',
          });
          // The catalogue is the three modes plus every palette, and the panel has to offer a
          // card for each of them.
          const catalogue = await window.beeCode.themes().catch(() => []);
          const steps = 3 + catalogue.length;
          const start = snap();
          const after = [];
          toggle?.click();
          await sleep(40);
          const panel = document.querySelector('.theme-picker');
          const cards = panel ? Array.from(panel.querySelectorAll('.theme-card')) : [];
          for (const card of cards) {
            card.click();
            await sleep(40);
            after.push(snap());
          }
          // Text size rides in the same panel: the slider has to grow the app's own type and
          // leave the size back at the design when its Reset is pressed — a drag that changes
          // nothing is a setting nobody can use.
          const slider = document.querySelector('.theme-picker .font-scale-input');
          const bodySize = () => parseFloat(window.getComputedStyle(document.body).fontSize);
          const scaleBefore = bodySize();
          let scaleBig = scaleBefore;
          let scaleSmall = scaleBefore;
          let scaleReset = false;
          if (slider) {
            slider.value = slider.max;
            slider.dispatchEvent(new Event('input', { bubbles: true }));
            await sleep(40);
            scaleBig = bodySize();
            slider.value = slider.min;
            slider.dispatchEvent(new Event('input', { bubbles: true }));
            await sleep(40);
            scaleSmall = bodySize();
            const resetButton = document.querySelector('.theme-picker .font-scale-reset');
            resetButton?.click();
            await sleep(40);
            scaleReset = Math.abs(bodySize() - scaleBefore) < 0.01;
          }
          // Back on the card the walk started from, so the run leaves the profile as it found
          // it; Escape is the panel's way out.
          const back = cards.find((card) => card.dataset.choice === start.mode);
          back?.click();
          await sleep(40);
          const returned = snap().mode === start.mode;
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await sleep(40);
          return {
            toggle: !!toggle,
            glyph: ((toggle && toggle.textContent) || '').trim().length > 0,
            start,
            cards: cards.length,
            cardsOk: cards.length === steps && cards.some((card) => card.classList.contains('active')),
            closed: !document.querySelector('.theme-picker'),
            fontScale: {
              slider: !!slider,
              before: scaleBefore,
              big: scaleBig,
              small: scaleSmall,
              reset: scaleReset,
            },
            cycle: after.length === steps && returned,
            choices: steps,
            schemes: Array.from(new Set([start.theme].concat(after.map((s) => s.theme)))).sort(),
            repainted: new Set([start.bg].concat(after.map((s) => s.bg))).size > 1,
            surfaces: [start]
              .concat(after)
              .map((s) => ({ theme: s.theme, bg: s.bg, menu: s.menu })),
            frosted: [start]
              .concat(after)
              .filter((s) => s.effects === 'glass')
              .map((s) => ({ mode: s.mode, blur: s.glassBlur, filter: s.glassFilter })),
            faces: document.fonts ? document.fonts.size : 0,
            typed: [start].concat(after).filter((s) => s.sans !== '').length,
            typefaces: Array.from(
              new Set([start].concat(after).map((s) => s.sans).filter(Boolean)),
            ).length,
          };
        })(),
        // The bar loses words, it does not overlap them: squeezed, a field keeps its label
        // and its select inside its own box, so nothing paints over the next control. The bar
        // is narrowed by hand, which is what a crowded row does to the same fields.
        topbar: await (async () => {
          const bar = document.querySelector('.topbar');
          if (!bar) return { missing: true };
          const previous = bar.style.width;
          bar.style.width = '640px';
          const squeezed = Array.from(bar.querySelectorAll('.field')).map((field) => {
            const label = field.querySelector('span');
            const select = field.querySelector('select');
            const box = field.getBoundingClientRect();
            const labelBox = label ? label.getBoundingClientRect() : null;
            const selectBox = select ? select.getBoundingClientRect() : null;
            const holds = (rect) =>
              !rect || (rect.left >= box.left - 1 && rect.right <= box.right + 1);
            return {
              label: labelBox ? Math.round(labelBox.width) : 0,
              select: selectBox ? Math.round(selectBox.width) : 0,
              labelInside: holds(labelBox),
              selectInside: holds(selectBox),
              clear: !labelBox || !selectBox || labelBox.right <= selectBox.left + 1,
            };
          });
          const barBox = bar.getBoundingClientRect();
          const spill = Array.from(bar.querySelectorAll('.field')).some((field) => {
            const box = field.getBoundingClientRect();
            return box.left < barBox.left - 1 || box.right > barBox.right + 1;
          });
          bar.style.width = previous;
          return {
            fields: squeezed.length,
            squeezed,
            spill,
            ok:
              squeezed.length >= 2 &&
              !spill &&
              squeezed.every((entry) => entry.labelInside && entry.selectInside && entry.clear),
          };
        })(),
        // The picker: one group per configured provider, and a title that says what is on. It is
        // opened here too, because a painted row's height is the only thing that proves the list
        // is legible: the container is a column flexbox, and a row allowed to shrink
        // (its overflow: hidden zeroes a flex item's automatic minimum size) collapses onto its
        // own padding and the option text disappears. The gate wants a row taller than its font.
        modelPicker: await (async () => {
          const host = document.getElementById('model-select');
          const picker = host && host.searchSelect;
          const shot = picker ? picker.snapshot() : { groups: 0, labels: [], options: 0, value: '' };
          const trigger = host && host.querySelector('.search-select-trigger');
          let rowHeight = 0;
          let fontSize = 0;
          if (picker) {
            picker.open();
            const row = document.querySelector('.search-select-option');
            if (row) {
              rowHeight = Math.round(row.getBoundingClientRect().height);
              fontSize = Math.round(parseFloat(getComputedStyle(row).fontSize) || 0);
            }
            picker.close();
          }
          return {
            picker: !!picker,
            titled: !!trigger && trigger.title.length > 0,
            groups: shot.groups,
            labels: shot.labels,
            options: shot.options,
            selected: shot.value,
            rowHeight,
            fontSize,
          };
        })(),
        // The + button: a plain click starts a session, holding it down asks which workspace
        // to start the new one in. Released, the browser follows up with a click — that one
        // must be swallowed, or the list the hold just opened would be hidden by it.
        newSessionMenu: await (async () => {
          const button = document.getElementById('new-session');
          if (!button) return { missing: true };
          const out = { missing: false };
          const list = () => document.getElementById('new-session-menu');
          const labels = () => Array.from(document.querySelectorAll('#new-session-menu .workspace-menu-item'))
            .map((row) => (row.textContent || '').trim());
          const sessions = () => document.querySelectorAll('#session-list .session-item').length;
          const before = sessions();
          const press = (type) => button.dispatchEvent(new PointerEvent(type, {
            bubbles: true, button: 0, pointerId: 1,
          }));
          press('pointerdown');
          await sleep(700);
          press('pointerup');
          button.click();
          await sleep(150);
          out.opened = Boolean(list());
          out.rows = labels();
          out.actionRow = out.rows.some((label) => label.startsWith('Open another folder as workspace'));
          const current = (document.getElementById('workspace-btn')?.getAttribute('title') || '')
            .split(' — ')[0];
          out.activeRow = Boolean(current) && out.rows.some((label) => label.includes(current));
          out.clickSwallowed = sessions() === before;
          // A click anywhere else puts the list away and starts nothing.
          document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          await sleep(200);
          out.closedOnOutsideClick = !list();
          out.nothingStarted = sessions() === before;
          return out;
        })().catch((err) => ({ error: String(err) })),
        panelTabs: await (async () => {
          const tabs = Array.from(document.querySelectorAll('.panel-tabs .tab'));
          return {
            count: tabs.length,
            panels: tabs.map((tab) => tab.getAttribute('data-panel')),
            dialog: !!document.getElementById('settings-modal'),
            terminalSwitch: !!document.getElementById('toggle-terminal'),
          };
          // Slates: list and read the seeded slate through the service, then open the panel
          // that lists them. The gallery in the main area lists the same RPC result, so this
          // covers the path the transcript card and the SLATE_TAB both take.
        })(),
        slateLive: await (async () => {
          try {
            const states = [];
            const off = window.beeCode.slateLive.onState((s) => states.push(s));
            const waitState = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const hit = states.find(fn); if (hit) return hit; await sleep(100); } return undefined; };
            const bounds = { x: 0, y: 0, width: 420, height: 320 };
            // A consented slate: the host must attach a page of its own on the slate scheme.
            const wsRoot = (await window.beeCode.invoke('config.get', {})).workspace.root;
            window.beeCode.slateLive.show({ sessionId: 'smoke-live', id: 'smoke-demo', cwd: wsRoot, bounds });
            const shown = await waitState((s) => s.visible === true || typeof s.error === 'string');
            // show() publishes its state BEFORE it awaits the navigation, so the first
            // state is not evidence the page arrived -- a navigation that fails publishes
            // a second state carrying the error. Waiting only for the first is how a
            // slate:// URL this session could not route passed this gate while the shipped
            // page stayed blank, so the load is given time to settle and the last state
            // for the slate is what counts.
            await sleep(800);
            const settled = states.filter((s) => s.slateId === 'smoke-demo');
            const failed = settled.filter((s) => typeof s.error === 'string').pop();
            const last = settled[settled.length - 1];
            window.beeCode.slateLive.hide();
            const hidden = await waitState((s) => s.visible === false);
            // Without consent there is no page to show, and it must say so rather than go blank.
            window.beeCode.slateLive.show({ sessionId: 'smoke-live', id: 'smoke-inert', cwd: wsRoot, bounds });
            const refused = await waitState((s) => s.slateId === 'smoke-inert' && typeof s.error === 'string');
            // Re-open the consented slate WITHOUT an intervening hide: this is what switching
            // back to a tab, or a repainted tab of a changed slate, does -- the view is still
            // attached and the URL is unchanged, which the first open never exercises.
            const beforeReshow = states.length;
            window.beeCode.slateLive.show({ sessionId: 'smoke-live', id: 'smoke-demo', cwd: wsRoot, bounds });
            await sleep(800);
            const reshow = states.slice(beforeReshow).filter((s) => s.slateId === 'smoke-demo');
            const reshowError = reshow.filter((s) => typeof s.error === 'string').pop();
            const reshowLast = reshow[reshow.length - 1];
            // And the same page asked for twice at once, the way a repaint re-runs it.
            const beforeTwice = states.length;
            window.beeCode.slateLive.show({ sessionId: 'smoke-live', id: 'smoke-demo', cwd: wsRoot, bounds });
            window.beeCode.slateLive.show({ sessionId: 'smoke-live', id: 'smoke-demo', cwd: wsRoot, bounds });
            await sleep(800);
            const twice = states.slice(beforeTwice).filter((s) => s.slateId === 'smoke-demo');
            const twiceError = twice.filter((s) => typeof s.error === 'string').pop();
            const twiceLast = twice[twice.length - 1];
            // Run, switch away, and the pane the page was painted over reports its empty
            // rectangle while it is hidden — then Run again, which is the reported failure. The
            // verdict "something covers the page" used to outlive the pane that reported it and
            // leave the live view detached for good: Run answered visible false, no error.
            window.beeCode.slateLive.hide();
            window.beeCode.slateLive.setBounds({ x: 0, y: 0, width: 0, height: 0 });
            const beforeReopen = states.length;
            window.beeCode.slateLive.show({ sessionId: 'smoke-live', id: 'smoke-demo', cwd: wsRoot, bounds });
            await sleep(800);
            const reopen = states.slice(beforeReopen).filter((s) => s.slateId === 'smoke-demo');
            const reopenError = reopen.filter((s) => typeof s.error === 'string').pop();
            const reopenLast = reopen[reopen.length - 1];
            window.beeCode.slateLive.hide();
            off();
            const url = String((shown && shown.url) || '');
            return {
              attached: !!(last && last.visible === true) && !failed,
              loadError: String((failed && failed.error) || ''),
              states: settled.length,
              version: (shown && shown.version) || 0,
              origins: (shown && shown.origins) || [],
              scheme: url.indexOf(':') > 0 ? url.slice(0, url.indexOf(':')) : '',
              hidden: !!hidden,
              refused: String((refused && refused.error) || ''),
              reshow: !!reshowLast && reshowLast.visible === true && !reshowError,
              reshowError: String((reshowError && reshowError.error) || ''),
              twice: !!twiceLast && twiceLast.visible === true && !twiceError,
              twiceError: String((twiceError && twiceError.error) || ''),
              reopen: !!reopenLast && reopenLast.visible === true && !reopenError,
              reopenError: String((reopenError && reopenError.error) || ''),
            };
          } catch (err) {
            return { error: String((err && err.message) || err) };
          }
        })(),
        slates: await (async () => {
            try {
              const cfg = await window.beeCode.invoke('config.get', {});
              const cwd = cfg.workspace.root;
              const listed = await window.beeCode.invoke('slate.list', { sessionId: 'smoke-slate', cwd });
              // The workspace already holds the user's own slate apps, and a promoted slate
              // is listed for every session — ahead of the drafts. The probe therefore never
              // trusts the position of its seed: it picks its own slate out of the list by
              // id and asserts on that one, whatever else the workspace happens to contain.
              const own = listed.slates.find((s) => s.id === 'smoke-demo');
              const read = own
                ? await window.beeCode.invoke('slate.read', { sessionId: 'smoke-slate', cwd, id: own.id })
                : undefined;
              // The diff RPC reads both versions in the service and diffs them there, so a
              // passing probe means the whole compare path works inside the real app.
              const diff = own
                ? await window.beeCode.invoke('slate.diff', {
                    sessionId: 'smoke-slate',
                    cwd,
                    id: own.id,
                    from: 1,
                    to: 2,
                  })
                : undefined;
              const tab = document.querySelector('.panel-tabs .tab[data-panel="slates"]');
              if (tab) tab.click();
              const section = document.querySelector('#panel .panel-section.slates');
              return {
                listed: listed.slates.length,
                found: Boolean(own),
                ownIndex: own ? listed.slates.indexOf(own) : -1,
                title: own?.title,
                versions: own ? own.versions.length : 0,
                current: own ? own.current : 0,
                path: read?.path,
                content: read?.content,
                panelTab: Boolean(tab),
                panelSection: Boolean(section),
                diffAdded: diff?.added,
                diffRemoved: diff?.removed,
                diffHunks: diff?.hunks.length,
                diffIdentical: diff?.identical,
              };
            } catch (err) {
              return { error: String(err) };
            }
        })(),
        settings: await (async () => {
          const opener = document.getElementById('open-settings');
          if (!opener) return { opener: false };
          // Panels are painted from the bulk load; it can outlast these waits, so wait for
          // the renderer to say it landed before judging what a card contains.
          await waitFor(() => document.body.dataset.ready === 'true', 60000);
          opener.click();
          const dialogOpen = await waitFor(
            () => !document.getElementById('settings-modal')?.classList.contains('hidden'),
          );
          await waitFor(() => document.querySelectorAll('#settings-body .card').length > 0);
          const body = document.getElementById('settings-body');
          const inputs = Array.from(body.querySelectorAll('.settings-input'));
          const labels = Array.from(body.querySelectorAll('.settings-field > span')).map((n) => n.textContent);
          /**
           * A switch has to look flipped the moment it is clicked: the chip hides its input, so
           * the 'on' class is the whole visible state. Clicked twice and never saved — the probe
           * must not leave the section dirty.
           */
          const switches = (() => {
            const chip = Array.from(body.querySelectorAll('label.chip')).find((el) =>
              (el.textContent ?? '').includes('Show the goal and the plan'));
            const input = chip?.querySelector('input[type="checkbox"]');
            if (!chip || !input) return { found: false };
            const before = chip.classList.contains('on');
            input.click();
            const flipped = chip.classList.contains('on') === !before;
            const noted = Array.from(body.querySelectorAll('.settings-note'))
              .some((n) => /unsaved/i.test(n.textContent ?? ''));
            input.click();
            return {
              found: true,
              flipped,
              noted,
              restored: chip.classList.contains('on') === before,
              saveButtons: body.querySelectorAll('.settings-actions button.btn.primary').length,
            };
          })();
          const out = {
            opener: true,
            dialog: dialogOpen,
            cards: body.querySelectorAll('.card').length,
            fields: labels,
            defaultRadios: body.querySelectorAll('input[type="radio"]').length,
            switches,
            workingDir: (() => {
              const field = Array.from(body.querySelectorAll('.settings-field')).find((n) =>
                (n.querySelector('span')?.textContent ?? '').toLowerCase().includes('working directory'));
              return field?.querySelector('.settings-input')?.value ?? '';
            })(),
            hasSave: Array.from(body.querySelectorAll('button')).some((b) => b.textContent === 'Save'), loadHint: (document.getElementById('composer-hint')?.textContent || '').slice(0, 200),
          };
          // Fold the dialog away again so the probes after it see the side panel as the
          // user would; the next probe opens it on its own section.
          // The installed-app scan is asynchronous: poll until the picker has its options (or
          // give up) so the capture reports the real list rather than the loading state.
          for (let attempt = 0; attempt < 40; attempt += 1) {
            const picker = Array.from(body.querySelectorAll('.app-rule .search-select')).pop();
            if ((picker?.searchSelect?.snapshot().options ?? 0) > 0) break;
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          document.getElementById('close-settings')?.click();
          return out;
        })(),
        // Settings → the search box: a word a user would type finds the card, picking the hit
        // opens the section it lives in, flashes the row and hands the nav back.
        settingsSearch: await (async () => {
          const input = document.getElementById('settings-search');
          const results = document.getElementById('settings-search-results');
          const nav = document.getElementById('settings-nav');
          if (!input || !results || !nav) return { input: false };
          const modal = document.getElementById('settings-modal');
          if (modal && modal.classList.contains('hidden')) {
            document.getElementById('open-settings')?.click();
          }
          await waitFor(() => !modal?.classList.contains('hidden'));
          const items = () => Array.from(nav.querySelectorAll('.modal-nav-item'));
          const shown = (el) => !el.hidden && getComputedStyle(el).display !== 'none';
          input.value = 'theme';
          input.dispatchEvent(new Event('input', { bubbles: true }));
          await waitFor(() => results.querySelectorAll('.settings-search-hit').length > 0);
          const hits = Array.from(results.querySelectorAll('.settings-search-hit'));
          const first = hits[0]?.querySelector('.settings-search-hit-title')?.textContent ?? '';
          const navHidden = items().every((item) => !shown(item));
          hits[0]?.click();
          await waitFor(() =>
            items().some((item) => item.dataset.settings === 'appearance' && item.classList.contains('active')),
          );
          const section = items().find((item) => item.classList.contains('active'))?.dataset.settings ?? '';
          const target = document.querySelector('#settings-body .settings-search-target h4')?.textContent ?? '';
          const general = items().find((item) => item.dataset.settings === 'general');
          const restored = input.value === '' && results.hidden && !!general && shown(general);
          document.getElementById('close-settings')?.click();
          return {
            input: true,
            hits: hits.length,
            first,
            navHidden,
            section,
            target,
            restored,
          };
        })(),
        // The per-tool switches: the section lists the whole catalogue, one checkbox per
        // tool. The probe never flips one — that would rewrite the user's config.
        tools: await (async () => {
          const nav = document.querySelector('#settings-nav .modal-nav-item[data-settings="tools"]');
          if (!nav) return { dialog: false };
          nav.click();
          const dialogOpen = await waitFor(
            () => !document.getElementById('settings-modal')?.classList.contains('hidden'),
          );
          await waitFor(() => document.querySelectorAll('#settings-body .tool-switch').length > 0);
          const body = document.getElementById('settings-body');
          const rows = Array.from(body.querySelectorAll('.tool-switch'));
          const boxes = rows.map((row) => row.querySelector('input[type="checkbox"]')).filter(Boolean);
          const out = {
            dialog: dialogOpen,
            navLabel: (nav.textContent ?? '').trim(),
            cards: body.querySelectorAll('.card').length,
            rows: rows.length,
            checkboxes: boxes.length,
            on: boxes.filter((box) => box.checked).length,
            described: rows.every((row) => (row.querySelector('.sub')?.textContent ?? '').trim().length > 0),
            // The catalogue is grouped into collapsible cards: every group starts closed and a
            // summary click opens it. The probe opens the first one to prove the toggle works.
            groups: body.querySelectorAll('details.tool-group').length,
            closed: body.querySelectorAll('details.tool-group:not([open])').length,
            opensOnClick: (() => {
              const summary = body.querySelector('details.tool-group > summary');
              const group = summary?.parentElement;
              if (!summary || !group) return false;
              summary.click();
              return group.hasAttribute('open');
            })(),
            summary: (body.querySelector('.card .sub')?.textContent ?? '').slice(0, 140),
            headings: Array.from(body.querySelectorAll('h4')).map((n) => (n.textContent ?? '').trim()),
          };
          document.getElementById('close-settings')?.click();
          return out;
        })(),
        // The colour scheme is offered twice — here and on the wizard's appearance page — and
        // both write the same choice, so pressing an option has to repaint the window and move
        // the ◐ button in the top bar. The probe puts back the scheme it found.
        appearance: await (async () => {
          const nav = document.querySelector(
            '#settings-nav .modal-nav-item[data-settings="appearance"]',
          );
          if (!nav) return { dialog: false };
          nav.click();
          const dialogOpen = await waitFor(
            () => !document.getElementById('settings-modal')?.classList.contains('hidden'),
          );
          await waitFor(() => document.querySelectorAll('#settings-body .theme-option').length > 0);
          // A press marks the grid in place instead of rebuilding the page, so the option
          // nodes outlive it — that is what keeps the keyboard focus inside the group. The probe
          // still re-reads them each time, so it cannot depend on how the grid repaints.
          const options = () => Array.from(document.querySelectorAll('#settings-body .theme-option'));
          const firstOption = options()[0];
          // A tile is a miniature card now, so its name sits in the card's own label class.
          const labelOf = (el) =>
            (el.querySelector('.theme-card-label')?.textContent ?? '').trim();
          const active = () => document.querySelector('#settings-body .theme-option.active');
          const toggle = document.getElementById('theme-toggle');
          const shown = () => toggle?.getAttribute('aria-label') ?? '';
          const before = active();
          const shownBefore = shown();
          // The old scheme goes back by name rather than by node, so the check does not assume
          // the element survived the press.
          const choiceBefore = before ? labelOf(before) : '';
          const other = options().find((o) => !o.classList.contains('active'));
          other?.click();
          const flipped = await waitFor(() => {
            const now = active();
            return shown() !== shownBefore && Boolean(now) && labelOf(now) !== choiceBefore;
          });
          options().find((o) => labelOf(o) === choiceBefore)?.click();
          const restored = await waitFor(() => shown() === shownBefore);
          const rows = options();
          const out = {
            dialog: dialogOpen,
            navLabel: (nav.textContent ?? '').trim(),
            options: rows.length,
            labelled: rows.every((o) => labelOf(o).length > 0),
            // Each card paints the app's miniature, not a glyph: the grid offers the same
            // card the ◐ panel does, so "which scheme is this" is answered by looking.
            miniatures: rows.every(
              (o) => (o.querySelector('.theme-card-swatch')?.dataset.theme ?? '').length > 0,
            ),
            oneActive: document.querySelectorAll('#settings-body .theme-option.active').length === 1,
            current: before ? labelOf(before) : '',
            flipped,
            restored,
            // Same node before and after: a rebuilt grid hands back a new element, and the focus
            // goes with the old one.
            stable: rows.length > 0 && rows[0] === firstOption,
          };
          document.getElementById('close-settings')?.click();
          return out;
        })(),
        // Chat verbosity is the transcript's own display knob and sits beside the colour scheme:
        // pressing a level has to persist it and rebuild the transcript at once, and the probe
        // puts back the level the window opened with.
        chatVerbosity: await (async () => {
          const nav = document.querySelector(
            '#settings-nav .modal-nav-item[data-settings="appearance"]',
          );
          if (!nav) return { dialog: false };
          nav.click();
          const dialogOpen = await waitFor(
            () => !document.getElementById('settings-modal')?.classList.contains('hidden'),
          );
          await waitFor(
            () => document.querySelectorAll('#settings-body .chat-verbosity-option').length > 0,
          );
          // A repaint clears the column, so a node dropped in beforehand that is gone afterwards
          // is proof the transcript was rebuilt rather than merely restyled.
          const transcript = document.getElementById('transcript');
          const sentinel = document.createElement('div');
          sentinel.className = 'probe-sentinel';
          transcript?.append(sentinel);
          const options = () =>
            Array.from(document.querySelectorAll('#settings-body .chat-verbosity-option'));
          const active = () =>
            document
              .querySelector('#settings-body .chat-verbosity-option.active')
              ?.getAttribute('data-chat-verbosity') ?? '';
          const rows = options();
          const before = active();
          options()
            .find((el) => el.getAttribute('data-chat-verbosity') !== before)
            ?.click();
          await waitFor(() => active() !== before, 2000);
          const after = active();
          const stored = localStorage.getItem('beecode.chatVerbosity');
          const out = {
            dialog: dialogOpen,
            options: rows.length,
            labelled: rows.every((el) => (el.textContent ?? '').trim().length > 0),
            hinted: rows.every(
              (el) => (el.querySelector('.chat-verbosity-hint')?.textContent ?? '').trim().length > 0,
            ),
            oneActive: rows.filter((el) => el.classList.contains('active')).length === 1,
            current: before,
            flipped: after !== '' && after !== before,
            stored,
            persisted: stored === after,
            repainted: Boolean(transcript) && !sentinel.isConnected,
          };
          // Put the level the window opened with back, the way the scheme probe does.
          options()
            .find((el) => el.getAttribute('data-chat-verbosity') === before)
            ?.click();
          out.restored = active() === before;
          sentinel.remove();
          document.getElementById('close-settings')?.click();
          return out;
        })(),
        // The same three levels are offered in Configuration → Agents, beside Reply verbosity and
        // through the same control. This is that second door: the row has to be there under the
        // reply slider, applied on press without dirtying the draft, and it has to keep its nodes.
        chatVerbosityConfig: await (async () => {
          const nav = document.querySelector('#settings-nav .modal-nav-item[data-settings="agents"]');
          if (!nav) return { dialog: false };
          nav.click();
          const dialogOpen = await waitFor(
            () => !document.getElementById('settings-modal')?.classList.contains('hidden'),
          );
          await waitFor(
            () => document.querySelectorAll('#settings-body .chat-verbosity-option').length > 0,
          );
          const transcript = document.getElementById('transcript');
          const sentinel = document.createElement('div');
          transcript?.append(sentinel);
          const options = () =>
            Array.from(document.querySelectorAll('#settings-body .chat-verbosity-option'));
          const active = () =>
            document
              .querySelector('#settings-body .chat-verbosity-option.active')
              ?.getAttribute('data-chat-verbosity') ?? '';
          const note = () =>
            (document.querySelector('#settings-body .settings-note')?.textContent ?? '').trim();
          const rows = options();
          const first = rows[0];
          const before = active();
          // The fields in page order, so the picker can be shown to follow Reply verbosity.
          const labels = Array.from(
            document.querySelectorAll('#settings-body .settings-field > span:first-child'),
          ).map((el) => (el.textContent ?? '').trim());
          const replyAt = labels.indexOf('Reply verbosity');
          const noteBefore = note();
          options()
            .find((el) => el.getAttribute('data-chat-verbosity') !== before)
            ?.click();
          await waitFor(() => active() !== before, 2000);
          const after = active();
          const stored = localStorage.getItem('beecode.chatVerbosity');
          const out = {
            dialog: dialogOpen,
            options: rows.length,
            labelled: rows.every((el) => (el.textContent ?? '').trim().length > 0),
            hinted: rows.every(
              (el) => (el.querySelector('.chat-verbosity-hint')?.textContent ?? '').trim().length > 0,
            ),
            oneActive: rows.filter((el) => el.classList.contains('active')).length === 1,
            current: before,
            underReply: replyAt >= 0 && labels[replyAt + 1] === 'Chat verbosity',
            flipped: after !== '' && after !== before,
            stored,
            persisted: stored === after,
            repainted: Boolean(transcript) && !sentinel.isConnected,
            // No Save: a display preference leaves the draft the footer watches clean.
            clean: note() === noteBefore,
            stable: rows.length > 0 && rows[0] === first,
          };
          options()
            .find((el) => el.getAttribute('data-chat-verbosity') === before)
            ?.click();
          out.restored = active() === before;
          sentinel.remove();
          document.getElementById('close-settings')?.click();
          return out;
        })(),
        // The workspace model is written once (src/shared/workspaceGuide.ts) and printed in two
        // places; this is the Settings half — every entry listed, titled and described.
        workspaceGuide: await (async () => {
          const nav = document.querySelector('#settings-nav .modal-nav-item[data-settings="workspace"]');
          if (!nav) return { dialog: false };
          nav.click();
          await waitFor(() => document.querySelectorAll('#settings-body .workspace-guide-item').length > 0);
          const items = Array.from(document.querySelectorAll('#settings-body .workspace-guide-item'));
          const text = (el, sel) =>
            (el.querySelector(sel)?.textContent ?? '').trim();
          const out = {
            dialog: true,
            navLabel: (nav.textContent ?? '').trim(),
            cards: document.querySelectorAll('#settings-body .card').length,
            rows: items.length,
            titled: items.every((i) => text(i, '.workspace-guide-title').length > 0),
            described: items.every((i) => text(i, '.workspace-guide-text').length > 0),
          };
          document.getElementById('close-settings')?.click();
          return out;
        })(),
        // Permissions is a settings section now: the side panel keeps only the session
        // surfaces, so the policy cards are reached through the dialog nav.
        permissions: await (async () => {
          const nav = document.querySelector('#settings-nav .modal-nav-item[data-settings="permissions"]');
          if (!nav) return { dialog: false };
          nav.click();
          const dialogOpen = await waitFor(
            () => !document.getElementById('settings-modal')?.classList.contains('hidden'),
          );
          await waitFor(() => document.querySelectorAll('#settings-body .card').length > 0);
          const body = document.getElementById('settings-body');
          const out = {
            dialog: dialogOpen,
            cards: body.querySelectorAll('.card').length,
            appRules: body.querySelectorAll('.app-rule').length,
            // The add-app form must offer the installed-app list and a browse escape hatch,
            // never three empty text boxes. The list is a searchable select — the native
            // <select> could not be filtered, and the scan lists every Start Menu program —
            // so its handle is read back the way the model picker's is.
            // The Start Menu scan reaches the picker asynchronously (up to ~3 s on a cold
            // cache). Wait for its options to land, otherwise this probe reports the loading
            // state and can never fail.
            addApp: await (async () => {
              const handleOf = () =>
                Array.from(body.querySelectorAll(".app-rule .search-select")).pop()?.searchSelect;
              let settled = false;
              for (let i = 0; i < 60 && !settled; i += 1) {
                settled = (handleOf()?.snapshot().options ?? 0) > 0;
                if (!settled) await new Promise((resolve) => setTimeout(resolve, 150));
              }
              const forms = Array.from(body.querySelectorAll('.app-rule'));
              const form = forms[forms.length - 1];
              const handle = handleOf();
              const snap = handle?.snapshot();
              return {
                select: Boolean(handle),
                searchable: Boolean(form?.querySelector('.search-select-trigger')),
                options: snap?.options ?? 0,
                settled,
                apps: snap?.options ?? 0,
                firstOption: (form?.querySelector('.search-select-label')?.textContent ?? '').trim(),
                status: (form?.querySelector('p.sub:last-of-type')?.textContent ?? '').trim(),
                browse: Array.from(form?.querySelectorAll('button') ?? []).some((button) =>
                  /Browse for the program file/.test(button.textContent ?? ''),
                ),
                advanced: Boolean(form?.querySelector('details')),
              };
            })(),
            // Read by the smoke check: the mode selector must read as a decision.
            modeOptions: Array.from(document.querySelectorAll('#mode-select option')).map((option) =>
              (option.textContent ?? '').trim(),
            ),
            headings: Array.from(body.querySelectorAll('h4')).map((n) => (n.textContent ?? '').trim()),
          };
          document.getElementById('close-settings')?.click();
          return out;
        })(),
        integrations: await (async () => {
          const nav = document.querySelector('#settings-nav .modal-nav-item[data-settings="integrations"]');
          if (!nav) return { dialog: false };
          nav.click();
          await waitFor(() => document.querySelectorAll('#settings-body .badge').length > 0);
          const body = document.getElementById('settings-body');
          const out = {
            dialog: true,
            headings: Array.from(body.querySelectorAll('h4')).map((n) => n.textContent.trim()),
            badges: Array.from(body.querySelectorAll('.badge')).map((n) => n.textContent.trim()),
            pluginDrop: !!body.querySelector('.plugin-drop'),
            pluginDropButtons: body.querySelectorAll('.plugin-drop button').length,
            skillRemoves: body.querySelectorAll('.skill-remove').length,
            // The Safe Wallet is its own section now, gated by Developer mode: it left this
            // section's cards and its nav item stays hidden while the flag is off.
            walletCard: Array.from(body.querySelectorAll('.card .head')).some(
              (n) => (n.textContent || '').trim() === 'Safe Wallet',
            ),
            walletNav: (() => {
              const item = document.querySelector('#settings-nav .modal-nav-item[data-settings="wallet"]');
              if (!item) return 'missing';
              return item.hidden ? 'hidden' : 'shown';
            })(),
          };
          document.getElementById('close-settings')?.click();
          return out;
        })(),
        // A pasted JSON block adds every server it names, disabled, and leaves the rest of the
        // config - and the profile it runs in - exactly as it found them.
        mcpPaste: await (async () => {
          document.getElementById('open-settings')?.click();
          const opened = await waitFor(
            () => !document.getElementById('settings-modal')?.classList.contains('hidden'),
          );
          if (!opened) return { dialog: false };
          const nav = document.querySelector(
            '#settings-nav .modal-nav-item[data-settings="integrations"]',
          );
          if (!nav) return { dialog: true, nav: false };
          nav.click();
          await waitFor(() => document.querySelectorAll('#settings-body .card').length > 0);
          const body = document.getElementById('settings-body');
          const area = body?.querySelector('textarea');
          const button = Array.from(body?.querySelectorAll('button') ?? []).find(
            (node) => (node.textContent ?? '').trim() === 'Add from JSON',
          );
          if (!area || !button) return { dialog: true, area: Boolean(area), button: Boolean(button) };
          const before = await window.beeCode.getConfig();
          area.value = JSON.stringify({
            mcpServers: {
              'smoke-pasted': {
                command: 'npx',
                args: ['-y', '@modelcontextprotocol/server-everything', '--smoke'],
                env: { SMOKE_LEVEL: 3 },
              },
              'smoke-remote': { type: 'http', url: 'https://mcp.smoke.invalid/v1' },
            },
          });
          button.click();
          let after;
          for (let attempt = 0; attempt < 50 && !after; attempt += 1) {
            const config = await window.beeCode.getConfig();
            if (config.mcpServers['smoke-pasted'] && config.mcpServers['smoke-remote']) after = config;
            else await new Promise((resolve) => setTimeout(resolve, 100));
          }
          const pasted = after?.mcpServers ?? {};
          const out = {
            dialog: true,
            area: true,
            button: true,
            added: Boolean(pasted['smoke-pasted'] && pasted['smoke-remote']),
            disabled:
              pasted['smoke-pasted']?.enabled === false && pasted['smoke-remote']?.enabled === false,
            stdio: pasted['smoke-pasted']?.transport === 'stdio',
            http: pasted['smoke-remote']?.transport === 'http',
            args: (pasted['smoke-pasted']?.args ?? []).join(' ') === '-y @modelcontextprotocol/server-everything --smoke',
            env: pasted['smoke-pasted']?.env?.SMOKE_LEVEL === '3',
            // Adding by paste must not drop what the profile already had.
            kept: Object.keys(before.mcpServers).every((name) => name in pasted),
            before: Object.keys(before.mcpServers).length,
          };
          if (after) {
            // Let the service finish the config write the paste started: two writes racing on one
            // temp file is what makes config.json.tmp disappear under the rename.
            await new Promise((resolve) => setTimeout(resolve, 300));
            for (let attempt = 0; attempt < 3 && !out.restored; attempt += 1) {
              const restored = await window.beeCode.getConfig();
              delete restored.mcpServers['smoke-pasted'];
              delete restored.mcpServers['smoke-remote'];
              await window.beeCode.saveConfig(restored).catch(() => undefined);
              out.restored = !('smoke-pasted' in (await window.beeCode.getConfig()).mcpServers);
            }
          }
          document.getElementById('close-settings')?.click();
          return out;
        })().catch((error) => ({ error: String(error) })),
        // Settings → Media: the local transcription row (docs/asr-tiering.md). Its detected
        // line, whisper picker, accuracy toggle, language select and pinned-language note all
        // used to be siblings in one horizontal .settings-row and painted over each other —
        // assert the boxes stay apart instead.
        mediaTranscription: await (async () => {
          document.getElementById('open-settings')?.click();
          const opened = await waitFor(
            () => !document.getElementById('settings-modal')?.classList.contains('hidden'),
          );
          if (!opened) return { dialog: false };
          const nav = document.querySelector(
            '#settings-nav .modal-nav-item[data-settings="media"]',
          );
          if (!nav) return { dialog: true, nav: false };
          nav.click();
          await waitFor(() => !!document.querySelector('#settings-body .card'));
          // The transcription row only draws while speech is on the local preset, so pick it
          // first — the select repaints the body on its change event.
          const presetField = Array.from(
            document.querySelectorAll('#settings-body .settings-field'),
          ).find(
            (node) => (node.querySelector('span')?.textContent ?? '') === 'Speech to text preset',
          );
          const presetSelect = presetField?.querySelector('select');
          const localOption = Array.from(presetSelect?.options ?? []).find(
            (option) => option.value === 'local',
          );
          const offered = !!localOption;
          if (presetSelect && localOption && presetSelect.value !== localOption.value) {
            presetSelect.value = localOption.value;
            presetSelect.dispatchEvent(new Event('change', { bubbles: true }));
          }
          const ready = await waitFor(() => {
            const controls = document.querySelector('.asr-model .asr-model-controls');
            return !!controls && controls.children.length >= 2;
          }, 20000);
          const row = document.querySelector('.asr-model');
          const controls = row?.querySelector('.asr-model-controls');
          const line = row?.querySelector(':scope > div.sub');
          const out = {
            dialog: true,
            nav: true,
            offered,
            row: ready,
            controls: controls ? controls.children.length : 0,
            detected: line ? line.textContent.slice(0, 160) : null,
          };
          if (!ready || !row || !controls) {
            document.getElementById('close-settings')?.click();
            return out;
          }
          const box = (el) => {
            const r = el.getBoundingClientRect();
            return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height };
          };
          const apart = (a, b) =>
            !(a.l < b.r - 1 && b.l < a.r - 1 && a.t < b.b - 1 && b.t < a.b - 1);
          const partsApart = (boxes) =>
            boxes.every((a, i) => boxes.every((b, j) => j <= i || apart(a, b)));
          const note = row.querySelector(':scope > p.sub');
          const rowBox = box(controls);
          out.lineClear = !!line && apart(box(line), rowBox);
          out.noteClear = !!note && apart(box(note), rowBox);
          out.controlsApart = partsApart(Array.from(controls.children).map(box));
          out.controlsSized = Array.from(controls.children).every((label) => {
            const b = box(label);
            return b.w > 40 && b.h > 20;
          });
          // Each control labels itself: its caption sits above its own control, never through
          // it — the same check, one level down.
          out.captionsClear = Array.from(controls.children).every((label) =>
            partsApart(Array.from(label.children).map(box)),
          );
          // Closing the dialog must not save the preset just picked.
          document.getElementById('close-settings')?.click();
          return out;
        })().catch((error) => ({ error: String(error) })),
        configRoundTrip: await (async () => {
          const before = await window.beeCode.getConfig();
          const saved = await window.beeCode.saveConfig(before);
          const after = await window.beeCode.getConfig();
          return {
            models: saved.models.length,
            defaultModelId: saved.defaultModelId,
            stable: JSON.stringify([saved.models, saved.defaultModelId, saved.agent.workingDir]) ===
              JSON.stringify([after.models, after.defaultModelId, after.agent.workingDir]),
          };
        })().catch((e) => String(e)),
        // Files preview: Markdown and HTML open rendered, flip to source on request, and
        // HTML arrives with its scripting stripped.
        preview: await (async () => {
          const tab = document.querySelector('.tab[data-panel="explorer"]');
          if (!tab) return { tab: false };
          tab.click();
          const listed = await waitFor(() => document.querySelectorAll('.explorer-row').length > 0, 20000);
          if (!listed) return { tab: true, listing: false };
          const names = Array.from(document.querySelectorAll('.explorer-name')).map((n) => n.textContent || '');
          const pick = (name) => {
            const row = Array.from(document.querySelectorAll('.explorer-row')).find(
              (r) => (r.querySelector('.explorer-name')?.textContent || '') === name,
            );
            if (row) row.click();
            return Boolean(row);
          };
          const out = {
            tab: true,
            listing: true,
            markdown:
              names.find((n) => n === 'beecode-smoke-preview.md') ||
              names.find((n) => /\\.(md|markdown)$/i.test(n)) ||
              null,
            html:
              names.find((n) => n === 'beecode-smoke-preview.html') ||
              names.find((n) => /\\.html?$/i.test(n)) ||
              null,
          };
          if (out.markdown && pick(out.markdown)) {
            out.markdownRendered = await waitFor(() => Boolean(document.querySelector('.explorer-rendered')), 20000);
            out.toggle = Boolean(document.querySelector('.doc-viewtoggle, .explorer-viewtoggle'));
            const source = Array.from(
              document.querySelectorAll('.doc-viewtoggle .doc-view, .explorer-viewtoggle .btn'),
            ).find(
              (b) => (b.textContent || '').trim() === 'Source',
            );
            if (source) source.click();
            out.markdownSource = await waitFor(() => Boolean(document.querySelector('.explorer-code')), 20000);
          }
          if (!out.html) {
            // No HTML at the workspace root: index.html lives in src/renderer, so walk
            // one folder down at a time and wait for each listing to arrive.
            const steps = [
              { folder: 'src', expect: 'renderer' },
              { folder: 'renderer', expect: '.html' },
            ];
            for (const step of steps) {
              if (!pick(step.folder)) break;
              const arrived = await waitFor(
                () =>
                  Array.from(document.querySelectorAll('.explorer-name')).some((n) => {
                    const text = n.textContent || '';
                    return step.expect === '.html' ? /\\.html?$/i.test(text) : text === step.expect;
                  }),
                20000,
              );
              if (!arrived) break;
            }
            out.html =
              Array.from(document.querySelectorAll('.explorer-name'))
                .map((n) => n.textContent || '')
                .find((n) => /\\.html?$/i.test(n)) || null;
          }
          if (out.html && pick(out.html)) {
            // The rendered file lives in a shadow root, so the assertions look inside it;
            // the file stylesheet staying out of this document is the isolation check.
            const htmlHost = () => document.querySelector(".explorer-rendered.html");
            const htmlShadow = () => { const host = htmlHost(); return host ? host.shadowRoot : null; };
            out.htmlRendered = await waitFor(() => { const root = htmlShadow(); return Boolean(root && root.querySelector('.html-preview')); }, 20000);
            out.htmlScriptStripped = Boolean(htmlShadow()) && !htmlShadow().querySelector("script");
            out.htmlStylesIsolated = !document.querySelector('.explorer-rendered.html style');
          }
          return out;
        })().catch((err) => ({ error: String(err) })),
        // Main-area tabs: the explorer's rendered preview can be sent to the column as a tab.
        // The chat is not shown at the same time, the composer keeps its place, and the theme
        // toggle restates the document surface without restyling the app around it. Every
        // selector is written without backticks: this script is itself a template literal.
        // Update checking. The badge must exist and must stay hidden when nothing newer is
        // published; the network is not touched here — smoke runs offline and the check
        // itself is unit-tested — so only the surface and the bridge are gated.
        updates: await (async () => {
          const badge = document.getElementById('update-badge');
          // The changelog dialog: opened on the bundled CHANGELOG.md, read through the bridge,
          // and closed again. A smoke run never announces it on its own (the main process is
          // quiet), so this is the only thing that puts it on screen.
          let whatsNew = { missing: true };
          try {
            whatsNew = window.__whatsNewSample ? await window.__whatsNewSample() : { missing: true };
          } catch (err) {
            whatsNew = { error: String(err) };
          }
          return {
            badge: Boolean(badge),
            hidden: Boolean(badge && badge.hidden),
            bridge: typeof window.beeCode?.updates?.check === 'function',
            download: typeof window.beeCode?.updates?.download === 'function',
            changelog: typeof window.beeCode?.updates?.whatsNew === 'function',
            whatsNew,
            whatsNewRelease: await (async () => {
              try {
                return window.__whatsNewReleaseSample
                  ? await window.__whatsNewReleaseSample()
                  : { missing: true };
              } catch (err) {
                return { error: String(err) };
              }
            })(),
          };
        })().catch((err) => ({ error: String(err) })),

        mainArea: await (async () => {
          const out = { tab: false };
          // The file row is the opener: clicking it hands the file to the main area
          // instead of previewing it in the panel.
          const opener = Array.from(document.querySelectorAll(".explorer-row")).find(
            (row) => !row.classList.contains("dir"),
          );
          if (!opener) return { tab: false, opener: false };
          out.tab = true;
          out.opener = "file-row";
          opener.click();
          const bodyOf = () => document.querySelector('#doc-pane .doc-body');
          out.strip = await waitFor(() => Boolean(document.querySelector('.view-tabs:not([hidden])')), 20000);
          out.pane = await waitFor(() => Boolean(bodyOf()), 20000);
          out.docTab = document.querySelector('#doc-pane .doc-name')?.textContent ?? null;
          out.tabs = document.querySelectorAll('.view-tab').length;
          const host = document.querySelector('#doc-pane .doc-rendered.html');
          out.isolated = Boolean(host && host.shadowRoot) && !document.querySelector('#doc-pane .doc-rendered.html style');
          // Row 18: Copy and Download belong to a slate version, never to an ordinary
          // workspace document — those are already a file on disk.
          out.docActions = document.querySelectorAll('#doc-pane .doc-head .doc-action').length;
          // The live host is offered for any page its own script builds — a slate version, or
          // a plain workspace .html file. An ordinary file gets the bar with a Run button and
          // no consent switch (a file's grant lasts only as long as the run), and nothing is
          // attached until that button is pressed.
          out.docLiveBar = document.querySelectorAll('#doc-pane .doc-live-bar').length;
          out.docLiveRun = document.querySelectorAll('#doc-pane .doc-live-bar .doc-live-run').length;
          out.docLiveConsent = document.querySelectorAll(
            '#doc-pane .doc-live-bar .doc-live-consent',
          ).length;
          out.rendered = Boolean(host && host.shadowRoot && host.shadowRoot.querySelector('.html-preview'));
          out.transcriptHidden =
            (document.querySelector('.transcript')?.getBoundingClientRect().height ?? 0) === 0;
          out.splitOn = document.querySelector('.workspace')?.classList.contains('split') === true;
          const composerBox = () => document.querySelector('.composer').getBoundingClientRect();
          out.composerVisible = composerBox().height > 0 && composerBox().bottom <= window.innerHeight + 1;
          document.querySelector('.view-tab[data-tab="chat"] .view-tab-label')?.click();
          out.backToChat = await waitFor(
            () => (document.querySelector('.transcript')?.getBoundingClientRect().height ?? 0) > 0,
            20000,
          );
          const hadClosers = document.querySelectorAll(".view-tabs .view-tab-close").length > 0;
          // Every file that was opened is a tab of its own, so close them all: the strip
          // drains one button at a time.
          for (let step = 0; step < 8; step += 1) {
            const closer = document.querySelector(".view-tabs .view-tab-close");
            if (!closer) break;
            closer.click();
            await waitFor(() => !document.querySelector(".view-tabs .view-tab-close"), 4000);
          }
          // A Slates or Browser tab keeps the strip on screen after the document closes,
          // so check the document tabs themselves: one was there to close, none is left
          // and chat shows again. Without the first term a missing button would pass.
          out.closed =
            hadClosers &&
            document.querySelectorAll('.view-tabs .view-tab-close').length === 0 &&
            Boolean(document.querySelector('.workspace.view-chat'));
          return out;
        })().catch((err) => ({ error: String(err) })),
        // Knowledge folders: attach a throwaway shelf, send the open file into it, create a
        // The Skills & MCP gallery is a main-area tab of its own: the top bar offers it, the
        // strip holds it and the pane paints the catalog card — search box, kind filter and one
        // chip per category — rather than the settings panel hosting the card inline.
        gallery: await (async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const findOpener = () =>
            Array.from(document.querySelectorAll("button")).find(
              (b) => (b.textContent || "").trim() === "Open the gallery",
            );
          // The top-bar icon is the new way in; Settings still points at the tab as well.
          const topbar = document.getElementById("open-gallery");
          let opener = topbar || findOpener();
          if (!opener) {
            document.getElementById("open-settings")?.click();
            await sleep(300);
            opener = findOpener();
          }
          if (!opener) return { opener: false };
          opener.click();
          await sleep(500);
          const tab = document.querySelector('.view-tab[data-tab="gallery"]');
          const search = document.querySelector('input[placeholder="search skills and MCP servers"]');
          const chips = () => Array.from(document.querySelectorAll(".gallery-chips .gallery-chip"));
          const names = () =>
            chips().map((chip) => (chip.textContent || "").trim().replace(/\\s+/g, " "));
          // The card reads one bucket on mount: wait for it, then read the rows it painted. The
          // snapshot's index is megabytes, so the wait is generous — the bar covers the gap.
          let rows = 0;
          for (let attempt = 0; attempt < 150 && rows === 0; attempt += 1) {
            rows = document.querySelectorAll(".gallery-results .row").length;
            if (rows === 0) await sleep(200);
          }
          const noteText = (document.querySelector(".gallery-note")?.textContent || "").trim();
          const list = document.querySelector(".gallery-results");
          const scrollable = Boolean(list) && list.scrollHeight > list.clientHeight;
          const progress = Boolean(document.querySelector(".gallery-progress .gallery-progress-track"));
          const failed = /could not be read|failed/i.test(noteText);
          // A chip narrows the list to one category: the browsing the catalog is for.
          let categoryOn = false;
          let categoryRows = 0;
          const categoryNames = names();
          const firstChip = chips()[1];
          if (firstChip) {
            firstChip.click();
            for (let attempt = 0; attempt < 150; attempt += 1) {
              await sleep(200);
              const on = chips().filter((chip) => chip.classList.contains("on"));
              categoryOn = on.length === 1 && on[0] === chips()[1];
              categoryRows = document.querySelectorAll(".gallery-results .row").length;
              if (categoryOn && categoryRows > 0) break;
            }
          }
          // The Installed pane: the same card, second tab — switch and read what it says.
          const tabButton = (label) =>
            Array.from(document.querySelectorAll(".gallery-tabs .gallery-tab")).find(
              (b) => (b.textContent || "").trim() === label,
            );
          const tabOn = (label) => Boolean(tabButton(label)?.classList.contains("on"));
          const installedTab = tabButton("Installed");
          installedTab?.click();
          await sleep(300);
          const installedPaneEl = document.querySelector(".gallery-installed");
          const installedView = {
            tab: Boolean(installedTab),
            on: tabOn("Installed"),
            visible: Boolean(installedPaneEl) && !installedPaneEl.classList.contains("hidden"),
            browseHidden: Boolean(
              document.querySelector(".gallery-browse")?.classList.contains("hidden"),
            ),
            head: (document.querySelector(".gallery-installed-head")?.textContent || "")
              .trim()
              .slice(0, 120),
            groups: Array.from(
              document.querySelectorAll(".gallery-installed-title"),
            ).map((el) => (el.textContent || "").trim()),
            rows: Array.from(
              document.querySelectorAll(".gallery-installed .gallery-row .gallery-name"),
            ).map((el) => (el.textContent || "").trim()),
            reload: Boolean(
              Array.from(
                document.querySelectorAll(".gallery-installed-head button"),
              ).find((b) => (b.textContent || "").trim() === "Reload"),
            ),
          };
          // Measured, not eyeballed: the card must fill the pane it was opened into, and the
          // list itself must be the scroller. Read-only — toggling layout here would leave the
          // stored column and split state changed for every probe that runs after this one.
          const box = (sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return {
              left: Math.round(r.left), right: Math.round(r.right),
              top: Math.round(r.top), bottom: Math.round(r.bottom),
              w: Math.round(r.width), h: Math.round(r.height),
              clientH: el.clientHeight, scrollH: el.scrollHeight,
              clientW: el.clientWidth, scrollW: el.scrollWidth,
            };
          };
          const hitAt = (x, y) => {
            const el = document.elementFromPoint(x, y);
            if (!el) return null;
            const cn = el.className;
            return typeof cn === "string" ? cn || el.tagName : el.tagName;
          };
          const resultsEl = document.querySelector(".gallery-results");
          const laneEl = document.querySelector(".gallery-installed");
          const laneRect = laneEl?.getBoundingClientRect();
          const topRect = document.querySelector(".topbar")?.getBoundingClientRect();
          // Overfill the list for one measurement: it must scroll rather than grow.
          const installedScrolls = (() => {
            if (!laneEl) return false;
            const height = laneEl.getBoundingClientRect().height;
            const filler = document.createElement("div");
            filler.style.cssText = "flex: 0 0 auto; height: 3000px";
            laneEl.append(filler);
            const scrolls = laneEl.scrollHeight > laneEl.clientHeight &&
              Math.abs(laneEl.getBoundingClientRect().height - height) <= 1;
            filler.remove();
            return scrolls;
          })();
          installedView.geometry = {
            installedScrolls,
            app: document.querySelector(".app")?.className,
            window: { w: window.innerWidth, h: window.innerHeight },
            pane: box("#doc-pane"),
            card: box(".gallery-card"),
            browse: box(".gallery-browse"),
            installed: box(".gallery-installed"),
            results: box(".gallery-results"),
            resultsMaxHeight: resultsEl ? window.getComputedStyle(resultsEl).maxHeight : null,
            resultsHasTail: Boolean(resultsEl?.nextElementSibling),
            strip: box(".col-reveal:not([hidden]), .panel-rail:not([hidden])"),
            panel: box(".panel"),
            laneHit: laneRect ? hitAt(Math.round(laneRect.right - 6), Math.round(laneRect.top + laneRect.height / 2)) : null,
            // The scrollbar lane itself: the outermost 2px of the scroller, which is where a
            // column resizer straddling the boundary would steal the drag.
            scrollbarHit: laneRect ? hitAt(Math.round(laneRect.right - 2), Math.round(laneRect.top + laneRect.height / 2)) : null,
            railEdgeHit: (() => {
              const railEl = document.querySelector(".rail");
              const paneEl = document.querySelector("#doc-pane");
              if (!railEl || !paneEl) return null;
              const railR = railEl.getBoundingClientRect();
              const paneR = paneEl.getBoundingClientRect();
              return hitAt(Math.round((railR.right + paneR.left) / 2), Math.round(paneR.top + 20));
            })(),
            gearHit: topRect ? hitAt(Math.round(topRect.right - 26), Math.round(topRect.top + 26)) : null,
          };
          // Back to Browse, so the capture and the chat step below see the default pane.
          tabButton("Browse")?.click();
          await sleep(200);
          installedView.backToBrowse = tabOn("Browse");
          // Counting chips is not enough: the row is a flex child of the card column, so a long
          // list can crush it to a sliver while it stays in the DOM. Measure its height, here,
          // while the browse pane is still mounted.
          installedView.browse = {
            results: box(".gallery-results"),
            card: box(".gallery-card"),
            chips: box(".gallery-chips"),
            categories: box(".gallery-categories"),
            categoriesTitle:
              document.querySelector(".gallery-categories-title")?.textContent?.trim() ?? "",
            categoriesCount:
              document.querySelector(".gallery-categories-count")?.textContent?.trim() ?? "",
          };
          // Back to chat: the tab stays in the strip, the panel stays out of the way.
          document.querySelector('.view-tab[data-tab="chat"] .view-tab-label')?.click();
          await sleep(200);
          return {
            installed: installedView,
            opener: true,

            topbar: Boolean(topbar),
            tab: Boolean(tab),
            label: tab ? (tab.querySelector(".view-tab-label")?.textContent || "") : "",
            active: tab ? tab.classList.contains("active") : false,
            card: Boolean(search),
            categories: categoryNames,
            rows,
            scrollable,
            progress,
            categoryOn,
            categoryRows,
            failed,
            note: noteText.slice(0, 120),
          };
        })(),
        // The help is a tab as well: the top bar's ? opens the manual, the topic list, the
        // article and the search box paint, and the same button takes the tab away again.
        help: await (async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const button = document.getElementById('open-help');
          if (!button) return { button: false };
          button.click();
          await sleep(400);
          const card = document.querySelector('.help-card');
          const search = document.querySelector('.help-search');
          let filtered = 0;
          if (search) {
            search.value = 'approval';
            search.dispatchEvent(new Event('input', { bubbles: true }));
            await sleep(200);
            filtered = document.querySelectorAll('.help-topic').length;
            search.value = '';
            search.dispatchEvent(new Event('input', { bubbles: true }));
            await sleep(200);
          }
          const heading = document.querySelector('.help-article h3');
          const article = document.querySelector('.help-body');
          const out = {
            button: true,
            card: Boolean(card),
            topics: document.querySelectorAll('.help-topic').length,
            categories: document.querySelectorAll('.help-category').length,
            article: heading ? heading.textContent || '' : '',
            body: article ? (article.textContent || '').length : 0,
            filtered: filtered,
          };
          // The card is read in the split main area, where the pane is barely wider than the
          // topic list: the article column has to stay readable, and a long article has to
          // scroll vertically inside its own column rather than painting past the card.
          const box = (el) => (el ? el.getBoundingClientRect() : null);
          const cardBox = box(card);
          const paneBox = box(document.getElementById('doc-pane'));
          const columnsBox = box(document.querySelector('.help-columns'));
          const bodyBox = box(document.querySelector('.help-body'));
          out.cardFits = Boolean(cardBox && paneBox && cardBox.bottom <= paneBox.bottom + 1);
          out.columnsFit = Boolean(columnsBox && cardBox && columnsBox.bottom <= cardBox.bottom + 1);
          out.articleWidth = bodyBox ? Math.round(bodyBox.width) : 0;
          const topicsBox = document.querySelector('.help-topics');
          out.topicsScrollable = Boolean(
            topicsBox && topicsBox.scrollHeight > topicsBox.clientHeight + 1,
          );
          let deepest = { overflow: 0, moved: false, topic: '' };
          for (const entry of document.querySelectorAll('.help-topic')) {
            entry.click();
            const column = document.querySelector('.help-article');
            if (!column) continue;
            const overflow = column.scrollHeight - column.clientHeight;
            if (overflow > deepest.overflow) {
              column.scrollTop = 40;
              deepest = { overflow, moved: column.scrollTop > 0, topic: entry.dataset.topic || '' };
              column.scrollTop = 0;
            }
          }
          out.articleScroll = deepest;
          button.click();
          await sleep(400);
          out.closed = !document.querySelector('.help-card');
          return out;
        })().catch((err) => ({ error: String(err) })),
        // subfolder, browse it, detach it — the read-only chain driven from the panel.
        knowledge: await (async () => {
          const shelf = ${JSON.stringify(smokeShelf)};
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const poll = async (fn, ms) => {
            const end = Date.now() + ms;
            while (Date.now() < end) {
              if (await fn()) return true;
              await sleep(150);
            }
            return false;
          };
          const names = async (dir) => {
            const listing = await window.beeCode.invoke('fs.list', { path: dir });
            return (listing.entries ?? []).map((entry) => entry.name);
          };
          const button = (scope, text) =>
            Array.from(document.querySelectorAll(scope + ' button')).find(
              (b) => (b.textContent ?? '').trim() === text,
            );
          const copyRow = document
            .querySelector('.explorer-item .explorer-know')
            ?.closest(".explorer-item");
          const copyName = (
            copyRow?.querySelector('.explorer-name')?.textContent ?? ''
          ).trim();
          await window.beeCode.invoke('knowledge.add', { path: shelf, label: 'Smoke shelf' });
          const attached = await poll(
            () => document.querySelectorAll('.explorer-knowledge-row').length > 0,
            8000,
          );
          const label = (
            document.querySelector('.explorer-knowledge-row .explorer-name')?.textContent ?? ''
          ).trim();
          button('.explorer-knowledge-row', '[ ]')?.click();
          const starred = await poll(() => Boolean(button('.explorer-knowledge-row', '[*]')), 6000);
          const copyButton = copyRow?.querySelector('.explorer-know');
          copyButton?.click();
          const copied = copyName
            ? await poll(async () => (await names(shelf)).includes(copyName), 8000)
            : false;
          let typed = '';
          let subfolder = false;
          const field = document.querySelector('.explorer-newfolder');
          if (field) {
            field.value = 'notes';
            field.dispatchEvent(new Event('input', { bubbles: true }));
            await sleep(250);
            typed = document.querySelector('.explorer-newfolder')?.value ?? '';
            button('.explorer-knowledge-row', 'create')?.click();
            subfolder = await poll(async () => (await names(shelf)).includes('notes'), 8000);
          }
          document.querySelector('.explorer-knowledge-row .explorer-row')?.click();
          const browsed = await poll(
            () =>
              Array.from(document.querySelectorAll('.explorer-row .explorer-name')).some(
                (n) => (n.textContent ?? '').trim() === 'notes',
              ),
            8000,
          );
          button('.explorer-knowledge-row', 'detach')?.click();
          const detached = await poll(
            () => document.querySelectorAll('.explorer-knowledge-row').length === 0,
            8000,
          );
          const refused = await window.beeCode
            .invoke('fs.list', { path: shelf })
            .then(() => false)
            .catch(() => true);
          return {
            attached,
            label,
            starred,
            copyName,
            copied,
            typed,
            subfolder,
            browsed,
            detached,
            refused,
            copyButton: Boolean(copyButton),
            copyHint: (document.getElementById('composer-hint')?.textContent ?? '').trim(),
          };
        })().catch((err) => ({ error: String(err) })),
        // Workspace terminal: the renderer mounts the panel, the main process runs the
        // command and streams the output back — this drives that whole chain.
        terminal: await (async () => {
          const toggle = document.getElementById('toggle-terminal');
          if (!toggle) return { panel: false };
          toggle.click();
          const mounted = await waitFor(() => Boolean(document.querySelector('.term-input')));
          if (!mounted) return { panel: true, mounted: false };
          const body = document.getElementById('doc-pane');
          const input = body.querySelector('.term-input');
          const info = await window.beeCode.appInfo();
          const cfg = await window.beeCode.invoke('config.get', {});
          const expected = (cfg && cfg.workspace && cfg.workspace.root) || info.workspace;
          input.value = 'echo beecode-terminal';
          body.querySelector('.term-form .btn.primary').click();
          const ran = await waitFor(
            () => Array.from(body.querySelectorAll('.term-line')).some((n) =>
              (n.textContent || '').includes('beecode-terminal')),
            20000,
          );
          const out = {
            panel: true,
            // The shell is a tab beside the gallery and the browser, not a drawer.
            tab: Boolean(document.querySelector('.view-tab[data-tab="terminal"]')),
            mounted: true,
            ranCommand: ran,
            lines: body.querySelectorAll('.term-line').length,
            where: body.querySelector('.term-where')?.textContent || '',
            insideWorkspace: (body.querySelector('.term-where')?.textContent || '') === expected,
            status: body.querySelector('.term-status')?.textContent || '',
          };
          // Close the panel again so the probes after it see an uncluttered window.
          toggle.click();
          return out;
        })().catch((err) => ({ error: String(err) })),
          // Side columns: the rail collapses from its own hamburger in the topbar, the panel by
          // being unpinned and clicked away from, and each one comes back from a control that
          // stays reachable while it is gone — no column is a dead end. Then drag the rail grip
          // and check the width it lands on and remembers.
          columns: await (async () => {
            const out = { rail: 0, panel: 0 };
            const widthOf = (sel) => Math.round(document.querySelector(sel)?.getBoundingClientRect().width ?? -1);
            const app = document.getElementById('app');
            const toggleRail = document.getElementById('toggle-rail');
            const pin = document.getElementById('panel-pin');
            const grip = document.getElementById('resizer-rail');
            if (!app || !toggleRail || !pin || !grip) {
              return { missing: true, rail: Boolean(toggleRail), pin: Boolean(pin), grip: Boolean(grip) };
            }
            const revealPanel = document.getElementById('reveal-panel');
            if (!revealPanel) return { ...out, error: 'reveal handle missing' };
            out.rail = widthOf('#rail');
            out.panel = widthOf('#panel');
            const shown = (el) => !el.hidden && window.getComputedStyle(el).display !== 'none';
            const reachable = (id) => {
              const el = document.getElementById(id);
              if (!el) return 'missing';
              const r = el.getBoundingClientRect();
              const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              return !!top && (top === el || el.contains(top) || top.contains(el));
            };
            // The panel has no topbar chevron any more: it folds away the way a floating
            // panel does — unpinned, then a click anywhere else — and comes back from the
            // edge handle it leaves behind.
            const clickAway = () => document
              .querySelector('.workspace')
              .dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
            out.handlesIdle = revealPanel.hidden;

            // The rail's way back is the button that took it away, in its own topbar area: it
            // stays hit-testable while the column is gone, so the collapse is a round trip. Its
            // glyph flips from the X to the hamburger as the column leaves.
            const idleIcon = toggleRail.innerHTML;
            out.railToggleIdle = {
              label: toggleRail.getAttribute('aria-label'),
              expanded: toggleRail.getAttribute('aria-expanded'),
            };
            // The toggle hides the column to its left, so it belongs on that column at the
            // window's far-left edge — led by the rail's own head, ahead of the brand, and
            // never tucked beside the new-session button under the title.
            const edgeOf = (node) => Math.round(node?.getBoundingClientRect().left ?? -1);
            out.railToggleAt = {
              inRailHead: toggleRail.closest('.rail-head') !== null,
              left: edgeOf(toggleRail),
              brandLeft: edgeOf(document.querySelector('.brand')),
              // How far the island canvas holds the column off the window edge already, so the
              // "toggle leads the rail head" bound measures from the rail, not from the glass.
              pad: Math.round(parseFloat(getComputedStyle(app).paddingLeft) || 0),
            };
            toggleRail.click();
            out.railHidden = await waitFor(() => widthOf('#rail') === 0, 20000);
            out.railAwayCentre = widthOf('.workspace');
            out.railToggleLabel = toggleRail.getAttribute('aria-label');
            out.railToggleExpanded = toggleRail.getAttribute('aria-expanded');
            out.railToggleSwapped = toggleRail.innerHTML !== idleIcon;
            out.railToggleReach = reachable('toggle-rail');
            // Collapsed, the head went with the column, so the same button takes the topbar's
            // leftmost slot — still the window's far-left control, at the same offset.
            out.railToggleAway = {
              inTopbarSlot: toggleRail.closest('.topbar-rail') !== null,
              left: edgeOf(toggleRail),
            };
            toggleRail.click();
            out.railShown = await waitFor(() => widthOf('#rail') === out.rail, 20000);
            out.railToggleRestored = toggleRail.innerHTML === idleIcon
              && toggleRail.getAttribute('aria-expanded') === 'true';
            out.railToggleBack = toggleRail.closest('.rail-head') !== null;

            pin.click();
            out.panelUnpinned = await waitFor(() => app.classList.contains('panel-float'), 20000);
            // Unpinned it is a sheet over the workspace, sized by --sheet-w rather than the
            // column width, so what matters here is that it is still on screen.
            out.panelFloatShown = widthOf('#panel') >= 200 && !app.classList.contains('panel-hidden');
            // Slid away rather than unmounted: float mode keeps the sheet painted and
            // moves it off screen, so the class is what says it is gone, not a zero width.
            clickAway();
            out.panelHidden = await waitFor(() => app.classList.contains('panel-hidden'), 20000);
            out.panelHandleShown = shown(revealPanel);
            out.pinUnpressed = pin.getAttribute('aria-pressed') === 'false';
            // The handle is pinned to the window edge, which is where the topbar's last
            // controls live. Restoring the panel must not cost the user the gear or the
            // terminal button, so hit-test the centre of each one while the panel is away.
            out.collapsedReach = {
              rail: reachable('toggle-rail'),
              settings: reachable('open-settings'),
              terminal: reachable('toggle-terminal'),
            };
            revealPanel.click();
            out.panelShown = await waitFor(() => widthOf('#panel') >= 200, 20000);
            out.panelHandleHidden = await waitFor(() => revealPanel.hidden, 20000);
            // Pinning puts it back in the grid where it started.
            pin.click();
            out.panelPinnedBack = await waitFor(
              () => !app.classList.contains('panel-float')
                && pin.getAttribute('aria-pressed') === 'true'
                && widthOf('#panel') === out.panel,
              20000,
            );

            // Both columns away at once: the gate here is that the window is not a dead end
            // with both gone — the hamburger in the topbar and the panel's edge handle are
            // both shown and hit-testable and the centre column takes the space back.
            const centreBefore = widthOf('.workspace');
            pin.click();
            await waitFor(() => app.classList.contains('panel-float'), 20000);
            clickAway();
            out.bothPanelAway = await waitFor(() => app.classList.contains('panel-hidden'), 20000);
            toggleRail.click();
            out.bothRailAway = await waitFor(() => widthOf('#rail') === 0, 20000);
            out.bothHandlesShown = !revealPanel.hidden;
            out.bothReach = { rail: reachable('toggle-rail'), panel: reachable('reveal-panel') };
            out.bothRailTabs = document.querySelectorAll('.panel-rail-tab').length;
            out.bothCentreWidth = widthOf('.workspace');
            // A collapsed panel keeps its column, narrowed to the rail of tab icons it left
            // behind, so the workspace is what it was minus the rail and its gap.
            out.bothRailWidth = widthOf('#reveal-panel');

            await new Promise((r) => setTimeout(r, 300));
            out.bothCentreSettled = widthOf('.workspace');
            out.bothCentreGrew = out.bothCentreWidth > centreBefore;
            toggleRail.click();
            out.bothRailBack = await waitFor(() => widthOf('#rail') === out.rail, 20000);
            revealPanel.click();
            out.bothPanelBack = await waitFor(() => widthOf('#panel') >= 200, 20000);
            pin.click();
            await waitFor(() => !app.classList.contains('panel-float'), 20000);
            out.bothHandlesHidden = await waitFor(() => revealPanel.hidden, 20000);
            out.sharedGrid = {
              rail: widthOf('#rail'),
              panel: widthOf('#panel'),
              centre: widthOf('.workspace'),
              window: window.innerWidth,
              // The island shell frames the grid in a canvas: the three columns no longer add
              // up to the window but to the window minus this frame and the gaps between
              // them. Reported rather than assumed, so the checks below stay arithmetic about
              // the layout instead of about a padding value someone has to remember.
              frame: 2 * Math.round(parseFloat(getComputedStyle(app).paddingLeft) || 0),
              gap: Math.round(parseFloat(getComputedStyle(app).columnGap) || 0),
            };
          // A synthetic drag: press the grip, move 60px right, release.
          const before = widthOf('#rail');
          const x = Math.round(grip.getBoundingClientRect().left) + 4;
          const fire = (type, clientX) => grip.dispatchEvent(new PointerEvent(type, {
            bubbles: true, cancelable: true, clientX, clientY: 12, button: 0,
            buttons: type === 'pointerup' ? 0 : 1, pointerId: 1, pointerType: 'mouse', isPrimary: true,
          }));
          fire('pointerdown', x);
          fire('pointermove', x + 60);
          fire('pointerup', x + 60);
          out.railDrag = widthOf('#rail');
          out.railDragged = out.railDrag > before;
          out.railStored = Number(localStorage.getItem('beecode.rail.width')) === out.railDrag;
          // A double-click puts the shipped width back.
          grip.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
          out.railReset = await waitFor(() => widthOf('#rail') === 240, 20000);
          return out;
        })().catch((err) => ({ error: String(err) })),

        // The two layouts that are not a plain three-column shell: the split main area
        // (chat beside the page) and the unpinned panel that floats over the workspace.
        layout: await (async () => {
          const out = {};
          const box = (sel) => {
            const node = document.querySelector(sel);
            if (!node) return null;
            const r = node.getBoundingClientRect();
            return {
              x: Math.round(r.left), y: Math.round(r.top),
              w: Math.round(r.width), h: Math.round(r.height),
            };
          };
          const widthOf = (sel) => Math.round(document.querySelector(sel)?.getBoundingClientRect().width ?? -1);
          const app = document.getElementById('app');
          const workspace = document.querySelector('.workspace');
          const centre = () => Math.round(workspace.getBoundingClientRect().width);
          const settle = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const tabNamed = (name) => Array.from(document.querySelectorAll('.view-tab'))
            .find((n) => (n.textContent || '').trim() === name);
          const splitBtn = document.getElementById('toggle-split');
          const pin = document.getElementById('panel-pin');

          // The split needs a stage: put the internal browser view on screen.
          if (!tabNamed('Browser')) {
            document.getElementById('toggle-browser').click();
            await waitFor(() => Boolean(tabNamed('Browser')), 20000);
          }
          tabNamed('Browser')?.click();
          await settle();

          // Split: chat on the left, the page on the right, both at once. It is the default
          // now — a page the agent opens arrives beside the chat — so the columns have to be
          // there without anybody pressing the toggle; only a stored off may prevent them.
          out.splitDefault =
            localStorage.getItem('beecode.split.on') === null &&
            workspace.classList.contains('split');

          // The page at full width is the baseline for the drag below, so measure it with the
          // split off and then turn the split on the way a user would.
          if (workspace.classList.contains('split')) {
            splitBtn.click();
            await settle();
          }
          const wideBefore = centre();
          splitBtn.click();
          await settle();
          out.splitOn = workspace.classList.contains('split');
          const chat = box('#transcript');
          const stage = box('#browser-dock');
          const composer = box('#composer');
          out.splitRects = { chat, stage, composer };
          out.chatKept = (chat?.w ?? 0) > 0;
          out.sideBySide = Boolean(chat && stage && stage.x >= chat.x + chat.w - 2);
          out.stageNarrow = Boolean(stage && wideBefore > 0 && stage.w < wideBefore - 100);
          out.composerKept = (composer?.h ?? 0) > 0;
          out.splitStored = localStorage.getItem('beecode.split.on') === '1';

          // Geometry of the chat column: the history has to *share* it with the input and the
          // goals, not push them past its bottom edge (where .workspace clips them).
          const colBox = box('#chat-col');
          const inCol = (sel) => {
            const b = box(sel);
            if (!b || !colBox) return null;
            return {
              box: b,
              inside: b.y >= colBox.y - 1 && b.y + b.h <= colBox.y + colBox.h + 1,
              inViewport: b.y + b.h <= window.innerHeight + 1,
            };
          };
          const goalSlot = document.getElementById('goal-slot');
          // A real goal card is rendered into this slot by the plan; synthesise one so the
          // stacking can be measured without a live run.
          if (goalSlot) goalSlot.innerHTML = '<div style="height:90px">probe goal</div>';
          await settle();
          out.colStack = {
            col: colBox,
            transcript: inCol('#transcript'),
            goal: inCol('#goal-slot'),
            composer: inCol('#composer'),
            composerPinned: (() => {
              const c = inCol('#composer');
              return Boolean(c && colBox && Math.abs(c.box.y + c.box.h - (colBox.y + colBox.h)) <= 2);
            })(),
            transcriptScrolls: (() => {
              const t = document.getElementById('transcript');
              return t ? t.scrollHeight > t.clientHeight + 4 : null;
            })(),
            window: window.innerHeight,
          };
          if (goalSlot) goalSlot.innerHTML = '';
          await settle();

          // A real conversation is long and usually has a plan: stress both, because that is
          // the shape where a non-scrolling transcript pushes the input out of the column.
          const transcriptEl = document.getElementById('transcript');
          const filler = document.createElement('div');
          filler.id = 'probe-filler';
          filler.style.flex = '0 0 auto';
          for (let i = 0; i < 40; i += 1) {
            const row = document.createElement('div');
            row.className = 'msg';
            row.style.height = '90px';
            row.textContent = 'probe row ' + i;
            filler.append(row);
          }
          transcriptEl?.append(filler);
          if (goalSlot) goalSlot.innerHTML = '<div style="height:320px">probe goal</div>';
          await settle();
          out.colStress = {
            col: box('#chat-col'),
            transcript: inCol('#transcript'),
            goal: inCol('#goal-slot'),
            composer: inCol('#composer'),
            transcriptScrolls: (() => {
              const t = document.getElementById('transcript');
              return t ? { scroll: t.scrollHeight > t.clientHeight + 4, h: Math.round(t.clientHeight) } : null;
            })(),
            composerPinned: (() => {
              const c = inCol('#composer');
              const col = box('#chat-col');
              return Boolean(c && col && Math.abs(c.box.y + c.box.h - (col.y + col.h)) <= 2);
            })(),
            height: window.innerHeight,
          };
          // The transcript is a flex column, so every entry is a flex item. .tool-card
          // clips with overflow: hidden, which makes its automatic minimum size 0: without
          // flex-shrink: 0 on the entries, a long conversation squeezed each card below its
          // own content height and silently swallowed the inline media preview.
          const probeCards = [];
          for (let i = 0; i < 12; i += 1) {
            const card = document.createElement('details');
            card.className = 'tool-card';
            card.open = true;
            card.innerHTML = '<summary>probe_card</summary><div class="tbody"><div style="height:200px">probe body</div></div>';
            transcriptEl?.append(card);
            probeCards.push(card);
          }
          await settle();
          out.colStress.cardHeight = Math.round(probeCards[0]?.getBoundingClientRect().height ?? -1);
          out.colStress.cardsSqueezed = probeCards.filter((c) => c.getBoundingClientRect().height < 200).length;
          for (const card of probeCards) card.remove();
          await settle();
          filler.remove();
          if (goalSlot) goalSlot.innerHTML = '';
          await settle();

          // The chat keeps its history beside a document, with the input and the goals under
          // it: the left column is the conversation that produced the document on the right.
          // The document view is asserted on the class the main area sets for it — opening a
          // file is verified in the main-area probe, and its CSS contract is what broke here.
          const transcript = document.getElementById('transcript');
          const docHidden = (() => {
            workspace.classList.remove('view-browser');
            workspace.classList.add('view-doc');
            const display = getComputedStyle(transcript).display;
            workspace.classList.remove('view-doc');
            workspace.classList.add('view-browser');
            return display === 'none';
          })();
          const chatCol = box('#chat-col');
          const composerCol = box('#composer');
          out.docSplit = {
            transcript: !docHidden,
            composer: Boolean(composerCol && composerCol.h > 0),
            goalsInChat: Boolean(document.getElementById('goal-slot')?.closest('#chat-col')),
            composerInChat: Boolean(
              chatCol && composerCol
              && composerCol.x >= chatCol.x - 1
              && composerCol.x + composerCol.w <= chatCol.x + chatCol.w + 1,
            ),
          };

          // Even by default, and measured with both side columns tucked away — the case the
          // split exists for: the chat floor leaves no room to resize while they are open.
          const toggleRail = document.getElementById('toggle-rail');
          toggleRail.click();
          await panelAway();
          await settle();
          out.tucked = {
            rail: app.classList.contains('rail-hidden'),
            panel: app.classList.contains('panel-hidden'),
          };
          const wideChat = box('#transcript');
          const wideStage = box('#browser-dock');
          out.evenSplit = Boolean(
            wideChat && wideStage && Math.abs(wideChat.w - wideStage.w) <= 2,
          );

          // Dragging the grip sizes the split, and that width survives a repaint: sizing it
          // once is the user's decision, and it outranks the even default from then on.
          out.widthStoredBefore = localStorage.getItem('beecode.split.width');
          const grip = document.getElementById('split-grip');
          const gripBox = box('#split-grip');
          const stageBefore = box('#stage-col')?.w ?? 0;
          if (grip && gripBox) {
            const at = { clientX: gripBox.x + 3, clientY: 300, bubbles: true, pointerId: 1 };
            grip.dispatchEvent(new PointerEvent('pointerdown', at));
            grip.dispatchEvent(new PointerEvent('pointermove', { ...at, clientX: at.clientX - 120 }));
            grip.dispatchEvent(new PointerEvent('pointerup', { ...at, clientX: at.clientX - 120 }));
            await settle();
            const dragged = box('#stage-col')?.w ?? 0;
            out.dragStored = Number(localStorage.getItem('beecode.split.width')) > 0;
            out.dragWidened = dragged > stageBefore + 60;
            // Off and on again: the remembered width is what comes back.
            splitBtn.click();
            await settle();
            splitBtn.click();
            await settle();
            out.dragRemembered = Math.abs((box('#stage-col')?.w ?? 0) - dragged) <= 2;
            localStorage.removeItem('beecode.split.width');
          }

          // Both columns back, so the panel checks below find the layout they expect.
          toggleRail.click();
          await panelBack();
          await settle();

          // Off again: one view at a time, exactly as before the split existed.
          splitBtn.click();
          await settle();
          out.splitOff = !workspace.classList.contains('split');
          out.splitOffStored = localStorage.getItem('beecode.split.on') === '0';
          // Off again: the stage is back on top of the chat instead of beside it.
          out.chatBack = (box('#stage-col')?.y ?? 0) + (box('#stage-col')?.h ?? 0) <= (box('#chat-col')?.y ?? 0) + 1;

          // Unpinned, the panel floats: the chat keeps the width it had…
          const centrePinned = centre();
          pin.click();
          await settle();
          out.floating = app.classList.contains('panel-float');
          out.floatWidened = centre() > centrePinned;
          out.floatShown = await waitFor(() => widthOf('#panel') >= 200, 20000);
          out.pinnedStored = localStorage.getItem('beecode.panel.pinned') === '0';
          // …and working anywhere else slides it away.
          document.getElementById('transcript').dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 200 }),
          );
          out.closedOnOutsideClick = await waitFor(() => app.classList.contains('panel-hidden'), 20000);

          // The user's way back: away, the pin is inside the sheet, so the edge handle is
          // all that is left. It has to bring the sheet round again on its own.
          out.floatHidden = {
            floating: app.classList.contains('panel-float'),
            hidden: app.classList.contains('panel-hidden'),
            handleShown: !document.getElementById('reveal-panel')?.hidden,
          };
          document.getElementById('reveal-panel').click();
          await settle();
          out.handleOnlyRestores = await waitFor(() => widthOf('#panel') >= 200, 20000);
          const sheet = box('#panel');
          const sheetStyle = getComputedStyle(document.getElementById('panel'));
          out.sheet = {
            rect: sheet,
            display: sheetStyle.display,
            width: sheetStyle.width,
            transform: sheetStyle.transform,
            opacity: sheetStyle.opacity,
            pointerEvents: sheetStyle.pointerEvents,
            z: sheetStyle.zIndex,
          };
          if (sheet && sheet.w > 0) {
            const hit = document.elementFromPoint(
              Math.round(sheet.x + sheet.w / 2),
              Math.round(sheet.y + sheet.h / 2),
            );
            out.sheetHit = hit ? hit.id || hit.className || hit.tagName : null;
            out.sheetReachable = Boolean(hit && document.getElementById('panel')?.contains(hit));
          }
          // Away again, this time through the edge handle, which is the only other control.
          document.getElementById('transcript').dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 200 }),
          );
          await waitFor(() => app.classList.contains('panel-hidden'), 5000);
          out.handlePath = {
            handleShown: !document.getElementById('reveal-panel')?.hidden,
          };
          document.getElementById('reveal-panel')?.click();
          await settle();
          out.handleRestores = await waitFor(() => widthOf('#panel') >= 200, 20000);

          // Away once more: the tail below starts from a hidden, floating sheet.
          document.getElementById('transcript').dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 200 }),
          );
          await waitFor(() => app.classList.contains('panel-hidden'), 20000);

          // Pinned again, the panel is a column and the edge handle still reaches it.
          pin.click();
          out.pinnedBack = !app.classList.contains('panel-float');
          document.getElementById('reveal-panel').click();
          out.panelBack = await waitFor(() => widthOf('#panel') >= 200, 20000);
          // Leave the window on the chat, where the probes that follow expect it.
          tabNamed('Chat')?.click();
          await settle();
          return out;
        })().catch((err) => ({ error: String(err) })),
        errors: window.__rendererErrors ?? [],
        // Markdown + chart rendering, measured in the real sandboxed renderer.
        markdown: (() => {
          try {
            return window.__renderMessageSample ? window.__renderMessageSample() : { missing: true };
          } catch (err) {
            return { error: String(err) };
          }
        })(),
        folderButton: (() => {
          const button = document.getElementById('workspace-btn');
          const path = document.getElementById('workspace-path')?.textContent ?? '';
          // The folder icon belongs under the session title now, with the path beside it.
          // Its tooltip is no longer the only answer, so both halves are reported.
          const under = !!button && button.closest('.topbar-title') !== null;
          // Where the row really starts, measured against the title's own left edge. A button
          // is stretched across the column by the flex default and lays what it holds out in
          // the middle, which floated the path into the header instead of under the title.
          const row = button?.getBoundingClientRect();
          const head = document.getElementById('session-title')?.getBoundingClientRect();
          const left = row && head ? Math.round(row.left - head.left) : null;
          const width = row ? Math.round(row.width) : 0;
          const titleWidth = head ? Math.round(head.width) : 0;
          return {
            tag: button?.tagName ?? '',
            title: button?.getAttribute('title') ?? '',
            path,
            under,
            left,
            width,
            titleWidth,
            aligned: left !== null && Math.abs(left) <= 1 && width > 0 && width <= titleWidth,
          };
        })(),
        health: await window.beeCode.serviceStatus().catch((e) => String(e)),
      };
      })()`,
    )) as Record<string, unknown>;
  } catch (err) {
    dom = { error: (err as Error).message };
  }

  // The page colour is only half the story: the host paints the window surface before the
  // renderer paints anything, so a background pinned to the dark default is exactly the flash
  // this guards against. Walk the schemes from the host side, pressing each sample card in the
  // picker in turn, and give the window a moment to repaint — the colour is applied across a
  // process boundary.
  if (win && !win.isDestroyed()) {
    const samples: { theme: string; expected: string; colour: string }[] = [];
    // The walk follows the whole catalogue — the three modes and then every palette — because
    // a palette carries a background of its own and the host has to paint *that*, not the one
    // the base scheme under it would give.
    // ◐ opens the picker instead of cycling, so the panel is opened once here and every card
    // pressed in turn below: the cards *are* the catalogue the old cycle used to walk.
    const opened = (await win.webContents
      .executeJavaScript(
        `(async () => {
          if (!document.querySelector('.theme-picker')) document.getElementById('theme-toggle')?.click();
          await new Promise((resolve) => setTimeout(resolve, 80));
          const active = document.querySelector('.theme-picker .theme-card.active');
          return {
            cards: document.querySelectorAll('.theme-picker .theme-card').length,
            choice: active && active.dataset.choice ? active.dataset.choice : '',
          };
        })()`,
      )
      .catch(() => ({ cards: 0, choice: '' }))) as { cards?: number; choice?: string };
    const steps = Number(opened?.cards) || 3;
    for (let step = 0; step < steps; step += 1) {
      const probe = await win.webContents
        .executeJavaScript(
          `(async () => {
            const cards = Array.from(document.querySelectorAll('.theme-picker .theme-card'));
            cards[${step}]?.click();
            await new Promise((resolve) => setTimeout(resolve, 60));
            const root = document.documentElement;
            const palettes = await window.beeCode.themes().catch(() => []);
            const palette = palettes.find((candidate) => candidate.id === root.dataset.palette);
            return {
              theme: root.dataset.theme || '',
              background: palette ? palette.windowBackground || (palette.tokens && palette.tokens['--bg']) || '' : '',
            };
          })()`,
        )
        .catch(() => ({ theme: '', background: '' }));
      const expected = String(
        probe.background || (WINDOW_BACKGROUND as Record<string, string>)[String(probe.theme)] || '',
      ).toLowerCase();
      const deadline = Date.now() + 2000;
      let colour = win.getBackgroundColor().toLowerCase();
      while (Date.now() < deadline && colour !== expected) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        colour = win.getBackgroundColor().toLowerCase();
      }
      samples.push({ theme: String(probe.theme), expected, colour });
    }
    // Put the picker back the way it was found — the starting scheme in force, panel closed —
    // so nothing after this walk inherits the last palette it happened to press.
    await win.webContents
      .executeJavaScript(
        `(async () => {
          const back = Array.from(document.querySelectorAll('.theme-picker .theme-card')).find(
            (card) => card.dataset.choice === ${JSON.stringify(String(opened?.choice ?? ''))},
          );
          if (back) back.click();
          await new Promise((resolve) => setTimeout(resolve, 60));
          if (document.querySelector('.theme-picker')) document.getElementById('theme-toggle')?.click();
          return true;
        })()`,
      )
      .catch(() => false);
    dom.windowBackground = samples;
  }

  // The probe leaves the shelf attached only when it failed half-way: detach and delete it.
  await supervisor.request('knowledge.remove', { path: smokeShelf }).catch(() => undefined);
  if (smokeSlateDir) {
    await rm(smokeSlateDir, { recursive: true, force: true }).catch(() => undefined);
  }
  for (const file of smokePreviewFiles) {
    await rm(file, { force: true }).catch(() => undefined);
  }
  await rm(smokeShelf, { recursive: true, force: true }).catch(() => undefined);

  // Internal browser: the dock must reserve a rectangle before the host can paint a page
  // into it, so this drives the real chain — host exec -> state push -> dock layout ->
  // setBounds -> attached view — instead of checking the pieces separately.
  let browser: Record<string, unknown> = { skipped: true };
  /**
   * The slate live page's placement, sampled by the main process: a native view has to follow a
   * pane that moves without resizing, and stand down while an overlay covers it — the rules the
   * browser dock follows, applied to the other native page in the app.
   */
  let slateLiveBounds: Record<string, unknown> = { skipped: true };
  try {
    if (browserHost && win) {
      const opened = await browserHost.exec({ action: 'open', url: 'about:blank' });
      await new Promise((r) => setTimeout(r, 1200));
      const state = browserHost.state();
      const dock = (await win.webContents.executeJavaScript(
        `(() => {
          const el = document.getElementById('browser-dock');
          if (!el) return { dock: false };
          const surface = el.querySelector('.browser-surface');
          const rect = surface ? surface.getBoundingClientRect() : null;
          return {
            dock: true,
            hidden: el.classList.contains('hidden'),
            tabs: el.querySelectorAll('.browser-tab').length,
            url: el.querySelector('.browser-url')?.value ?? '',
            cursorToggle: Boolean(el.querySelector('.browser-bar .btn.active')),
            surface: rect ? { width: Math.round(rect.width), height: Math.round(rect.height) } : null,
          };
        })()`,
      )) as Record<string, unknown>;
      browser = {
        opened: opened.ok,
        error: opened.error,
        visible: state.visible,
        tabs: state.tabs.length,
        cursor: state.cursor,
        dock,
      };

      // Tab strip: the agent can have more tabs open than the bar can show. Open a few more
      // and assert the strip stays usable — every tab keeps a readable width and the active
      // one is scrolled into view instead of being clipped off the right edge.
      // `about:blank` is the only scheme the internal browser accepts offline; opening it
      // again still creates a tab, which is all this phase needs.
      for (let i = 0; i < 3; i += 1) {
        await browserHost.exec({ action: 'open', url: 'about:blank' });
      }
      await new Promise((r) => setTimeout(r, 900));
      const expected = browserHost.state().tabs.length;
      const strip = (await win.webContents.executeJavaScript(
        `(() => {
          const el = document.querySelector('.browser-tabs');
          const tabs = Array.from(document.querySelectorAll('.browser-tab'));
          if (!el || !tabs.length) return { strip: false, count: tabs.length };
          const box = el.getBoundingClientRect();
          const active = document.querySelector('.browser-tab.active');
          const act = active ? active.getBoundingClientRect() : null;
          return {
            strip: true,
            count: tabs.length,
            widths: tabs.map((t) => Math.round(t.getBoundingClientRect().width)),
            overflow: el.scrollWidth > el.clientWidth + 1,
            scrolled: el.scrollLeft > 0,
            activeVisible: Boolean(act) && act.left >= box.left - 1 && act.right <= box.right + 1,
            counter: el.parentElement?.querySelector('.browser-tab-counter')?.textContent ?? '',
          };
        })()`,
      )) as {
        strip?: boolean;
        count?: number;
        widths?: number[];
        overflow?: boolean;
        scrolled?: boolean;
        activeVisible?: boolean;
        counter?: string;
      };
      browser.tabStrip = {
        expected,
        count: strip.count ?? 0,
        minWidth: strip.widths?.length ? Math.min(...strip.widths) : 0,
        overflow: strip.overflow === true,
        scrolled: strip.scrolled === true,
        activeVisible: strip.activeVisible === true,
        counter: strip.counter ?? '',
      };

      // Tab menu: right-clicking a tab must reach the host and build the close rows. The menu is
      // captured instead of popped — a real popup would grab input for the rest of the run.
      // Electron's `popup` sits on `Menu.prototype` (checked: instances carry no own property),
      // so the host's build-then-popup call routes through this stub.
      const realPopup = Menu.prototype.popup;
      let closeOthersOk = false;
      const captured: Array<{ label: string; enabled: boolean; click: () => void }> = [];
      (Menu.prototype as unknown as { popup: (this: Electron.Menu) => void }).popup = function (
        this: Electron.Menu,
      ): void {
        for (const item of this.items) {
          if (item.type !== 'separator') {
            captured.push({ label: item.label, enabled: item.enabled, click: () => (item.click as unknown as () => void)() });
          }
        }
      };
      let contextClicked = false;
      try {
        contextClicked = (await win.webContents.executeJavaScript(
          `(() => {
            const tabs = document.querySelectorAll('.browser-tab');
            const tab = tabs[tabs.length - 1];
            if (!tab) return false;
            tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
            return true;
          })()`,
        )) as boolean;
        await new Promise((r) => setTimeout(r, 400));
        // The rows must also *work*, not just exist: pick "Close other tabs" on the last tab and
        // the strip has to come back holding exactly that tab. Three tabs are reopened afterwards
        // so the window-control phase below still finds the strip it expects.
        const targetTab = browserHost.state().tabs.at(-1)?.id ?? '';
        captured.find((item) => item.label.startsWith('Close other'))?.click();
        await new Promise((r) => setTimeout(r, 300));
        const survivor = browserHost.state().tabs;
        closeOthersOk = survivor.length === 1 && survivor[0].id === targetTab;
        for (let i = 0; i < 3; i += 1) {
          await browserHost.exec({ action: 'open', url: 'about:blank' });
        }
        await new Promise((r) => setTimeout(r, 400));
      } finally {
        Menu.prototype.popup = realPopup;
      }
      browser.tabMenu = {
        contextClicked,
        opened: captured.length > 0,
        closeOthersOk,
        items: captured.map((item) => `${item.label}${item.enabled ? '' : ' (off)'}`),
      };

      // Bounds tracking: the page is a native rectangle painted above the DOM, so it has to
      // follow the dock when the dock *moves* without resizing — a panel entering the column
      // below it shrinks the transcript and slides the dock up — and it has to stand down
      // while an overlay covers it. Both cases are invisible to the dock's ResizeObserver,
      // and both are how the page ends up painted over the plan panel or over a dialog.
      const dockHost = browserHost;
      const dockStep = (
        body: string,
      ): Promise<{ x: number; y: number; width: number; height: number } | null> =>
        win.webContents.executeJavaScript(`(async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          ${body}
          await wait(320);
          const r = document.querySelector('.browser-surface')?.getBoundingClientRect();
          return r ? { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) } : null;
        })()`) as Promise<{ x: number; y: number; width: number; height: number } | null>;
      const tracksDock = (rect: { x: number; y: number; width: number; height: number } | null): boolean => {
        const painted = dockHost.boundsNow();
        if (!rect || !painted.attached) return false;
        return (
          Math.abs(painted.x - rect.x) <= 2 &&
          Math.abs(painted.y - rect.y) <= 2 &&
          Math.abs(painted.width - rect.width) <= 2 &&
          Math.abs(painted.height - rect.height) <= 2
        );
      };
      // One layout's worth of the move probe. The dock is pinned to a fixed height and then
      // pushed down 120px with a *margin*, not with a slice inserted into the column: a margin
      // moves the dock inside whatever flex parent the live layout gave it, so the same probe
      // holds with the split on (the dock is the stage column) and off (it is the whole stage).
      // The dock keeps its exact size and only translates, which is what a size observer cannot
      // see — and the case that leaves the page painted where the dock used to be.
      const probeStep = (
        body: string,
      ): Promise<{
        layout: string;
        view: string;
        rect: { x: number; y: number; width: number; height: number } | null;
      }> =>
        win.webContents.executeJavaScript(`(async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          ${body}
          await wait(320);
          const ws = document.querySelector('.workspace');
          const r = document.querySelector('.browser-surface')?.getBoundingClientRect();
          return {
            layout: ws ? (ws.classList.contains('split') ? 'split' : 'single') : 'none',
            view: ws
              ? ['view-chat', 'view-doc', 'view-browser'].find((c) => ws.classList.contains(c)) ?? ''
              : '',
            rect: r
              ? {
                  x: Math.round(r.left),
                  y: Math.round(r.top),
                  width: Math.round(r.width),
                  height: Math.round(r.height),
                }
              : null,
          };
        })()`);

      const moveCycle = async () => {
        const paintedNow = () => {
          const p = dockHost.boundsNow();
          return { x: p.x, y: p.y, width: p.width, height: p.height, attached: p.attached };
        };
        const pre = await probeStep('');
        const pinned = await probeStep(`(() => {
          const dock = document.getElementById('browser-dock');
          if (!dock) return;
          dock.dataset.smokeDock = JSON.stringify({
            flex: dock.style.flex, height: dock.style.height, margin: dock.style.marginTop,
          });
          const room = dock.parentElement?.getBoundingClientRect().height ?? 0;
          // Leave room inside the column for the 120px move the probe is about to make.
          const h = Math.round(Math.min(340, Math.max(200, room - 160)));
          dock.style.flex = '0 0 auto';
          dock.style.height = h + 'px';
        })()`);
        // The painted rectangle is read straight after each step: `tracksDock` compares it with
        // the live report in the main process, so calling it at the end would compare every
        // stage against the last one instead of its own.
        const base = pinned.rect;
        const paintedBase = paintedNow();
        const baseTracked = tracksDock(base);
        const movedStep = await probeStep(`(() => {
          const dock = document.getElementById('browser-dock');
          if (dock) dock.style.marginTop = '120px';
        })()`);
        const shifted = movedStep.rect;
        const paintedShifted = paintedNow();
        const shiftedTracked = tracksDock(shifted);
        const backStep = await probeStep(`(() => {
          const dock = document.getElementById('browser-dock');
          if (dock) dock.style.marginTop = '';
        })()`);
        const back = backStep.rect;
        const paintedBack = paintedNow();
        const backTracked = tracksDock(back);
        // Hand the dock back exactly as it was found: the inline height here is the one the dock
        // set for its mode, and clearing it instead of restoring it leaves the app resized.
        const restoredStep = await probeStep(`(() => {
          const dock = document.getElementById('browser-dock');
          if (!dock) return;
          const keep = JSON.parse(dock.dataset.smokeDock || '{}');
          dock.style.flex = keep.flex || '';
          dock.style.height = keep.height || '';
          dock.style.marginTop = keep.margin || '';
          delete dock.dataset.smokeDock;
        })()`);
        const after = restoredStep.rect;
        const paintedRestored = paintedNow();
        return {
          layout: pinned.layout,
          view: pinned.view,
          base,
          baseTracked,
          shifted,
          shiftedTracked,
          back,
          backTracked,
          // A pure move: the dock kept its size, so only a rectangle watch can follow it.
          movedOnly:
            !!base &&
            !!shifted &&
            shifted.y >= base.y + 100 &&
            Math.abs(shifted.height - base.height) <= 2,
          backAtBase:
            !!base &&
            !!back &&
            Math.abs(back.y - base.y) <= 2 &&
            Math.abs(back.height - base.height) <= 2,
          // The probe has to hand the dock back exactly as it found it.
          restoreExact:
            !!pre.rect &&
            !!after &&
            Math.abs(after.y - pre.rect.y) <= 2 &&
            Math.abs(after.height - pre.rect.height) <= 2,
          restoredTracked: tracksDock(after),
          painted: {
            base: paintedBase,
            shifted: paintedShifted,
            back: paintedBack,
            restored: paintedRestored,
          },
        };
      };

      // Twice: in the layout the app is showing when the probe starts — the split, by default —
      // and in the other one, reached with the same button the user presses. The toggles are put
      // back afterwards, so the probe leaves the app in the layout it found.
      const firstCycle = await moveCycle();
      await dockStep(`document.getElementById('toggle-split')?.click();`);
      const secondCycle = await moveCycle();
      await dockStep(`document.getElementById('toggle-split')?.click();`);

      // An overlay is the other half of the contract: the page stands down while it covers the
      // dock and comes back when it closes.
      await dockStep(`document.getElementById('open-settings')?.click();`);
      const whileDialog = dockHost.boundsNow();
      const afterDialog = await dockStep(`document.getElementById('close-settings')?.click();`);
      browser.dockBounds = {
        base: firstCycle.base,
        baseTracked: firstCycle.baseTracked,
        shifted: firstCycle.shifted,
        shiftedTracked: firstCycle.shiftedTracked,
        movedOnly: firstCycle.movedOnly,
        back: firstCycle.back,
        backTracked: firstCycle.backTracked,
        backAtBase: firstCycle.backAtBase,
        restoreExact: firstCycle.restoreExact,
        restoredTracked: firstCycle.restoredTracked,
        layout: firstCycle.layout,
        view: firstCycle.view,
        cycles: [firstCycle, secondCycle],
        dialogDetached: whileDialog.width === 0 && whileDialog.height === 0,
        dialogClosedTracked: tracksDock(afterDialog),
      };

      // The unpinned side sheet slides *over* the workspace, and this page is painted above the
      // renderer: the page has to give the sheet's strip up, or the sheet comes out behind the
      // browser, invisible and impossible to click.
      const sheetStep = (await win.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const app = document.getElementById('app');
        const pin = document.getElementById('panel-pin');
        const reveal = document.getElementById('reveal-panel');
        if (!app || !pin || !reveal) return { missing: true };
        const round = (r) => (r ? {
          x: Math.round(r.left), y: Math.round(r.top),
          width: Math.round(r.width), height: Math.round(r.height),
        } : null);
        // Unpinned, the panel leaves the grid and slides over the workspace.
        if (!app.classList.contains('panel-float')) pin.click();
        await wait(90);
        if (app.classList.contains('panel-hidden')) reveal.click();
        await wait(460);
        return {
          floating: app.classList.contains('panel-float'),
          sheet: round(document.getElementById('panel')?.getBoundingClientRect()),
          surface: round(document.querySelector('.browser-surface')?.getBoundingClientRect()),
        };
      })()`)) as {
        missing?: boolean;
        floating?: boolean;
        sheet?: { x: number; y: number; width: number; height: number } | null;
        surface?: { x: number; y: number; width: number; height: number } | null;
      };

      type Rect = { x: number; y: number; width: number; height: number };
      const overlapOf = (a?: Rect | null, b?: Rect | null): number => {
        if (!a || !b || !(a.width > 0) || !(b.width > 0)) return 0;
        const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
        const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
        return w > 0 && h > 0 ? w * h : 0;
      };
      const paintedUnderSheet = dockHost.boundsNow();
      browser.sheetOverPage = {
        floating: sheetStep.floating === true,
        sheet: sheetStep.sheet ?? null,
        surface: sheetStep.surface ?? null,
        painted: paintedUnderSheet,
        // The sheet must genuinely be over the page, or this gate proves nothing.
        overlapsPage: overlapOf(sheetStep.surface, sheetStep.sheet) > 0,
        paintedUnderSheet: overlapOf(paintedUnderSheet, sheetStep.sheet),
        // The page keeps a usable strip the sheet does not cover — or stands down entirely.
        ok:
          sheetStep.floating === true &&
          overlapOf(sheetStep.surface, sheetStep.sheet) > 0 &&
          overlapOf(paintedUnderSheet, sheetStep.sheet) === 0 &&
          (paintedUnderSheet.width === 0 || paintedUnderSheet.width >= 200),
      };
      // A menu hangs off the session bar and floats over the workspace, so the page under it has
      // to give that band up as well: the same native-rectangle rule, and the one a z-index
      // cannot stand in for. Reported unchanged, the menu came out behind the page.
      const menuOpen = (await win.webContents.executeJavaScript(`(async () => {
        document.getElementById('workspace-btn')?.click();
        await new Promise((done) => setTimeout(done, 160));
        const menu = document.getElementById('workspace-menu');
        const r = menu?.getBoundingClientRect();
        return r
          ? {
              open: true,
              x: Math.round(r.left),
              y: Math.round(r.top),
              width: Math.round(r.width),
              height: Math.round(r.height),
            }
          : { open: false, x: 0, y: 0, width: 0, height: 0 };
      })()`)) as Rect & { open: boolean };
      const paintedWithMenu = dockHost.boundsNow();
      await dockStep(`document.body.click();`);
      const paintedAfterMenu = dockHost.boundsNow();
      browser.menuOverPage = {
        menu: menuOpen,
        painted: {
          x: Math.round(paintedWithMenu.x),
          y: Math.round(paintedWithMenu.y),
          width: Math.round(paintedWithMenu.width),
          height: Math.round(paintedWithMenu.height),
        },
        // The page stands clear of the menu instead of being painted over by it...
        clearOfMenu: menuOpen.open && overlapOf(paintedWithMenu, menuOpen) === 0,
        // ...it keeps the rest of itself rather than standing down...
        keptPage: paintedWithMenu.width > 0 && paintedWithMenu.height > 0,
        // ...and the band comes back the moment the menu closes (either side: a menu that
        // leaves no height to give up costs the page width instead).
        grewBack:
          paintedAfterMenu.width * paintedAfterMenu.height >
          paintedWithMenu.width * paintedWithMenu.height,
      };

        // A popup is DOM, and unlike the native page it can simply be layered — so it has to be,
        // because the settings sheet dims the workspace with a fixed backdrop on its own rung.
        // Opened from the session bar over that backdrop the menu only stays usable if the popup
        // rung sits above the modal rung, so the hit test at its centre must land on the menu
        // rather than on the backdrop drawn over everything behind it.
        browser.popupOverModal = (await win.webContents.executeJavaScript(`(async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const z = (el) => (el ? Number(getComputedStyle(el).zIndex) : NaN);
          const gear = document.getElementById('open-settings');
          const button = document.getElementById('workspace-btn');
          const modal = document.getElementById('settings-modal');
          if (!gear || !button || !modal) return { missing: true };
          gear.click();
          await wait(160);
          button.click();
          await wait(160);
          const menu = document.getElementById('workspace-menu');
          const box = menu ? menu.getBoundingClientRect() : null;
          const hit = box
            ? document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
            : null;
          const out = {
            open: !!menu && !modal.classList.contains('hidden'),
            menuZ: z(menu),
            modalZ: z(modal),
            hitMenu: !!menu && !!hit && (hit === menu || menu.contains(hit)),
          };
          // Leave the app as it was found: menu closed, sheet closed.
          button.click();
          await wait(120);
          gear.click();
          await wait(160);
          out.menuClosed = !document.getElementById('workspace-menu');
          out.modalClosed = modal.classList.contains('hidden');
          return out;
        })()`)) as {
          open: boolean;
          menuZ: number;
          modalZ: number;
          hitMenu: boolean;
          menuClosed: boolean;
          modalClosed: boolean;
        };

      // One panel, no band over the chat: with the split off an open page *is* the Browser tab,
      // so leaving that tab must take the page off screen — the reserved rectangle empties and
      // the native view detaches with it — instead of folding it down over the conversation,
      // which is what the dock used to do.
      const unsplitTab = await (async () => {
        const read = (js: string): Promise<Record<string, unknown>> =>
          win.webContents.executeJavaScript(js) as Promise<Record<string, unknown>>;
        const leave = await read(`(async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const workspace = document.querySelector('.workspace');
          const dock = document.getElementById('browser-dock');
          const split = document.getElementById('toggle-split');
          // The label inside a tab is the clickable part; the tab itself is only a container.
          const tabOf = (id) => document.querySelector('.view-tab[data-tab="' + id + '"] .view-tab-label');
          if (!workspace || !dock || !split) return { missing: true };
          if (workspace.classList.contains('split')) { split.click(); await wait(250); }
          tabOf('browser')?.click();
          await wait(300);
          const onPage = {
            browserView: workspace.classList.contains('view-browser'),
            dockHeight: Math.round(dock.getBoundingClientRect().height),
          };
          tabOf('chat')?.click();
          await wait(400);
          return {
            onPage,
            onChat: {
              chatView: workspace.classList.contains('view-chat'),
              dockHeight: Math.round(dock.getBoundingClientRect().height),
              dockShown: getComputedStyle(dock).display !== 'none',
              transcript: Math.round(
                document.getElementById('transcript')?.getBoundingClientRect().height ?? -1,
              ),
            },
          };
        })()`);
        // Read while the chat is still the view on screen: a page painted over it shows here.
        await new Promise((r) => setTimeout(r, 300));
        const paintedOnChat = dockHost.boundsNow();
        const back = await read(`(async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const workspace = document.querySelector('.workspace');
          const dock = document.getElementById('browser-dock');
          const tabOf = (id) => document.querySelector('.view-tab[data-tab="' + id + '"] .view-tab-label');
          tabOf('browser')?.click();
          await wait(400);

          return {
            browserView: workspace.classList.contains('view-browser'),
            dockHeight: Math.round(dock?.getBoundingClientRect().height ?? -1),
          };
        })()`);
        return {
          ...leave,
          paintedOnChat: { width: paintedOnChat.width, height: paintedOnChat.height },
          back,
        };
      })();
      browser.unsplitTab = unsplitTab;

      // The agent opening a page is the split's own use case, so an arriving page wins over the
      // layout the user left behind — while a tab opened into a dock that is already up does not.
      // Two phases on purpose: the page arrives into a folded-away split (the split comes back
      // beside the chat), then a second tab arrives into that same single panel and nothing moves.
      const agentReveal = await (async () => {
        const read = (js: string): Promise<Record<string, unknown>> =>
          win.webContents.executeJavaScript(js) as Promise<Record<string, unknown>>;
        const shot = () =>
          read(
            `(async () => {
              const workspace = document.querySelector('.workspace');
              const split = document.getElementById('toggle-split');
              const dock = document.getElementById('browser-dock');
              const chat = document.getElementById('transcript');
              const d = dock?.getBoundingClientRect();
              const c = chat?.getBoundingClientRect();
              return {
                splitOn: workspace?.classList.contains('split') ?? false,
                chatView: workspace?.classList.contains('view-chat') ?? false,
                browserView: workspace?.classList.contains('view-browser') ?? false,
                pressed: split?.getAttribute('aria-pressed') ?? '',
                dockShown: dock ? getComputedStyle(dock).display !== 'none' : false,
                dockLeft: Math.round(d?.left ?? -1),
                dockWidth: Math.round(d?.width ?? -1),
                dockHeight: Math.round(d?.height ?? -1),
                chatRight: Math.round(c?.right ?? -1),
                chatWidth: Math.round(c?.width ?? -1),
                chatHeight: Math.round(c?.height ?? -1),
              };
            })()`,
          );
        // Fold the split away first: the question is whether an arriving page brings it back.
        const before = await read(`(async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const workspace = document.querySelector('.workspace');
          const split = document.getElementById('toggle-split');
          if (!workspace || !split) return { missing: true };
          document.querySelector('.view-tab[data-tab="chat"] .view-tab-label')?.click();
          await wait(200);
          if (workspace.classList.contains('split')) {
            split.click();
            await wait(300);
          }
          return { splitOn: workspace.classList.contains('split'), chatView: workspace.classList.contains('view-chat') };
        })()`);
        // Nothing on screen, so this open is an arrival rather than a re-show of what is there.
        dockHost.hide();
        await new Promise((r) => setTimeout(r, 250));
        const opened = await dockHost.exec({ action: 'open', url: 'about:blank' });
        await new Promise((r) => setTimeout(r, 900));
        const after = await shot();
        const painted = dockHost.boundsNow();
        const origin = dockHost.state().revealedBy ?? null;
        // Phase two: a second tab into the dock that is already up. Single panel stays single.
        const folded = await read(`(async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          document.getElementById('toggle-split')?.click();
          await wait(400);
          const workspace = document.querySelector('.workspace');
          return {
            splitOn: workspace?.classList.contains('split') ?? false,
            browserView: workspace?.classList.contains('view-browser') ?? false,
          };
        })()`);
        const retabOpened = await dockHost.exec({ action: 'open', url: 'about:blank' });
        await new Promise((r) => setTimeout(r, 900));
        const retab = await shot();
        const retabPainted = dockHost.boundsNow();
        const retabOrigin = dockHost.state().revealedBy ?? null;
        return {
          before,
          origin,
          opened: opened.ok,
          after,
          painted: { x: painted.x, y: painted.y, width: painted.width, height: painted.height },
          folded,
          retabOpened: retabOpened.ok,
          retabOrigin,
          retab,
          retabPainted: {
            x: retabPainted.x,
            y: retabPainted.y,
            width: retabPainted.width,
            height: retabPainted.height,
          },
        };
      })();
      browser.agentReveal = agentReveal;

      // Tucking the sheet away gives the page its full width back. The strip is borrowed while
      // the sheet is out, never reserved: a tucked panel stands off the window edge, so nothing
      // of the page is under it and nothing of the page may be given up for it.
      const tuckStep = (await win.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const app = document.getElementById('app');
        const pin = document.getElementById('panel-pin');
        const reveal = document.getElementById('reveal-panel');
        const round = (r) => (r ? {
          x: Math.round(r.left), y: Math.round(r.top),
          width: Math.round(r.width), height: Math.round(r.height),
        } : null);
        if (!app || !pin || !reveal) return { missing: true };
        if (!app.classList.contains('panel-float')) pin.click();
        await wait(120);
        if (!app.classList.contains('panel-hidden')) {
          document.querySelector('.workspace')
            ?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        }
        await wait(700);
        return {
          floating: app.classList.contains('panel-float'),
          tucked: app.classList.contains('panel-hidden'),
          sheet: round(document.getElementById('panel')?.getBoundingClientRect()),
          surface: round(document.querySelector('.browser-surface')?.getBoundingClientRect()),
        };
      })()`)) as {
        missing?: boolean;
        floating?: boolean;
        tucked?: boolean;
        sheet?: Rect | null;
        surface?: Rect | null;
      };
      // A collapsed column's handle is renderer chrome, drawn by the page's own DOM: the page
      // has to stop in front of it, or a click on the handle drives the page instead.
      const paintedTucked = dockHost.boundsNow();
      const HANDLE_STRIP_MAX = 24;
      const handleRect = (await win.webContents.executeJavaScript(`(() => {
        const el = document.querySelector('.reveal-panel');
        if (!el || el.hasAttribute('hidden')) return null;
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) return null;
        return { x: Math.round(r.left), y: Math.round(r.top),
                 width: Math.round(r.width), height: Math.round(r.height) };
      })()`)) as { x: number; y: number; width: number; height: number } | null;
      const handleClear = handleRect
        ? paintedTucked.x + paintedTucked.width <= handleRect.x + 1
        : null;
      browser.sheetTucked = {
        floating: tuckStep.floating === true,
        tucked: tuckStep.tucked === true,
        sheet: tuckStep.sheet ?? null,
        surface: tuckStep.surface ?? null,
        painted: paintedTucked,
        handle: handleRect,
        handleClear,
        // Pixels of the page given up for a panel nobody can see.
        reserved: tuckStep.surface ? tuckStep.surface.width - paintedTucked.width : null,
        ok:
          tuckStep.floating === true &&
          tuckStep.tucked === true &&
          !!tuckStep.surface &&
          tuckStep.surface.width > 0 &&
          tuckStep.surface.width - paintedTucked.width >= 0 &&
          // The handle strip is the only width a tucked panel may keep: it is the way back.
          tuckStep.surface.width - paintedTucked.width <= HANDLE_STRIP_MAX &&
          handleClear !== false &&
          Math.abs(tuckStep.surface.x - paintedTucked.x) <= 2,
      };

      // The way back: the handle is clicked and the sheet slides out from under the page. That
      // rectangle has to be given up from a report made while the sheet was still away — the
      // sheet neither moves nor resizes the surface, so a watcher that compares the surface
      // alone never reports again and leaves the page painted over the panel.
      const revealStep = (await win.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const app = document.getElementById('app');
        const reveal = document.getElementById('reveal-panel');
        const round = (r) => (r ? {
          x: Math.round(r.left), y: Math.round(r.top),
          width: Math.round(r.width), height: Math.round(r.height),
        } : null);
        if (!app || !reveal || reveal.hasAttribute('hidden')) return { missing: true };
        const tucked = app.classList.contains('panel-hidden');
        reveal.click();
        await wait(700);
        return {
          tucked,
          floating: app.classList.contains('panel-float'),
          hidden: app.classList.contains('panel-hidden'),
          sheet: round(document.getElementById('panel')?.getBoundingClientRect()),
          surface: round(document.querySelector('.browser-surface')?.getBoundingClientRect()),
        };
      })()`)) as {
        missing?: boolean;
        tucked?: boolean;
        floating?: boolean;
        hidden?: boolean;
        sheet?: Rect | null;
        surface?: Rect | null;
      };
      const paintedRevealed = dockHost.boundsNow();
      browser.sheetReveal = {
        tucked: revealStep.tucked === true,
        floating: revealStep.floating === true,
        open: revealStep.hidden === false,
        sheet: revealStep.sheet ?? null,
        surface: revealStep.surface ?? null,
        painted: paintedRevealed,
        // The sheet is over the surface again, and the page stopped short of it instead of
        // being painted over the panel.
        overlapsSurface: overlapOf(revealStep.surface, revealStep.sheet) > 0,
        ok:
          revealStep.tucked === true &&
          revealStep.floating === true &&
          revealStep.hidden === false &&
          overlapOf(revealStep.surface, revealStep.sheet) > 0 &&
          overlapOf(paintedRevealed, revealStep.sheet) === 0 &&
          (paintedRevealed.width === 0 || paintedRevealed.width >= 200),
      };

      // Back to a pinned, visible panel for whatever runs next.
      await win.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const app = document.getElementById('app');
        const pin = document.getElementById('panel-pin');
        const reveal = document.getElementById('reveal-panel');
        if (pin && app?.classList.contains('panel-float')) pin.click();
        await wait(150);
        if (reveal && app?.classList.contains('panel-hidden')) reveal.click();
        await wait(200);
        return true;
      })()`);

      // The same two cases for a live slate page, driven straight at the host: that is the half
      // which decides where the view is painted, and the renderer half is the shared rectangle
      // watcher the dock gate above already exercises. The page cannot stay attached here — the
      // renderer takes down a live page no tab holds, which is why the samples below read
      // `attached: false` — so this asserts the rectangle contract instead: a moved rectangle is
      // followed, a zero one takes the view off the window, and the real rectangle is kept so
      // the page returns to it. Attachment itself is the live-slate probe above.
      const slateHost = ctx.slateLiveHost();
      if (!slateHost || !smokeSlateRoot) {
        slateLiveBounds = { skipped: true };
      } else {
        const base = { x: 60, y: 180, width: 420, height: 320 };
        await slateHost.run({
          kind: 'show',
          sessionId: 'smoke-live',
          id: 'smoke-demo',
          cwd: smokeSlateRoot,
          bounds: base,
        });
        const shown = slateHost.getState();
        const atBase = slateHost.boundsNow();
        // A pure move: the same size, pushed down like a panel opening above the pane.
        await slateHost.run({ kind: 'bounds', bounds: { ...base, y: base.y + 120 } });
        const moved = slateHost.boundsNow();
        // What the watcher sends while a dialog covers the pane: a zero rectangle.
        await slateHost.run({ kind: 'bounds', bounds: { x: 0, y: 0, width: 0, height: 0 } });
        const covered = slateHost.boundsNow();
        await slateHost.run({ kind: 'bounds', bounds: base });
        const restored = slateHost.boundsNow();
        slateHost.hide();
        slateLiveBounds = {
          base: atBase,
          state: shown,
          moved,
          covered,
          restored,
          // The size never changed, so only a rectangle watch can follow the move.
          movedTracked: moved.y === base.y + 120 && moved.height === base.height,
          // A zero rectangle is the renderer's "an overlay covers the pane" signal, and the host
          // answers it by taking the view off the window.
          coveredStandsDown: covered.covered === true && covered.attached === false,
          // The real rectangle is kept while covered, so the page returns where it was.
          restoredTracked:
            restored.covered === false &&
            restored.y === base.y &&
            restored.height === base.height,
        };
      }

      // Window controls: minimize must collapse the dock (and report no area, so the page
      // view detaches), maximize must grow it into the column, close must remove the tabs.
      const controls = (await win.webContents.executeJavaScript(
        `(async () => {
          const el = document.getElementById('browser-dock');
          if (!el) return { dock: false };
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const pick = (label) => Array.from(el.querySelectorAll('.browser-window-btn'))
            .find((b) => (b.getAttribute('aria-label') || '').startsWith(label));
          const box = (sel) => {
            const node = sel ? el.querySelector(sel) : el;
            const r = node ? node.getBoundingClientRect() : null;
            return r ? Math.round(r.height) : -1;
          };
          const state = (extra) => ({
            height: box(null),
            surface: box('.browser-surface'),
            minimized: el.classList.contains('minimized'),
            maximized: el.classList.contains('maximized'),
            hidden: el.classList.contains('hidden'),
            tabs: el.querySelectorAll('.browser-tab').length,
            // The prompt must survive a maximised dock: it keeps its height and ends above
            // the dock, so the native page view can never cover it.
            composer: (() => {
              const form = document.querySelector('.composer');
              if (!form) return { present: false };
              const r = form.getBoundingClientRect();
              return {
                present: true,
                top: Math.round(r.top),
                bottom: Math.round(r.bottom),
                height: Math.round(r.height),
                viewport: Math.round(window.innerHeight),
                // The dock sits *above* the prompt, so overlap — not order — is the thing
                // to catch: a native page view over the composer is what hid it.
                visible:
                  Math.round(r.top) >= 0 && Math.round(r.bottom) <= Math.round(window.innerHeight) + 1,
                overlapsDock:
                  r.bottom > el.getBoundingClientRect().top + 1 &&
                  r.top < el.getBoundingClientRect().bottom - 1,
              };
            })(),
            ...extra,
          });

          const before = state({ buttons: el.querySelectorAll('.browser-window-btn').length });
          pick('Minimize')?.click();
          await wait(350);
          const minimized = state();
          pick('Restore')?.click();
          await wait(350);
          const restored = state();
          pick('Maximize')?.click();
          await wait(350);
          const maximized = state();
          // The main-area Browser tab is the same page view: activating it fills the column
          // with the page while the composer keeps its place below, and leaving it restores.
          const tabOf = (id) => document.querySelector('.view-tab[data-tab="' + id + '"]');
          tabOf('browser')?.querySelector('.view-tab-label')?.click();
          await wait(350);
          const tabActivated = state({
            offered: Boolean(tabOf('browser')),
            active: Boolean(tabOf('browser')?.classList.contains('active')),
            transcriptHidden:
              (document.querySelector('.transcript')?.getBoundingClientRect().height ?? 0) === 0,
          });
          tabOf('chat')?.querySelector('.view-tab-label')?.click();
          await wait(350);
          const tabClosed = state({ active: Boolean(tabOf('chat')?.classList.contains('active')) });
          pick('Restore')?.click();
          await wait(350);
          const unmaximized = state();
          pick('Close')?.click();
          await wait(500);
          const closed = state();
          return { before, minimized, restored, maximized, tabActivated, tabClosed, unmaximized, closed };
        })()`,
      )) as Record<string, unknown>;

      browser = { ...browser, controls, afterControls: { visible: browserHost.state().visible, tabs: browserHost.state().tabs.length } };

      // Silent drive: showing the dock must not be a side effect of driving it. Re-open a page,
      // collapse the dock the way the ✕ does, then keep driving — `visible` stays false and
      // every action still works, because the ones that need a compositor surface are run
      // against a hidden holder window instead of the (collapsed) dock.
      const silent = await (async () => {
        const reopened = await browserHost.exec({ action: 'open', url: 'about:blank' });
        browserHost.command({ kind: 'close' });
        await new Promise((resolve) => setTimeout(resolve, 400));
        const navigated = await browserHost.exec({ action: 'navigate', url: 'about:blank' });
        const scrolled = await browserHost.exec({ action: 'scroll', deltaY: 200 });
        const shot = await browserHost.exec({ action: 'screenshot' });
        const after = browserHost.state();
        return {
          reopened: reopened.ok,
          collapsed: after.visible === false,
          navigated: navigated.ok,
          offscreen: scrolled.ok && shot.ok,
          screenshotBytes: shot.screenshot?.dataBase64.length ?? 0,
          tabs: after.tabs.length,
          error: navigated.error ?? scrolled.error ?? shot.error,
        };
      })();
      // Downloads are the one path by which a page writes to the real machine, so the smoke
      // drives a real one: a loopback server answers with `Content-Disposition: attachment`,
      // the sandboxed session turns that into `will-download`, and the file must land in
      // `<workspace>/Downloads` and nowhere else — no prompt, no overwrite of an earlier
      // saving, and no workspace meaning no write at all. The workspace is swapped for a
      // throwaway folder so the run never touches the user's own.
      const download = await (async () => {
        const host = browserHost!;
        const root = await mkdtemp(join(tmpdir(), 'beecode-smoke-dl-'));
        const downloads = join(root, 'Downloads');
        const previous = workspaceRef.value;
        const server = createServer((_request, response) => {
          response.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-disposition': 'attachment; filename="smoke download.txt"',
          });
          response.end('beeCode download');
        });
        const settle = async (
          wanted: (info: NonNullable<BrowserState['lastDownload']>) => boolean,
        ): Promise<BrowserState['lastDownload']> => {
          for (let i = 0; i < 80; i += 1) {
            const info = host.state().lastDownload;
            if (info && wanted(info)) return info;
            await new Promise((done) => setTimeout(done, 100));
          }
          return host.state().lastDownload;
        };
        try {
          await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
          const address = server.address();
          const port = typeof address === 'object' && address ? address.port : 0;
          const url = `http://127.0.0.1:${port}/file.txt`;
          workspaceRef.value = root;
          await host.exec({ action: 'open', url });
          const first = await settle((info) => info.state === 'completed');
          const savedPath = first?.path ?? '';
          const inside = Boolean(savedPath) && !relative(downloads, savedPath).startsWith('..');
          const content = inside ? await readFile(savedPath, 'utf8') : '';

          // The same page saving twice must not overwrite the first file.
          await host.exec({ action: 'open', url });
          const second = await settle(
            (info) => info.state === 'completed' && info.path !== savedPath,
          );

          // With no workspace there is nowhere allowed to write, so the download is refused.
          workspaceRef.value = '';
          await host.exec({ action: 'open', url });
          const refused = await settle((info) => info.state === 'refused');

          // A tab belongs to the workspace it was opened from. An agent working in a second
          // workspace gets its own tab set — never painted, never listed for the first one — and
          // its own download folder; a tab id of the other workspace is not merely hidden but
          // refused, so nothing can be driven across the boundary.
          workspaceRef.value = root;
          const home = await host.exec({ action: 'open', url: 'about:blank' });
          const otherWs = await mkdtemp(join(tmpdir(), 'beecode-browser-ws-'));
          const otherDownloads = join(otherWs, 'Downloads');
          // A page URL, not the download: a download aborts its navigation (ERR_FAILED), which
          // would leave no state to inspect. The download follows as a navigation of that tab.
          const foreign = await host.exec({ action: 'open', url: 'about:blank', workspace: otherWs });
          await host.exec({ action: 'navigate', url, workspace: otherWs });
          const landed = await settle(
            (info) => info.state === 'completed' && (info.path ?? '').startsWith(otherWs),
          );
          const shown = host.state();
          const stolen = await host.exec({
            action: 'snapshot',
            tabId: home.tabId,
            workspace: otherWs,
          });
          const isolation = {
            // Relative, not absolute: earlier probes leave tabs in more than one set, so what
            // matters is that the foreign open left the home set untouched, landed in a fresh
            // set of exactly one tab, and showed up in the "other workspaces" tally.
            separateSets:
              foreign.state?.tabs.length === 1 &&
              shown.tabs.length === (home.state?.tabs.length ?? -1),
            homeTabHidden: shown.tabs.every((tab) => tab.id !== foreign.tabId),
            otherTabs: shown.otherTabs ?? 0,
            // The dock has to see the foreign set as a reachable entry, named after its folder.
            parkedOffered:
              shown.parked?.some((set) => set.tabs.some((tab) => tab.id === foreign.tabId)) === true &&
              shown.parked?.some((set) => set.workspace === otherWs && set.label !== '') === true,
            // Aiming at the parked tab from the home workspace must not steal it: the aim waits for the
            // switch, so the home set keeps the tab it had on screen.
            parkedDeferred: (() => {
              const before = shown.activeTabId;
              host.command({ kind: 'activate-tab', tabId: foreign.tabId ?? '', workspace: otherWs });
              const after = host.state();
              return after.activeTabId === before && after.tabs.every((tab) => tab.id !== foreign.tabId);
            })(),
            foreignCounted: shown.otherTabs === (home.state?.otherTabs ?? -1) + 1,
            homeTabs: home.state?.tabs.length ?? null,
            foreignTabs: foreign.state?.tabs.length ?? null,
            shownTabs: shown.tabs.length,
            separateDownload:
              Boolean(landed?.path) &&
              !relative(otherDownloads, landed?.path ?? '').startsWith('..'),
            refusedForeignTab: stolen.ok === false,
          };
          await rm(otherWs, { recursive: true, force: true });

          return {
            state: first?.state ?? 'none',
            savedPath,
            inside,
            content,
            distinct: Boolean(second?.path) && second?.path !== savedPath,
            refused: refused?.state === 'refused',
            isolation,
            files: await readdir(downloads).catch(() => [] as string[]),
          };
        } finally {
          workspaceRef.value = previous;
          await new Promise<void>((done) => server.close(() => done()));
          await rm(root, { recursive: true, force: true });
        }
      })();
      browser = { ...browser, silent, download };
    }
  } catch (err) {
    browser = { error: (err as Error).message };
  }

  const health = supervisor.status === 'ready' ? await supervisor.request('service.health', {}) : undefined;
  // Checked before the report is written: a run may not have changed anything outside
  // its own throwaway dirs. Each guarded directory was hashed before it started.
  const isolation = smokeRunProblems(run);
  const result = {
    smoke: true,
    serviceReady,
    supervisor: supervisor.status,
    tools: health?.tools,
    driver: health?.desktopDriver,
    windowLoaded: loaded,
    browser,
    slateLiveBounds,
    dom,
    isolation: {
      home: run.home,
      workspace: run.workspace,
      temp: run.temp !== null,
      problems: isolation,
    },
  };
  // A GUI-subsystem process on Windows may have no console attached, in which case
  // process.stdout.write goes nowhere. The report is therefore also written to disk so
  // `npm run smoke` can always show it.
  const reportPath = join(process.cwd(), '.local', 'dist-test', 'smoke-report.json');
  await mkdir(dirname(reportPath), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);

  ctx.setQuitting();
  browserHost?.dispose();
  terminal.dispose();
  await supervisor.stop();
  // Whatever happened above, the throwaway home and workspace go: a run that failed used
  // to leave its smoke slates behind in the workspace it wrote them into.
  removeSmokeRun(run);
  return serviceReady && loaded && dom.bridge === true && isolation.length === 0 ? 0 : 1;
}
