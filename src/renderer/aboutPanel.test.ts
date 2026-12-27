import assert from 'node:assert/strict';
import test from 'node:test';
import type { AppInfo } from '../shared/bridge';
import { folderFacts, REPO_URL, runtimeFacts } from './aboutPanel';

const info: AppInfo = {
  name: 'beeCode',
  version: '1.2.3',
  electron: '40.0.0',
  chrome: '142.0.0',
  node: '22.12.0',
  platform: 'win32',
  arch: 'x64',
  workspace: 'd:\\work\\demo',
  home: 'C:\\Users\\me\\.beecode',
  servicePid: 4321,
};

test('the About page names what this build runs on', () => {
  const facts = runtimeFacts(info);
  assert.deepEqual(
    facts.map((fact) => fact.label),
    ['Version', 'Electron', 'Chromium', 'Node', 'Platform'],
  );
  assert.equal(facts[0].value, '1.2.3');
  assert.equal(
    facts[4].value,
    'Windows · x64',
    'the platform reads as a name, with the architecture beside it',
  );
});

test('a runtime that did not report a version shows a dash, never an empty row', () => {
  const bare: AppInfo = { ...info, electron: '', chrome: '', node: '', arch: '' };
  const facts = runtimeFacts(bare);
  assert.deepEqual(
    facts.slice(1).map((fact) => fact.value),
    ['—', '—', '—', 'Windows · —'],
  );
});

test('the folder card shows the config folder and the workspace', () => {
  const facts = folderFacts(info);
  assert.deepEqual(facts, [
    { label: 'Config folder', value: 'C:\\Users\\me\\.beecode' },
    { label: 'Workspace', value: 'd:\\work\\demo' },
    { label: 'Service', value: 'pid 4321' },
  ]);
});

test('a first run with no workspace yet says so instead of showing an empty path', () => {
  const facts = folderFacts({ ...info, workspace: '', servicePid: undefined });
  assert.deepEqual(facts, [
    { label: 'Config folder', value: 'C:\\Users\\me\\.beecode' },
    { label: 'Workspace', value: 'not chosen yet' },
  ]);
});

test('nothing is drawn before the main process has answered', () => {
  assert.deepEqual(runtimeFacts(undefined), []);
  assert.deepEqual(folderFacts(undefined), []);
});

test('the source link points at the repository the app ships from', () => {
  assert.equal(REPO_URL, 'https://github.com/steelburn/beecode');
});
