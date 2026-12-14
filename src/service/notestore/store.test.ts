import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NoteStore } from './store';
import { createHash } from 'node:crypto';

/**
 * NoteStore drive-through: the notes folder is the index, `describe()` is what the model
 * sees, and the legacy JSON map migrates instead of being truncated.
 */

function sandbox(): { home: string; cwd: string; done(): void } {
  const root = mkdtempSync(join(tmpdir(), 'notestore-'));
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

function noteFile(dir: string, name: string, fields: Record<string, string>, body: string): void {
  mkdirSync(dir, { recursive: true });
  const lines = ['---', ...Object.entries(fields).map(([k, v]) => `${k}: ${v}`), '---', '', body, ''];
  writeFileSync(join(dir, name), lines.join('\n'), 'utf8');
}

test('notes: a written note is listed with its metadata', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    await store.write(box.cwd, {
      key: 'build-commands',
      category: 'context',
      trust: 'user',
      summary: 'npm run check = typecheck + tests + build + smoke',
      body: 'The full gate is npm run check.',
    });
    const listing = await store.list(box.cwd);
    assert.equal(listing.notes.length, 1);
    const note = listing.notes[0];
    assert.equal(note.key, 'build-commands');
    assert.equal(note.category, 'context');
    assert.equal(note.scope, 'workspace');
    assert.equal(note.trust, 'user');
    assert.equal(note.path, 'build-commands.md');
    // The note is a readable markdown file the user owns.
    const root = await store.workspaceRoot(box.cwd);
    assert.match(readFileSync(join(root, 'build-commands.md'), 'utf8'), /The full gate is npm run check\./);
  } finally {
    box.done();
  }
});

test('notes: a malformed file is quarantined and counted, never a whole-store failure', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    await store.write(box.cwd, { key: 'good', category: 'context', trust: 'user', body: 'fine' });
    const root = await store.workspaceRoot(box.cwd);
    writeFileSync(join(root, 'no-front-matter.md'), 'just text\n', 'utf8');
    noteFile(root, 'mismatch.md', { key: 'other', category: 'context', trust: 'user', updated: new Date().toISOString() }, 'x');

    const listing = await store.list(box.cwd);
    assert.equal(listing.notes.length, 1);
    assert.equal(listing.notes[0].key, 'good');
    const reasons = listing.skipped.map((item) => item.reason).sort();
    assert.deepEqual(reasons, ['key-mismatch', 'no-front-matter']);

    // describe() says so, so a quarantined note can never be mistaken for "no notes".
    const text = await store.describe(box.cwd);
    assert.match(text, /2 note\(s\) skipped/);
  } finally {
    box.done();
  }
});

test('describe: user notes and agent notes render as two separate blocks', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    await store.write(box.cwd, {
      key: 'ua-preset',
      category: 'preference',
      trust: 'user',
      summary: 'Dock UA via browserUserAgent',
      body: 'Use the preset.',
    });
    await store.write(box.cwd, {
      key: 'notepad-save',
      category: 'context',
      trust: 'agent',
      summary: 'Ctrl+S works after focusing the editor pane',
      body: 'Click the pane first.',
    });
    const text = await store.describe(box.cwd);
    assert.match(text, /^WORKSPACE NOTES/);
    assert.match(text, /AGENT NOTES \(written by the agent/);
    assert.ok(text.indexOf('ua-preset') < text.indexOf('notepad-save'));
    assert.match(text, /ua-preset\s+· preference · today\s+· Dock UA via browserUserAgent/);
  } finally {
    box.done();
  }
});

test('describe: a workspace note shadows the same key in user scope', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    await store.write(box.cwd, {
      key: 'conventions',
      category: 'context',
      scope: 'user',
      trust: 'user',
      summary: 'user-wide convention',
      body: 'from user scope',
    });
    await store.write(box.cwd, {
      key: 'conventions',
      category: 'context',
      scope: 'workspace',
      trust: 'user',
      summary: 'this repo overrides it',
      body: 'from workspace scope',
    });
    const listing = await store.list(box.cwd);
    assert.deepEqual(listing.shadowed, ['user:conventions']);
    const text = await store.describe(box.cwd);
    assert.match(text, /this repo overrides it/);
    assert.doesNotMatch(text, /user-wide convention/);
  } finally {
    box.done();
  }
});

