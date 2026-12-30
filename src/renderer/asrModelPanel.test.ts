import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * The Media card's local transcription row (`asrModelField`, docs/asr-tiering.md): the
 * detected-machine line on top, then the whisper model picker, the accuracy toggle and the
 * pinned language on one wrapping row, then the pinned-language note. The host used to be a
 * `.settings-row`, so every label and select was a sibling of the detected line inside one
 * horizontal flex row and drew over each other. The function is DOM-bound, so the contract
 * pinned here is the class wiring plus the stylesheet that keeps the three controls apart.
 */
const SRC = readFileSync('src/renderer/asrModelPanel.ts', 'utf8').replace(/\r\n/g, '\n');
const CSS = readFileSync('src/renderer/styles/38-media.css', 'utf8').replace(/\r\n/g, '\n');
const SETTINGS = readFileSync('src/renderer/styles/14-settings.css', 'utf8').replace(/\r\n/g, '\n');

test('the transcription row stacks in a column instead of one horizontal settings-row', () => {
  assert.match(SRC, /\{ class: 'settings-field asr-model' \}/);
  assert.doesNotMatch(SRC, /settings-row asr-model/);
  // The column, its gap and the small faint type come from the card's own field class.
  assert.match(SETTINGS, /\.settings-field\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column/);
});

test('the picker, the toggle and the language share one wrapping row', () => {
  assert.match(SRC, /\{ class: 'asr-model-controls' \}/);
  assert.match(SRC, /host\.append\(line, controls\)/);
  assert.match(
    SRC,
    /controls\.append\(h\('label', \{ class: 'settings-label' \}, caption\('Whisper model'\), picker\)\)/,
  );
  assert.match(SRC, /\{ class: 'settings-label asr-model-toggle' \}/);
  assert.match(SRC, /caption\('Spoken language'\), language\)/);
  assert.match(
    CSS,
    /\.asr-model-controls\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;[^}]*align-items:\s*flex-end/,
  );
});

test('each control labels itself above its own control', () => {
  assert.match(
    CSS,
    /\.asr-model-controls\s*>\s*\.settings-label\s*\{[^}]*flex-direction:\s*column;[^}]*gap:\s*var\(--space-\d+\)/,
  );
  // A stretched column would paint a full-width checkbox under the accuracy caption.
  assert.match(CSS, /\.asr-model-toggle\s*>\s*input\s*\{[^}]*align-self:\s*flex-start/);
});

test('the pinned-language note sits under the row, not inside it', () => {
  assert.match(SRC, /host\.append\(\s*h\('p', \{\s*class: 'sub',/);
  assert.match(CSS, /\.asr-model\s*>\s*\.sub\s*\{[^}]*margin:\s*0;/);
});

test('the selects are the card’s own inputs, not unstyled class-less selects', () => {
  assert.match(SRC, /const picker = h\('select', \{ class: 'settings-input' \}\)/);
  assert.match(SRC, /const language = h\('select', \{ class: 'settings-input' \}\)/);
  assert.doesNotMatch(SRC, /class: 'select'/);
});

test('the detected line is in the row before the probe answers', () => {
  assert.match(SRC, /host\.append\(line\);/);
});
