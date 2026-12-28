import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * The Media card's model field (`mediaModelField` in panels.ts) is two rows: the
 * advertised-model dropdown beside the override input, then the probe note with its Refresh
 * button. The function is DOM-bound, so what is pinned here is the stylesheet contract that
 * keeps that button off the field above it: the wrapper owns the spacing between the rows, the
 * note drops the card's `.sub` bottom margin that used to lift the button up into the input
 * row, and the row wraps instead of squeezing the button when the note is long.
 */
const CSS = readFileSync('src/renderer/styles/14-settings.css', 'utf8').replace(/\r\n/g, '\n');
const PANELS = readFileSync('src/renderer/panels.ts', 'utf8').replace(/\r\n/g, '\n');
const MODEL_FIELD = readFileSync('src/renderer/modelField.ts', 'utf8').replace(/\r\n/g, '\n');
const SIGN_IN = readFileSync('src/renderer/providerSignIn.ts', 'utf8').replace(/\r\n/g, '\n');

test('the model field wrapper spaces its two rows', () => {
  assert.match(
    CSS,
    /\.settings-model-field\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*gap:\s*var\(--space-\d+\)/,
  );
});

test('the probe note no longer carries the card .sub margin into the row', () => {
  assert.match(CSS, /\.settings-model-field\s+\.sub\s*\{[^}]*margin:\s*0;/);
});

test('the note and its Refresh button share the row without squeezing it', () => {
  assert.match(CSS, /\.settings-model-field\s+\.settings-row\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(CSS, /\.settings-model-field\s+\.settings-row\s*>\s*\.btn\s*\{[^}]*flex:\s*0\s+0\s+auto/);
});

test('mediaModelField wraps both rows in the model-field class', () => {
  assert.match(
    PANELS,
    /return h\(\s*'div',\s*\{ class: 'settings-model-field' \},\s*h\('div', \{ class: 'settings-row' \}, select, input\),/,
  );
});

test('the shared model field uses the same two-row wrapper as the media card', () => {
  assert.match(MODEL_FIELD, /\{ class: 'settings-model-field' \}/);
  assert.match(MODEL_FIELD, /h\('div', \{ class: 'settings-row' \}, input, picked\)/);
});

test('the provider sign-in control stacks picker row, code row and note in a column', () => {
  assert.match(SIGN_IN, /h\('div', \{ class: 'settings-row' \}, select, action\)/);
  assert.match(SIGN_IN, /h\('div', \{ class: 'settings-row' \}, paste, pasteButton\)/);
  assert.match(SIGN_IN, /h\('div', \{ class: 'signin-field' \}, head, pasteRow, status\)/);
  assert.match(CSS, /\.signin-field\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column/);
  assert.match(CSS, /\.signin-field\s+\.sub\s*\{[^}]*margin:\s*0;/);
  assert.match(CSS, /\.signin-field\s+\.settings-row\s*>\s*\.btn\s*\{[^}]*flex:\s*0\s+0\s+auto/);
});

test('removing a model or picking the default marks the Settings draft unsaved', () => {
  const panels = readFileSync('src/renderer/panels.ts', 'utf8').replace(/\r\n/g, '\n');
  assert.match(panels, /draft\.models\.splice\(index, 1\);[\s\S]{0,400}?setNote\('unsaved changes'\)/);
  assert.match(panels, /draft\.defaultModelId = preset\.id;\s*paint\(\);\s*setNote\('unsaved changes'\)/);
});
