import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { INTERPRETER_GRANT_LABEL, WORKSPACE_WRITE_GRANT_LABEL } from '../shared/permissionGrants';

/**
 * The two blanket permission grants are offered from two surfaces — Settings → Permissions and
 * the permissions page of the first-run wizard — and they must not drift apart. The policy
 * engine has its own tests; what is pinned here is the wiring: both surfaces paint the shared
 * labels, the wizard reads the policy live and commits through the app, and the summary page
 * repeats the answer back.
 */

/** The repo is CRLF; normalise so the multi-line source checks below read as written. */
const readLf = (path: string): string => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

const WIZARD = readLf('src/renderer/onboardingWizard.ts');
const PANEL = readLf('src/renderer/permissionsPanel.ts');
const MAIN = readLf('src/renderer/main.ts');

/** [policy field, the shared label constant, the wizard's own draft key] */
const GRANTS: Array<[string, string, string]> = [
  ['filesystem.autoRunWorkspace', 'WORKSPACE_WRITE_GRANT_LABEL', 'workspace'],
  ['shell.autoRunInterpreter', 'INTERPRETER_GRANT_LABEL', 'interpreter'],
];

test('the two labels are one copy, and they say what the docs say', () => {
  assert.equal(WORKSPACE_WRITE_GRANT_LABEL, 'Write anywhere in the workspace without asking');
  assert.equal(INTERPRETER_GRANT_LABEL, 'Run interpreter commands without asking');
});

test('both surfaces paint the shared labels instead of their own copy', () => {
  for (const [, constant, key] of GRANTS) {
    assert.ok(PANEL.includes(`toggle(\n        ${constant},`), `Settings → Permissions paints ${constant}`);
    assert.ok(WIZARD.includes(`toggle(\n            ${constant},`), `the wizard paints ${constant}`);
    // Neither surface may hard-code the wording: one edit has to move both switches.
    assert.ok(!PANEL.includes(`'${constant}'`), `${constant} is not re-typed in the panel`);
    assert.ok(!WIZARD.includes(`'${constant}'`), `${constant} is not re-typed in the wizard`);
    assert.ok(
      WIZARD.includes(`draft.autoRun.${key}`),
      `the wizard's switch is keyed to draft.autoRun.${key}`,
    );
  }
  for (const file of [PANEL, WIZARD]) {
    assert.match(
      file,
      /import \{[^}]*INTERPRETER_GRANT_LABEL[^}]*\} from '\.\.\/shared\/permissionGrants'/,
      'the labels come from src/shared/permissionGrants.ts',
    );
  }
});

test('each switch reads and writes its own policy field', () => {
  for (const [field, , key] of GRANTS) {
    assert.ok(PANEL.includes(`policy.${field} === true`), `Settings reads ${field}`);
    assert.ok(PANEL.includes(`draft.${field} = checked`), `Settings writes ${field}`);
    assert.ok(MAIN.includes(`${field} === true`), `the wizard reads ${field} straight off the policy`);
    assert.ok(
      MAIN.includes(`${field.split('.')[1]}: next.${key}`),
      `the wizard save assigns ${field} from next.${key}`,
    );
  }
});

test('the wizard hands the page the policy, it does not keep its own copy', () => {
  assert.ok(WIZARD.includes('autoRun(): AutoRunDraft;'), 'the wizard reads the switches live');
  assert.ok(
    WIZARD.includes('saveAutoRun(next: AutoRunDraft): Promise<string | undefined>;'),
    'the wizard asks the app to persist them',
  );
  // Same call the Permissions panel saves through, so the audit trail and the undo row read
  // exactly as if the switch had been flipped in Settings.
  assert.match(MAIN, /autoRun: \(\) => \(\{\s*\n\s*workspace:/);
  const saved = MAIN.slice(MAIN.indexOf('saveAutoRun: async'));
  assert.ok(saved.slice(0, 900).includes('await savePolicy({'), 'it saves through savePolicy');
});

test('Continue stays on the page when the permissions do not save', () => {
  const commit = WIZARD.slice(WIZARD.indexOf("if (draft.step === 'permissions')"));
  assert.ok(
    commit.slice(0, 800).includes('await deps.saveAutoRun({ ...draft.autoRun })'),
    'the permissions page commits the switches',
  );
  assert.ok(
    commit.slice(0, 1200).includes('draft.error = autoRunError'),
    'a refused save surfaces instead of advancing',
  );
});

test('the last page repeats both answers back', () => {
  assert.ok(WIZARD.includes("['Workspace writes'"), 'the summary names workspace writes');
  assert.ok(WIZARD.includes("['Interpreter commands'"), 'the summary names interpreter commands');
  for (const [, , key] of GRANTS) {
    assert.ok(
      WIZARD.includes(`draft.autoRun.${key} ? 'no approval card' : 'asks first'`),
      `the summary states the ${key} answer as it will run`,
    );
  }
});
