/**
 * The two blanket grants, and the words both surfaces call them.
 *
 * `filesystem.autoRunWorkspace` and `shell.autoRunInterpreter` each drop the approval card for a
 * whole class of action at once, and each is offered from two places: **Settings → Permissions**
 * and the permissions page of first-run setup. The labels live here so the two surfaces cannot
 * drift apart — a switch renamed in one is renamed in the other by the same edit, and
 * `onboardingPermissions.test.ts` pins both files to these constants.
 */

/** `filesystem.autoRunWorkspace` — every write the file policy allows needs no approval card. */
export const WORKSPACE_WRITE_GRANT_LABEL = 'Write anywhere in the workspace without asking';

/** `shell.autoRunInterpreter` — the interpreter rule is dropped for every form at once. */
export const INTERPRETER_GRANT_LABEL = 'Run interpreter commands without asking';
