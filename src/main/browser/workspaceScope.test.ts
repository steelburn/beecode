import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isWslDriveMount, workspaceKey, workspaceLabel } from './workspaceScope';

describe('workspaceKey', () => {
  it('treats the separator flavours of one folder as one workspace', () => {
    const key = workspaceKey('D:/work/site', false);
    assert.equal(workspaceKey('D:\\work\\site', false), key);
    assert.equal(workspaceKey('D:/work/site/', false), key);
    assert.equal(workspaceKey('D:\\work\\site\\\\', false), key);
  });

  it('case-folds on platforms with a case-insensitive file system', () => {
    assert.equal(workspaceKey('D:/Work/Site', true), workspaceKey('d:/work/site', true));
    // Linux keeps two folders that differ only in case apart — and so do their tab sets.
    assert.notEqual(workspaceKey('/srv/Site', false), workspaceKey('/srv/site', false));
  });

  it('folds a WSL drive mount even though the platform reports linux', () => {
    assert.equal(isWslDriveMount('/mnt/d/Work/Site'), true);
    assert.equal(isWslDriveMount('/home/me/site'), false);
    assert.equal(workspaceKey('/mnt/d/Work/Site'), workspaceKey('/mnt/D/work/site'));
    assert.notEqual(workspaceKey('/home/me/Site', false), workspaceKey('/home/me/site', false));
  });

  it('keeps folder roots distinct from "no workspace"', () => {
    assert.equal(workspaceKey('/'), '/');
    assert.equal(workspaceKey('', false), '');
    assert.equal(workspaceKey(undefined, false), '');
    assert.equal(workspaceKey('   ', false), '');
    assert.notEqual(workspaceKey('/', false), workspaceKey(undefined, false));
  });
});

describe('workspaceLabel', () => {
  it('names a workspace by its last segment, whichever separators it arrived with', () => {
    assert.equal(workspaceLabel('D:/Development/client-app'), 'client-app');
    assert.equal(workspaceLabel('D:\\\\Development\\\\client-app\\\\'), 'client-app');
    assert.equal(workspaceLabel('/srv/site/'), 'site');
  });

  it('has nothing to show for no workspace', () => {
    assert.equal(workspaceLabel(''), '');
    assert.equal(workspaceLabel(undefined), '');
  });
});
