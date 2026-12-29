import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { zipArchive } from '../shared/zip';
import { fetchSkillSiblings, installSkills } from './skills/install';
import { SkillStore } from './skills/store';
import { skillTools } from './tools/skills';

async function withHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'beecode-skills-home-'));
  const previous = process.env.BEECODE_HOME;
  process.env.BEECODE_HOME = home;
  try {
    await run(home);
  } finally {
    if (previous === undefined) delete process.env.BEECODE_HOME;
    else process.env.BEECODE_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
}

const FRONT_MATTER_SKILL = [
  '---',
  'name: Release Notes',
  'description: Turn a changelog into release notes.',
  '---',
  '',
  '# Release notes',
  '',
  'Group the commits by area, then write one line per change.',
].join('\n');

test('skill store discovers user and project skills', async () => {
  await withHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'beecode-skills-cwd-'));
    try {
      await mkdir(join(home, 'skills', 'release'), { recursive: true });
      await writeFile(join(home, 'skills', 'release', 'SKILL.md'), FRONT_MATTER_SKILL);

      await mkdir(join(cwd, '.beecode', 'skills', 'flat'), { recursive: true });
      await writeFile(join(cwd, '.beecode', 'skills', 'flat', 'SKILL.md'), '# Flat\n\nDo the flat thing.');
      await writeFile(
        join(cwd, '.beecode', 'skills', 'single.md'),
        '---\nname: single\ndescription: A one-file skill.\n---\nDo the thing.',
      );

      const store = new SkillStore();
      const skills = await store.load({ cwd });

      assert.deepEqual(
        skills.map((skill) => skill.name),
        ['flat', 'release-notes', 'single'],
      );

      const release = store.get('Release Notes');
      assert.equal(release?.info.source, 'user');
      assert.equal(release?.info.description, 'Turn a changelog into release notes.');
      assert.match(release?.body ?? '', /^# Release notes/);
      // The front matter never reaches the model.
      assert.doesNotMatch(release?.body ?? '', /description:/);

      // Heading is the fallback name, first paragraph the fallback description.
      const flat = store.get('Flat');
      assert.equal(flat?.info.description, 'Do the flat thing.');

      assert.match(store.describe(), /release-notes \(user\)/);
      assert.match(store.describe(), /flat \(project\)/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

test('a project skill overrides a user skill with the same name', async () => {
  await withHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'beecode-skills-cwd-'));
    try {
      await mkdir(join(home, 'skills', 'deploy'), { recursive: true });
      await writeFile(join(home, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: user copy\n---\nuser');

      await mkdir(join(cwd, 'playbooks', 'deploy'), { recursive: true });
      await writeFile(join(cwd, 'playbooks', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: project copy\n---\nproject');

      const store = new SkillStore();
      await store.load({ cwd, extraDirs: ['playbooks'] });

      assert.equal(store.list().length, 1);
      const deploy = store.get('deploy');
      assert.equal(deploy?.info.source, 'project');
      assert.equal(deploy?.info.description, 'project copy');
      assert.equal(deploy?.body, 'project');
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

test('skill tool lists, loads and rejects unknown skills', async () => {
  await withHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'beecode-skills-cwd-'));
    try {
      await mkdir(join(home, 'skills', 'demo'), { recursive: true });
      await writeFile(join(home, 'skills', 'demo', 'SKILL.md'), FRONT_MATTER_SKILL);

      const store = new SkillStore();
      const [tool] = skillTools({ store, scan: (dir) => store.ensure({ cwd: dir }) });
      const ctx = {
        sessionId: 'session-1',
        cwd,
        mode: 'ask' as const,
        workspaceRoots: [cwd],
        signal: new AbortController().signal,
        depth: 0,
      };

      const listed = JSON.parse((await tool.handler({}, ctx)).content) as {
        skills: Array<{ name: string }>;
      };
      assert.deepEqual(listed.skills.map((skill) => skill.name), ['release-notes']);

      const loaded = await tool.handler({ name: 'release-notes', input: 'v1.2.3' }, ctx);
      assert.match(loaded.content, /<skill name="release-notes" source="user">/);
      assert.match(loaded.content, /Group the commits by area/);
      assert.match(loaded.content, /v1\.2\.3/);
      assert.equal(loaded.failed, undefined);

      const missing = await tool.handler({ name: 'nope' }, ctx);
      assert.equal(missing.failed, true);
      assert.match(missing.content, /release-notes/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

test('promote copies a project skill into the user root and keeps the project copy', async () => {
  await withHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'beecode-skills-cwd-'));
    try {
      const skill = '---\nname: release\ndescription: Ship it.\n---\nGroup the commits.';
      await mkdir(join(cwd, '.beecode', 'skills', 'release', 'scripts'), { recursive: true });
      await writeFile(join(cwd, '.beecode', 'skills', 'release', 'SKILL.md'), skill);
      await writeFile(join(cwd, '.beecode', 'skills', 'release', 'scripts', 'bump.sh'), 'echo bump');

      const store = new SkillStore();
      await store.load({ cwd });
      const promoted = await store.promote('release', { cwd });

      assert.equal(promoted.name, 'release');
      assert.equal(promoted.path, join(home, 'skills', 'release', 'SKILL.md'));
      assert.equal(await readFile(promoted.path, 'utf8'), skill);
      // The folder comes along whole, and the project copy is left in place.
      assert.equal(
        await readFile(join(home, 'skills', 'release', 'scripts', 'bump.sh'), 'utf8'),
        'echo bump',
      );
      assert.equal(await readFile(join(cwd, '.beecode', 'skills', 'release', 'SKILL.md'), 'utf8'), skill);

      // A second promote refuses to clobber the global copy unless it is asked to.
      await assert.rejects(() => store.promote('release', { cwd }), /already exists/);
      const again = await store.promote('release', { cwd }, { overwrite: true });
      assert.equal(again.path, promoted.path);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

test('promote lifts a flat project skill into a folder of its own', async () => {
  await withHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'beecode-skills-cwd-'));
    try {
      await mkdir(join(cwd, '.beecode', 'skills'), { recursive: true });
      await writeFile(
        join(cwd, '.beecode', 'skills', 'single.md'),
        '---\nname: single\ndescription: One file.\n---\nDo the thing.',
      );

      const store = new SkillStore();
      await store.load({ cwd });
      const promoted = await store.promote('single', { cwd });
      assert.equal(promoted.path, join(home, 'skills', 'single', 'SKILL.md'));
      assert.match(await readFile(promoted.path, 'utf8'), /Do the thing/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

test('promote refuses a skill that is already global, and an unknown name', async () => {
  await withHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'beecode-skills-cwd-'));
    try {
      await mkdir(join(home, 'skills', 'release'), { recursive: true });
      await writeFile(
        join(home, 'skills', 'release', 'SKILL.md'),
        '---\nname: release\ndescription: Ship it.\n---\nGroup the commits.',
      );

      const store = new SkillStore();
      await store.load({ cwd });
      await assert.rejects(() => store.promote('release', { cwd }), /already global/);
      await assert.rejects(() => store.promote('nope', { cwd }), /no skill named/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

test('the skill_promote tool copies a project skill and reports where it went', async () => {
  await withHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'beecode-skills-cwd-'));
    try {
      await mkdir(join(cwd, '.beecode', 'skills', 'release'), { recursive: true });
      await writeFile(
        join(cwd, '.beecode', 'skills', 'release', 'SKILL.md'),
        '---\nname: release\ndescription: Ship it.\n---\nGroup the commits.',
      );

      const store = new SkillStore();
      const promote = (name: string, dir: string, overwrite?: boolean) =>
        store.promote(name, { cwd: dir }, { overwrite });
      const tool = skillTools({
        store,
        scan: (dir) => store.load({ cwd: dir }),
        promote,
      }).find((entry) => entry.name === 'skill_promote');
      assert.ok(tool);

      const ctx = {
        sessionId: 'session-1',
        cwd,
        mode: 'ask' as const,
        workspaceRoots: [cwd],
        signal: new AbortController().signal,
        depth: 0,
      };

      const result = await tool.handler({ name: 'release' }, ctx);
      const payload = JSON.parse(result.content) as { name: string; path: string };
      assert.equal(payload.name, 'release');
      assert.equal(payload.path, join(home, 'skills', 'release', 'SKILL.md'));

      const missing = await tool.handler({}, ctx);
      assert.equal(missing.failed, true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

test('a skill installed while a session runs is seen by the next scan', async () => {
  await withHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'beecode-skills-cwd-'));
    try {
      const store = new SkillStore();
      assert.deepEqual(await store.ensure({ cwd }), []);

      // Installed after the first scan in the same cwd: a cache keyed on cwd alone missed it.
      await mkdir(join(home, 'skills', 'late'), { recursive: true });
      await writeFile(join(home, 'skills', 'late', 'SKILL.md'), '---\nname: late\ndescription: added later\n---\nlate body');
      assert.deepEqual((await store.ensure({ cwd })).map((skill) => skill.name), ['late']);
      assert.match(store.describe(), /late \(user\)/);

      // Removing it on disk drops it again without a new session.
      await rm(join(home, 'skills', 'late'), { recursive: true, force: true });
      assert.deepEqual(await store.ensure({ cwd }), []);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

test('store.create writes a SKILL.md the scanner loads without a restart', async () => {
  await withHome(async (home) => {
    const store = new SkillStore();
    const result = await store.create(
      {
        name: 'Release Notes!',
        description: 'Draft the notes for a release.',
        body: '1. Collect the commits.\n2. Group them by area.',
      },
      { cwd: home },
    );
    assert.equal(result.name, 'release-notes');
    assert.equal(result.path, join(home, 'skills', 'release-notes', 'SKILL.md'));
    assert.equal(result.overwritten, false);

    const text = await readFile(result.path, 'utf8');
    assert.match(text, /name: release-notes/);
    assert.match(text, /description: Draft the notes for a release\./);
    assert.match(text, /Group them by area\./);

    const scanned = await store.load({ cwd: home });
    const created = scanned.find((entry) => entry.name === 'release-notes');
    assert.ok(created, 'the new skill must be scannable in the same turn');
    assert.equal(created.description, 'Draft the notes for a release.');
    assert.equal(created.source, 'user');

    await assert.rejects(
      () => store.create({ name: 'release-notes', body: 'different body' }, { cwd: home }),
      /already exists/,
    );
    const replaced = await store.create(
      { name: 'release-notes', body: 'different body', overwrite: true },
      { cwd: home },
    );
    assert.equal(replaced.overwritten, true);
    assert.match(await readFile(replaced.path, 'utf8'), /different body/);

    await assert.rejects(
      () => store.create({ name: 'empty', body: '   \n  ' }, { cwd: home }),
      /needs instructions/,
    );
    await assert.rejects(
      () =>
        store.create(
          { name: 'huge', body: 'x'.repeat(200) },
          { cwd: home, maxBytes: 100 },
        ),
      /over the 100-byte cap/,
    );
  });
});

test('the skill_create tool writes the playbook and reports the path', async () => {
  await withHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'beecode-skills-cwd-'));
    try {
      const store = new SkillStore();
      await store.load({ cwd });
      const create = (input: Parameters<SkillStore['create']>[0], dir: string) =>
        store.create(input, { cwd: dir });
      const tool = skillTools({
        store,
        scan: (dir: string) => store.ensure({ cwd: dir }),
        create,
      }).find((entry) => entry.name === 'skill_create');
      assert.ok(tool, 'skill_create is registered when the store can write');
      assert.equal(tool.mutating, true);

      const ctx = {
        sessionId: 'session-1',
        cwd,
        mode: 'ask' as const,
        workspaceRoots: [cwd],
        signal: new AbortController().signal,
        depth: 0,
      };

      const result = await tool.handler(
        {
          name: 'triage-bug',
          description: 'Work a bug report end to end.',
          instructions: 'Read the report, reproduce it, then patch and test.',
        },
        ctx,
      );
      assert.equal(result.failed, undefined);
      const payload = JSON.parse(result.content) as { name: string; path: string };
      assert.equal(payload.name, 'triage-bug');
      assert.equal(payload.path, join(home, 'skills', 'triage-bug', 'SKILL.md'));

      const missing = await tool.handler({ name: 'no-body' }, ctx);
      assert.equal(missing.failed, true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

test('skill_create is left out when no writer is wired', () => {
  const store = new SkillStore();
  const names = skillTools({ store, scan: () => Promise.resolve([]) }).map((t) => t.name);
  assert.ok(!names.includes('skill_create'));
});

test('skill.author rewrites an installed skill where it lives', async () => {
  await withHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'beecode-skills-cwd-'));
    try {
      await mkdir(join(home, 'skills', 'release'), { recursive: true });
      await writeFile(
        join(home, 'skills', 'release', 'SKILL.md'),
        ['---', 'name: release-notes', 'description: Write the notes', '---', '', '# Release notes', ''].join('\n'),
      );
      await mkdir(join(cwd, '.beecode', 'skills', 'flat'), { recursive: true });
      await writeFile(join(cwd, '.beecode', 'skills', 'flat', 'SKILL.md'), '# Flat\n\nDo the flat thing.');

      const store = new SkillStore();
      await store.load({ cwd });

      // A user skill is saved back into ~/.beecode, keeping the name the scanner knows it by.
      const edited = await store.author(
        { name: 'release-notes', description: 'Write and send the notes', body: 'New instructions.' },
        { cwd },
      );
      assert.equal(edited.created, false);
      assert.equal(edited.skill.source, 'user');
      assert.equal(edited.skill.path, join(home, 'skills', 'release', 'SKILL.md'));
      assert.equal(edited.skill.description, 'Write and send the notes');
      const text = await readFile(edited.skill.path, 'utf8');
      assert.match(text, /^---\nname: release-notes\n/);
      assert.match(text, /New instructions\./);
      // The rescan makes the edit visible to the very next tool call.
      assert.equal(store.get('release-notes')?.body.trim(), 'New instructions.');

      // A project skill stays in the project — never copied into the user root.
      const project = await store.author({ name: 'flat', body: 'Scoped edit.' }, { cwd });
      assert.equal(project.skill.source, 'project');
      assert.equal(project.skill.path, join(cwd, '.beecode', 'skills', 'flat', 'SKILL.md'));
      assert.match(await readFile(project.skill.path, 'utf8'), /Scoped edit\./);
      await assert.rejects(() => readFile(join(home, 'skills', 'flat', 'SKILL.md'), 'utf8'), /ENOENT/);

      // An edit that carries no description keeps the summary already on the front matter. A
      // skill with no front matter has its summary read out of the body, so that one follows it.
      const again = await store.author({ name: 'release-notes', body: 'Third pass.' }, { cwd });
      assert.equal(again.skill.description, 'Write and send the notes');
      assert.equal(again.skill.path, edited.skill.path);
      assert.match(await readFile(again.skill.path, 'utf8'), /Third pass\./);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

test('skill.author spares a README, creates unknown names, and refuses a bad playbook', async () => {
  await withHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'beecode-skills-cwd-'));
    try {
      const readme = join(cwd, '.beecode', 'skills', 'docs', 'README.md');
      await mkdir(join(cwd, '.beecode', 'skills', 'docs'), { recursive: true });
      await writeFile(readme, '# Docs\n\nThe project readme.');

      const store = new SkillStore();
      await store.load({ cwd });
      assert.equal(store.get('docs')?.info.path, readme);

      // The scan fell back to a README: the playbook lands beside it, the README is untouched.
      const authored = await store.author({ name: 'docs', body: 'Use the docs skill.' }, { cwd });
      assert.equal(authored.skill.path, join(cwd, '.beecode', 'skills', 'docs', 'SKILL.md'));
      assert.equal(await readFile(readme, 'utf8'), '# Docs\n\nThe project readme.');
      assert.match(await readFile(authored.skill.path, 'utf8'), /Use the docs skill\./);

      // A name no root matched is created in the user root rather than rejected.
      const created = await store.author(
        { name: 'Brand New', description: 'First run.', body: 'Brand new body.' },
        { cwd },
      );
      assert.equal(created.created, true);
      assert.equal(created.skill.source, 'user');
      assert.equal(created.skill.path, join(home, 'skills', 'brand-new', 'SKILL.md'));
      assert.equal(created.skill.description, 'First run.');

      // Nothing is written for an empty playbook or one over the cap.
      const before = await readFile(authored.skill.path, 'utf8');
      await assert.rejects(
        () => store.author({ name: 'docs', body: '   \n  ' }, { cwd }),
        /needs instructions/,
      );
      await assert.rejects(
        () => store.author({ name: 'docs', body: 'x'.repeat(400) }, { cwd, maxBytes: 120 }),
        /over the 120-byte cap/,
      );
      assert.equal(await readFile(authored.skill.path, 'utf8'), before);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

test('a skill whose front matter the strict note grammar refuses still loads', async () => {
  await withHome(async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'beecode-skills-cwd-'));
    try {
      await mkdir(join(cwd, '.beecode', 'skills', 'folded'), { recursive: true });
      await writeFile(
        join(cwd, '.beecode', 'skills', 'folded', 'SKILL.md'),
        [
          '---',
          'name: folded',
          'description: >',
          '  a block scalar some other tool wrote',
          '---',
          '',
          'Do the folded thing.',
        ].join('\n'),
      );

      const skills = await new SkillStore().load({ cwd });

      // The shared scanner reports the front matter as unparseable (docs/notestore.md
      // phase 3), so the tolerant line-wise reader takes over instead of the skill
      // disappearing from the agent's skill list.
      assert.equal(skills.length, 1);
      assert.equal(skills[0].name, 'folded');
      assert.match(skills[0].path, /folded[\\/]SKILL\.md$/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

test('a skill file over the size ceiling is skipped, not truncated', async () => {
  await withHome(async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'beecode-skills-cwd-'));
    try {
      await mkdir(join(cwd, '.beecode', 'skills', 'huge'), { recursive: true });
      await writeFile(
        join(cwd, '.beecode', 'skills', 'huge', 'SKILL.md'),
        '---\nname: huge\ndescription: big\n---\n' + 'x'.repeat(400),
      );

      const skills = await new SkillStore().load({ cwd, maxBytes: 64 });

      assert.deepEqual(skills, []);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

test('a skill whose instructions need scripts installs with a loud warning and a provenance record', async () => {
  await withHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'beecode-skills-cwd-'));
    try {
      const markdown = [
        '---',
        'name: pptx',
        'description: Build and QA PowerPoint decks.',
        '---',
        '',
        '# Decks',
        '',
        'Render a thumbnail with `python scripts/thumbnail.py deck.pptx`, then',
        'validate with `python scripts/office/validate.py deck.pptx`.',
        'The theme lives in `assets/theme.css`; install with `pip install -r requirements.txt`.',
      ].join('\n');

      const source = 'https://gallery.example/skills/pptx.zip';
      const archive = zipArchive([{ name: 'pptx/SKILL.md', data: Buffer.from(markdown, 'utf8') }]);
      const outcome = await installSkills(
        { fileName: 'pptx.zip', base64: archive.buffer.toString('base64') },
        source,
      );

      assert.deepEqual(outcome.installed, ['pptx']);
      assert.equal(outcome.warnings.length, 1, 'one loud line for the incomplete package');
      const warning = outcome.warnings[0];
      assert.match(warning, /pptx/);
      assert.match(warning, /scripts\/thumbnail\.py/);
      assert.match(warning, /scripts\/office\/validate\.py/);
      assert.match(warning, /assets\/theme\.css/);
      assert.match(warning, /requirements\.txt/);

      const recorded = JSON.parse(
        await readFile(join(home, 'skills', 'pptx', '.beecode-skill.json'), 'utf8'),
      ) as { source?: string; installedAt?: string; missing?: string[] };
      assert.equal(recorded.source, source, 'where the instructions came from');
      assert.ok(recorded.installedAt, 'when they were installed');
      assert.ok(recorded.missing?.includes('scripts/thumbnail.py'), 'what the package lacks');

      // Loading the skill tells the model about the gap, instead of letting it follow
      // instructions whose files are absent.
      const store = new SkillStore();
      const loaded = (await store.load({ cwd })).find((skill) => skill.name === 'pptx');
      assert.ok(loaded);
      assert.ok(loaded.missing?.includes('scripts/thumbnail.py'));
      assert.equal(loaded.installedFrom, source);

      const [tool] = skillTools({ store, scan: (dir) => store.ensure({ cwd: dir }) });
      const ctx = {
        sessionId: 'session-1',
        cwd,
        mode: 'ask' as const,
        workspaceRoots: [cwd],
        signal: new AbortController().signal,
        depth: 0,
      };
      const answer = await tool.handler({ name: 'pptx' }, ctx);
      assert.match(answer.content, /WARNING/i, 'the gap is in front of the instructions');
      assert.match(answer.content, /scripts\/thumbnail\.py/);
      assert.match(answer.content, /Render a thumbnail/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

test('a skill installed with its scripts carries no warning', async () => {
  await withHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'beecode-skills-cwd-'));
    try {
      const markdown = [
        '---',
        'name: deck',
        'description: Complete package.',
        '---',
        '',
        'Run `python scripts/thumbnail.py deck.pptx`.',
      ].join('\n');
      const archive = zipArchive([
        { name: 'deck/SKILL.md', data: Buffer.from(markdown, 'utf8') },
        { name: 'deck/scripts/thumbnail.py', data: Buffer.from('print(1)\n', 'utf8') },
      ]);
      const outcome = await installSkills(
        { fileName: 'deck.zip', base64: archive.buffer.toString('base64') },
        'https://gallery.example/skills/deck.zip',
      );

      assert.deepEqual(outcome.installed, ['deck']);
      assert.deepEqual(outcome.warnings, []);
      const recorded = JSON.parse(
        await readFile(join(home, 'skills', 'deck', '.beecode-skill.json'), 'utf8'),
      ) as { missing?: string[] };
      assert.deepEqual(recorded.missing ?? [], []);
      // The script travelled with the skill, not just its description.
      const script = await readFile(join(home, 'skills', 'deck', 'scripts', 'thumbnail.py'), 'utf8');
      assert.match(script, /print\(1\)/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

test('skill_install is left out when no installer is wired', () => {
  const store = new SkillStore();
  const names = skillTools({ store, scan: () => Promise.resolve([]) }).map((tool) => tool.name);
  assert.ok(!names.includes('skill_install'));
});

test('skill_install passes the URL on and names the skill it actually wrote', async () => {
  await withHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'beecode-skills-cwd-'));
    try {
      const store = new SkillStore();
      const seen: unknown[] = [];
      const tool = skillTools({
        store,
        scan: (dir) => store.ensure({ cwd: dir }),
        install: async (input) => {
          seen.push(input);
          // What the real installer does for a SKILL.md URL: one folder, one file.
          await mkdir(join(home, 'skills', 'release'), { recursive: true });
          await writeFile(join(home, 'skills', 'release', 'SKILL.md'), FRONT_MATTER_SKILL);
          return { installed: ['release'], warnings: [] };
        },
      }).find((entry) => entry.name === 'skill_install');
      const ctx = {
        sessionId: 'session-1',
        cwd,
        mode: 'ask' as const,
        workspaceRoots: [cwd],
        signal: new AbortController().signal,
        depth: 0,
      };

      const url = 'https://raw.githubusercontent.com/mengto/skills/HEAD/agent-skills/3d/ocean/SKILL.md';
      const result = await tool!.handler({ url }, ctx);
      assert.equal(result.failed, undefined);
      assert.deepEqual(seen, [{ url }]);
      const payload = JSON.parse(result.content) as { installed: string[]; skills?: string[] };
      assert.deepEqual(payload.installed, ['release']);
      // Named by the scanner, not by the folder: the folder slug and the skill name may differ.
      assert.deepEqual(payload.skills, ['release-notes']);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

test('skill_install insists on exactly one of url or command', async () => {
  const store = new SkillStore();
  const tool = skillTools({
    store,
    scan: () => Promise.resolve([]),
    install: () => Promise.resolve({ installed: [], warnings: [] }),
  }).find((entry) => entry.name === 'skill_install');
  const ctx = {
    sessionId: 'session-1',
    cwd: process.cwd(),
    mode: 'ask' as const,
    workspaceRoots: [process.cwd()],
    signal: new AbortController().signal,
    depth: 0,
  };

  const empty = await tool!.handler({}, ctx);
  assert.equal(empty.failed, true);
  assert.match(empty.content, /url/);

  const both = await tool!.handler(
    { url: 'https://example.test/SKILL.md', command: 'npx skills add owner/repo --skill slug' },
    ctx,
  );
  assert.equal(both.failed, true);
  assert.match(both.content, /not both/);
});

/* --------------------------------------------- siblings beside the skill's markdown */

/** A `fetch` that answers only the URLs it is given, recording every request it sees. */
function fakeFetch(routes: Record<string, { body: string | Buffer; contentType?: string }>) {
  const calls: string[] = [];
  const impl = (async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    const route = routes[url];
    if (!route) return new Response(null, { status: 404 });
    const payload = typeof route.body === 'string' ? route.body : new Uint8Array(route.body);
    return new Response(payload, {
      status: 200,
      headers: { 'content-type': route.contentType ?? 'text/plain; charset=utf-8' },
    });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const WATER_BASE = 'https://raw.githubusercontent.com/mengto/skills/HEAD/agent-skills/3d/water';

const WATER_MARKDOWN = [
  '---',
  'name: water',
  'description: Build a realistic ocean.',
  '---',
  '',
  '# Water',
  '',
  'Copy `assets/ocean.mjs` next to the scene, then read `references/ocean.md` for the parameters.',
].join('\n');

test('installing from a URL also writes the files its instructions point at', async () => {
  const { impl, calls } = fakeFetch({
    [`${WATER_BASE}/SKILL.md`]: { body: WATER_MARKDOWN },
    [`${WATER_BASE}/assets/ocean.mjs`]: { body: 'export const ocean = 1;\n' },
    [`${WATER_BASE}/references/ocean.md`]: { body: '# Parameters\n' },
  });
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    await withHome(async (home) => {
      const outcome = await installSkills({ url: `${WATER_BASE}/SKILL.md` });

      assert.deepEqual(outcome.installed, ['water']);
      // The package arrived whole, so there is nothing to warn about.
      assert.deepEqual(outcome.warnings, []);
      assert.match(
        await readFile(join(home, 'skills', 'water', 'assets', 'ocean.mjs'), 'utf8'),
        /export const ocean = 1/,
      );
      assert.match(
        await readFile(join(home, 'skills', 'water', 'references', 'ocean.md'), 'utf8'),
        /# Parameters/,
      );
      // Both siblings were read from the directory the markdown came from.
      assert.deepEqual(
        calls.filter((url) => !url.endsWith('/SKILL.md')).sort(),
        [`${WATER_BASE}/assets/ocean.mjs`, `${WATER_BASE}/references/ocean.md`],
      );
    });
  } finally {
    globalThis.fetch = original;
  }
});

test('a sibling that does not answer is warned about, and the install still lands', async () => {
  const { impl } = fakeFetch({
    [`${WATER_BASE}/SKILL.md`]: { body: WATER_MARKDOWN },
    [`${WATER_BASE}/references/ocean.md`]: { body: '# Parameters\n' },
  });
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    await withHome(async (home) => {
      const outcome = await installSkills({ url: `${WATER_BASE}/SKILL.md` });

      assert.deepEqual(outcome.installed, ['water']);
      assert.equal(outcome.warnings.length, 1);
      assert.match(outcome.warnings[0] ?? '', /assets\/ocean\.mjs/);
      // What did arrive is still written.
      assert.match(
        await readFile(join(home, 'skills', 'water', 'references', 'ocean.md'), 'utf8'),
        /# Parameters/,
      );
    });
  } finally {
    globalThis.fetch = original;
  }
});

test('a zip install pulls nothing beside its own contents', async () => {
  const archive = zipArchive([
    { name: 'water/SKILL.md', data: Buffer.from(WATER_MARKDOWN, 'utf8') },
    { name: 'water/assets/ocean.mjs', data: Buffer.from('export const ocean = 1;\n', 'utf8') },
    { name: 'water/references/ocean.md', data: Buffer.from('# Parameters\n', 'utf8') },
  ]);
  const { impl, calls } = fakeFetch({
    [`${WATER_BASE}/water.zip`]: { body: archive.buffer, contentType: 'application/zip' },
  });
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    await withHome(async () => {
      const outcome = await installSkills({ url: `${WATER_BASE}/water.zip` });

      assert.deepEqual(outcome.installed, ['water']);
      assert.deepEqual(outcome.warnings, []);
      assert.deepEqual(calls, [`${WATER_BASE}/water.zip`]);
    });
  } finally {
    globalThis.fetch = original;
  }
});

test('a sibling reference resolves against the raw host behind a github blob page', async () => {
  const seen: string[] = [];
  const files = await fetchSkillSiblings(
    'https://github.com/mengto/skills/blob/HEAD/agent-skills/3d/water/SKILL.md',
    WATER_MARKDOWN,
    async (url) => {
      seen.push(url);
      return Buffer.from('x');
    },
  );

  assert.deepEqual(
    files.map((file) => file.path),
    ['assets/ocean.mjs', 'references/ocean.md'],
  );
  assert.deepEqual(seen, [
    `${WATER_BASE}/assets/ocean.mjs`,
    `${WATER_BASE}/references/ocean.md`,
  ]);
});
