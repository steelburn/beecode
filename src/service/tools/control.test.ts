import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NoteStore } from '../notestore/store';
import { GoalStore, MemoryStore, TodoStore } from '../stores';
import { controlTools } from './control';
import type { ToolContext } from '../../shared/tools';

/**
 * The memory surface the agent actually calls: four tools over NoteStore, with the legacy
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

function tools(cwd: string, legacy = false): Record<string, Handler> {
  const list = controlTools({
    goals: new GoalStore(),
    todos: new TodoStore(),
    memory: new MemoryStore(),
    notes: new NoteStore(),
    noteOptions: () => ({ inRepo: false }),
    memoryLegacy: () => legacy,
    goalTodoEnabled: false,
  });
  const ctx = { sessionId: 's', cwd, mode: 'act', workspaceRoots: [cwd] } as unknown as ToolContext;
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
