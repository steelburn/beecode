/**
 * The workspace scratch folder (src/service/scratch.ts): throwaway output goes under
 * `.beecode/tmp/`, the folder is git-ignored, and the system prompt names it.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildSystemPrompt } from './llm/prompts';
import { ensureScratchDir, ensureStateIgnored, SCRATCH_RELATIVE, scratchDir, workspaceStateDir } from './scratch';

function workspace(): { cwd: string; done(): void } {
  const root = mkdtempSync(join(tmpdir(), 'beecode-scratch-'));
  const cwd = join(root, 'workspace');
  mkdirSync(cwd, { recursive: true });
  return { cwd, done: () => rmSync(root, { recursive: true, force: true }) };
}

test('scratch: the folder is .beecode/tmp under the workspace, and the prompt names it', () => {
  const box = workspace();
  try {
    assert.equal(SCRATCH_RELATIVE, '.beecode/tmp');
    assert.equal(workspaceStateDir(box.cwd), join(box.cwd, '.beecode'));
    assert.equal(scratchDir(box.cwd), join(box.cwd, '.beecode', 'tmp'));

    const prompt = buildSystemPrompt({
      mode: 'act',
      cwd: box.cwd,
      platform: 'win32',
      agentName: 'beeCode',
      allowedApps: '',
      subagents: [],
    });
    assert.match(prompt, /^SCRATCH FILES$/m);
    assert.ok(prompt.includes(`${SCRATCH_RELATIVE}/`), 'the path is named literally, not implied');
    assert.ok(prompt.includes(box.cwd), 'the block follows the working directory it is relative to');
  } finally {
    box.done();
  }
});

test('scratch: ensureScratchDir creates the folder and keeps .beecode out of git', async () => {
  const box = workspace();
  try {
    await ensureScratchDir(box.cwd);
    assert.ok(existsSync(join(box.cwd, '.beecode', 'tmp')), 'the folder exists before the first write');
    assert.equal(readFileSync(join(box.cwd, '.beecode', '.gitignore'), 'utf8').trim(), '*');
  } finally {
    box.done();
  }
});

test('scratch: a .gitignore the user wrote is never replaced', async () => {
  const box = workspace();
  try {
    mkdirSync(join(box.cwd, '.beecode'), { recursive: true });
    writeFileSync(join(box.cwd, '.beecode', '.gitignore'), '!slates/\n', 'utf8');
    await ensureScratchDir(box.cwd);
    assert.equal(
      readFileSync(join(box.cwd, '.beecode', '.gitignore'), 'utf8'),
      '!slates/\n',
      'their rules win, even when that leaves the folder visible to git',
    );
  } finally {
    box.done();
  }
});

test('scratch: an unwritable or absent workspace is not an error', async () => {
  const box = workspace();
  try {
    // A path that cannot be a folder: the prompt still names the scratch folder, and the file
    // tools create it on first write, so the turn must not fail here.
    const notADir = join(box.cwd, 'not-a-dir');
    writeFileSync(notADir, 'x', 'utf8');
    await ensureScratchDir(join(notADir, 'workspace'));
    await ensureScratchDir('');
    await ensureStateIgnored('');
  } finally {
    box.done();
  }
});
