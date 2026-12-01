/**
 * The applying half of the native-page rule (the deciding half is `renderer/nativeStage.ts`):
 * a reported rectangle becomes attachment, and a degenerate one takes the page off the window
 * so an overlay can be seen. Plus the guard that keeps the rule from being re-implemented per
 * surface: every `WebContentsView` host must route through this module.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { attachStage, detachStage, stageCovered, stageRect } from './nativeStage';

/** A window that only knows about its children, enough for attach/detach. */
function fakeWindow(destroyed = false) {
  const children: unknown[] = [];
  return {
    isDestroyed: () => destroyed,
    contentView: {
      children,
      addChildView: (view: unknown): void => {
        children.push(view);
      },
      removeChildView: (view: unknown): void => {
        const at = children.indexOf(view);
        if (at >= 0) children.splice(at, 1);
      },
    },
  };
}

/** The two views are opaque handles here; only their identity matters. */
const view = { tag: 'page' } as unknown as Parameters<typeof attachStage>[1];

test('a rectangle is floored to whole pixels and zeros survive', () => {
  assert.deepEqual(stageRect({ x: 10.4, y: 20.6, width: 300.5, height: 199.2 }), {
    x: 10,
    y: 20,
    width: 300,
    height: 199,
  });
  // A covered page reports zero; clamping it up to 1 would paint a sliver over the overlay.
  assert.deepEqual(stageRect({ x: 5, y: 5, width: 0, height: 0 }), { x: 5, y: 5, width: 0, height: 0 });
  assert.deepEqual(stageRect({ x: -8, y: Number.NaN, width: -1, height: 10 }), {
    x: 0,
    y: 0,
    width: 0,
    height: 10,
  });
});

test('a degenerate rectangle is a cover signal, a real one is not', () => {
  assert.equal(stageCovered({ x: 0, y: 0, width: 0, height: 0 }), true);
  assert.equal(stageCovered({ x: 0, y: 231, width: 420, height: 0 }), true);
  assert.equal(stageCovered({ x: 0, y: 231, width: 0, height: 280 }), true);
  assert.equal(stageCovered({ x: 0, y: 231, width: 1, height: 1 }), true);
  assert.equal(stageCovered({ x: 0, y: 231, width: 420, height: 280 }), false);
  // 1.9 floors to 1: still a cover, so the decision matches the rectangle actually applied.
  assert.equal(stageCovered({ x: 0, y: 0, width: 1.9, height: 280 }), true);
});

test('attach and detach are idempotent and report the resulting state', () => {
  const win = fakeWindow();
  const target = win as unknown as Parameters<typeof attachStage>[0];
  assert.equal(attachStage(target, view), true);
  assert.equal(attachStage(target, view), true);
  assert.equal(win.contentView.children.length, 1);
  assert.equal(detachStage(target, view), false);
  assert.equal(detachStage(target, view), false);
  assert.equal(win.contentView.children.length, 0);
});

test('a destroyed window is never attached to', () => {
  const win = fakeWindow(true);
  const target = win as unknown as Parameters<typeof attachStage>[0];
  assert.equal(attachStage(target, view), false);
  assert.equal(detachStage(target, view), false);
  assert.equal(win.contentView.children.length, 0);
});

/** Every source file under a directory, tests and build output excluded. */
function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(full));
    else if (entry.isFile() && full.endsWith('.ts') && !full.endsWith('.test.ts') && statSync(full).isFile()) {
      found.push(full);
    }
  }
  return found;
}

test('every WebContentsView host routes through this module', () => {
  const root = resolve(process.cwd(), 'src', 'main');
  const hosts = sourceFiles(root).filter((file) => /new WebContentsView\(/.test(readFileSync(file, 'utf8')));
  // The dock and the slate live page today; the point is that the list is never empty and
  // that no host can be added without the overlay rule.
  assert.ok(hosts.length >= 2, `expected the known hosts, found ${hosts.length}`);
  for (const file of hosts) {
    const source = readFileSync(file, 'utf8');
    assert.match(
      source,
      /from '(\.\.\/)*nativeStage'/,
      `${basename(file)} builds a WebContentsView but does not use nativeStage — a native page that ignores the cover signal paints over every overlay`,
    );
  }
});
