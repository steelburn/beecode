import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * The experimental media settings used to sit at the bottom of Settings → Models. They are
 * opt-in and unrelated to picking a model, so they got a Configuration nav item of their own.
 * Three files have to agree for that to work — the nav button, the `SettingsSection` union and
 * the `ConfigTab` the settings dialog renders — and the card itself has to have moved with it.
 */
const HTML = readFileSync('src/renderer/index.html', 'utf8');
const MAIN = readFileSync('src/renderer/main.ts', 'utf8');
const PANELS = readFileSync('src/renderer/panels.ts', 'utf8');

test('Configuration lists an Experimental nav item', () => {
  assert.match(
    HTML,
    /<button type="button" class="modal-nav-item" data-settings="experimental">Experimental<\/button>/,
  );
});

test('the settings dialog accepts experimental as a section and as a config tab', () => {
  assert.match(MAIN, /\n\s*\| 'experimental'\r?\n/);
  assert.match(
    PANELS,
    /export type ConfigTab = 'general' \| 'models' \| 'workspace' \| 'desktop' \| 'agents' \| 'experimental';/,
  );
  // The page opens with its own heading card, so the tab needs a head entry or it renders bare.
  assert.match(PANELS, /experimental: \{\r?\n\s*title: 'Experimental',/);
});

test('the media cards live on the Experimental tab, not on Models', () => {
  const models = PANELS.indexOf("if (tab === 'models') {");
  const experimental = PANELS.indexOf("if (tab === 'experimental') {");
  const workspace = PANELS.indexOf("if (tab === 'workspace') {");
  assert.ok(models > 0 && experimental > models && workspace > experimental);

  const onModels = PANELS.slice(models, experimental);
  assert.ok(!onModels.includes('mediaCard'), 'Models no longer carries the media card');
  assert.ok(!onModels.includes('mediaToolchainCard'), 'Models no longer carries the toolchain card');

  const onExperimental = PANELS.slice(experimental, workspace);
  assert.ok(onExperimental.includes('const mediaCard = h('), 'the media card moved across');
  assert.ok(
    onExperimental.includes('host.append(mediaToolchainCard(cb));'),
    'the local media toolchain moved across',
  );
});
