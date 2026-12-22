import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { defaultConfig } from '../../shared/defaults';
import type { AuditLog } from '../audit';
import { resetExecutableCache } from '../executables';
import type { Logger } from '../logger';
import { AGENT_PRESETS, probeCommandAsync } from './adapters';
import { SubagentRunner } from './runner';

/**
 * Regression: `agents.list` is part of the renderer's boot fan-out, and the CLI catalogue
 * used to be probed with `spawnSync` — nine `where`/`--version` spawns one after the other
 * (~9.4 s here, most of it `hermes --version` burning its 4 s timeout). That froze the
 * service event loop, so every other request in the same batch — including the session rail
 * — landed when the last probe returned.
 */

function runner(): SubagentRunner {
  const config = defaultConfig();
  return new SubagentRunner({
    config: () => config.subagents,
    audit: { record: () => {} } as unknown as AuditLog,
    log: { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger,
    onUpdate: () => {},
  });
}

test('availableAgents answers without spawning a probe', () => {
  const subject = runner();
  const started = Date.now();
  const agents = subject.availableAgents();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 200, `availableAgents blocked for ${elapsed} ms`);

  const cli = agents.filter((agent) => agent.kind === 'cli');
  assert.equal(cli.length, AGENT_PRESETS.length);
  // A cold cache says "not checked yet" instead of guessing or waiting for a spawn.
  assert.equal(
    cli.filter((agent) => /checking PATH/i.test(agent.detail ?? '')).length,
    cli.length,
    'a cold catalogue must read as pending, not as "not installed"',
  );
});

test('a pending probe leaves the event loop free', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('the fake CLI is a Windows .cmd shim');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'beecode-probe-'));
  const script = join(dir, 'slow-agent.js');
  writeFileSync(script, "const until = Date.now() + 400;\nwhile (Date.now() < until);\nconsole.log('9.9.9');\n");
  writeFileSync(join(dir, 'beecode-slow-agent.cmd'), `@echo off\r\n"${process.execPath}" "${script}"\r\n`);
  const before = process.env.PATH;
  process.env.PATH = `${dir}${process.platform === 'win32' ? ';' : ':'}${before ?? ''}`;
  resetExecutableCache();
  try {
    const order: string[] = [];
    const probe = probeCommandAsync('beecode-slow-agent').then((result) => {
      order.push('probe');
      return result;
    });
    await new Promise<void>((resolve) => {
      setTimeout(() => {
        order.push('timer');
        resolve();
      }, 30);
    });
    const result = await probe;

    assert.equal(order[0], 'timer', 'the probe blocked the event loop');
    assert.equal(result.onPath, true);
    assert.equal(result.version, '9.9.9');
  } finally {
    process.env.PATH = before;
    resetExecutableCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * The catalogue is not needed to start working, so the boot fan-out must not even queue a
 * spawn: `agents.list` answers "checking PATH…" and the probe waits for its timer. An
 * explicit `detect` (Settings, the Subagents panel) still answers immediately.
 */
test('the queued probe waits for its timer, an on-demand detect does not', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('the fake CLI is a Windows .cmd shim');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'beecode-probe-delay-'));
  const marker = join(dir, 'spawned.txt');
  const script = join(dir, 'deferred-agent.js');
  writeFileSync(
    script,
    `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x');\nconsole.log('9.9.9');\n`,
  );
  writeFileSync(
    join(dir, 'beecode-deferred-agent.cmd'),
    `@echo off\r\n"${process.execPath}" "${script}"\r\n`,
  );
  const before = process.env.PATH;
  // Only the fake directory: every other preset misses at once instead of spawning a CLI.
  process.env.PATH = dir;
  resetExecutableCache();
  try {
    const config = defaultConfig();
    config.subagents.cliAgents = [
      { id: 'codex', label: 'codex', command: 'beecode-deferred-agent', args: [], enabled: true },
    ];
    const subject = new SubagentRunner({
      config: () => config.subagents,
      audit: { record: () => {} } as unknown as AuditLog,
      log: { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger,
      onUpdate: () => {},
    });

    // What `agents.list` does on every boot: nothing may be spawned yet.
    subject.availableAgents();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(existsSync(marker), false, 'the boot catalogue spawned a CLI instead of waiting');

    const agents = await subject.detectAsync(true);
    const codex = agents.find((agent) => agent.id === 'codex');
    assert.equal(codex?.available, true);
    assert.equal(codex?.version, '9.9.9');
    assert.equal(existsSync(marker), true);
  } finally {
    process.env.PATH = before;
    resetExecutableCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
