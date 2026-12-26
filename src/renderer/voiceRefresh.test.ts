import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * The composer's voice controls are painted by one function, `refreshVoice()`, and the gates
 * behind it are not config alone: whether the `local` preset can run is read off disk on
 * every call (`LocalMedia.state`), so installing whisper.cpp or piper is what opens the gate
 * — and removing it closes the gate again. A path that changes a gate and never asks again
 * leaves the four controls as they were at launch, so they only show up after a restart.
 * Each trigger is pinned here (docs/voice-mode.md).
 */
const MAIN = readFileSync('src/renderer/main.ts', 'utf8');

/** A grep with a readable failure: the assertion names the wiring, not all of main.ts. */
function expects(pattern: RegExp, message: string, window = MAIN): void {
  assert.ok(pattern.test(window), message);
}

test('voice controls: a config save repaints the composer before the save resolves', () => {
  expects(
    /\/\/ The media gates live in this config:[\s\S]{0,300}?await refreshVoice\(\);/,
    'saveConfig is where Settings → Experimental and the capability switches land',
  );
});

test('voice controls: installing or removing a toolchain component repaints the composer', () => {
  for (const rpc of ['media.toolchain.install', 'media.toolchain.remove']) {
    const at = MAIN.indexOf(`api.invoke('${rpc}'`);
    assert.ok(at > 0, `${rpc} is still called from the renderer`);
    expects(
      /await refreshVoice\(\);/,
      `${rpc} changes what the local preset can run, so the voice controls must be repainted`,
      MAIN.slice(at, at + 200),
    );
  }
});

test('voice controls: a finished install repaints even with the Settings card closed', () => {
  expects(
    /case 'media\.toolchain\.progress':[\s\S]{0,700}?if \(event\.payload\.stage === 'done'\) void refreshVoice\(\);/,
    'the install may be driven by anything that started it, not only by the mounted card',
  );
});
