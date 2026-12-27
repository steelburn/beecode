import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * The media settings used to sit at the bottom of Settings → Models, behind an
 * "Experimental" nav item. They are ordinary settings now, so the item is called Media and
 * the About page sits at the end of the same list. Three files have to agree for a nav item
 * to work — the button in index.html, the `SettingsSection` union in main.ts and the
 * `ConfigTab` the settings dialog renders — and the cards have to have moved with the tab.
 */
/** Read as LF: the sources are CRLF, and every assertion below is written against lines. */
const read = (path: string): string => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

const HTML = read('src/renderer/index.html');
const MAIN = read('src/renderer/main.ts');
const PANELS = read('src/renderer/panels.ts');

test('Configuration lists a Media item where Experimental used to be', () => {
  assert.match(HTML, /data-settings="media">Media</, 'the nav button is called Media');
  assert.ok(
    !HTML.includes('data-settings="experimental"'),
    'and no Experimental button is left behind',
  );
});

/**
 * The nav is ordered by how often a setting is needed, not alphabetically: the app's own
 * behaviour first, then the agent that answers and what it may do, then what it can touch,
 * then the settings a feature is switched on in, and About last. A plain reorder of the
 * buttons is invisible in a diff, so the order is pinned here.
 */
test('the nav lists the sections in relevance order', () => {
  const order = [...HTML.matchAll(/data-settings="([a-z]+)"/g)].map(m => m[1]);
  assert.deepEqual(order, [
    'general',
    'appearance',
    'models',
    'agents',
    'tools',
    'permissions',
    'desktop',
    'workspace',
    'voice',
    'media',
    'integrations',
    'scheduled',
    'wallet',
    'about',
  ]);
});

test('Configuration lists an About item', () => {
  assert.match(HTML, /data-settings="about">About</, 'the About page has a nav button of its own');
});

test('the settings dialog accepts both new sections', () => {
  assert.match(MAIN, /\n\s*\| 'media'\n/, 'media is a SettingsSection');
  assert.match(MAIN, /\n\s*\| 'about'\n/, 'about is a SettingsSection');
});

test('the Media tab is a ConfigTab of its own, with no experimental wording left', () => {
  assert.match(
    PANELS,
    /export type ConfigTab = 'general' \| 'media' \| 'models'/,
    'ConfigTab says media where it used to say experimental',
  );
  assert.match(PANELS, /  media: \{\n\s*title: 'Media',/, 'and it has a heading to match');
  assert.ok(!/experimental/i.test(PANELS), 'nothing in the settings panel is called experimental');
});

test('the media cards are rendered on the Media tab', () => {
  const at = PANELS.indexOf("if (tab === 'media')");
  assert.ok(at > 0, 'there is a media branch in the settings renderer');
  const branch = PANELS.slice(at, PANELS.indexOf("if (tab === 'workspace')", at));
  assert.ok(
    branch.includes('host.append(mediaToolchainCard(cb));'),
    'the local media toolchain moved across',
  );
});
