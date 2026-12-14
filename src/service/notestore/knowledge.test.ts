import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { indexKnowledge } from './knowledge';
import { scanMarkdown } from './scan';

/**
 * Knowledge folders on the shared scanner: a docs tree the user attached is indexed by the
 * same scanner that reads notes and skills, so the prompt can name what is in it.
 */

function box(): { root: string; done(): void; write(rel: string, text: string): void } {
  const root = mkdtempSync(join(tmpdir(), 'knowledge-scan-'));
  return {
    root,
    write(rel, text) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text, 'utf8');
    },
    done: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('knowledge: the tree layout finds documents at any depth, with their titles', async () => {
  const b = box();
  try {
    b.write('README.md', '# Runbook index\n\nStart here.\n');
    b.write('deploy/rollback.md', '---\ntitle: Rolling back a release\n---\n\nSteps.\n');
    b.write('deploy/notes/checklist.md', 'No heading at all, just prose.\n');
    b.write('assets/logo.png', 'not markdown');

    const index = await indexKnowledge(b.root);
    assert.deepEqual(
      index.docs.map((doc) => doc.path),
      ['deploy/notes/checklist.md', 'deploy/rollback.md', 'README.md'],
    );
    assert.deepEqual(
      index.docs.map((doc) => doc.title),
      ['checklist', 'Rolling back a release', 'Runbook index'],
    );
    assert.equal(index.total, 3);
    assert.equal(index.skipped, 0);
  } finally {
    b.done();
  }
});

test('knowledge: hidden folders and node_modules are never knowledge', async () => {
  const b = box();
  try {
    b.write('guide.md', '# Guide\n');
    b.write('.obsidian/workspace.md', '# Private\n');
    b.write('node_modules/pkg/readme.md', '# Not yours\n');

    const index = await indexKnowledge(b.root);
    assert.deepEqual(
      index.docs.map((doc) => doc.path),
      ['guide.md'],
    );
  } finally {
    b.done();
  }
});

test('knowledge: a file too large to read is counted, not silently dropped', async () => {
  const b = box();
  try {
    b.write('small.md', '# Small\n');
    b.write('huge.md', `# Huge\n\n${'x'.repeat(4096)}\n`);

    const index = await indexKnowledge(b.root, { maxBytes: 512 });
    assert.deepEqual(
      index.docs.map((doc) => doc.path),
      ['small.md'],
    );
    assert.equal(index.skipped, 1);
  } finally {
    b.done();
  }
});

test('knowledge: a missing folder scans as empty and never throws', async () => {
  const index = await indexKnowledge(join(tmpdir(), 'no-such-knowledge-folder-xyz'));
  assert.equal(index.docs.length, 0);
  assert.equal(index.total, 0);
  assert.equal((await scanMarkdown(join(tmpdir(), 'no-such-knowledge-folder-xyz'), { layout: 'tree' })).length, 0);
});