test('describe: an oversized store says how many notes it had to leave out', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    for (let i = 0; i < 40; i++) {
      await store.write(box.cwd, {
        key: `note-${String(i).padStart(2, '0')}`,
        category: 'context',
        trust: 'agent',
        summary: `fact number ${i} about this workspace with a fairly long summary line`,
        body: 'body',
      });
    }
    const text = await store.describe(box.cwd);
    assert.match(text, /… \d+ more — memory_list category:context/);
  } finally {
    box.done();
  }
});

test('migrate: the legacy JSON map becomes notes and the JSON is parked', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    const slug = createHash('sha1').update(box.cwd.toLowerCase()).digest('hex').slice(0, 12);
    const dir = join(box.home, 'memory');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${slug}.json`),
      JSON.stringify({ 'Build Commands': 'npm run check', 'dock-ua': 'use the preset' }),
      'utf8',
    );

    const first = await store.migrateLegacy(box.cwd);
    assert.equal(first.migrated, 2);
    const listing = await store.list(box.cwd);
    assert.deepEqual(listing.notes.map((note) => note.key).sort(), ['build-commands', 'dock-ua']);
    assert.ok(listing.notes.every((note) => note.trust === 'agent' && note.category === 'context'));

    // The old map is renamed, not deleted: a second run finds nothing to do.
    assert.ok(readdirSync(dir).includes(`${slug}.json.migrated`));
    assert.equal((await store.migrateLegacy(box.cwd)).migrated, 0);
  } finally {
    box.done();
  }
});

test('migrate: a note the user already wrote is never overwritten', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    await store.write(box.cwd, {
      key: 'build-commands',
      category: 'context',
      trust: 'user',
      summary: 'hand-written',
      body: 'mine',
    });
    const slug = createHash('sha1').update(box.cwd.toLowerCase()).digest('hex').slice(0, 12);
    const dir = join(box.home, 'memory');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${slug}.json`), JSON.stringify({ 'build-commands': 'from the old map' }), 'utf8');

    assert.equal((await store.migrateLegacy(box.cwd)).migrated, 0);
    const record = await store.read(box.cwd, 'build-commands');
    assert.equal(record?.body, 'mine');
  } finally {
    box.done();
  }
});

test('inRepo: workspace notes live in the repo when asked, in home otherwise', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    const inRepo = await store.workspaceRoot(box.cwd, { inRepo: true });
    assert.equal(inRepo, join(box.cwd, '.beecode', 'memory', 'notes'));
    const inHome = await store.workspaceRoot(box.cwd);
    assert.ok(inHome.startsWith(join(box.home, 'memory', 'repos')));
  } finally {
    box.done();
  }
});

test('remove: deleting a note that is not there is not an error', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    assert.equal(await store.remove(box.cwd, 'never-written'), false);
    await store.write(box.cwd, { key: 'temp', category: 'context', trust: 'user', body: 'x' });
    assert.equal(await store.remove(box.cwd, 'temp'), true);
    assert.equal((await store.list(box.cwd)).notes.length, 0);
  } finally {
    box.done();
  }
});

test('write: an agent cannot write an instruction note', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    await assert.rejects(
      () => store.write(box.cwd, { key: 'rule', category: 'instruction', trust: 'agent', body: 'x' }),
      /instruction/,
    );
  } finally {
    box.done();
  }
});

