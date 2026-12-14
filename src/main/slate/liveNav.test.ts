import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LiveNavigation } from './liveNav';

const url = 'slate://live/s1/slides/v1';
const other = 'slate://live/s1/slides/v2';

test('a second ask for the page on its way joins that navigation', () => {
  const nav = new LiveNavigation();
  const first = nav.begin(url);
  assert.notEqual(first, null);
  // The same page asked for again while it loads: no second navigation, and no number of
  // its own — the ask it joined must stay the newest one.
  assert.equal(nav.begin(url), null);
  assert.equal(nav.isCurrent(first as number), true);
  assert.equal(nav.pending, url);
});

test('a joined ask does not keep the address on its way for good', () => {
  const nav = new LiveNavigation();
  const first = nav.begin(url);
  assert.equal(nav.begin(url), null);
  // The joined navigation ends — the address is free again, so a later ask loads the page
  // instead of being told it is already loading.
  nav.settle(first as number, url);
  assert.equal(nav.pending, null);
  const later = nav.begin(url);
  assert.notEqual(later, null);
  assert.notEqual(later, first);
});

test('a navigation that failed frees the address just as one that arrived does', () => {
  const nav = new LiveNavigation();
  const first = nav.begin(url) as number;
  // show()/showFile() settle in a finally, so a load that threw leaves nothing behind.
  nav.settle(first, url);
  assert.equal(nav.pending, null);
  assert.notEqual(nav.begin(url), null);
});

test('a page asked for later makes the abandoned ask stale', () => {
  const nav = new LiveNavigation();
  const first = nav.begin(url) as number;
  const second = nav.begin(other) as number;
  assert.equal(nav.isCurrent(first), false);
  assert.equal(nav.isCurrent(second), true);
  // The abandoned navigation settling must not take the newer one's address with it.
  nav.settle(first, url);
  assert.equal(nav.pending, other);
  nav.settle(second, other);
  assert.equal(nav.pending, null);
});

test('putting the page away ends the wait and keeps the older ask stale', () => {
  const nav = new LiveNavigation();
  const first = nav.begin(url) as number;
  nav.abandon();
  assert.equal(nav.pending, null);
  assert.equal(nav.isCurrent(first), false);
  // Even the same address asked for again is a new navigation, not a join.
  const next = nav.begin(url) as number;
  assert.notEqual(next, first);
  assert.equal(nav.isCurrent(next), true);
});
