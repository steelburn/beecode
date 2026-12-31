// Launch the app in --smoke mode and assert it actually boots.
//
// Several quirks are handled here, all of them things an IDE/agent shell injects:
//   - ELECTRON_RUN_AS_NODE turns Electron into plain Node.
//   - VS Code's node compile cache makes Chromium child processes abort inside V8 with
//     EXCEPTION_BREAKPOINT before the app starts (cache written by a different V8 build).
//   - ELECTRON_NO_ATTACH_CONSOLE swallows the child's stdout, i.e. the report.
//   - the app takes a single-instance lock, so a beeCode instance the user already has
//     open would make this child quit before it checks anything — hence a private
//     --user-data-dir and a private BEECODE_HOME, so the sessions, policy grants, skills
//     and audit trail the run produces land in the scratch root, not in ~/.beecode.
// The Electron binary is also invoked directly instead of through a shell shim.
// The run is time-boxed and killed as a tree: a probe that never finishes must not leave
// an Electron process (and whatever it put on screen) behind for the user to clean up.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { root, distTestDir } from './paths.mjs';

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

// The version the app has to name in its title bar: the manifest the build stamped.
const packageVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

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

// A workspace, or the gate: with no workspace folder open the app covers the whole UI with the
// workspace gate, and the slate, gallery, settings and dock checks then measure the gate
// instead of the layout they are about. A throwaway workspace under the scratch root keeps the
// run self-contained — it also never writes the smoke slates and preview files into the folder
// the user actually has open. BEECODE_WORKSPACE still wins when the caller names one.
const smokeWorkspace = join(distTestDir, 'smoke-workspace');
rmSync(smokeWorkspace, { recursive: true, force: true });
mkdirSync(smokeWorkspace, { recursive: true });
if (!env.BEECODE_WORKSPACE) env.BEECODE_WORKSPACE = smokeWorkspace;

// ... and a home of its own. BEECODE_HOME is where the service keeps config.json, the session
// store, policy.json, audit.jsonl, skills, themes and the gallery cache — the user's own data
// whenever the variable is left unset. Without it a smoke run files its housekeeping sessions
// into the real session list, grants its test app in the real policy and attaches its "Smoke
// shelf" to the real knowledge list, which is the pollution this scratch home exists to stop.
const smokeHome = join(distTestDir, 'smoke-home');
rmSync(smokeHome, { recursive: true, force: true });
mkdirSync(smokeHome, { recursive: true });
// A home with no config names no workspace, and workspace.set refuses a folder that is not on
// disk — so the seed names the throwaway workspace the run just created, fresh every time.
writeFileSync(
  join(smokeHome, 'config.json'),
  `${JSON.stringify({ version: 1, workspace: { root: smokeWorkspace } }, null, 2)}\n`,
);
// The Skills card is asserted to list installed skills and to drop a row when its remove
// button is pressed: the home carries one fixture skill, so that check never depends on the
// user's own skills being installed.
const fixtureSkill = join(smokeHome, 'skills', 'smoke-probe');
mkdirSync(fixtureSkill, { recursive: true });
writeFileSync(
  join(fixtureSkill, 'SKILL.md'),
  [
    '---',
    'name: smoke-probe',
    'description: Smoke-gate fixture skill; it only exists so the Skills card has a row to remove.',
    '---',
    '',
    '# Smoke probe',
    '',
    'Written by scripts/smoke.mjs into the throwaway smoke home. Safe to delete.',
    '',
  ].join('\n'),
);
env.BEECODE_HOME = smokeHome;

const userDataDir = join(distTestDir, 'smoke-user-data');
const reportPath = join(distTestDir, 'smoke-report.json');
rmSync(reportPath, { force: true });
// A profile left over from the last run carries its localStorage with it, so a display
// preference one run wrote can silently decide what the next one boots into. The checks below
// pin defaults — the split, for one — and a default is only observable on a clean profile.
rmSync(userDataDir, { recursive: true, force: true });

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
  rendered.headings >= 1 && rendered.listItems >= 3 && rendered.tableRows >= 1 && rendered.charts === 1 &&
  rendered.diagrams === 1 && rendered.media === 2;

