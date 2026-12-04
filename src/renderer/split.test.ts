import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CHAT_FLOOR,
  EVEN_STAGE_W,
  GRIP_W,
  STAGE_MIN,
  agentRevealSplits,
  browserNeedsTab,
  clampStageWidth,
  parseSplitOn,
  renderedStageWidth,
  splitVisible,
  stageCssWidth,
} from './split';

test('clampStageWidth keeps the stage inside its own minimum and the chat floor', () => {
  // 1200px of room: the stage may take 1200 - 360 = 840 at most.
  assert.equal(clampStageWidth(520, 1200), 520);
  assert.equal(clampStageWidth(10, 1200), STAGE_MIN);
  assert.equal(clampStageWidth(2000, 1200), 1200 - CHAT_FLOOR);
});

test('clampStageWidth falls back to the stage minimum before the body is laid out', () => {
  // No width to measure yet: a min-width stage beats a negative maximum.
  assert.equal(clampStageWidth(520, 0), STAGE_MIN);
  assert.equal(clampStageWidth(STAGE_MIN + CHAT_FLOOR, 0), STAGE_MIN);
});

test('clampStageWidth never grows the stage past the room when the window is tiny', () => {
  // Narrower than stage + chat: the minimum wins, the chat gives way in CSS.
  assert.equal(clampStageWidth(520, STAGE_MIN), STAGE_MIN);
  assert.equal(clampStageWidth(520, CHAT_FLOOR), STAGE_MIN);
});

test('an unsized split is even, and a drag starts where the grip already is', () => {
  // 1200px of row: each column gets (1200 - 7) / 2, rounded to whole pixels.
  assert.equal(renderedStageWidth(null, 1200), 597);
  assert.equal(renderedStageWidth(null, 1200), Math.round((1200 - GRIP_W) / 2));
  // Before the split is laid out there is no row to halve, so the clamp falls back to the
  // stage minimum — a first drag never starts from nothing.
  assert.equal(renderedStageWidth(null, 0), STAGE_MIN);
  // A width the user set wins — still held to the stage minimum and the chat floor.
  assert.equal(renderedStageWidth(520, 1200), 520);
  assert.equal(renderedStageWidth(20, 1200), STAGE_MIN);
  assert.equal(renderedStageWidth(2000, 1200), 1200 - CHAT_FLOOR);
});

test('stageCssWidth keeps an unsized split in percentages so it follows the window', () => {
  assert.equal(stageCssWidth(null), EVEN_STAGE_W);
  assert.equal(stageCssWidth(480), '480px');
});

test('splitVisible only splits while a document or the browser is on screen', () => {
  assert.equal(splitVisible(true, 'doc'), true);
  assert.equal(splitVisible(true, 'browser'), true);
  // The chat alone has no second column to put beside it.
  assert.equal(splitVisible(true, 'chat'), false);
  assert.equal(splitVisible(false, 'doc'), false);
  assert.equal(splitVisible(false, 'chat'), false);
  // A docked browser is stage content, so the chat splits beside it.
  assert.equal(splitVisible(true, 'chat', true), true);
  assert.equal(splitVisible(false, 'chat', true), false);
});

test('parseSplitOn splits unless the user said otherwise', () => {
  // Nothing stored is the default, and the default is a split: an arriving page gets a column
  // beside the chat instead of taking the chat's place.
  assert.equal(parseSplitOn(''), true);
  assert.equal(parseSplitOn('1'), true);
  // An explicit off is a real choice, and it is answered with the tabbed layout.
  assert.equal(parseSplitOn('0'), false);
});

test('browserNeedsTab makes an opened page the Browser tab when it cannot be a column', () => {
  // Split off: one panel, so the page is the Browser tab — never a band over the chat. It needs
  // no move when that tab is already the view on screen.
  assert.equal(browserNeedsTab(false, 'chat'), true);
  assert.equal(browserNeedsTab(false, 'doc'), true);
  assert.equal(browserNeedsTab(false, 'browser'), false);
  // Split on: the chat view has the stage column for the page, and a document already owns it.
  assert.equal(browserNeedsTab(true, 'chat'), false);
  assert.equal(browserNeedsTab(true, 'doc'), true);
  assert.equal(browserNeedsTab(true, 'browser'), false);
});

test('agentRevealSplits splits for the page the agent opens, never for its own', () => {
  // The agent opens the browser while the conversation continues, so the split comes back even
  // when the user had folded it away: the page must not take the chat's place.
  assert.equal(agentRevealSplits('agent', false, true), true);
  // Already split: nothing to change, and nothing written back to storage.
  assert.equal(agentRevealSplits('agent', true, true), false);
  // A tab the agent opened into a dock that is already up is a change of page, not a reason to
  // re-arrange a single panel the user chose.
  assert.equal(agentRevealSplits('agent', false, false), false);
  // A page the user asked for themselves keeps the layout they chose (the Browser tab), and a
  // state with no origin at all — an older host — must not second-guess them either.
  assert.equal(agentRevealSplits('user', false, true), false);
  assert.equal(agentRevealSplits('user', true, true), false);
  assert.equal(agentRevealSplits(undefined, false, true), false);
});
