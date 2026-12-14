import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AuditLog } from '../audit';
import { NoteStore } from '../notestore/store';
import type { NoteOptions } from '../notestore/store';
import { GoalStore, MemoryStore, TodoStore } from '../stores';
import { controlTools } from './control';
import type { ToolContext } from '../../shared/tools';

/**
 * The memory surface the agent actually calls: five tools over NoteStore, with the legacy
 * JSON map reachable only when memory.legacy is on.
 */

function sandbox(): { home: string; cwd: string; done(): void } {
  const root = mkdtempSync(join(tmpdir(), 'memory-tools-'));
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

type Handler = (args: Record<string, unknown>) => Promise<unknown>;

function tools(
  cwd: string,
  legacy = false,
  noteOptions: NoteOptions = { inRepo: false },
  as: { sessionId: string; parentSessionId?: string } = { sessionId: 's' },
): Record<string, Handler> {
  const list = controlTools({
    goals: new GoalStore(),
    todos: new TodoStore(),
    memory: new MemoryStore(),
    notes: new NoteStore(),
    noteOptions: () => noteOptions,
    audit: new AuditLog(join(tmpdir(), 'memory-tools-audit.jsonl')),
    memoryLegacy: () => legacy,
    goalTodoEnabled: false,
  });
  const ctx = { cwd, mode: 'act', workspaceRoots: [cwd], ...as } as unknown as ToolContext;
  const out: Record<string, Handler> = {};
  for (const tool of list) {
    if (!tool.name.startsWith('memory_')) continue;
    out[tool.name] = (args) => Promise.resolve(tool.handler(args, ctx));
  }
  return out;
}

/** Tool results carry their payload as one JSON string; parse it back for assertions. */
function payload(result: unknown): Record<string, unknown> {
  const text = (result as { content?: string }).content ?? '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

function text(result: unknown): string {
  return (result as { content?: string }).content ?? '';
}

/**
 * A subagent may recall memory but may not change what every later session is told: its
 * memory_write is staged as a proposal, and nothing is remembered until the user keeps it.
 */
test('memory tools: a subagent stages a proposal instead of writing a note', async () => {
  const box = sandbox();
  try {
    const parent = tools(box.cwd);
    const child = tools(box.cwd, false, { inRepo: false }, { sessionId: 'sub-9', parentSessionId: 'main' });

    const staged = payload(
      await child.memory_write({ key: 'Deploy.Step', value: 'Run npm run dist before tagging.' }),
    );
    assert.equal(staged.staged, true);
    assert.equal(staged.key, 'deploy-step');
    assert.equal(staged.path, 'proposals/sub-9/deploy-step.md');
    assert.match(String(staged.note), /staged for user review/);

    // staged, not remembered: no tool of the parent's sees it as a note
    assert.equal((payload(await parent.memory_list({})).notes as unknown[]).length, 0);
    assert.equal(payload(await parent.memory_search({ query: 'tagging' })).results instanceof Array, true);
    assert.equal((payload(await parent.memory_search({ query: 'tagging' })).results as unknown[]).length, 0);

    // and the write is not lost: it is on disk under proposals/<session>/
    const root = await new NoteStore().workspaceRoot(box.cwd);
    const file = join(root, 'proposals', 'sub-9', 'deploy-step.md');
    assert.match(readFileSync(file, 'utf8'), /Run npm run dist before tagging/);

    // the parent's own write is a note, exactly as before
    const direct = payload(await parent.memory_write({ key: 'direct', value: 'Written by the main session.' }));
    assert.equal(direct.staged, undefined);
    assert.equal(payload(await parent.memory_read({ key: 'direct' })).body, 'Written by the main session.');
  } finally {
    box.done();
  }
});

test('memory tools: the legacy map refuses a subagent write outright', async () => {
  const box = sandbox();
  try {
    const child = tools(box.cwd, true, { inRepo: false }, { sessionId: 'sub-9', parentSessionId: 'main' });
    const refused = text(await child.memory_write({ key: 'anything', value: 'x' }));
    assert.match(refused, /subagent may not write memory/);
  } finally {
    box.done();
  }
});

test('memory tools: write, read, search and list round-trip a note', async () => {
  const box = sandbox();
  try {
    const api = tools(box.cwd);
    const written = payload(
      await api.memory_write({
        key: 'notepad-save-shortcut',
        value: 'Ctrl+S saves in the editor.',
        category: 'context',
        tags: ['notepad'],
      }),
    );
    assert.equal(written.ok, true);
    assert.equal(written.key, 'notepad-save-shortcut');
    assert.equal(written.path, 'notepad-save-shortcut.md');
    assert.deepEqual(written.warnings, []);

    const read = payload(await api.memory_read({ key: 'notepad-save-shortcut' }));
    assert.equal(read.body, 'Ctrl+S saves in the editor.');
    assert.equal((read.meta as { category: string }).category, 'context');

    const found = payload(await api.memory_search({ query: 'notepad save' }));
    const hits = found.results as Array<{ key: string; snippet: string }>;
    assert.equal(hits.length, 1);
    assert.equal(hits[0].key, 'notepad-save-shortcut');
    assert.match(hits[0].snippet, /Ctrl\+S/);

    const listed = payload(await api.memory_list({}));
    assert.equal((listed.notes as Array<{ key: string }>)[0].key, 'notepad-save-shortcut');
    assert.equal(listed.total, 1);
  } finally {
    box.done();
  }
});

test('memory tools: a bad category is refused, a messy key is normalised', async () => {
  const box = sandbox();
  try {
    const api = tools(box.cwd);
    const badCategory = await api.memory_write({ key: 'x', value: 'y', category: 'nonsense' });
    assert.match(text(badCategory), /category/);
    assert.equal(payload(await api.memory_list({})).total, 0);

    const normalised = payload(await api.memory_write({ key: 'Not A Key!', value: 'y' }));
    assert.equal(normalised.key, 'not-a-key');
    assert.equal(payload(await api.memory_list({})).total, 1);
  } finally {
    box.done();
  }
});

test('memory tools: a supersedes pointing at nothing comes back as a warning', async () => {
  const box = sandbox();
  try {
    const api = tools(box.cwd);
    await api.memory_write({ key: 'old-note', value: 'first' });
    const result = payload(
      await api.memory_write({ key: 'new-note', value: 'second', supersedes: ['old-note', 'gone'] }),
    );
    assert.deepEqual(result.warnings, ['supersedes unknown key "gone"']);
  } finally {
    box.done();
  }
});

test('memory tools: skipped files are reported by invalid, and a missing key is not an error', async () => {
  const box = sandbox();
  try {
    const api = tools(box.cwd);
    await api.memory_write({ key: 'good', value: 'fine' });
    const { writeFileSync } = await import('node:fs');
    const home = process.env.BEECODE_HOME ?? '';
    const userNotes = join(home, 'memory', 'notes');
    mkdirSync(userNotes, { recursive: true });
    writeFileSync(
      join(userNotes, 'broken.md'),
      ['---', 'key: broken', 'category: context', '---', '', 'no updated field', ''].join('\n'),
      'utf8',
    );
    const listing = payload(await api.memory_list({ invalid: true }));
    const skipped = listing.invalid as Array<{ path: string; reason: string }>;
    assert.equal(skipped.length, 1);
    assert.match(skipped[0].path, /broken\.md$/);
    assert.match(skipped[0].reason, /updated/);
    assert.equal(payload(await api.memory_read({ key: 'nope' })).note, null);
  } finally {
    box.done();
  }
});

test('memory tools: legacy mode still reads and writes the old JSON map', async () => {
  const box = sandbox();
  try {
    const api = tools(box.cwd, true);
    await api.memory_write({ key: 'legacy-key', value: 'legacy value' });
    const read = payload(await api.memory_read({ key: 'legacy-key' }));
    assert.equal(read.body, 'legacy value');
    const found = payload(await api.memory_search({ query: 'legacy' }));
    assert.equal((found.results as Array<{ key: string }>)[0].key, 'legacy-key');
    const listed = payload(await api.memory_list({}));
    assert.equal((listed.notes as Array<{ key: string }>)[0].key, 'legacy-key');
  } finally {
    box.done();
  }
});

test('memory tools: memory_delete removes the note and says so when there was none', async () => {
  const box = sandbox();
  try {
    const api = tools(box.cwd);
    await api.memory_write({ key: 'temporary', value: 'only true today' });
    assert.equal(payload(await api.memory_list({})).total, 1);

    const removed = payload(await api.memory_delete({ key: 'temporary' }));
    assert.equal(removed.removed, true);
    assert.equal(removed.key, 'temporary');
    assert.equal(payload(await api.memory_list({})).total, 0);

    const missing = payload(await api.memory_delete({ key: 'never-existed' }));
    assert.equal(missing.removed, false);
    assert.match(String(missing.hint), /memory_list/);

    const legacy = tools(box.cwd, true);
    assert.match(String(payload(await legacy.memory_delete({ key: 'temporary' })).error), /memory\.legacy/);
  } finally {
    box.done();
  }
});

test('memory tools: a full scope refuses a new key and the error names the way out', async () => {
  const box = sandbox();
  try {
    const api = tools(box.cwd, false, { inRepo: false, maxNotes: { workspace: 1, user: 10 } });
    await api.memory_write({ key: 'first', value: 'one' });
    const full = payload(await api.memory_write({ key: 'second', value: 'two' }));
    assert.match(String(full.error), /the workspace memory scope is full \(1 notes\)/);
    assert.match(String(full.error), /memory_delete/);
    assert.equal(payload(await api.memory_list({})).total, 1);

    await api.memory_delete({ key: 'first' });
    assert.equal(payload(await api.memory_write({ key: 'second', value: 'two' })).ok, true);
  } finally {
    box.done();
  }
});

test('memory tools: memory_link appends a ref once and reports a missing source', async () => {
  const box = sandbox();
  try {
    const api = tools(box.cwd);
    await api.memory_write({ key: 'build-gate', value: 'npm run check is the gate.' });
    await api.memory_write({ key: 'smoke-quirk', value: 'The smoke gate opens the browser tab.' });

    const linked = payload(await api.memory_link({ from: 'build-gate', to: 'smoke-quirk' }));
    assert.equal(linked.linked, true);
    assert.equal(linked.added, true);
    assert.deepEqual(linked.refs, ['[[smoke-quirk]]']);

    const again = payload(await api.memory_link({ from: 'build-gate', to: 'smoke-quirk' }));
    assert.equal(again.added, false);

    const missing = payload(await api.memory_link({ from: 'nope', to: 'smoke-quirk' }));
    assert.equal(missing.linked, false);
    assert.match(String(missing.hint), /memory_list/);
  } finally {
    box.done();
  }
});