// The right column keeps the three session surfaces. Settings, Permissions, MCP & skills
// and the scheduler live in the settings dialog and the terminal in its own tab, so a
// regression that puts them back into the strip is caught here.
const panelTabs = report.dom?.panelTabs ?? {};
// The slate probe seeds one slate with two versions in the workspace and then picks *that*
// slate out of the list by id. A workspace that already holds slate apps must not change the
// outcome: every promoted slate is listed for every session, ahead of the drafts.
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
  liveSlate.refused.length > 0 &&
  // A tab switched back to, or repainted, asks for the same page twice. The second ask used
  // to abort the first into a published ERR_ABORTED, and the failure it left behind kept
  // every later live open shut -- the app opened a slate live once and never again.
  liveSlate.reshow === true &&
  liveSlate.twice === true &&
  // Run, switch away (the pane reports its empty rectangle while hidden), Run again. The
  // stale "something covers the page" verdict used to outlive the pane and leave the page
  // detached for good, so the second Run answered `visible: false` with no error at all.
  liveSlate.reopen === true;
const slatesOk =
  slates.found === true &&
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
  generalSwitches.found === true &&
  generalSwitches.flipped === true &&
  generalSwitches.noted === true &&
  generalSwitches.restored === true &&
  // Settings saves itself, so the form carries no Save button of its own.
  generalSwitches.saveButtons === 0;

// Settings → the search box: a word a user types finds the card, picking the hit opens the
// section it lives in and lights the row, and the query clears so the nav is what is left.
const settingsSearch = report.dom?.settingsSearch ?? {};
const settingsSearchOk =
  settingsSearch.input === true &&
  (settingsSearch.hits ?? 0) > 0 &&
  settingsSearch.navHidden === true &&
  settingsSearch.section === 'appearance' &&
  settingsSearch.target === 'Colour scheme' &&
  settingsSearch.restored === true;

const panelTabsOk =
  panelTabs.count === 6 &&
  JSON.stringify(panelTabs.panels) ===
    JSON.stringify(['subagents', 'activity', 'slates', 'explorer', 'media', 'housekeeping']) &&
  panelTabs.dialog === true &&
  panelTabs.terminalSwitch === true;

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
  tools.on <= tools.rows &&
  // Groups are collapsible and start closed, so the section opens as a row of headings.
  tools.groups > 1 &&
  tools.closed === tools.groups &&
  tools.opensOnClick === true;

// The running build is named in the title bar and beside the brand name.
const version = report.dom?.version ?? {};
const versionOk =
  version.documentTitle === `beeCode ${packageVersion}` &&
  version.chip === `v${packageVersion}`;

// The colour scheme is offered in Settings → Appearance as well as in the wizard, and both
// write the same choice: pressing an option has to repaint the window and move the ◐ button.
const appearance = report.dom?.appearance ?? {};
const appearanceOk =
  appearance.dialog === true &&
  appearance.navLabel === 'Appearance' &&
  (appearance.options ?? 0) >= 2 &&
  appearance.labelled === true &&
  // A card paints a miniature of the app, not a glyph, so the grid answers "which scheme is
  // this" the way the ◐ panel does.
  appearance.miniatures === true &&
  appearance.oneActive === true &&
  appearance.flipped === true &&
  appearance.restored === true &&
  appearance.stable === true;

// The workspace guide is written once and printed in the wizard and in Settings → Workspace;
// this is the Settings half, so a rewrite that drops a row or empties a description fails.
// Chat verbosity is the transcript's own display knob and lives in the same section: pressing
// a level has to persist it, rebuild the transcript and be restorable.
const verbosity = report.dom?.chatVerbosity ?? {};
const verbosityOk =
  verbosity.dialog === true &&
  (verbosity.options ?? 0) >= 3 &&
  verbosity.labelled === true &&
  verbosity.hinted === true &&
  verbosity.oneActive === true &&
  verbosity.flipped === true &&
  verbosity.persisted === true &&
  verbosity.repainted === true &&
  verbosity.restored === true;

// The same picker is offered in Configuration → Agents, right under Reply verbosity, and it
// applies on press: the row has to be labelled, keep its nodes, and leave the draft clean.
const configVerbosity = report.dom?.chatVerbosityConfig ?? {};
const configVerbosityOk =
  configVerbosity.dialog === true &&
  (configVerbosity.options ?? 0) >= 3 &&
  configVerbosity.labelled === true &&
  configVerbosity.hinted === true &&
  configVerbosity.oneActive === true &&
  configVerbosity.underReply === true &&
  configVerbosity.flipped === true &&
  configVerbosity.persisted === true &&
  configVerbosity.repainted === true &&
  configVerbosity.clean === true &&
  configVerbosity.stable === true &&
  configVerbosity.restored === true;

