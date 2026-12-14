import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NoteStore } from './store';
import {
  acceptProposal,
  discardProposal,
  listProposals,
  parseProposalId,
  proposeNote,
  sessionSlug,
} from './proposals';

/**
 * Proposed notes: what a subagent may do instead of writing memory. Nothing is remembered
 * until the user keeps it, and a proposal that could not be kept is refused when it is made.
 */

function sandbox(): { home: string; cwd: string; done(): void } {
  const root = mkdtempSync(join(tmpdir(), 'notes-proposals-'));
  const home = join(root, 'home');
  const cwd = join(root, 'workspace');
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const previous = process.env.BEECODE_HOME;
  process.env.BEECODE_HOME = home;
  return {
    home,
    cwd,
    done: () => {
      if (previous === undefined) delete process.env.BEECODE_HOME;
      else process.env.BEECODE_HOME = previous;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('proposals: a staged note is not a note until the user keeps it', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    const staged = await proposeNote(
      store,
      box.cwd,
      { key: 'Deploy.Step', value: 'Run npm run dist before tagging.', category: 'context' },
      { session: 'sub-1' },
    );
    assert.equal(staged.key, 'deploy-step');
    assert.equal(staged.id, 'sub-1/deploy-step');

    const root = await store.workspaceRoot(box.cwd);
    const file = join(root, 'proposals', 'sub-1', 'deploy-step.md');
    assert.equal(existsSync(file), true);
    assert.match(readFileSync(file, 'utf8'), /trust: agent/);

    // staged, not remembered: the store and the prompt block do not see it
    assert.equal((await store.list(box.cwd)).notes.length, 0);
    assert.equal((await store.describe(box.cwd)).includes('deploy-step'), false);
    assert.equal((await listProposals(store, box.cwd)).length, 1);

    const kept = await acceptProposal(store, box.cwd, staged.id);
    assert.equal(kept.key, 'deploy-step');
    assert.equal((await store.list(box.cwd)).notes.length, 1);
    assert.equal((await listProposals(store, box.cwd)).length, 0);
    assert.equal(existsSync(join(root, 'proposals', 'sub-1')), false);
  } finally {
    box.done();
  }
});

test('proposals: discarding writes nothing and keeps the notes as they were', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    const staged = await proposeNote(
      store,
      box.cwd,
      { key: 'maybe-useful', value: 'The user might want this later.', category: 'preference' },
      { session: 'sub-2' },
    );
    assert.equal(await discardProposal(store, box.cwd, staged.id), true);
    assert.equal((await store.list(box.cwd)).notes.length, 0);
    assert.equal((await listProposals(store, box.cwd)).length, 0);
    await assert.rejects(() => discardProposal(store, box.cwd, staged.id), /no proposed note/);
  } finally {
    box.done();
  }
});

test('proposals: a proposal the user could not keep is refused when it is made', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    await assert.rejects(
      () =>
        proposeNote(
          store,
          box.cwd,
          { key: 'rules', value: 'Always ask first.', category: 'instruction' },
          { session: 'sub-3' },
        ),
      /instruction notes are written by the user/,
    );
    await assert.rejects(
      () => proposeNote(store, box.cwd, { key: '!!!', value: 'x' }, { session: 'sub-3' }),
      /invalid memory key/,
    );
    await assert.rejects(
      () => proposeNote(store, box.cwd, { key: 'empty', value: '   ' }, { session: 'sub-3' }),
      /needs a body/,
    );
    assert.equal((await listProposals(store, box.cwd)).length, 0);
  } finally {
    box.done();
  }
});

test('proposals: a broken proposal is skipped, never listed and never fatal', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    await proposeNote(store, box.cwd, { key: 'good-one', value: 'Keep me.' }, { session: 'sub-4' });
    const root = await store.workspaceRoot(box.cwd);
    writeFileSync(join(root, 'proposals', 'sub-4', 'broken.md'), 'not a note at all\n', 'utf8');

    const listed = await listProposals(store, box.cwd);
    assert.deepEqual(
      listed.map((proposal) => proposal.key),
      ['good-one'],
    );
    assert.equal(listed[0].session, 'sub-4');
    assert.equal(listed[0].scope, 'workspace');
  } finally {
    box.done();
  }
});

test('proposals: a session id can never climb out of the notes folder', async () => {
  assert.equal(sessionSlug('../../../etc'), 'etc');
  assert.equal(sessionSlug(''), 'session');
  assert.equal(sessionSlug('Sub Session/1'), 'sub-session-1');
  assert.deepEqual(parseProposalId('sub-1/deploy-step'), { session: 'sub-1', key: 'deploy-step' });
  assert.throws(() => parseProposalId('no-separator'), /not a proposal id/);

  const box = sandbox();
  try {
    const store = new NoteStore();
    const staged = await proposeNote(
      store,
      box.cwd,
      { key: 'user-wide', value: 'Applies to every workspace.', scope: 'user' },
      { session: '../..' },
    );
    assert.equal(staged.id, 'session/user-wide');
    const root = await store.workspaceRoot(box.cwd);
    assert.equal(existsSync(join(root, 'proposals')), false);

    const kept = await acceptProposal(store, box.cwd, staged.id);
    assert.equal(kept.scope, 'user');
    const roots = await store.roots(box.cwd);
    assert.equal(existsSync(join(roots.find((r) => r.scope === 'user')!.dir, 'user-wide.md')), true);
  } finally {
    box.done();
  }
});