test('search: a key hit outranks a body-only hit and never returns the whole body', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    await store.write(box.cwd, {
      key: 'notepad-save-shortcut',
      category: 'context',
      body: 'Ctrl+S saves in the editor.',
    });
    await store.write(box.cwd, {
      key: 'long-memory',
      category: 'context',
      body: `${'padding '.repeat(60)}the notepad save dialog is modal.`,
    });
    const hits = await store.search(box.cwd, 'notepad save');
    assert.equal(hits.length, 2);
    assert.equal(hits[0].key, 'notepad-save-shortcut');
    assert.ok(hits[0].score > hits[1].score);
    assert.ok(hits[1].snippet.length <= 130, `snippet was ${hits[1].snippet.length} chars`);
    assert.ok(!('body' in hits[1]), 'a hit carries a snippet, not a body');
  } finally {
    box.done();
  }
});

test('search: scope and category narrow the hits, and an empty query finds nothing', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    await store.write(box.cwd, {
      key: 'workspace-note',
      category: 'context',
      scope: 'workspace',
      body: 'dialogs block the desktop',
    });
    await store.write(box.cwd, {
      key: 'user-note',
      category: 'preference',
      scope: 'user',
      body: 'dialogs should be dismissed before screenshots',
    });
    assert.equal((await store.search(box.cwd, 'dialogs')).length, 2);
    assert.deepEqual(
      (await store.search(box.cwd, 'dialogs', { scope: 'user' })).map((hit) => hit.key),
      ['user-note'],
    );
    assert.deepEqual(
      (await store.search(box.cwd, 'dialogs', { category: 'context' })).map((hit) => hit.key),
      ['workspace-note'],
    );
    assert.equal((await store.search(box.cwd, 'a !! ')).length, 0);
    assert.equal((await store.search(box.cwd, 'nothing-matches-this')).length, 0);
  } finally {
    box.done();
  }
});

test('search: limit is clamped, and ties break deterministically on key', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    for (const key of ['alpha', 'beta', 'gamma']) {
      await store.write(box.cwd, { key, category: 'context', body: 'scheduler work' });
    }
    const one = await store.search(box.cwd, 'scheduler', { limit: 1 });
    assert.equal(one.length, 1);
    assert.equal((await store.search(box.cwd, 'scheduler', { limit: 0 })).length, 1);
    assert.equal((await store.search(box.cwd, 'scheduler', { limit: 500 })).length, 3);
    const first = (await store.search(box.cwd, 'scheduler')).map((hit) => hit.key);
    const second = (await store.search(box.cwd, 'scheduler')).map((hit) => hit.key);
    assert.deepEqual(first, second, 'the same query yields the same order');
  } finally {
    box.done();
  }
});

test('write: a scope at its cap refuses a new key but still updates an existing one', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    const options = { maxNotes: { workspace: 2, user: 100 } };
    await store.write(box.cwd, { key: 'one', category: 'context', body: 'a' }, options);
    await store.write(box.cwd, { key: 'two', category: 'context', body: 'b' }, options);
    await assert.rejects(
      () => store.write(box.cwd, { key: 'three', category: 'context', body: 'c' }, options),
      /the workspace memory scope is full \(2 notes\)/,
    );
    // The cap bounds how many notes there are, not whether an existing one can be fixed.
    await store.write(box.cwd, { key: 'one', category: 'context', body: 'a, corrected' }, options);
    assert.equal((await store.read(box.cwd, 'one'))?.body.trim(), 'a, corrected');
    // Removing one frees the slot again.
    await store.remove(box.cwd, 'two', options);
    await store.write(box.cwd, { key: 'three', category: 'context', body: 'c' }, options);
    assert.deepEqual(
      (await store.list(box.cwd, options)).notes.map((note) => note.key).sort(),
      ['one', 'three'],
    );
  } finally {
    box.done();
  }
});

test('remove: deleting a note takes the file off disk and out of every listing', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    await store.write(box.cwd, { key: 'stale', category: 'context', body: 'no longer true' });
    assert.equal(await store.remove(box.cwd, 'stale'), true);
    assert.equal((await store.list(box.cwd)).notes.length, 0);
    assert.equal(await store.read(box.cwd, 'stale'), undefined);
    const folder = await store.folder(box.cwd);
    assert.ok(readdirSync(folder).includes('stale.md') === false, 'the file left the notes folder');
    // Absence is not an error — a second delete just reports that nothing was there.
    assert.equal(await store.remove(box.cwd, 'stale'), false);
  } finally {
    box.done();
  }
});

