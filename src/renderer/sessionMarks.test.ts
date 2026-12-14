import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserState, BrowserTabInfo } from '../shared/browser';
import { sameTabCounts, sessionTabCounts } from './sessionMarks';

function tab(id: string, sessionId?: string): BrowserTabInfo {
  return {
    id,
    url: 'https://example.test/',
    title: id,
    loading: false,
    active: false,
    ...(sessionId ? { sessionId } : {}),
  };
}

function state(tabs: BrowserTabInfo[], parked: BrowserTabInfo[] = []): BrowserState {
  return {
    visible: true,
    activeTabId: tabs[0]?.id,
    tabs,
    ...(parked.length ? { parked: [{ root: '/other', tabs: parked }] } : {}),
  } as BrowserState;
}

test('a session is counted once per tab it opened', () => {
  const counts = sessionTabCounts(state([tab('a', 's1'), tab('b', 's1'), tab('c', 's2')]));
  assert.equal(counts.get('s1'), 2);
  assert.equal(counts.get('s2'), 1);
});

test('a page the user opened by hand is counted for no session', () => {
  const counts = sessionTabCounts(state([tab('a'), tab('b', 's1')]));
  assert.deepEqual([...counts], [['s1', 1]]);
});

test('tabs parked in another workspace still count for their session', () => {
  const counts = sessionTabCounts(state([tab('a', 's1')], [tab('b', 's1'), tab('c', 's2')]));
  assert.equal(counts.get('s1'), 2);
  assert.equal(counts.get('s2'), 1);
});

test('no tabs means no marked sessions', () => {
  assert.equal(sessionTabCounts(state([])).size, 0);
});

test('counts that differ only in order are the same counts', () => {
  const a = new Map([['s1', 1], ['s2', 2]]);
  assert.equal(sameTabCounts(a, new Map([['s2', 2], ['s1', 1]])), true);
  assert.equal(sameTabCounts(a, new Map([['s1', 1]])), false);
  assert.equal(sameTabCounts(a, new Map([['s1', 1], ['s2', 3]])), false);
  assert.equal(sameTabCounts(new Map(), new Map()), true);
});