const guide = report.dom?.workspaceGuide ?? {};
const guideOk =
  guide.dialog === true &&
  guide.navLabel === 'Workspace' &&
  (guide.cards ?? 0) >= 2 &&
  (guide.rows ?? 0) >= 4 &&
  guide.titled === true &&
  guide.described === true;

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
  // The list filters as you type — a Start Menu scan is long enough that a native popup
  // could only be scrolled.
  permissions.addApp?.searchable === true &&
  // The Start Menu scan reaches the picker asynchronously: `settled` means the probe
  // waited for it, and `apps` counts the entries it found. Without both, a snapshot of the
  // loading trigger would pass as a working picker. The trigger reads "Choose an app…"
  // until something is picked, which the probe checks separately.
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
// The Safe Wallet moved out of MCP & skills into its own section, which Developer mode gates:
// the card is gone from here and the nav item is in the DOM but hidden by default.
const walletGateOk = integrations.walletCard === false && integrations.walletNav === 'hidden';

// Pasting a JSON configuration into the Add card must store every server it names, disabled,
// with its command, arguments and env — and leave the servers already configured alone.
// The probe that fills this in is `dom.mcpPaste` in runSmokeCheck (src/main/main.ts); when it
// has not run at all the report carries no key, which is a different failure from a bad paste.
const mcpPaste = report.dom?.mcpPaste ?? {};
const mcpPasteProbe = Object.keys(mcpPaste).length > 0;
const mcpPasteOk =
  mcpPaste.dialog === true &&
  mcpPaste.area === true &&
  mcpPaste.button === true &&
  mcpPaste.added === true &&
  mcpPaste.disabled === true &&
  mcpPaste.stdio === true &&
  mcpPaste.http === true &&
  mcpPaste.args === true &&
  mcpPaste.env === true &&
  mcpPaste.kept === true &&
  mcpPaste.restored === true;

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
  composerUi.textClearOfStrip === true &&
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

// Tabs are per workspace: a second workspace's tab is its own set with its own download
// folder, never listed in the first one's strip, and its tab id is refused rather than driven.
const isolation = download.isolation ?? {};
const isolationOk =
  isolation.separateSets === true &&
  isolation.homeTabHidden === true &&
  isolation.foreignCounted === true &&
  isolation.separateDownload === true &&
  isolation.refusedForeignTab === true &&
  isolation.parkedOffered === true &&
  isolation.parkedDeferred === true;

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

// The Skills & MCP gallery is a main-area tab, not a panel: the top-bar icon offers it, the
// strip holds it and the pane paints the catalog card. The card is fed by the ai-skill-gallery
// snapshot, so what must hold is: one chip per category besides "All", a scrolling list of rows,
// a progress bar the download reports into, and a chip that narrows the list to its category.
const gallery = report.dom?.gallery ?? {};
const galleryOk =
  gallery.opener === true &&
  gallery.topbar === true &&
  gallery.tab === true &&
  gallery.label === 'Gallery' &&
  gallery.active === true &&
  gallery.card === true &&
  gallery.progress === true &&
  (gallery.failed === true ||
    (gallery.rows > 0 &&
      gallery.scrollable === true &&
      Array.isArray(gallery.categories) &&
      gallery.categories.length > 1 &&
      gallery.categoryOn === true &&
      gallery.categoryRows > 0 &&
      // Titled, not a bare strip of buttons, and readable above the entries it filters — a
      // long list used to crush the row to a three-pixel sliver.
      gallery.installed?.browse?.categoriesTitle === 'Skill Categories' &&
      /^\d+ categories · [\d,]+ entries$/.test(gallery.installed?.browse?.categoriesCount ?? '') &&
      (gallery.installed?.browse?.categories?.h ?? 0) >= 40 &&
      (gallery.installed?.browse?.chips?.h ?? 0) >= 18));
if (!galleryOk) console.error(`[smoke] gallery tab check failed: ${JSON.stringify(gallery)}`);
// The Help tab: the top-bar ? opens the manual, the topic list and an article paint, the
// search box filters the list and the same button takes the tab away again. The topics come
// from src/shared/helpTopics.ts — the catalogue the Help MCP server also serves — so a
// broken catalogue or a broken panel shows up here instead of as an empty tab.
const help = report.dom?.help ?? {};
const helpOk =
  help.button === true &&
  help.card === true &&
  help.topics >= 10 &&
  help.categories >= 3 &&
  typeof help.article === 'string' &&
  help.article.length > 0 &&
  help.body > 200 &&
  help.filtered >= 1 &&
  help.filtered < help.topics &&
  // The card is bounded by its pane, its columns by the card, a long topic scrolls inside
  // the article column rather than painting past the card — and the article still has a
  // readable width: the split pane squeezed it to a few pixels, one character per line.
  help.cardFits === true &&
  help.columnsFit === true &&
  help.articleWidth >= 220 &&
  help.topicsScrollable === true &&
  help.articleScroll?.overflow > 0 &&
  help.articleScroll?.moved === true &&
  help.closed === true;
