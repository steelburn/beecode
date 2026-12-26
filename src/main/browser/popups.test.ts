import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { decidePopup, popupWantsBackground, type PopupInput } from './popups';

function input(extra: Partial<PopupInput> = {}): PopupInput {
  return {
    navigationAllowed: true,
    agentGestureUntil: 0,
    userGestureUntil: 0,
    now: 1_000,
    ...extra,
  };
}

test('a scheme the policy refuses is blocked whatever else is true', () => {
  assert.equal(decidePopup(input({ navigationAllowed: false })), 'block');
  assert.equal(decidePopup(input({ navigationAllowed: false, userGestureUntil: 9_999 })), 'block');
  assert.equal(decidePopup(input({ navigationAllowed: false, agentGestureUntil: 9_999 })), 'block');
});

test("the agent's own click keeps its hidden courier window", () => {
  assert.equal(decidePopup(input({ agentGestureUntil: 2_000 })), 'courier');
});

test('a click by the person opens a tab instead of vanishing', () => {
  // The regression: a target=_blank link clicked with the mouse reached the handler with no
  // agent gesture and was denied outright, so nothing happened and the log took the blame.
  assert.equal(decidePopup(input({ userGestureUntil: 2_000 })), 'tab');
});

test('a page script opening a window on its own gets nothing', () => {
  assert.equal(decidePopup(input({ now: 5_000, agentGestureUntil: 2_000, userGestureUntil: 3_000 })), 'block');
});

test('the gesture deadlines are deadlines, not floors', () => {
  assert.equal(decidePopup(input({ agentGestureUntil: 999, now: 1_000 })), 'block');
  assert.equal(decidePopup(input({ agentGestureUntil: 1_000, now: 1_000 })), 'block');
  assert.equal(decidePopup(input({ userGestureUntil: 1_000, now: 1_000 })), 'block');
});

test('an agent click inside a human gesture window still downloads', () => {
  // Both armed: the agent drove the page a human had just touched. The download matters more
  // than the tab, and it is the narrower case, so it wins.
  assert.equal(decidePopup(input({ agentGestureUntil: 2_000, userGestureUntil: 2_500 })), 'courier');
});

test('the disposition decides whether the new tab takes the focus', () => {
  assert.equal(popupWantsBackground('background-tab'), true);
  assert.equal(popupWantsBackground('foreground-tab'), false);
  assert.equal(popupWantsBackground('new-window'), false);
  assert.equal(popupWantsBackground('default'), false);
});

test('host.ts really decides popups with this module, from input it observed itself', () => {
  // The verdicts above are worthless if the decision is never reached: this pins the wiring, not
  // just the logic. `host.ts` is read as source because the alternative is an Electron runtime,
  // which a plain-node test cannot have.
  const host = readFileSync('src/main/browser/host.ts', 'utf8');
  assert.match(host, /import \{[^}]*decidePopup[^}]*\} from '\.\/popups'/, 'host.ts imports the decision');
  // Called, not merely imported — an import alone would leave the handler on the old branch.
  assert.match(host, /decidePopup\(/, 'the window-open handler consults decidePopup');
  assert.match(host, /popupWantsBackground\(/, 'a user link becomes a tab through popupWantsBackground');
  // Both gesture deadlines are passed in, and both are armed by the host from input it saw: the
  // agent's injected action, and real mouse or key events the main process sees before the page.
  assert.match(host, /agentGestureUntil: tab\.gestureUntil/);
  assert.match(host, /userGestureUntil: tab\.userGestureUntil/);
  assert.match(host, /on\('before-mouse-event'/, 'real mouse input arms the human gesture window');
  assert.match(host, /on\('before-input-event'/, 'real key input arms it too');
});
