import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeBrowserChoice, closeBrowserPrompt } from './closePrompt';

/**
 * The close prompt is small, but its one invariant is load-bearing: the button a user picks
 * maps back to the decision by *index*, so the wording and the mapping have to be checked
 * together — a reordered button list would hibernate when the user asked to drop the pages.
 */

test('the prompt asks what to do with the pages and offers all three ways out', () => {
  const prompt = closeBrowserPrompt(4);
  assert.equal(prompt.buttons.length, 3);
  assert.deepEqual(prompt.buttons, ['Hibernate pages', 'Close browser', 'Cancel']);
  assert.match(prompt.message, /close the internal browser/i);
  assert.match(prompt.detail, /4 pages/);
  assert.match(prompt.detail, /hibernate/i);
  assert.match(prompt.detail, /closing drops them/i);
});

test('a single page reads as one, not "1 pages"', () => {
  const prompt = closeBrowserPrompt(1);
  assert.match(prompt.detail, /1 page is open/);
  assert.match(prompt.detail, /opens to it again/i);
  assert.doesNotMatch(prompt.detail, /pages/);
});

test('each button index maps to the matching decision', () => {
  assert.equal(closeBrowserChoice(0), 'hibernate');
  assert.equal(closeBrowserChoice(1), 'close');
});

test('the cancel button — and any answer outside the list — changes nothing', () => {
  assert.equal(closeBrowserChoice(2), 'cancel');
  assert.equal(closeBrowserChoice(-1), 'cancel');
  // A dialog dismissed with Esc answers with the cancelId, but a platform that answers with
  // something unexpected must not be read as "close and drop the pages".
  assert.equal(closeBrowserChoice(7), 'cancel');
});

test('the button list and the decision mapping cannot drift apart', () => {
  const { buttons } = closeBrowserPrompt(2);
  assert.equal(closeBrowserChoice(0), 'hibernate');
  assert.match(buttons[0], /hibernate/i);
  assert.equal(closeBrowserChoice(1), 'close');
  assert.match(buttons[1], /close/i);
  assert.equal(closeBrowserChoice(2), 'cancel');
  assert.match(buttons[2], /cancel/i);
});

test('hibernate — the choice that cannot lose a page — is the default button', () => {
  const prompt = closeBrowserPrompt(3);
  assert.equal(prompt.defaultId, 0);
  assert.equal(closeBrowserChoice(prompt.defaultId), 'hibernate');
  assert.equal(prompt.cancelId, 2);
  assert.equal(closeBrowserChoice(prompt.cancelId), 'cancel');
});

test('the ✕ is wired from the strip through the prompt to the flush', () => {
  const host = readFileSync('src/main/browser/host.ts', 'utf8');
  // The command is in the switch and the decision comes from the prompt — never from a
  // hard-wired 'hibernate' or 'close'.
  assert.match(host, /case 'close-browser'/);
  assert.match(host, /this\.opts\.askCloseBrowser\?\.\(/);
  assert.match(host, /choice === 'close'/);
  // `explicit`: the ✕ does not wait out the quiet window a background flush respects.
  assert.match(host, /this\.flushOwner\(owner, true\)/);
  // Selecting a sleeping tab has to wake it before the sync attaches views, or the pane stays
  // empty until the next bounds report.
  assert.match(host, /if \(onScreen\) this\.page\(tab\);/);
  // The ✕ the user clicks in the top strip, and the channel it sends on.
  const area = readFileSync('src/renderer/mainArea.ts', 'utf8');
  assert.match(area, /handlers\.closeBrowser\(\)/);
  const main = readFileSync('src/renderer/main.ts', 'utf8');
  assert.match(main, /api\.browser\.command\(\{ kind: 'close-browser' \}\)/);
});