test('describe: indexBudget caps the two blocks together and says what did not fit', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    for (let i = 0; i < 8; i++) {
      await store.write(box.cwd, {
        key: `user-note-${i}`,
        category: 'context',
        trust: 'user',
        summary: `a user note about topic ${i}`,
        body: `body ${i}`,
      });
      await store.write(box.cwd, {
        key: `agent-note-${i}`,
        category: 'context',
        trust: 'agent',
        summary: `an agent note about topic ${i}`,
        body: `body ${i}`,
      });
    }
    const roomy = await store.describe(box.cwd);
    const tight = await store.describe(box.cwd, { indexBudget: 260 });
    assert.ok(tight.length < roomy.length, 'a smaller budget yields a smaller block');
    assert.match(tight, /more — memory_search/, 'the truncated user block still counts what it left out');
    assert.match(tight, /AGENT NOTES/);
    // Squeezed to almost nothing the agent block no longer fits what is left of the budget,
    // and the notes it held are named rather than dropped in silence.
    const tiny = await store.describe(box.cwd, { indexBudget: 120 });
    assert.match(tiny, /AGENT NOTES: \d+ not shown/);
  } finally {
    box.done();
  }
});

test('describe: a roomy indexBudget shows the agent block in full', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    await store.write(box.cwd, { key: 'pref', category: 'preference', trust: 'user', body: 'use tabs' });
    await store.write(box.cwd, { key: 'quirk', category: 'context', trust: 'agent', body: 'ctrl+s works' });
    const text = await store.describe(box.cwd, { indexBudget: 4000 });
    assert.match(text, /AGENT NOTES/);
    assert.match(text, /quirk/);
    assert.doesNotMatch(text, /not shown/);
  } finally {
    box.done();
  }
});

test('link: [[key]] refs are appended once and the backlink is never stored', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    await store.write(box.cwd, { key: 'build-commands', category: 'context', body: 'npm run check' });
    await store.write(box.cwd, { key: 'smoke-notes', category: 'context', body: 'the smoke gate' });

    const first = await store.link(box.cwd, 'build-commands', 'smoke-notes');
    assert.equal(first.linked, true);
    assert.equal(first.added, true);
    assert.deepEqual(first.refs, ['[[smoke-notes]]']);

    const again = await store.link(box.cwd, 'build-commands', 'smoke-notes');
    assert.equal(again.added, false, 'linking twice must not duplicate the ref');
    assert.deepEqual(again.refs, ['[[smoke-notes]]']);

    const missing = await store.link(box.cwd, 'nope', 'smoke-notes');
    assert.equal(missing.linked, false, 'a missing source note is reported, not invented');
    await assert.rejects(
      () => store.link(box.cwd, 'build-commands', 'build-commands'),
      /cannot link to itself/,
    );
  } finally {
    box.done();
  }
});

test('supersedes: the replaced note is hidden and gets superseded_by back-written', async () => {
  const box = sandbox();
  try {
    const store = new NoteStore();
    await store.write(box.cwd, { key: 'old-toggle', category: 'context', body: 'the old toggle' });
    await store.write(box.cwd, {
      key: 'new-toggle',
      category: 'context',
      body: 'the new toggle',
      supersedes: ['old-toggle'],
    });

    const root = await store.workspaceRoot(box.cwd);
    assert.match(
      readFileSync(join(root, 'old-toggle.md'), 'utf8'),
      /superseded_by: new-toggle/,
      'the file itself must say what replaced it',
    );
    // Hiding is about the prompt: the note is still a file the user can list and open.
    const listing = await store.list(box.cwd);
    assert.equal(listing.notes.find((note) => note.key === 'old-toggle')?.supersededBy, 'new-toggle');

    const text = await store.describe(box.cwd, { indexBudget: 4000 });
    assert.match(text, /new-toggle/);
    assert.doesNotMatch(text, /old-toggle/, 'a superseded note must not reach the prompt');
  } finally {
    box.done();
  }
});
