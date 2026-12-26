import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { CHAT_VERBOSITY_OPTIONS } from './chatVerbosity';

/**
 * Chat verbosity is offered from three surfaces — Settings → Appearance, Configuration → Agents
 * and the first-run wizard — and they must not drift apart. The unit tests cover the levels
 * themselves; what is pinned here is the wiring: the Agents page paints the same row Appearance
 * does and is handed the same control, and the help names the level the wizard's slider lands on.
 */
const MAIN = readFileSync('src/renderer/main.ts', 'utf8');
const PANELS = readFileSync('src/renderer/panels.ts', 'utf8');
const HELP = readFileSync('src/shared/helpTopics.ts', 'utf8');

test('Configuration → Agents offers chat verbosity right under reply verbosity', () => {
  assert.match(
    PANELS,
    /export interface PanelCallbacks[\s\S]{0,400}?\n  chat: ChatVerbosityControl;/,
    'the Agents page is given the chat-verbosity control',
  );
  assert.match(PANELS, /chatVerbosityRow\(cb\.chat\)/, 'and paints the same row Appearance paints');

  const reply = PANELS.indexOf("'Reply verbosity',");
  const chat = PANELS.indexOf("'Chat verbosity',");
  assert.ok(reply > 0, 'the reply-verbosity field is still there');
  assert.ok(chat > reply && chat - reply < 1200, 'the chat picker sits beside it on the same card');
});

test('Configuration and the setup wizard share one control, not two', () => {
  const wired = MAIN.match(/chat: chatVerbosityControl,/g) ?? [];
  assert.equal(
    wired.length,
    2,
    'both the setup wizard and the panel callbacks are handed `chatVerbosityControl`',
  );

  // A count alone would pass if both wirings landed on the same surface and the wizard were left
  // out, so read each object literal: `OnboardingDeps.chat` is required, and its one caller —
  // `openOnboardingWizard({ … })` — has to hand it a `ChatVerbosityControl`.
  const opened = MAIN.indexOf('openOnboardingWizard({');
  assert.ok(opened > 0, 'main.ts opens the setup wizard');
  const deps = MAIN.slice(opened, MAIN.indexOf('\n  });', opened));
  assert.match(
    deps,
    /\n {4}chat: chatVerbosityControl,/,
    'the wizard is handed the chat-verbosity control',
  );

  const panels = MAIN.slice(MAIN.indexOf('function renderPanels'), opened);
  assert.match(panels, /\n {4}chat: chatVerbosityControl,/, 'and so are the Agents callbacks');
});

test('the help names the chat level the wizard slider lands on', () => {
  const section = HELP.slice(
    HELP.indexOf('## Chat verbosity'),
    HELP.indexOf('## Where the files are'),
  );
  assert.ok(section.length > 0, 'the settings topic still has a Chat verbosity section');
  assert.match(section, /\*\*Configuration → Agents\*\*/, 'the second picker is documented');
  assert.match(section, /First-run setup asks for both in one slider/);
  // The mapping has to say what `chatVerbosityForLevel` does, level by level.
  assert.match(section, /1 or 2 \*\*Quiet\*\*, 3 \*\*Normal\*\*, 4 or 5 \*\*Detailed\*\*/);
  for (const option of CHAT_VERBOSITY_OPTIONS) {
    assert.ok(section.includes(`**${option.label}**`), `the help names the ${option.label} level`);
  }
});
