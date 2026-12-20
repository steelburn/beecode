import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * Settings → Voice (`renderMicSettings`) is one `.card` of two rows: the noise-cancellation
 * switch and the sensitivity picker. The rows are DOM-bound, so what is pinned here is how the
 * picker row differs from a switch row: it carries `tool-switch-picker` instead of borrowing the
 * 16px checkbox gutter, it is a plain `<div>` (a `<label>` around a `<select>` would pop the menu
 * open when the explanation is clicked) and it ties its name to the picker with `for`. The
 * stylesheet then gives the picker the second column while `.sub` keeps spanning underneath.
 */
const CSS = readFileSync('src/renderer/styles/13-panel.css', 'utf8');
const SOURCE = readFileSync('src/renderer/micSettings.ts', 'utf8');

test('the picker row gets its own grid instead of the 16px checkbox gutter', () => {
  assert.match(
    CSS,
    /\.card \.tool-switch\.tool-switch-picker\s*\{[^}]*grid-template-columns:\s*auto 1fr;/,
  );
  assert.match(
    CSS,
    /\.card \.tool-switch\.tool-switch-picker \.tool-switch-name\s*\{[^}]*grid-column:\s*1;/,
  );
  assert.match(
    CSS,
    /\.card \.tool-switch\.tool-switch-picker select\s*\{[^}]*grid-column:\s*2;[^}]*width:\s*auto;/,
  );
});

test('the picker row keeps the separator the switch row has, without the pointer cursor', () => {
  assert.match(
    CSS,
    /\.card \.tool-switch\.tool-switch-picker\s*\{[^}]*cursor:\s*default;[^}]*border-top:\s*1px solid var\(--line\);/,
  );
});

test('the explanation still runs under both columns of the picker row', () => {
  assert.match(CSS, /\.card \.tool-switch \.sub\s*\{[^}]*grid-column:\s*2 \/ -1;/);
  assert.match(SOURCE, /h\('span', \{ class: 'sub', text: sub \}\),/);
});

test('the picker row drops the label wrapper and ties its name to the select', () => {
  assert.match(SOURCE, /picker \? 'div' : 'label'/);
  assert.match(SOURCE, /\{ class: picker \? 'tool-switch tool-switch-picker' : 'tool-switch' \}/);
  assert.match(SOURCE, /htmlFor: picker \? control\.id : undefined/);
  // The name is only bound by `for` when the control actually has an id to point at.
  assert.match(SOURCE, /id: 'mic-sensitivity'/);
});

test('only the sensitivity row asks for the picker layout', () => {
  assert.match(SOURCE, /row\(\s*sensitivity,\s*'Sensitivity',[\s\S]*?'picker',\s*\)/);
  // Everything between the two row names is the switch row: it takes the default layout.
  const switchRow = SOURCE.slice(
    SOURCE.indexOf("'Noise cancellation'"),
    SOURCE.indexOf("'Sensitivity'"),
  );
  assert.ok(switchRow.length > 0, 'the noise switch row was found');
  assert.ok(!switchRow.includes("'picker'"), 'the switch row keeps the checkbox layout');
});
