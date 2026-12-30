import assert from 'node:assert/strict';
import test from 'node:test';
import type { GalleryDetail, GalleryInstallResult, GalleryItem, SkillInfo } from '../shared/protocol';
import { anotherEntries, freshlyInstalled, skillAiPrompt, splitInstalled } from './skillWizard';

const item: GalleryItem = {
  id: 'skill:3d-ultra-realistic-water',
  kind: 'skill',
  slug: '3d-ultra-realistic-water',
  name: '3d-ultra-realistic-water',
  url: 'https://skills.sh/mengto/skills/3d-ultra-realistic-water',
  source: 'skills.sh',
};

const manual: Extract<GalleryInstallResult, { kind: 'manual' }> = {
  kind: 'manual',
  reason: 'GitHub rate-limited the listing of mengto/skills',
  url: item.url,
  installCommand: 'npx skills add https://github.com/mengto/skills --skill 3d-ultra-realistic-water',
};

const detail = {
  repo: 'mengto/skills',
  installCommand: manual.installCommand,
} as GalleryDetail;

test('the Fix with AI prompt carries the facts the model cannot guess', () => {
  const prompt = skillAiPrompt(item, detail, manual);
  assert.match(prompt, /3d-ultra-realistic-water/);
  assert.match(prompt, /Repository: mengto\/skills/);
  assert.match(prompt, /Source page: https:\/\/skills\.sh\/mengto\/skills\/3d-ultra-realistic-water/);
  assert.match(prompt, /Site recipe: `npx skills add/);
  assert.match(prompt, /Why it failed: GitHub rate-limited the listing/);
  // The tool name has to be in the ask: that is what makes the model install, not paste.
  assert.match(prompt, /skill_install/);
});

test('the prompt leaves out what the entry never had instead of printing holes', () => {
  const prompt = skillAiPrompt(item, undefined, { ...manual, installCommand: undefined });
  assert.doesNotMatch(prompt, /Repository:/);
  assert.doesNotMatch(prompt, /Site recipe:/);
  assert.doesNotMatch(prompt, /undefined/);
  assert.doesNotMatch(prompt, /\n\n\n/);
});

test('verify lists only the skill this install wrote, not the whole shelf', () => {
  const shelf: SkillInfo[] = [
    {
      name: '3d-high-poly-models',
      description: 'High poly models',
      source: 'user',
      path: 'C:\\Users\\khair\\.beecode\\skills\\3d-high-poly-models\\SKILL.md',
    },
    {
      name: 'anti-ai-slop-writing',
      description: 'Human sounding text',
      source: 'user',
      path: 'C:\\Users\\khair\\.beecode\\skills\\anti-ai-slop-writing\\SKILL.md',
    },
    {
      // The front matter names it differently from the folder it landed in.
      name: 'Beekeeper',
      description: 'Bees',
      source: 'user',
      path: '/home/dev/.beecode/skills/bee-keeper/SKILL.md',
    },
  ];

  assert.deepEqual(
    freshlyInstalled(shelf, ['3d-high-poly-models']).map((skill) => skill.name),
    ['3d-high-poly-models'],
  );
  // A folder whose skill names itself something else still matches.
  assert.deepEqual(
    freshlyInstalled(shelf, ['bee-keeper']).map((skill) => skill.name),
    ['Beekeeper'],
  );
  assert.deepEqual(freshlyInstalled(shelf, []), []);
  assert.deepEqual(freshlyInstalled(shelf, ['not-there']), []);
});

test('a collection install says which row was chosen and which came bundled', () => {
  const shelf: SkillInfo[] = [
    {
      name: '3d-high-poly-models',
      description: 'High poly models',
      source: 'user',
      path: 'C:\\Users\\khair\\.beecode\\skills\\3d-high-poly-models\\SKILL.md',
    },
    {
      name: 'anti-ai-slop-writing',
      description: 'Human sounding text',
      source: 'user',
      path: 'C:\\Users\\khair\\.beecode\\skills\\anti-ai-slop-writing\\SKILL.md',
    },
    {
      name: 'Beekeeper',
      description: 'Bees',
      source: 'user',
      path: '/home/dev/.beecode/skills/bee-keeper/SKILL.md',
    },
  ];

  const picked = splitInstalled(shelf, ['3d-high-poly-models', '3D-High-Poly-Models']);
  assert.deepEqual(picked.chosen.map((skill) => skill.name), ['3d-high-poly-models']);
  assert.deepEqual(picked.bundled.map((skill) => skill.name), ['anti-ai-slop-writing', 'Beekeeper']);

  // The entry is identified by the folder it lands in when its label says something else.
  assert.deepEqual(
    splitInstalled(shelf, ['bee-keeper']).chosen.map((skill) => skill.name),
    ['Beekeeper'],
  );

  // No label to match on: nothing is claimed as the chosen one.
  assert.deepEqual(splitInstalled(shelf, []), { chosen: [], bundled: shelf });
  assert.deepEqual(splitInstalled(shelf, ['not-there']).chosen, []);
});
test('Install another offers the rest of the view, never the installed entry again', () => {
  const view: GalleryItem[] = [
    { ...item },
    { ...item, id: 'skill:pdf-forms', slug: 'pdf-forms', name: 'pdf-forms' },
    { ...item, id: 'mcp:github', kind: 'mcp', slug: 'github', name: 'github' },
  ];
  assert.deepEqual(
    anotherEntries(view, item.id).map((entry) => entry.id),
    ['skill:pdf-forms'],
  );
  assert.deepEqual(anotherEntries([], item.id), []);
});
