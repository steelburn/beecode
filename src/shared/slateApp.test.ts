import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SLATE_APP_SCHEMA,
  slateAppManifest,
  slateArchivePlan,
  slateArchiveReadme,
  slateEntryName,
  type SlateManifestSource,
} from './slateApp';
import { UI_RUNTIME_FILE, UI_RUNTIME_VERSION } from './uiRuntime';

const form = { fields: [{ name: 'hours', label: 'Hours', type: 'number' }] } as never;

function source(overrides: Partial<SlateManifestSource> = {}): SlateManifestSource {
  return {
    id: 'sales-q3',
    title: 'Sales Q3',
    kind: 'markdown',
    current: 2,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-02T00:00:00.000Z',
    live: false,
    origins: [],
    versions: [
      { n: 1, file: '001-sales-q3.md', bytes: 4, createdAt: '2024-01-01T00:00:00.000Z' },
      { n: 2, file: '002-sales-q3.md', bytes: 8, createdAt: '2024-01-02T00:00:00.000Z' },
    ],
    ...overrides,
  };
}

test('the entry file is named for what it is, not for its version', () => {
  assert.equal(slateEntryName('html'), 'index.html');
  assert.equal(slateEntryName('markdown'), 'document.md');
  assert.equal(slateEntryName('csv'), 'data.csv');
});

test('a manifest names the version its entry holds and the folder it describes', () => {
  const manifest = slateAppManifest(source(), { entry: 'document.md' });
  assert.equal(manifest.schema, SLATE_APP_SCHEMA);
  assert.equal(manifest.id, 'sales-q3');
  assert.equal(manifest.kind, 'markdown');
  assert.equal(manifest.version, 2);
  assert.equal(manifest.entry, 'document.md');
  assert.equal(manifest.live, false);
  assert.deepEqual(
    manifest.versions.map((version) => version.n),
    [1, 2],
  );
  // Stamps belong to the context the manifest is written in, not to the slate.
  assert.equal(manifest.promotedAt, undefined);
  assert.equal(manifest.packagedAt, undefined);
  const promoted = slateAppManifest(source({ promotedAt: '2024-02-01T00:00:00.000Z' }), {
    entry: '002-sales-q3.md',
  });
  assert.equal(promoted.promotedAt, '2024-02-01T00:00:00.000Z');
  const packaged = slateAppManifest(source(), { entry: 'document.md', packagedAt: '2024-02-02T00:00:00.000Z' });
  assert.equal(packaged.packagedAt, '2024-02-02T00:00:00.000Z');
});

test('the manifest pins a version on request and refuses one the slate does not have', () => {
  const pinned = slateAppManifest(source(), { entry: 'document.md', version: 1 });
  assert.equal(pinned.version, 1);
  assert.throws(() => slateAppManifest(source(), { entry: 'document.md', version: 9 }), /no version 9/);
});

test('the entry version carries its form and recipe; other versions stay lean', () => {
  const withForm = slateAppManifest(
    source({
      kind: 'html',
      versions: [
        {
          n: 1,
          file: '001-sales-q3.html',
          bytes: 4,
          createdAt: '2024-01-01T00:00:00.000Z',
          submit: form,
          recipe: [{ tool: 'read_file', target: 'docs/x.md' } as never],
        },
        { n: 2, file: '002-sales-q3.html', bytes: 8, createdAt: '2024-01-02T00:00:00.000Z' },
      ],
    }),
    { entry: 'index.html', version: 1 },
  );
  assert.deepEqual(withForm.submit, form);
  assert.equal(withForm.recipe?.length, 1);
  // The form is stated once, at the top, not repeated for every version.
  assert.equal('submit' in withForm.versions[0], false);
  const plain = slateAppManifest(source({ kind: 'html' }), { entry: 'index.html' });
  assert.equal(plain.submit, undefined);
  assert.equal(plain.recipe, undefined);
});

