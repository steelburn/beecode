import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HIBERNATED_MARK,
  activeTabPosition,
  middleClickClosesTab,
  parkedChipTitle,
  tabCounterLabel,
  tabLabel,
  tabsSignature,
} from './browserTabs';
import type { BrowserState, BrowserTabInfo } from '../shared/browser';

const tab = (id: string, extra: Partial<BrowserTabInfo> = {}): BrowserTabInfo =>
  ({ id, url: `https://example.test/${id}`, title: `Page ${id}`, loading: false, ...extra }) as BrowserTabInfo;

const state = (tabs: BrowserTabInfo[], activeTabId: string) => ({ tabs, activeTabId }) as BrowserState;

test('tabLabel prefers the title, falls back to the url, then to untitled', () => {
  assert.equal(tabLabel(tab('a')), 'Page a');
  assert.equal(tabLabel(tab('a', { title: '' })), 'https://example.test/a');
  assert.equal(tabLabel(tab('a', { title: '', url: '' })), 'untitled');
  assert.equal(tabLabel(tab('a', { loading: true })), 'Page a\u2026');
  assert.equal(tabLabel(tab('a', { title: '', url: '', loading: true })), 'loading\u2026\u2026');
});

test('tabsSignature is stable while nothing the strip draws changes', () => {
  const base = state([tab('a'), tab('b', { active: true })], 'b');
  const cursorToggle = { ...base, cursor: { enabled: true } } as BrowserState;
  assert.equal(tabsSignature(base), tabsSignature(cursorToggle));
  assert.equal(tabsSignature(base), tabsSignature(state([tab('a'), tab('b', { active: true })], 'b')));
});

test('tabsSignature changes when a tab is added, activated, retitled or starts loading', () => {
  const base = state([tab('a'), tab('b')], 'a');
  assert.notEqual(tabsSignature(base), tabsSignature(state([tab('a'), tab('b'), tab('c')], 'a')));
  assert.notEqual(tabsSignature(base), tabsSignature(state([tab('a'), tab('b')], 'b')));
  assert.notEqual(
    tabsSignature(base),
    tabsSignature(state([tab('a'), tab('b', { title: 'Other' })], 'a')),
  );
  assert.notEqual(
    tabsSignature(base),
    tabsSignature(state([tab('a'), tab('b', { loading: true })], 'a')),
  );
});

test('activeTabPosition reports the 1-based active tab, 0 when nothing is active', () => {
  assert.equal(activeTabPosition(state([tab('a'), tab('b'), tab('c')], 'c')), 3);
  assert.equal(activeTabPosition(state([tab('a', { active: true })], 'missing')), 1);
  assert.equal(activeTabPosition(state([tab('a'), tab('b')], 'missing')), 0);
  assert.equal(activeTabPosition(state([], '')), 0);
});

test('middle-click closes a tab only when the setting is on', () => {
  const open = { ...state([tab('a'), tab('b')], 'a'), middleClickClosesTabs: true } as BrowserState;
  assert.equal(middleClickClosesTab(open, 1), true);
  assert.equal(middleClickClosesTab({ ...open, middleClickClosesTabs: false }, 1), false);
  assert.equal(middleClickClosesTab(open, 0), false);
  assert.equal(middleClickClosesTab(open, 2), false);
});

test('middle-click on an empty strip does nothing', () => {
  const empty = { ...state([], ''), middleClickClosesTabs: true } as BrowserState;
  assert.equal(middleClickClosesTab(empty, 1), false);
});

test('the counter says nothing about a single tab that is alone in its workspace', () => {
  assert.equal(tabCounterLabel(state([tab('a', { active: true })], 'a')), '');
  assert.equal(tabCounterLabel(state([], '')), '');
});

test('the counter counts inside the workspace and reports tabs parked elsewhere', () => {
  const here = state([tab('a', { active: true }), tab('b')], 'a');
  assert.equal(tabCounterLabel(here), '1/2');
  // Two workspaces' worth of tabs, but only this set is ever painted — so the rest is a number.
  // Kept to one short word: the counter shares the bar with the strip it describes.
  assert.equal(tabCounterLabel({ ...here, otherTabs: 3 } as BrowserState), '1/2 \u00b7 3 parked');
  assert.equal(
    tabCounterLabel({ ...state([tab('a', { active: true })], 'a'), otherTabs: 1 } as BrowserState),
    '1 parked',
  );
});

test('a tab opening in another workspace repaints the strip', () => {
  const here = state([tab('a', { active: true })], 'a');
  assert.notEqual(tabsSignature(here), tabsSignature({ ...here, otherTabs: 1 } as BrowserState));
});

test('a parked tab set repaints the strip even while the visible tabs do not change', () => {
  const here = state([tab('a', { active: true })], 'a');
  const parked = { workspace: 'D:/work/other', label: 'other', tabs: [tab('b')] };
  assert.notEqual(tabsSignature({ ...here, parked: [parked] } as BrowserState), tabsSignature(here));
  // A tab opening inside a parked set repaints too: its entry gains a tab count.
  const grown = { ...parked, tabs: [tab('b'), tab('c')] };
  assert.notEqual(
    tabsSignature({ ...here, parked: [parked] } as BrowserState),
    tabsSignature({ ...here, parked: [grown] } as BrowserState),
  );
});

test('a parked entry names the workspace it switches to and what waits there', () => {
  const set = { workspace: 'D:/work/client-app', label: 'client-app', tabs: [tab('a'), tab('b')] };
  assert.equal(parkedChipTitle(set), 'Switch to client-app — Page a, Page b');
});

test('a hibernated tab says so in the strip', () => {
  // The page is on disk and its renderer is gone: the label has to say so, or a sleeping tab
  // reads as a live one that happens to be blank.
  assert.equal(tabLabel(tab('a', { hibernated: true })), `${HIBERNATED_MARK} Page a`);
  // Sleeping wins over loading: a hibernated tab has no load to be watching.
  assert.equal(
    tabLabel(tab('a', { hibernated: true, loading: true })),
    `${HIBERNATED_MARK} Page a`,
  );
  assert.equal(
    tabLabel(tab('a', { hibernated: true, title: '', url: '' })),
    `${HIBERNATED_MARK} untitled`,
  );
  assert.equal(tabLabel(tab('a')), 'Page a');
});

test('a tab falling asleep repaints the strip', () => {
  const awake = state([tab('a', { active: true })], 'a');
  const asleep = state([tab('a', { active: true, hibernated: true })], 'a');
  assert.notEqual(tabsSignature(awake), tabsSignature(asleep));
});