if (!helpOk) console.error(`[smoke] help tab check failed: ${JSON.stringify(help)}`);
// The card's second tab answers "what is already installed": the Installed pane lists the MCP
// servers and skills the service reports, and going back to Browse restores the catalog.
const installedView = gallery.installed ?? {};
// Measured, not eyeballed: the gallery card fills the pane it was opened into, the list is the
// scroller rather than a capped box, and the side panel does not sit on top of that scrollbar
// or of the top-bar controls beside it.
const galleryGeo = installedView.geometry ?? {};
const panelCovers = (hit) => typeof hit === "string" && /^panel/.test(hit);
const near = (a, b) => typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= 1;
const galleryFillOk =
  Boolean(galleryGeo.pane && galleryGeo.card && galleryGeo.installed) &&
  near(galleryGeo.card.bottom, galleryGeo.pane.bottom) &&
  near(galleryGeo.installed.bottom, galleryGeo.pane.bottom) &&
  // Proven with filler content: a scratch profile has too little installed to overflow by itself.
  galleryGeo.installedScrolls === true &&
  (galleryGeo.resultsMaxHeight === "none" || galleryGeo.resultsHasTail === true);
const overGrip = (hit) => typeof hit === "string" && /resizer/.test(hit);
const galleryCleanOk =
  !panelCovers(galleryGeo.laneHit) &&
  !panelCovers(galleryGeo.gearHit) &&
  galleryGeo.panel?.left >= galleryGeo.pane?.right &&
  !overGrip(galleryGeo.scrollbarHit) &&
  galleryGeo.scrollbarHit !== null;
if (!galleryFillOk) console.error(`[smoke] gallery fill check failed: ${JSON.stringify(galleryGeo)}`);
if (!galleryCleanOk) console.error(`[smoke] gallery overlap check failed: ${JSON.stringify({ laneHit: galleryGeo.laneHit, gearHit: galleryGeo.gearHit, panel: galleryGeo.panel, pane: galleryGeo.pane })}`);
const installedOk =
  installedView.tab === true &&
  installedView.on === true &&
  installedView.visible === true &&
  installedView.browseHidden === true &&
  installedView.reload === true &&
  /MCP server/.test(installedView.head) &&
  !/Reading what is installed/.test(installedView.head) &&
  Array.isArray(installedView.groups) &&
  installedView.groups.includes('MCP servers') &&
  installedView.groups.includes('Skills') &&
  installedView.backToBrowse === true;
if (!installedOk)
  console.error(`[smoke] gallery installed tab check failed: ${JSON.stringify(installedView)}`);
// Main-area tabs: a rendered document opens in the column as a tab, and the browser tab
// fills the column while the composer stays clear underneath. The document's own live bar is present for that page — with a Run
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
  // The split puts the conversation beside the document, so the transcript is on screen
  // exactly when the split is on; with it off the document takes the whole main area.
  mainArea.transcriptHidden === !mainArea.splitOn &&
  mainArea.composerVisible === true &&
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
// button has to draw the branch glyph rather than a placeholder character. A sample subagent,
// dated newer than both, has to stay under its parent with the rail's own branch glyph.
const rail = report.dom?.rail ?? {};
const railOk =
  rail.groups === 2 &&
  rail.headers === 2 &&
  rail.currentHeaders === 1 &&
  rail.labels === 2 &&
  rail.expandedItems === 4 &&
  rail.forks === 2 &&
  rail.forkAfterParent === 1 &&
  rail.subagentAfterParent === 1 &&
  rail.branchGlyphs === 2 &&
  rail.searchHits === 5 &&
  rail.searchSubagentAfterParent === 1 &&
  rail.searchForkAfterParent === 1 &&
  rail.searchBranchGlyphs === 2 &&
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
  terminal.panel === true &&
  terminal.tab === true &&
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
  // The probe runs in the two layouts the toggle gives: the split (what the app opens in) and
  // the single panel it leaves, where the page is the Browser tab instead of a column.
  (Array.isArray(dockBounds.cycles) ? dockBounds.cycles.map((c) => c.layout).sort().join('+') : '') ===
    'single+split' &&
  (dockBounds.cycles ?? []).every(
    (c) =>
      c.baseTracked === true &&
      c.movedOnly === true &&
      c.shiftedTracked === true &&
      c.backTracked === true &&
      c.backAtBase === true &&
      c.restoreExact === true &&
      c.restoredTracked === true &&
      c.view === 'view-browser',
  ) &&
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
// The workspace menu is a popup over the workspace, and the page under it is native: the page
// has to give the band the menu covers up, and take it back when the menu closes, or the menu
// is drawn behind the page.
const menuOverPage = report.browser?.menuOverPage ?? {};
const menuOverPageOk =
  menuOverPage.menu?.open === true &&
  menuOverPage.clearOfMenu === true &&
  menuOverPage.keptPage === true &&
  menuOverPage.grewBack === true;
