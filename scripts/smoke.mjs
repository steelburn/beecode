// Launch the app in --smoke mode and assert it actually boots.
//
// Several quirks are handled here, all of them things an IDE/agent shell injects:
//   - ELECTRON_RUN_AS_NODE turns Electron into plain Node.
//   - VS Code's node compile cache makes Chromium child processes abort inside V8 with
//     EXCEPTION_BREAKPOINT before the app starts (cache written by a different V8 build).
//   - ELECTRON_NO_ATTACH_CONSOLE swallows the child's stdout, i.e. the report.
//   - the app takes a single-instance lock, so a beeCode instance the user already has
//     open would make this child quit before it checks anything — hence a private
//     --user-data-dir.
// The Electron binary is also invoked directly instead of through a shell shim.
// The run is time-boxed and killed as a tree: a probe that never finishes must not leave
// an Electron process (and whatever it put on screen) behind for the user to clean up.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const exe = join(
  root,
  'node_modules',
  'electron',
  'dist',
  process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron',
);

if (!existsSync(exe)) {
  console.error(`[smoke] electron binary not found at ${exe} — run "npm install" first`);
  process.exit(1);
}

const env = { ...process.env };
for (const key of [
  'ELECTRON_RUN_AS_NODE',
  'VSCODE_NODE_COMPILE_CACHE_ROOT',
  'VSCODE_NODE_COMPILE_CACHE_KIND',
  'CHROME_CRASHPAD_PIPE_NAME',
  'ELECTRON_NO_ATTACH_CONSOLE',
]) {
  delete env[key];
}

const userDataDir = join(root, 'dist-test', 'smoke-user-data');
const reportPath = join(root, 'dist-test', 'smoke-report.json');
rmSync(reportPath, { force: true });

const SMOKE_TIMEOUT_MS = 240_000;

/** Kill the child and everything it started: the gpu, renderer and utility processes are
 *  not reachable from the node child handle. */
function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}

