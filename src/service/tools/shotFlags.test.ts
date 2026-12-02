import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserTools } from './browser';
import { desktopTools } from './desktop';

/**
 * A screenshot only observes, but it also writes a PNG — and `mutating` is the flag plan mode
 * consults before it calls anything. Both tools must carry it. The factories only read `deps`
 * inside their handlers and previews, so the metadata can be inspected with an empty double.
 */
const desktop = desktopTools({} as Parameters<typeof desktopTools>[0]);
const browser = browserTools({} as Parameters<typeof browserTools>[0]);

test('both screenshot tools are mutating, because a capture writes a PNG', () => {
  assert.equal(desktop.find((tool) => tool.name === 'desktop_screenshot')?.mutating, true);
  assert.equal(browser.find((tool) => tool.name === 'browser_screenshot')?.mutating, true);
});

test('looking at a window or a page without writing stays non-mutating', () => {
  assert.equal(desktop.find((tool) => tool.name === 'desktop_list_windows')?.mutating, false);
  assert.equal(desktop.find((tool) => tool.name === 'desktop_ui_tree')?.mutating, false);
  assert.equal(browser.find((tool) => tool.name === 'browser_snapshot')?.mutating, false);
});