test('the archive plan flattens the entry and keeps every version under versions/', () => {
  const plan = slateArchivePlan({
    manifest: slateAppManifest(source(), { entry: 'document.md' }),
    entryContent: 'the current body\n',
    versions: [
      { file: '001-sales-q3.md', content: 'one\n' },
      { file: '002-sales-q3.md', content: 'the current body\n' },
    ],
  });
  assert.deepEqual(plan.names, [
    'sales-q3/app.json',
    'sales-q3/document.md',
    'sales-q3/versions/001-sales-q3.md',
    'sales-q3/versions/002-sales-q3.md',
    'sales-q3/serve.mjs',
    'sales-q3/README.md',
  ]);
  const byName = new Map(plan.files.map((file) => [file.name, file.data]));
  assert.equal(byName.get('sales-q3/document.md'), 'the current body\n');
  assert.equal(byName.get('sales-q3/versions/001-sales-q3.md'), 'one\n');
  assert.equal(JSON.parse(String(byName.get('sales-q3/app.json'))).version, 2);
});

test('submissions ride along when there are any, and the readme explains the folder', () => {
  const bare = slateArchivePlan({
    manifest: slateAppManifest(source(), { entry: 'document.md' }),
    entryContent: 'x\n',
    versions: [{ file: '002-sales-q3.md', content: 'x\n' }],
  });
  assert.equal(bare.names.includes('sales-q3/submissions.json'), false);

  const withSubmissions = slateArchivePlan({
    manifest: slateAppManifest(source(), { entry: 'document.md' }),
    entryContent: 'x\n',
    versions: [{ file: '002-sales-q3.md', content: 'x\n' }],
    submissions: '[]\n',
  });
  assert.equal(withSubmissions.names.includes('sales-q3/submissions.json'), true);

  const readme = slateArchiveReadme(slateAppManifest(source(), { entry: 'document.md' }));
  assert.match(readme, /Sales Q3/);
  assert.match(readme, /document\.md/);
  assert.match(readme, /serve\.mjs/, 'the readme says how to run the archive host');
  assert.match(readme, /node serve\.mjs/);
});


test('a version that collects input takes its submit runtime into the archive', () => {
  const withRuntime = slateAppManifest(
    source({
      kind: 'html',
      versions: [
        {
          n: 1,
          file: '001-sales-q3.html',
          bytes: 4,
          createdAt: '2024-01-01T00:00:00.000Z',
          submit: form,
          runtime: UI_RUNTIME_VERSION,
        },
        { n: 2, file: '002-sales-q3.html', bytes: 8, createdAt: '2024-01-02T00:00:00.000Z' },
      ],
    }),
    { entry: 'index.html', version: 1 },
  );
  // The page asks for the runtime by name, so the manifest says which one it was written for.
  assert.deepEqual(withRuntime.runtime, { version: UI_RUNTIME_VERSION, file: UI_RUNTIME_FILE });

  const plan = slateArchivePlan({
    manifest: withRuntime,
    entryContent: '<form id="f"></form>',
    versions: [{ file: '001-sales-q3.html', content: '<form id="f"></form>' }],
  });
  const shipped = plan.files.find((file) => file.name === `sales-q3/${UI_RUNTIME_FILE}`);
  assert.ok(shipped, 'the archive carries the runtime beside the page that asks for it');
  assert.match(shipped.data, /submit/, 'the shipped file is the built runtime, not a placeholder');
  assert.match(slateArchiveReadme(withRuntime), /ui-runtime\.js/);

  // A page that declared no form never asked for the runtime, so nothing is shipped for it.
  const plain = slateAppManifest(source({ kind: 'html' }), { entry: 'index.html' });
  assert.equal(plain.runtime, undefined);
  const bare = slateArchivePlan({
    manifest: plain,
    entryContent: 'x\n',
    versions: [{ file: '002-sales-q3.html', content: 'x\n' }],
  });
  assert.equal(bare.names.includes(`sales-q3/${UI_RUNTIME_FILE}`), false);
});

test('a version written for a newer submit runtime is refused, not shipped', () => {
  assert.throws(
    () =>
      slateAppManifest(
        source({
          kind: 'html',
          versions: [
            {
              n: 1,
              file: '001-sales-q3.html',
              bytes: 4,
              createdAt: '2024-01-01T00:00:00.000Z',
              submit: form,
              runtime: UI_RUNTIME_VERSION + 1,
            },
            { n: 2, file: '002-sales-q3.html', bytes: 8, createdAt: '2024-01-02T00:00:00.000Z' },
          ],
        }),
        { entry: 'index.html', version: 1 },
      ),
    /submit runtime/,
  );
});