// Tucking the sheet away must hand the borrowed strip back: a strip reserved for a panel
// nobody can see is a permanent hole in the page.
const sheetTucked = report.browser?.sheetTucked ?? {};
// Revealing the tucked sheet must shrink the page again, from the report it made while the
// sheet was away: the sheet does not touch the surface, so only a free-box comparison sees it.
// A popup is DOM, so layering it is CSS — but only if the popup's rung sits above the modal's.
// With the settings sheet open, a menu opened from the session bar has to win the hit test at
// its centre instead of vanishing behind the backdrop that dims everything else.
const popupOverModal = report.browser?.popupOverModal ?? {};
const popupOverModalOk =
  popupOverModal.open === true &&
  popupOverModal.hitMenu === true &&
  popupOverModal.menuZ > popupOverModal.modalZ &&
  popupOverModal.menuClosed === true &&
  popupOverModal.modalClosed === true;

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
// With the split off an open page is the Browser tab, not a band above the chat: switching to the
// chat takes the page off screen — the reserved rectangle empties, so the native view detaches
// instead of sitting over the transcript — and the Browser tab brings it back.
const unsplitTab = report.browser?.unsplitTab ?? {};
const unsplitTabOk =
  unsplitTab.onPage?.browserView === true &&
  (unsplitTab.onPage?.dockHeight ?? 0) > 100 &&
  unsplitTab.onChat?.chatView === true &&
  unsplitTab.onChat?.dockShown === false &&
  (unsplitTab.onChat?.transcript ?? 0) > 100 &&
  unsplitTab.paintedOnChat?.width === 0 &&
  unsplitTab.paintedOnChat?.height === 0 &&
  unsplitTab.back?.browserView === true &&
  (unsplitTab.back?.dockHeight ?? 0) > 100;

// The agent opening a page is what the split is for, so it outranks the layout the user left
// behind: with the split folded away the page comes back beside the chat rather than replacing it
// with a tab. The chat keeps its column (so it is neither hidden nor overdrawn by the page), the
// page keeps its own rectangle and the two do not overlap.
const agentReveal = report.browser?.agentReveal ?? {};
const agentAfter = agentReveal.after ?? {};
const agentPainted = agentReveal.painted ?? {};
const agentRevealOk =
  agentReveal.before?.splitOn === false &&
  agentReveal.before?.chatView === true &&
  agentReveal.origin === 'agent' &&
  agentAfter.splitOn === true &&
  agentAfter.pressed === 'true' &&
  agentAfter.chatView === true &&
  agentAfter.browserView === false &&
  agentAfter.dockShown === true &&
  (agentAfter.chatWidth ?? 0) > 100 &&
  (agentAfter.chatHeight ?? 0) > 100 &&
  (agentAfter.dockWidth ?? 0) > 100 &&
  (agentAfter.dockHeight ?? 0) > 100 &&
  (agentAfter.dockLeft ?? -1) >= (agentAfter.chatRight ?? 0) - 1 &&
  (agentPainted.width ?? 0) > 100 &&
  (agentPainted.height ?? 0) > 100;
// A tab the agent opened into a dock that is already up changes the page, not the layout: the
// single panel the user chose stays single, and the new page is the Browser tab.
const agentRetab = agentReveal.retab ?? {};
const agentRetabPainted = agentReveal.retabPainted ?? {};
const agentRetabOk =
  agentReveal.folded?.splitOn === false &&
  agentReveal.folded?.browserView === true &&
  agentReveal.retabOpened === true &&
  agentReveal.retabOrigin === 'agent' &&
  agentRetab.splitOn === false &&
  agentRetab.pressed === 'false' &&
  agentRetab.browserView === true &&
  agentRetab.chatView === false &&
  agentRetab.dockShown === true &&
  (agentRetab.dockHeight ?? 0) > 100 &&
  (agentRetabPainted.width ?? 0) > 100 &&
  (agentRetabPainted.height ?? 0) > 100;
const tabMenuOk =
  tabMenu.contextClicked === true &&
  tabMenu.opened === true &&
  tabMenu.closeOthersOk === true &&
  (tabMenu.items ?? []).includes('Close tab') &&
  (tabMenu.items ?? []).includes('Close other tabs') &&
  (tabMenu.items ?? []).includes('Close all tabs');

