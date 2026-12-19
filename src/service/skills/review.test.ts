import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewSkill, type SkillReviewInput } from './review';

const GOOD_BODY = [
  '# Release notes',
  '',
  '1. Read the changelog since the last tag and collect the notable entries.',
  '2. Group them under Added, Changed and Fixed — one line each, in the user\'s words.',
  '3. Write `docs/releases/<version>.md` and link it from the README.',
  '4. Run `shell_run` with the release build and confirm it still passes.',
].join('\n');

const CLEAN: SkillReviewInput = {
  name: 'release-notes',
  description: 'Turn the changelog into release notes for a tagged version.',
  body: GOOD_BODY,
};

function codes(input: Partial<SkillReviewInput>): string[] {
  return reviewSkill({ ...CLEAN, ...input })
    .map((finding) => finding.code)
    .sort();
}

test('a clean skill produces no findings', () => {
  assert.deepEqual(reviewSkill({ ...CLEAN, knownTools: ['shell_run', 'fs_read'] }), []);
});

test('the name has to survive being a folder on disk', () => {
  assert.deepEqual(codes({ name: 'Release Notes' }), ['name']);
  assert.deepEqual(codes({ name: 'release_notes' }), ['name']);
  assert.deepEqual(codes({ name: '' }), ['name']);
});

test('the description is checked for emptiness, length and signal', () => {
  assert.deepEqual(codes({ description: '' }), ['description-empty']);
  // Thin and a restatement of the name — both are true, both are reported.
  assert.deepEqual(codes({ description: 'Release notes.' }), [
    'description-repeats-name',
    'description-thin',
  ]);
  assert.deepEqual(codes({ description: `Release notes. ${'Extra words. '.repeat(30)}` }), [
    'description-long',
  ]);
  // Length is fine, but it says nothing the name did not.
  assert.deepEqual(codes({ description: 'Release notes and release notes for the release.' }), [
    'description-repeats-name',
  ]);
});

test('the body is checked for size and for ordered steps', () => {
  assert.deepEqual(codes({ body: '' }), ['body-empty']);
  assert.deepEqual(codes({ body: 'Do the release notes.' }), ['body-no-steps', 'body-thin']);
  assert.deepEqual(codes({ body: `${'word '.repeat(1500)}` }), ['body-long', 'body-no-steps']);

  const prose = `${'A paragraph that explains the background of the release process in some detail. '.repeat(3)}`;
  assert.deepEqual(codes({ body: prose }), ['body-no-steps']);
});

test('a package file the skill promises but does not ship is an error', () => {
  const findings = reviewSkill({ ...CLEAN, missing: ['reference/template.md'] });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, 'error');
  assert.equal(findings[0].code, 'missing-file');
  assert.match(findings[0].message, /reference\/template\.md/);
});

test('a backticked snake_case token outside the live catalogue is reported', () => {
  const findings = reviewSkill({ ...CLEAN, knownTools: ['fs_read'] });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].code, 'unknown-tool');
  assert.equal(findings[0].severity, 'warn');
  assert.match(findings[0].message, /shell_run/);

  // No catalogue supplied — the check is skipped rather than guessed at.
  assert.deepEqual(codes({ knownTools: undefined }), []);
});
