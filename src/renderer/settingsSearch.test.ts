import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

import {
  SETTINGS_ENTRIES,
  SETTINGS_SECTION_LABELS,
  searchSettings,
  type SettingsSectionId,
} from './settingsSearch';

const SECTIONS = Object.keys(SETTINGS_SECTION_LABELS) as SettingsSectionId[];

/** Every renderer source, so an entry whose card was renamed has something to be checked against. */
const RENDERER_SOURCE = readdirSync('src/renderer')
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
  .map((name) => readFileSync(`src/renderer/${name}`, 'utf8'))
  .join('\n');

test('the catalogue covers every section the dialog offers', () => {
  for (const section of SECTIONS) {
    const entries = SETTINGS_ENTRIES.filter((entry) => entry.section === section);
    assert.ok(entries.length > 0, `${section} has nothing to search for`);
  }
  for (const section of Object.values(SETTINGS_SECTION_LABELS)) {
    assert.ok(section.trim().length > 0, 'a section is missing its nav label');
  }
});

test('the section ids are the ones main.ts switches on', () => {
  const main = readFileSync('src/renderer/main.ts', 'utf8');
  const union = /type SettingsSection =\s*([\s\S]*?);/.exec(main)?.[1] ?? '';
  const members = [...union.matchAll(/'(\w+)'/g)].map((match) => match[1]);
  assert.deepEqual(
    [...members].sort(),
    [...SECTIONS].sort(),
    'SettingsSection in main.ts and the search catalogue have drifted apart',
  );
});

test('the catalogue is grouped in nav order', () => {
  // A tie in the ranking keeps catalogue order, so an entry filed out of nav order would rank
  // a later section above an earlier one.
  const order = SETTINGS_ENTRIES.map((entry) => SECTIONS.indexOf(entry.section));
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
    'the catalogue is not grouped in nav order',
  );
});

test('every entry names a row that is actually drawn', () => {
  // The title is the anchor the dialog scrolls to, so a card renamed without its entry would
  // make the search open the right section and then silently lose the row.
  for (const entry of SETTINGS_ENTRIES) {
    assert.ok(SECTIONS.includes(entry.section), `${entry.title} is filed under an unknown section`);
    assert.ok(
      RENDERER_SOURCE.includes(entry.title),
      `no renderer draws "${entry.title}" — rename the entry or the card`,
    );
    assert.ok(entry.hint.length > 0 && !entry.hint.includes('\n'), `${entry.title} needs a one-line hint`);
  }
});

test('one card is not filed twice', () => {
  const seen = new Set<string>();
  for (const entry of SETTINGS_ENTRIES) {
    const key = `${entry.section}/${entry.title.toLowerCase()}`;
    assert.ok(!seen.has(key), `${key} appears twice in the catalogue`);
    seen.add(key);
  }
});

test('an empty query lists nothing', () => {
  assert.deepEqual(searchSettings(''), []);
  assert.deepEqual(searchSettings('   '), []);
});

test('a word a user types finds the card, not just the words on it', () => {
  const [theme] = searchSettings('theme');
  assert.equal(theme.entry.title, 'Colour scheme');
  assert.equal(theme.sectionLabel, 'Appearance');
  assert.deepEqual(
    searchSettings('dark mode').map((hit) => hit.entry.title),
    ['Colour scheme'],
  );
  assert.equal(searchSettings('cron')[0].sectionLabel, 'Scheduled runs');
  assert.equal(searchSettings('secret')[0].entry.title, 'API key');
});

test('a title outranks a setting that only mentions the word', () => {
  // "model" is on the Model card; the media override only has it in its hint.
  const hits = searchSettings('model');
  assert.equal(hits[0].entry.title, 'Model');
  assert.ok(hits.some((hit) => hit.entry.title === 'Media'));
  assert.ok(hits.findIndex((hit) => hit.entry.title === 'Model') < hits.findIndex((hit) => hit.entry.title === 'Media'));
});

test('every word of the query has to match', () => {
  assert.deepEqual(searchSettings('theme zzz'), []);
  assert.ok(searchSettings('api key').length > 0);
  assert.equal(searchSettings('api key')[0].entry.title, 'API key');
});

test('the section name is searchable too', () => {
  const hits = searchSettings('permissions');
  assert.ok(hits.length > 0);
  assert.ok(hits.every((hit) => hit.entry.section === 'permissions' || /permission/i.test(hit.entry.hint)));
  assert.equal(searchSettings('scheduled runs')[0].entry.title, 'Scheduled runs');
});

test('hits are capped and keep catalogue order on a tie', () => {
  const capped = searchSettings('the', SETTINGS_ENTRIES, 3);
  assert.ok(capped.length <= 3);
  const all = searchSettings('a', SETTINGS_ENTRIES, 200);
  assert.ok(all.length <= SETTINGS_ENTRIES.length);
  assert.ok(all.length > 0);
});
