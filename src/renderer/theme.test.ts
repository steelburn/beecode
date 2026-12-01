import assert from 'node:assert/strict';
import test from 'node:test';
import { isThemeMode, nextThemeMode, resolveThemeMode, themeIcon, themeLabel } from './theme';

/**
 * The theme is two facts: what the user chose and what that resolves to. The pure half is
 * tested here; the DOM half writes two attributes and is covered by the smoke test.
 */

test('system resolves through the OS preference', () => {
  assert.equal(resolveThemeMode('system', true), 'dark');
  assert.equal(resolveThemeMode('system', false), 'light');
  // An explicit choice ignores the OS.
  assert.equal(resolveThemeMode('light', true), 'light');
  assert.equal(resolveThemeMode('dark', false), 'dark');
});

test('the toggle cycles system, light, dark and comes back', () => {
  assert.equal(nextThemeMode('system'), 'light');
  assert.equal(nextThemeMode('light'), 'dark');
  assert.equal(nextThemeMode('dark'), 'system');
});

test('stored values are validated', () => {
  assert.ok(isThemeMode('dark'));
  assert.ok(!isThemeMode('DARK'));
  assert.ok(!isThemeMode(undefined));
  assert.ok(!isThemeMode(''));
});

test('every mode has a label and an icon', () => {
  for (const mode of ['system', 'light', 'dark'] as const) {
    assert.ok(themeLabel(mode).length > 0);
    assert.ok(themeIcon(mode).length > 0);
  }
});