// Both side columns: the rail hides from a toggle led by its own head at the window's
// far-left edge (it keeps the topbar's first slot while the column is away), the panel by being
// unpinned and clicked away from, each comes back from a control that outlives it, and the
// rail grip drags a new width that is remembered — the ways the shell hands the columns over.
const columns = report.dom?.columns ?? {};
const columnsOk =
  columns.rail > 0 &&
  columns.panel > 0 &&
  columns.railHidden === true &&
  columns.railShown === true &&
  columns.railToggleSwapped === true &&
  columns.railToggleRestored === true &&
  columns.railToggleReach === true &&
  // The toggle sits on the column it hides, at the window's far-left edge: leading the
  // rail head ahead of the brand while the rail is on screen, then the topbar's first
  // slot — at the same offset — while the rail is collapsed. Never beside the "+".
  columns.railToggleAt?.inRailHead === true &&
  columns.railToggleAway?.inTopbarSlot === true &&
  columns.railToggleBack === true &&
  columns.railToggleAt.left >= 0 && columns.railToggleAt.left <= 16 + (columns.railToggleAt.pad ?? 0) &&
  columns.railToggleAt.left < columns.railToggleAt.brandLeft &&
  Math.abs(columns.railToggleAway.left - columns.railToggleAt.left) <= 4 &&
  columns.railToggleIdle?.label === 'Hide the navigation column' &&
  columns.railToggleIdle?.expanded === 'true' &&
  columns.panelUnpinned === true &&
  columns.panelFloatShown === true &&
  columns.panelHidden === true &&
  columns.panelShown === true &&
  columns.railDragged === true &&
  columns.railStored === true &&
  columns.railReset === true &&
  columns.handlesIdle === true &&
  columns.panelHandleShown === true &&
  columns.panelHandleHidden === true &&
  columns.railToggleLabel === 'Show the navigation column' &&
  columns.railToggleExpanded === 'false' &&
  columns.pinUnpressed === true &&
  columns.panelPinnedBack === true &&
  columns.collapsedReach?.rail === true &&
  columns.collapsedReach?.settings === true &&
  columns.collapsedReach?.terminal === true &&
  columns.bothPanelAway === true &&
  columns.bothRailAway === true &&
  columns.bothHandlesShown === true &&
  columns.bothReach?.rail === true &&
  columns.bothReach?.panel === true &&
  columns.bothCentreGrew === true &&
  // The workspace owns everything but the collapsed panel's rail once neither column takes a
  // track of its own - this is the exact regression: a display:none column used to shift the
  // others one track left. The island shell frames the grid in a canvas (`frame`), and a
  // collapsed panel keeps its third track, narrowed to the rail of tab icons it leaves behind
  // (the collapsed rail on the left still hands its own gap back, so only one gap counts).
  // The rail is the panel's way back, so it carries the panel's own tabs, not a bare chevron.
  columns.bothRailTabs === 6 &&
  columns.bothRailWidth > 40 &&
  columns.bothCentreWidth ===
    columns.sharedGrid?.window - columns.sharedGrid.frame - columns.sharedGrid.gap - columns.bothRailWidth &&
  columns.bothCentreSettled ===
    columns.sharedGrid?.window - columns.sharedGrid.frame - columns.sharedGrid.gap - columns.bothRailWidth &&
  // One column away: the pinned column still costs its width plus the single gap between them.
  columns.railAwayCentre ===
    columns.sharedGrid?.window - columns.sharedGrid.frame - columns.panel - columns.sharedGrid.gap &&
  columns.bothRailBack === true &&
  columns.bothPanelBack === true &&
  columns.bothHandlesHidden === true;

// The split main area and the floating side panel: chat and page side by side, the page
// back at full width when the split is off, and a floated panel that leaves the workspace
// its width and slides away on a click outside.
// The + button: a click starts a session, a hold asks which workspace to start it in.
const newSessionMenu = report.dom?.newSessionMenu ?? {};
const newSessionMenuOk =
  newSessionMenu.missing === false &&
  newSessionMenu.opened === true &&
  newSessionMenu.actionRow === true &&
  newSessionMenu.activeRow === true &&
  newSessionMenu.clickSwallowed === true &&
  newSessionMenu.closedOnOutsideClick === true &&
  newSessionMenu.nothingStarted === true;

const layout = report.dom?.layout ?? {};
const layoutOk =
  layout.splitDefault === true &&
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
  layout.handleOnlyRestores === true &&
  layout.sheetReachable === true &&
  layout.handleRestores === true &&
  layout.pinnedBack === true &&
  layout.panelBack === true;