const child = spawn(exe, ['.', '--smoke', `--user-data-dir=${userDataDir}`], {
  env,
  cwd: root,
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let stderr = '';
child.stderr.on('data', (chunk) => {
  stderr += chunk.toString('utf8');
});
const timer = setTimeout(() => {
  console.error(`[smoke] no exit after ${SMOKE_TIMEOUT_MS / 1000}s — killing the run`);
  killTree(child.pid);
}, SMOKE_TIMEOUT_MS);
const status = await new Promise((done) => {
  child.on('error', (error) => {
    console.error(`[smoke] could not start ${exe}: ${error.message}`);
    done(null);
  });
  child.on('exit', (code) => done(code));
});
clearTimeout(timer);
if (stderr) process.stderr.write(stderr);

// The child also writes its report to disk: a consoleless parent gets nothing from stdio,
// and that report is the whole point of the run.
if (!existsSync(reportPath)) {
  console.error(`[smoke] no report written (child exit ${status ?? 'null'})`);
  process.exit(1);
}

const report = JSON.parse(readFileSync(reportPath, 'utf8'));
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);

const rendered = report.dom?.markdown ?? {};
const markdownOk =
  rendered.headings >= 1 && rendered.listItems >= 3 && rendered.tableRows >= 1 && rendered.charts === 1;

// The right column keeps the three session surfaces. Settings, Permissions, MCP & skills
// and the scheduler live in the settings dialog and the terminal in the drawer, so a
// regression that puts them back into the strip is caught here.
const panelTabs = report.dom?.panelTabs ?? {};
// The slate probe seeds one slate with two versions in the workspace: the RPC list and read
// must agree with it, and the panel that lists slates must open.
const slates = report.dom?.slates ?? {};

// A *live* slate is a real page: it must attach under its own allowlist on the slate scheme,
// detach on demand, and a slate without consent must be refused instead of rendering blank.
const liveSlate = report.dom?.slateLive ?? {};
const liveSlateOk =
  liveSlate.attached === true &&
  // A load that failed publishes a second state AFTER the optimistic one; smoke used to
  // read the first and call an unroutable slate:// URL attached.
  liveSlate.loadError === '' &&
  liveSlate.states >= 1 &&
  liveSlate.scheme === 'slate' &&
  liveSlate.version === 1 &&
  Array.isArray(liveSlate.origins) &&
  liveSlate.origins.includes('https://api.example.com') &&
  liveSlate.hidden === true &&
  typeof liveSlate.refused === 'string' &&
  liveSlate.refused.length > 0;
const slatesOk =
  slates.listed === 1 &&
  slates.title === 'Smoke slate' &&
  slates.versions === 2 &&
  slates.current === 2 &&
  typeof slates.content === 'string' &&
  slates.content.includes('Second version') &&
  slates.panelTab === true &&
  slates.panelSection === true &&
  // v1 -> v2 of the seeded slate changes one line, so the diff must show exactly that.
  slates.diffAdded === 1 &&
  slates.diffRemoved === 1 &&
  slates.diffHunks === 1 &&
  slates.diffIdentical === false;

const settings = report.dom?.settings ?? {};
const generalSwitches = settings.switches ?? {};
// Settings → General is one long scrolled form of custom chip switches: the checkbox behind
// each one is hidden, so the `on` class is the entire visible state. A switch that only paints
// on the next rebuild reads as broken, which is exactly how it shipped once — click has to
// flip the chip now, the section has to say it is dirty, and a Save has to stay in reach at
// the bottom of the form.
const settingsOk =
  settings.opener === true &&
  settings.dialog === true &&
  settings.hasSave === true &&
  generalSwitches.found === true &&
  generalSwitches.flipped === true &&
  generalSwitches.noted === true &&
  generalSwitches.restored === true &&
  (generalSwitches.saveButtons ?? 0) >= 2;

const panelTabsOk =
  panelTabs.count === 4 &&
  JSON.stringify(panelTabs.panels) ===
    JSON.stringify(['subagents', 'activity', 'slates', 'explorer']) &&
  panelTabs.dialog === true &&
  panelTabs.drawer === true;

// The per-tool switches are a settings section too: every registered tool is listed with
// a checkbox, so a broken catalogue or a renderer that drops rows fails here.
const tools = report.dom?.tools ?? {};
const toolsOk =
  tools.dialog === true &&
  tools.navLabel === 'Tools' &&
  (tools.rows ?? 0) > 20 &&
  tools.rows === tools.checkboxes &&
  tools.described === true &&
  tools.on > 0 &&
  tools.on <= tools.rows;

// Permissions is a settings section now: the policy cards come from the service, the
// side panel keeps only the session surfaces.
const permissions = report.dom?.permissions ?? {};
const permissionsOk =
  permissions.dialog === true &&
  // The cards are titled for the decision the user makes, not for the policy fields behind
  // them, so a rewrite that drops a card (or reverts to jargon) fails here.
  (permissions.headings ?? []).includes('Apps beeCode may use') &&
  (permissions.headings ?? []).includes('Terminal commands') &&
  (permissions.headings ?? []).includes('Files and folders') &&
  // The add-app form is a picker, not three empty text boxes: an installed-app list, a
  // browse escape hatch for advanced users, and the raw fields behind a disclosure.
  permissions.addApp?.select === true &&
  // The Start Menu scan reaches the picker asynchronously: `settled` means the probe
  // waited for it, and `apps` counts real entries (the "Choose an app…" row excluded).
  // Without both, a snapshot of the loading placeholder would pass as a working picker.
  permissions.addApp?.settled === true &&
  permissions.addApp?.apps > 0 &&
  permissions.addApp?.firstOption === 'Choose an app…' &&
  permissions.addApp?.browse === true &&
  permissions.addApp?.advanced === true &&
  // The mode selector must read as a decision, not as prompt vocabulary.
  ['Ask first', 'Plan only', 'Work on it', 'Hands off'].every((label) =>
    (permissions.modeOptions ?? []).includes(label),
  );

// The MCP & skills section of the settings dialog must render from the service.
const integrations = report.dom?.integrations ?? {};
const integrationsOk =
  integrations.dialog === true &&
  (integrations.headings ?? []).includes('MCP servers') &&
  (integrations.headings ?? []).includes('Plugins') &&
  (integrations.headings ?? []).includes('Skills');

// Every bundled plugin must reach the Plugins card as a row with its source badge, so a
// starter that fails to load fails the smoke run instead of only the service log.
const builtinBadges = (integrations.badges ?? []).filter((badge) => badge === 'builtin').length;
const pluginsOk =
  builtinBadges >= 3 &&
  // Installing a plugin is one step from the card: the drop zone is there, with both pickers,
  // so a regression that drops it fails here instead of only in the UI.
  integrations.pluginDrop === true &&
  integrations.pluginDropButtons === 2 &&
  // Deleting a skill is a per-row control, and the skills of the smoke home do load, so a
  // missing remove button means the card lost it — or boot stopped loading skills again.
  integrations.skillRemoves >= 1;

// The prompt must survive a maximised dock: the composer keeps its full height inside the
// window and the dock never covers it (the dock is what the page view is painted into).
const composerOf = (phase) => report.browser?.controls?.[phase]?.composer ?? {};
const composerVisibleOk = (composer) =>
  composer.present === true &&
  (composer.height ?? 0) > 0 &&
  composer.visible === true &&
  composer.overlapsDock === false;
const composerOk =
  composerVisibleOk(composerOf('before')) &&
  composerVisibleOk(composerOf('maximized')) &&
  composerVisibleOk(composerOf('unmaximized'));

// Attach and Send are icons inside the input box, not labelled buttons on an extra row.
const composerUi = report.dom?.composerUi ?? {};
const composerUiOk =
  composerUi.iconOnly === true &&
  composerUi.insideBox === true &&
  composerUi.labelled === true &&
  Array.isArray(composerUi.ids) &&
  composerUi.ids.includes('attach') &&
  composerUi.ids.includes('send');

// Driving the browser must not force the dock on screen: after an explicit open and a
// collapse, the dock stays hidden and every action still works: the surface-bound ones (mouse,
// wheel, capture) are run against the hidden holder window instead of the collapsed dock.
// Downloads are the one path by which a page writes to the real machine, so the smoke
// drives a real one: a loopback server answers with an attachment, the sandboxed session
// turns that into `will-download`, and the file must land inside `<workspace>/Downloads`.
// A silent overwrite of the first save, or a write with no workspace at all, fails here.
const download = report.browser?.download ?? {};
const downloadFiles = download.files ?? [];
const downloadOk =
  download.state === 'completed' &&
  download.inside === true &&
  download.content === 'beeCode download' &&
  download.distinct === true &&
  download.refused === true &&
  downloadFiles.length === 2 &&
  downloadFiles.filter((name) => / \(1\)/.test(name)).length === 1;

const silent = report.browser?.silent ?? {};
const silentOk =
  silent.reopened === true &&
  silent.collapsed === true &&
  silent.navigated === true &&
  silent.offscreen === true &&
  (silent.screenshotBytes ?? 0) > 0;

// Files panel view modes (Markdown/HTML rendered vs source) and the workspace terminal
// must work through the real UI, not just exist as code.
const preview = report.dom?.preview ?? {};
// A rendered HTML file must live in its own shadow root: its markup and its stylesheet
// belong inside that root, never in the app document. Only gated when the workspace has an
// HTML file at all, since the list is whatever the working directory contains.
const htmlPreviewOk =
  !preview.html ||
  (preview.htmlRendered === true &&
    preview.htmlScriptStripped === true &&
    preview.htmlStylesIsolated === true);
// The knowledge shelf is attached, copied into, extended, browsed and detached through the
// Files panel; once detached the path must be outside the readable roots again.
const knowledge = report.dom?.knowledge ?? {};
const knowledgeOk =
  knowledge.attached === true &&
  knowledge.label === 'Smoke shelf' &&
  knowledge.starred === true &&
  knowledge.copied === true &&
  knowledge.typed === 'notes' &&
  knowledge.subfolder === true &&
  knowledge.browsed === true &&
  knowledge.detached === true &&
  knowledge.refused === true;

const previewOk =
  preview.tab === true &&
  preview.listing === true &&
  preview.markdownRendered === true &&
  preview.toggle === true &&
  preview.markdownSource === true &&
  htmlPreviewOk;

// Main-area tabs: a rendered document opens in the column as a tab, the theme toggle
// restates only the document surface, and the browser tab fills the column with the composer
// still clear underneath. The document's own live bar is present for that page — with a Run
// button and no consent switch, because a plain file's grant lasts only as long as the run —
// and the page itself is not attached until the button is pressed.
const mainArea = report.dom?.mainArea ?? {};
const mainAreaOk =
  mainArea.strip === true &&
  mainArea.pane === true &&
  mainArea.rendered === true &&
  mainArea.isolated === true &&
  mainArea.docActions === 0 &&
  mainArea.docLiveBar === 1 &&
  mainArea.docLiveRun === 1 &&
  mainArea.docLiveConsent === 0 &&
  mainArea.transcriptHidden === true &&
  mainArea.composerVisible === true &&
  mainArea.light === true &&
  mainArea.themeFlipped === true &&
  mainArea.chromeUnchanged === true &&
  mainArea.backToChat === true &&
  mainArea.closed === true;

const browserTab = report.browser?.controls?.tabActivated ?? {};
const browserTabOk =
  browserTab.offered === true &&
  browserTab.active === true &&
  browserTab.transcriptHidden === true &&
  report.browser?.controls?.tabClosed?.active === true;

// The session rail rolls sessions up per workspace: two sample folders have to produce two
// headers, only the open workspace expanded, and the label/count of each header filled in.
// A sample fork among them has to render as a thread directly under its parent, and its fork
// button has to draw the branch glyph rather than a placeholder character.
const rail = report.dom?.rail ?? {};
const railOk =
  rail.groups === 2 &&
  rail.headers === 2 &&
  rail.currentHeaders === 1 &&
  rail.labels === 2 &&
  rail.expandedItems === 3 &&
  rail.forks === 1 &&
  rail.forkAfterParent === 1 &&
  rail.forkIcons === rail.expandedItems &&
  rail.collapsedBodies === 1;

// The update surface: the badge exists and is hidden while nothing newer is published, and
// the bridge exposes both the check and the download. The check itself never runs here —
// smoke is offline by design and the checker has its own unit tests.
const updates = report.dom?.updates ?? {};
// The changelog dialog is the second half of the update surface: it has to render the sections
// the build ships, and it has to put itself away again so nothing is left over the window.
const whatsNew = updates.whatsNew ?? {};
// The update entry point: the same dialog, but naming the waiting release and offering the
// download — which the install announcement must never show (asserted just above).
const whatsNewRelease = updates.whatsNewRelease ?? {};
const updatesOk =
  updates.badge === true &&
  updates.hidden === true &&
  updates.bridge === true &&
  updates.download === true &&
  updates.changelog === true &&
  whatsNew.open === true &&
  typeof whatsNew.entries === 'number' &&
  whatsNew.entries >= 1 &&
  Array.isArray(whatsNew.versions) &&
  whatsNew.versions.length === whatsNew.entries &&
  whatsNew.bullets >= 1 &&
  whatsNew.downloadHidden === true &&
  whatsNew.closed === true &&
  typeof whatsNewRelease.title === 'string' &&
  whatsNewRelease.title.includes('is available') &&
  whatsNewRelease.entries >= 1 &&
  whatsNewRelease.downloadHidden === false &&
  whatsNewRelease.closed === true;

const terminal = report.dom?.terminal ?? {};
const terminalOk =
  terminal.drawer === true &&
  terminal.mounted === true &&
  terminal.ranCommand === true &&
  terminal.insideWorkspace === true;

// With more tabs open than the bar can show, every tab keeps a readable width and the
// active one is scrolled into view rather than clipped off the right edge.
const tabStrip = report.browser?.tabStrip ?? {};
const tabsFitOk =
  typeof tabStrip.count === 'number' &&
  tabStrip.count === tabStrip.expected &&
  (tabStrip.expected < 2 ||
    (tabStrip.minWidth >= 80 && (tabStrip.overflow !== true || tabStrip.activeVisible === true)));

// The page view is a native rectangle painted above the DOM: it has to follow the dock when
// the dock slides up under a panel entering the column, and detach while a dialog covers it.
// A stale rectangle is painted straight over the plan panel, a live one over the dialog.
const dockBounds = report.browser?.dockBounds ?? {};
// A live slate page is a native view too: it must follow a pane that moved without resizing,
// and come off the window while an overlay covers it (the watcher then sends a zero rectangle).
const slateLiveBounds = report.slateLiveBounds ?? {};
const dockBoundsOk =
  dockBounds.baseTracked === true &&
  dockBounds.movedOnly === true &&
  dockBounds.shiftedTracked === true &&
  dockBounds.backTracked === true &&
  dockBounds.backAtBase === true &&
  dockBounds.dialogDetached === true &&
  dockBounds.dialogClosedTracked === true;
// The unpinned side sheet slides over the workspace; the native page must give its strip up
// rather than paint on top of it (a WebContentsView is drawn above the renderer).
const sheetOverPage = report.browser?.sheetOverPage ?? {};
const sheetOverPageOk =
  sheetOverPage.floating === true &&
  sheetOverPage.overlapsPage === true &&
  sheetOverPage.paintedUnderSheet === 0 &&
  sheetOverPage.ok === true;
// Tucking the sheet away must hand the borrowed strip back: a strip reserved for a panel
// nobody can see is a permanent hole in the page.
const sheetTucked = report.browser?.sheetTucked ?? {};
// Revealing the tucked sheet must shrink the page again, from the report it made while the
// sheet was away: the sheet does not touch the surface, so only a free-box comparison sees it.
const sheetReveal = report.browser?.sheetReveal ?? {};
const sheetRevealOk =
  sheetReveal.tucked === true &&
  sheetReveal.floating === true &&
  sheetReveal.open === true &&
  sheetReveal.overlapsSurface === true &&
  sheetReveal.ok === true;
const sheetTuckedOk =
  sheetTucked.floating === true &&
  sheetTucked.tucked === true &&
  sheetTucked.ok === true;
const slateLiveBoundsOk =
  slateLiveBounds.movedTracked === true &&
  slateLiveBounds.coveredStandsDown === true &&
  slateLiveBounds.restoredTracked === true;

// The dock tab's right-click menu is built in main (a native menu cannot be drawn in the DOM
// over the page view), so the renderer only forwards the event. Check that the round trip
// produced the close rows a multi-tab strip must offer.
const tabMenu = report.browser?.tabMenu ?? {};
const tabMenuOk =
  tabMenu.contextClicked === true &&
  tabMenu.opened === true &&
  tabMenu.closeOthersOk === true &&
  (tabMenu.items ?? []).includes('Close tab') &&
  (tabMenu.items ?? []).includes('Close other tabs') &&
  (tabMenu.items ?? []).includes('Close all tabs');

// Both side columns: each one hides from its toggle and comes back, and the rail grip
// drags a new width that is remembered — the two ways the shell hands the columns over.
const columns = report.dom?.columns ?? {};
const columnsOk =
  columns.rail > 0 &&
  columns.panel > 0 &&
  columns.railHidden === true &&
  columns.railShown === true &&
  columns.panelHidden === true &&
  columns.panelShown === true &&
  columns.railDragged === true &&
  columns.railStored === true &&
  columns.railReset === true &&
  columns.handlesIdle === true &&
  columns.railHandleShown === true &&
  columns.railHandleHidden === true &&
  columns.panelHandleShown === true &&
  columns.panelHandleHidden === true &&
  columns.railToggleLabel === 'Show the navigation column' &&
  columns.panelToggleLabel === 'Show the side panel' &&
  columns.collapsedReach?.togglePanel === true &&
  columns.collapsedReach?.settings === true &&
  columns.collapsedReach?.terminal === true &&
  columns.bothPanelAway === true &&
  columns.bothRailAway === true &&
  columns.bothHandlesShown === true &&
  columns.bothReach?.rail === true &&
  columns.bothReach?.panel === true &&
  columns.bothCentreGrew === true &&
  // The workspace owns the full window once neither column takes a track - this is the
  // exact regression: a display:none column used to shift the others one track left.
  columns.bothCentreWidth === columns.sharedGrid?.window &&
  columns.bothCentreSettled === columns.sharedGrid?.window &&
  columns.railAwayCentre === columns.sharedGrid?.window - columns.panel &&
  columns.bothRailBack === true &&
  columns.bothPanelBack === true &&
  columns.bothHandlesHidden === true;

// The split main area and the floating side panel: chat and page side by side, the page
// back at full width when the split is off, and a floated panel that leaves the workspace
// its width and slides away on a click outside.
const layout = report.dom?.layout ?? {};
const layoutOk =
  layout.splitOn === true &&
  layout.chatKept === true &&
  layout.sideBySide === true &&
  layout.stageNarrow === true &&
  layout.composerKept === true &&
  layout.splitStored === true &&
  layout.evenSplit === true &&
  layout.docSplit?.transcript === true &&
  layout.docSplit?.composer === true &&
  layout.docSplit?.goalsInChat === true &&
  layout.docSplit?.composerInChat === true &&
  layout.dragStored === true &&
  layout.dragWidened === true &&
  layout.dragRemembered === true &&
  layout.splitOff === true &&
  layout.splitOffStored === true &&
  layout.chatBack === true &&
  layout.floating === true &&
  layout.floatWidened === true &&
  layout.floatShown === true &&
  layout.pinnedStored === true &&
  layout.closedOnOutsideClick === true &&
  layout.floatHidden?.handleShown === true &&
  layout.toggleRestores === true &&
  layout.sheetReachable === true &&
  layout.handleRestores === true &&
  layout.pinnedBack === true &&
  layout.panelBack === true;

const theme = report.dom?.theme ?? {};
// One attribute re-points the tokens: the toggle has to cycle through all three modes, land
// back where it started, and actually change what is painted.
const themeOk =
  theme.toggle === true &&
  theme.glyph === true &&
  theme.cycle === true &&
  theme.repainted === true &&
  theme.schemes?.length === 2;

// The tokens re-point floating surfaces too: a menu that kept its dark card while the page
// went to paper leaves dark text on a dark card - unreadable, and invisible to the check
// above. Both backgrounds must land on the same side of mid-grey in every scheme.
const luminance = (color) => {
  const match = /rgba?\(([^)]+)\)/.exec(String(color || ''));
  if (!match) return null;
  const [r, g, b] = match[1].split(',').map((part) => Number(part.trim()) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

// The window paints its own surface before the page does, so the host colour has to follow
// the scheme too. It arrives as `#rrggbb`, which the helper above cannot read.
const hexLuminance = (color) => {
  const match = /^#([0-9a-f]{6})$/i.exec(String(color || ''));
  if (!match) return null;
  const [r, g, b] = [0, 2, 4].map((at) => parseInt(match[1].slice(at, at + 2), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const windowSamples = report.dom?.windowBackground ?? [];
const windowSample = (theme) => windowSamples.find((sample) => sample.theme === theme);
const windowBgOk =
  Array.isArray(windowSamples) &&
  windowSamples.length === 3 &&
  windowSamples.every((sample) => sample.colour === sample.expected) &&
  (hexLuminance(windowSample('light')?.colour) ?? 0) > 0.5 &&
  (hexLuminance(windowSample('dark')?.colour) ?? 1) < 0.5;
const surfaceOk =
  Array.isArray(theme.surfaces) &&
  theme.surfaces.length > 0 &&
  theme.surfaces.every((surface) => {
    const page = luminance(surface.bg);
    const menu = luminance(surface.menu);
    if (page === null || menu === null) return false;
    return (page > 0.5) === (menu > 0.5);
  });

const modelPicker = report.dom?.modelPicker ?? {};
// The picker must exist, offer every configured provider as its own group, and say what is
// selected — a select with no title is one the user cannot read.
const modelPickerOk =
  modelPicker.select === true &&
  modelPicker.titled === true &&
  modelPicker.groups === modelPicker.labels?.length &&
  (modelPicker.groups === 0 || modelPicker.options >= modelPicker.groups);

// The topbar drops words instead of overlapping them: squeezed, every field keeps its label
// and its select inside the field's own box, so a label can never paint over the next control.
const topbar = report.dom?.topbar ?? {};
const topbarOk =
  topbar.fields >= 2 &&
  topbar.spill === false &&
  Array.isArray(topbar.squeezed) &&
  topbar.squeezed.length === topbar.fields &&
  topbar.squeezed.every(
    (entry) => entry.labelInside === true && entry.selectInside === true && entry.clear === true,
  );

// The prompt is the one control the user cannot do without: whatever the dock is doing —
// minimized, maximized, or just after a tab closed — it has to stay inside the window and
// out of the dock's way.
const dockControlStates = Object.values(report.browser?.controls ?? {}).filter(
  (state) => state && typeof state === 'object' && state.composer,
);
const dockComposerOk =
  dockControlStates.length > 0 &&
  dockControlStates.every(
    (state) => state.composer.visible === true && state.composer.overlapsDock === false,
  );

// Split: the history, the plan and the input share one column, and the input stays pinned to
// the foot of it however long the history is and however tall the plan gets.
const colStack = report.dom?.layout?.colStack ?? null;
const colStress = report.dom?.layout?.colStress ?? null;
const insideOk = (entry) => entry?.inside === true && entry?.inViewport === true;
const splitColumnOk =
  Boolean(colStack) &&
  Boolean(colStress) &&
  insideOk(colStack.transcript) &&
  insideOk(colStack.goal) &&
  insideOk(colStack.composer) &&
  colStack.composerPinned === true &&
  insideOk(colStress.transcript) &&
  insideOk(colStress.goal) &&
  insideOk(colStress.composer) &&
  colStress.composerPinned === true &&
  colStress.transcriptScrolls?.scroll === true;

const ok =
  report.serviceReady === true &&
  report.dom?.bridge === true &&
  report.dom?.errors?.length === 0 &&
  themeOk &&
  surfaceOk &&
  windowBgOk &&
  modelPickerOk &&
  topbarOk &&
  markdownOk &&
  columnsOk &&
  layoutOk &&
  panelTabsOk &&
  settingsOk &&
  slatesOk &&
  liveSlateOk &&
  toolsOk &&
  permissionsOk &&
  integrationsOk &&
  pluginsOk &&
  composerOk &&
  composerUiOk &&
  dockComposerOk &&
  splitColumnOk &&
  silentOk &&
  downloadOk &&
  previewOk &&
  knowledgeOk &&
  mainAreaOk &&
  browserTabOk &&
  tabsFitOk &&
  tabMenuOk &&
  dockBoundsOk &&
  sheetOverPageOk &&
  sheetTuckedOk &&
  sheetRevealOk &&
  slateLiveBoundsOk &&
  railOk &&
  terminalOk &&
  updatesOk;
if (!themeOk) console.error(`[smoke] colour scheme check failed: ${JSON.stringify(theme)}`);
if (!surfaceOk)
  console.error(`[smoke] floating surface check failed: ${JSON.stringify(theme.surfaces)}`);
// A window created with a fixed dark background flashes on a light desktop; the host has to
// paint the scheme the page is actually using.
if (!windowBgOk)
  console.error(`[smoke] window background check failed: ${JSON.stringify(windowSamples)}`);
if (!modelPickerOk)
  console.error(`[smoke] model picker check failed: ${JSON.stringify(modelPicker)}`);
if (!topbarOk) console.error(`[smoke] topbar squeeze check failed: ${JSON.stringify(topbar)}`);
if (!columnsOk) console.error(`[smoke] side column check failed: ${JSON.stringify(columns)}`);
if (!layoutOk) console.error(`[smoke] layout check failed: ${JSON.stringify(layout)}`);
if (!slatesOk) console.error(`[smoke] slate check failed: ${JSON.stringify(slates)}`);
if (!liveSlateOk) console.error(`[smoke] live slate check failed: ${JSON.stringify(liveSlate)}`);
if (!panelTabsOk)
  console.error(`[smoke] panel tab strip check failed: ${JSON.stringify(panelTabs)}`);
if (!markdownOk) console.error(`[smoke] markdown/chart render check failed: ${JSON.stringify(rendered)}`);
if (!settingsOk)
  console.error(`[smoke] settings switch check failed: ${JSON.stringify(settings)}`);
if (!toolsOk) console.error(`[smoke] tools section check failed: ${JSON.stringify(tools)}`);
if (!permissionsOk)
  console.error(`[smoke] permissions section check failed: ${JSON.stringify(permissions)}`);
if (!integrationsOk)
  console.error(`[smoke] integrations section check failed: ${JSON.stringify(integrations)}`);
if (!pluginsOk) console.error(`[smoke] plugins card check failed: ${JSON.stringify(integrations)}`);
if (!silentOk) console.error(`[smoke] silent browser drive check failed: ${JSON.stringify(silent)}`);
if (!downloadOk)
  console.error(`[smoke] download check failed: ${JSON.stringify(download)}`);
if (!previewOk) console.error(`[smoke] files preview check failed: ${JSON.stringify(preview)}`);
if (!knowledgeOk)
  console.error(`[smoke] knowledge folder check failed: ${JSON.stringify(knowledge)}`);
if (!mainAreaOk) console.error(`[smoke] main-area tab check failed: ${JSON.stringify(mainArea)}`);
if (!browserTabOk)
  console.error(`[smoke] browser tab check failed: ${JSON.stringify(report.browser?.controls)}`);
if (!tabMenuOk) {
  console.error(`[smoke] browser tab menu check failed: ${JSON.stringify(tabMenu)}`);
}
if (!dockBoundsOk)
  console.error(`[smoke] browser dock bounds check failed: ${JSON.stringify(dockBounds)}`);
if (!sheetOverPageOk)
  console.error(`[smoke] side sheet over the page check failed: ${JSON.stringify(sheetOverPage)}`);
if (!sheetRevealOk)
  console.error(`[smoke] revealed side sheet check failed: ${JSON.stringify(sheetReveal)}`);
if (!sheetTuckedOk)
  console.error(
    `[smoke] tucked side sheet check failed: ${JSON.stringify(sheetTucked)}`,
  );
if (!slateLiveBoundsOk)
  console.error(`[smoke] slate live bounds check failed: ${JSON.stringify(slateLiveBounds)}`);
if (!tabsFitOk)
  console.error(`[smoke] browser tab strip check failed: ${JSON.stringify(tabStrip)}`);
if (!railOk) console.error(`[smoke] session rail grouping check failed: ${JSON.stringify(rail)}`);
if (!terminalOk) console.error(`[smoke] terminal drawer check failed: ${JSON.stringify(terminal)}`);
if (!updatesOk) console.error(`[smoke] update surface check failed: ${JSON.stringify(updates)}`);
if (!composerUiOk)
  console.error(`[smoke] composer icon check failed: ${JSON.stringify(composerUi)}`);
if (!composerOk) {
  console.error(
    `[smoke] composer visibility check failed: ${JSON.stringify({
      before: composerOf('before'),
      maximized: composerOf('maximized'),
      unmaximized: composerOf('unmaximized'),
    })}`,
  );
}
if (!ok) {
  console.error('[smoke] FAILED: see the report above');
  process.exit(1);
}

process.exit(status ?? 0);
