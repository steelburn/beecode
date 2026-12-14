import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fingerprintRoots, scanMarkdown } from './scan';

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'beecode-scan-'));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const NOTE = ['---', 'key: deploy-notes', 'category: context', '---', '', 'Body text.'].join('\n');

test('scan: flat layout reads *.md, skips dot files, the skip list and folders', async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, 'deploy-notes.md'), NOTE);
    await writeFile(join(root, '.hidden.md'), NOTE);
    await writeFile(join(root, 'index.md'), '| table |');
    await writeFile(join(root, 'notes.txt'), 'not markdown');
    await mkdir(join(root, 'sub'));

    const files = await scanMarkdown(root, { skip: ['index.md'] });

    assert.deepEqual(
      files.map((file) => file.path),
      ['deploy-notes.md'],
    );
    assert.equal(files[0].name, 'deploy-notes');
    assert.equal(files[0].problem, undefined);
    assert.equal(files[0].front?.key, 'deploy-notes');
    assert.equal(files[0].body.trim(), 'Body text.');
  });
});

test('scan: a missing root is an empty scan, not an error', async () => {
  const files = await scanMarkdown(join(tmpdir(), 'beecode-scan-does-not-exist-9f3a'));
  assert.deepEqual(files, []);
});

test('scan: dir-per-item finds SKILL.md in a folder and a bare *.md beside it', async () => {
  await withRoot(async (root) => {
    await mkdir(join(root, 'release'));
    await writeFile(join(root, 'release', 'SKILL.md'), '---\nname: Release\n---\nShip it.');
    // A second candidate is only the fallback: SKILL.md wins.
    await writeFile(join(root, 'release', 'README.md'), '---\nname: Readme\n---\nWrong file.');
    await mkdir(join(root, 'empty'));
    await writeFile(join(root, 'empty', 'notes.txt'), 'no candidate here');
    await writeFile(join(root, 'single.md'), '# Single\n\nOne file.');

    const files = await scanMarkdown(root, {
      layout: 'dir-per-item',
      candidates: ['SKILL.md', 'README.md'],
    });

    assert.deepEqual(
      files.map((file) => file.name),
      ['release', 'single'],
    );
    // The folder name is the fallback item name, not the file name.
    assert.equal(files[0].path, 'release/SKILL.md');
    assert.equal(files[0].front?.name, 'Release');
    assert.equal(files[0].body.trim(), 'Ship it.');
  });
});

test('scan: a file without front matter is reported, and its text is still returned', async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, 'plain.md'), '# Plain\n\nNo front matter here.');

    const [file] = await scanMarkdown(root);

    assert.equal(file.problem, 'no-front-matter');
    assert.equal(file.front, undefined);
    // A skill legitimately has none, so the scanner hands the text on; a note quarantines.
    assert.match(file.text, /No front matter here/);
    assert.match(file.body, /No front matter here/);
  });
});

test('scan: broken front matter is a problem, and no body is passed on', async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, 'broken.md'), '---\nkey: a\ncategory: context\n');

    const [file] = await scanMarkdown(root);

    assert.equal(file.problem, 'unterminated-front-matter');
    assert.equal(file.body, '');
    assert.match(file.text, /key: a/);
  });
});

test('scan: a file over the ceiling comes back as oversize, never truncated', async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, 'big.md'), `${NOTE}\n${'x'.repeat(400)}`);

    const [file] = await scanMarkdown(root, { maxBytes: 64 });

    assert.equal(file.problem, 'oversize');
    assert.equal(file.body, '');
    assert.equal(file.text, '');
    assert.ok(file.bytes > 64);
  });
});

test('fingerprint: the same folder scans to the same digest, an edit changes it', async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, 'a.md'), NOTE);
    const first = await fingerprintRoots([root]);
    assert.equal(await fingerprintRoots([root]), first);

    await writeFile(join(root, 'a.md'), `${NOTE}\nmore`);
    assert.notEqual(await fingerprintRoots([root]), first);

    // A file the layout ignores does not change the digest.
    const before = await fingerprintRoots([root], { layout: 'flat', skip: ['index.md'] });
    await writeFile(join(root, 'index.md'), '| table |');
    assert.equal(await fingerprintRoots([root], { layout: 'flat', skip: ['index.md'] }), before);
  });
});
