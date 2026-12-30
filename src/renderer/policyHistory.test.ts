import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PolicyDocument } from '../shared/protocol';
import { policyEntries, recordPolicyChange, restoredAccess, revertPolicy } from './policyHistory';

const policy: PolicyDocument = {
  version: 1,
  defaultDecision: 'deny',
  allowedApps: [{ id: 'notepad', name: 'Notepad', exe: ['notepad.exe'], actions: ['screenshot'] }],
  deniedExe: ['cmd.exe'],
  shell: { enabled: false, autoRun: [], needsApproval: [], blocked: [] },
  media: { autoRunLocal: [] },
  filesystem: { workspaceOnly: true, allowedRoots: [], writable: false, autoRun: ['.beecode/tmp/**'] },
  browser: {
    enabled: false,
    allowAnyHost: false,
    allowedHosts: [],
    deniedHosts: [],
    allowInput: false,
    requireApproval: true,
  },
};

describe('permission undo', () => {
  it('brings a removed app back and reports it as restored access', () => {
    const removed = { ...policy, allowedApps: [] };
    recordPolicyChange(policy, removed);
    const next = revertPolicy(removed, [policyEntries()[0]!.id]);
    assert.deepEqual(next.allowedApps, policy.allowedApps);
    assert.deepEqual(restoredAccess(removed, next), ['allowedApps: allow notepad']);
  });

  it('asks when a block or a guard is lifted, not when access is taken away', () => {
    const open = { ...policy, deniedExe: [], filesystem: { ...policy.filesystem, workspaceOnly: false } };
    assert.equal(restoredAccess(policy, open).length, 2);
    assert.deepEqual(restoredAccess(open, policy), []);
  });

  it('reports the shell interpreter switch as restored access', () => {
    const off = { ...policy, shell: { ...policy.shell, autoRunInterpreter: false } };
    const on = { ...policy, shell: { ...policy.shell, autoRunInterpreter: true } };
    assert.deepEqual(restoredAccess(off, on), ['shell.autoRunInterpreter: on']);
    assert.deepEqual(restoredAccess(on, off), []);
  });
});
