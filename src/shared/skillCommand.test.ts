import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSkillInstallCommand } from './skillCommand';

test('an npx skills add line pins the repo and the skill', () => {
  assert.deepEqual(parseSkillInstallCommand('npx skills add owner/repo'), { repo: 'owner/repo' });
  assert.deepEqual(parseSkillInstallCommand('npx skills add owner/repo@figma'), {
    repo: 'owner/repo',
    skill: 'figma',
  });
  assert.deepEqual(parseSkillInstallCommand('npx skills add owner/repo --skill figma'), {
    repo: 'owner/repo',
    skill: 'figma',
  });
  assert.deepEqual(parseSkillInstallCommand('npx -y skills add owner/repo -s oklch --agent claude'), {
    repo: 'owner/repo',
    skill: 'oklch',
  });
  assert.deepEqual(parseSkillInstallCommand('npx skills add --skill=figma owner/repo'), {
    repo: 'owner/repo',
    skill: 'figma',
  });
});

test('other package runners and copied prompt markers are read the same way', () => {
  assert.deepEqual(parseSkillInstallCommand('pnpm dlx skills add owner/repo@figma'), {
    repo: 'owner/repo',
    skill: 'figma',
  });
  assert.deepEqual(parseSkillInstallCommand('bunx skills add owner/repo'), { repo: 'owner/repo' });
  assert.deepEqual(parseSkillInstallCommand('$ npx skills add owner/repo'), { repo: 'owner/repo' });
  assert.deepEqual(parseSkillInstallCommand('`npx skills add owner/repo`'), { repo: 'owner/repo' });
  assert.deepEqual(parseSkillInstallCommand('"npx skills add owner/repo --skill figma"'), {
    repo: 'owner/repo',
    skill: 'figma',
  });
});

test('a GitHub link as the target keeps the folder the link names', () => {
  assert.deepEqual(parseSkillInstallCommand('npx skills add https://github.com/owner/repo'), {
    repo: 'owner/repo',
  });
  assert.deepEqual(parseSkillInstallCommand('npx skills add https://github.com/owner/repo.git/'), {
    repo: 'owner/repo',
  });
  assert.deepEqual(
    parseSkillInstallCommand('npx -y skills add https://github.com/owner/repo --skill oklch'),
    { repo: 'owner/repo', skill: 'oklch' },
  );
  assert.deepEqual(parseSkillInstallCommand('npx skills add https://github.com/owner/repo/tree/main/skills/foo'), {
    repo: 'owner/repo',
    path: 'skills/foo',
  });
  assert.deepEqual(
    parseSkillInstallCommand('npx skills add https://github.com/owner/repo/blob/main/skills/foo/SKILL.md'),
    { repo: 'owner/repo', path: 'skills/foo' },
  );
});

test('anything that is not an install line stays a plain URL', () => {
  assert.equal(parseSkillInstallCommand('https://example.com/SKILL.md'), undefined);
  assert.equal(parseSkillInstallCommand('https://example.com/skill.zip'), undefined);
  assert.equal(parseSkillInstallCommand('npm install left-pad'), undefined);
  assert.equal(parseSkillInstallCommand('skills add owner/repo'), undefined, 'no runner, no command');
  assert.equal(parseSkillInstallCommand('npx skills add'), undefined);
  assert.equal(parseSkillInstallCommand('npx skills add https://gitlab.com/owner/repo'), undefined);
  assert.equal(parseSkillInstallCommand('npx skills add ../escape'), undefined);
  assert.equal(parseSkillInstallCommand(''), undefined);
});