const theme = report.dom?.theme ?? {};
// One attribute re-points the tokens: the ◐ panel has to offer a card for every scheme —
// the three modes and every palette — a press on a card has to repaint, and the panel has to
// close again. A scheme with no card is unreachable from the one control that picks them.
const themeOk =
  theme.toggle === true &&
  theme.glyph === true &&
  theme.cardsOk === true &&
  theme.closed === true &&
  theme.cycle === true &&
  theme.repainted === true &&
  theme.choices >= 3 &&
  // Every palette names the faces it recommends: fifteen of them set a stack, the stacks
  // differ, and the @font-face rules registered — otherwise the themes share one typeface and
  // only the colours changed.
  theme.typed >= 15 &&
  theme.typefaces >= 5 &&
  theme.faces >= 18 &&
  theme.schemes?.length === 2 &&
  // Two shipped palettes declare `effects` — liquid-glass and frost — so the walk has to
  // find exactly two frosted steps, and each of them has to reach a real backdrop-filter.
  theme.frosted?.length === 2 &&
  theme.frosted.every((s) => s.blur !== '' && /blur\(/.test(s.filter));

// Text size: the slider has to resize the app's own type — bigger at its top stop, smaller at
// its bottom — and Reset has to put it back, or the setting is a control that does nothing.
const fontScale = theme.fontScale ?? {};
const fontScaleOk =
  fontScale.slider === true &&
  fontScale.big > fontScale.before &&
  fontScale.small < fontScale.before &&
  fontScale.reset === true;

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
  windowSamples.length === (theme.choices ?? 3) &&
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
// The picker must be mounted, offer every configured provider as its own group, say what is
// selected — a control with no title is one the user cannot read — and paint rows that are
// actually legible: the list is a column flexbox, so a row free to shrink collapses onto its own
// padding and the option text disappears behind `overflow: hidden`.
const modelRowsOk =
  modelPicker.options > 0
    ? modelPicker.fontSize > 0 && modelPicker.rowHeight >= modelPicker.fontSize * 1.5
    : true;
const modelPickerOk =
  modelPicker.picker === true &&
  modelPicker.titled === true &&
  modelPicker.groups === modelPicker.labels?.length &&
  (modelPicker.groups === 0 || modelPicker.options >= modelPicker.groups) &&
  modelRowsOk;

// The session's workspace is answered under its title: the folder icon moved there and the
// path is printed beside it, instead of living in a tooltip at the far end of the bar.
const workspaceRow = report.dom?.folderButton ?? {};
// ...and it starts on the title's own left edge, at no more than the title's width: the
// centred-in-a-stretched-button row was the alignment bug.
const workspaceRowOk =
  workspaceRow.tag === 'BUTTON' &&
  workspaceRow.under === true &&
  workspaceRow.aligned === true &&
  typeof workspaceRow.path === 'string' &&
  workspaceRow.path.length > 0;
if (!workspaceRowOk)
  console.error('[smoke] workspace row check failed: ' + JSON.stringify(workspaceRow));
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
  colStress.transcriptScrolls?.scroll === true &&
  colStress.cardsSqueezed === 0;

// Settings → Media: the transcription row stacks its detected line, its controls and the
// pinned-language note instead of painting them over each other in one .settings-row.
const mediaTranscription = report.dom?.mediaTranscription ?? {};
const mediaTranscriptionOk =
  mediaTranscription.dialog === true &&
  mediaTranscription.nav === true &&
  mediaTranscription.offered === true &&
  mediaTranscription.row === true &&
  (mediaTranscription.controls ?? 0) >= 2 &&
  mediaTranscription.lineClear === true &&
  mediaTranscription.noteClear === true &&
  mediaTranscription.controlsApart === true &&
  mediaTranscription.controlsSized === true &&
  mediaTranscription.captionsClear === true;

const ok =
  report.serviceReady === true &&
  report.dom?.bridge === true &&
  report.dom?.errors?.length === 0 &&
  themeOk &&
  fontScaleOk &&
  surfaceOk &&
  windowBgOk &&
  modelPickerOk &&
  topbarOk &&
  markdownOk &&
  columnsOk &&
  newSessionMenuOk &&
  layoutOk &&
  panelTabsOk &&
  settingsOk &&
  settingsSearchOk &&
  slatesOk &&
  liveSlateOk &&
  versionOk &&
  toolsOk &&
  appearanceOk &&
  verbosityOk &&
  configVerbosityOk &&
  guideOk &&
  permissionsOk &&
  integrationsOk &&
  mediaTranscriptionOk &&
  walletGateOk &&
  mcpPasteOk &&
  pluginsOk &&
  composerOk &&
  composerUiOk &&
  dockComposerOk &&
  splitColumnOk &&
  silentOk &&
  downloadOk &&
  isolationOk &&
  previewOk &&
  knowledgeOk &&
  mainAreaOk &&
  galleryOk &&
  helpOk &&
  galleryFillOk &&
  galleryCleanOk &&
  installedOk &&
  workspaceRowOk &&
  browserTabOk &&
  tabsFitOk &&
  tabMenuOk &&
  dockBoundsOk &&
  sheetOverPageOk &&
  menuOverPageOk &&
  popupOverModalOk &&
  unsplitTabOk &&
  agentRevealOk &&
  agentRetabOk &&
  sheetTuckedOk &&
  sheetRevealOk &&
  slateLiveBoundsOk &&
  railOk &&
  terminalOk &&
  updatesOk;
if (!themeOk) console.error(`[smoke] colour scheme check failed: ${JSON.stringify(theme)}`);
if (!fontScaleOk)
  console.error(`[smoke] text size check failed: ${JSON.stringify(theme.fontScale)}`);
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
if (!newSessionMenuOk)
  console.error(`[smoke] new session menu check failed: ${JSON.stringify(newSessionMenu)}`);
if (!layoutOk) console.error(`[smoke] layout check failed: ${JSON.stringify(layout)}`);
if (!slatesOk) console.error(`[smoke] slate check failed: ${JSON.stringify(slates)}`);
if (!liveSlateOk) console.error(`[smoke] live slate check failed: ${JSON.stringify(liveSlate)}`);
if (!panelTabsOk)
  console.error(`[smoke] panel tab strip check failed: ${JSON.stringify(panelTabs)}`);
if (!markdownOk) console.error(`[smoke] markdown/chart render check failed: ${JSON.stringify(rendered)}`);
if (!settingsOk)
  console.error(`[smoke] settings switch check failed: ${JSON.stringify(settings)}`);
if (!settingsSearchOk)
  console.error(`[smoke] settings search check failed: ${JSON.stringify(settingsSearch)}`);
if (!versionOk) console.error(`[smoke] title-bar version check failed: ${JSON.stringify(version)}`);
if (!toolsOk) console.error(`[smoke] tools section check failed: ${JSON.stringify(tools)}`);
if (!appearanceOk)
  console.error(`[smoke] appearance section check failed: ${JSON.stringify(appearance)}`);
if (!verbosityOk)
  console.error(`[smoke] chat verbosity check failed: ${JSON.stringify(verbosity)}`);
if (!configVerbosityOk)
  console.error(`[smoke] Configuration chat verbosity check failed: ${JSON.stringify(configVerbosity)}`);
if (!guideOk)
  console.error(`[smoke] workspace guide check failed: ${JSON.stringify(guide)}`);
if (!permissionsOk)
  console.error(`[smoke] permissions section check failed: ${JSON.stringify(permissions)}`);
if (!integrationsOk)
  console.error(`[smoke] integrations section check failed: ${JSON.stringify(integrations)}`);
if (!walletGateOk)
  console.error(`[smoke] Safe Wallet section gate check failed: ${JSON.stringify(integrations)}`);
if (!mcpPasteProbe)
  console.error('[smoke] MCP paste probe did not run: report.dom.mcpPaste is missing');
else if (!mcpPasteOk)
  console.error(`[smoke] MCP paste check failed: ${JSON.stringify(mcpPaste)}`);
if (!mediaTranscriptionOk)
  console.error(`[smoke] settings transcription row check failed: ${JSON.stringify(mediaTranscription)}`);

if (!pluginsOk) console.error(`[smoke] plugins card check failed: ${JSON.stringify(integrations)}`);
if (!silentOk) console.error(`[smoke] silent browser drive check failed: ${JSON.stringify(silent)}`);
if (!isolationOk)
  console.error(
    `[smoke] per-workspace tab isolation check failed: ${JSON.stringify(isolation)}`,
  );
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
if (!agentRevealOk)
  console.error(`[smoke] agent reveal split check failed: ${JSON.stringify(agentReveal)}`);
if (!agentRetabOk)
  console.error(`[smoke] agent new-tab layout check failed: ${JSON.stringify(agentReveal)}`);
if (!sheetOverPageOk)
  console.error(`[smoke] side sheet over the page check failed: ${JSON.stringify(sheetOverPage)}`);
if (!menuOverPageOk)
  console.error(`[smoke] menu over the page check failed: ${JSON.stringify(menuOverPage)}`);
if (!popupOverModalOk)
  console.error(
    `[smoke] menu over the modal check failed: ${JSON.stringify(popupOverModal)}`,
  );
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
if (!terminalOk) console.error(`[smoke] terminal panel check failed: ${JSON.stringify(terminal)}`);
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
