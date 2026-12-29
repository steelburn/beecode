import assert from 'node:assert/strict';
import test from 'node:test';
import type { GalleryDetail, GalleryInstallResult, GalleryItem } from '../shared/protocol';
import { skillAiPrompt } from './skillWizard';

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
