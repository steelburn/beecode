import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

/**
 * The three places one bridge method has to reach.
 *
 * A feature that pastes, drops or picks something adds a method to `BeeCodeBridge`, an entry
 * to the preload object, and an `ipcMain.handle` for the channel behind it. Miss the preload
 * entry and the renderer calls `undefined`; miss the handler and the invoke rejects; miss the
 * interface member and the preload will not compile. Only the last is caught by `tsc` — the
 * other two fail at the moment a user uses the feature, which is the worst time to find out.
 * This is the check `src/renderer/allowlist.test.ts` runs for the RPC allow-list, one layer
 * over: source text, because the boundary itself is what is being asserted.
 */

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (path.endsWith('.ts') && !path.endsWith('.test.ts')) out.push(path);
  }
  return out;
}

/** Top-level member names of an `export interface <name> { ... }` in a source file. */
function interfaceMembers(file: string, name: string): string[] {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  const start = lines.findIndex((line) => line.includes(`export interface ${name} {`));
  assert.notEqual(start, -1, `${file} no longer declares ${name}`);
  const end = lines.findIndex((line, index) => index > start && line === '}');
  const members: string[] = [];
  let comment = false;
  for (let at = start + 1; at < end; at += 1) {
    const line = lines[at] ?? '';
    if (comment) {
      if (line.trim().endsWith('*/')) comment = false;
      continue;
    }
    if (line.trim().startsWith('/*')) {
      if (!line.trim().endsWith('*/')) comment = true;
      continue;
    }
    const match = /^ {2}([A-Za-z_$][\w$]*)\s*[(:<]/.exec(line);
    if (match?.[1]) members.push(match[1]);
  }
  return members.sort();
}

/** Top-level keys of the object literal that starts on the line holding `anchor`. */
function objectKeys(file: string, anchor: string): string[] {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  const start = lines.findIndex((line) => line.includes(anchor));
  assert.notEqual(start, -1, `${file} no longer holds ${anchor}`);
  const end = lines.findIndex((line, index) => index > start && /^};?\s*$/.test(line));
  const keys: string[] = [];
  let comment = false;
  for (let at = start + 1; at < end; at += 1) {
    const line = lines[at] ?? '';
    if (comment) {
      if (line.trim().endsWith('*/')) comment = false;
      continue;
    }
    if (line.trim().startsWith('/*')) {
      if (!line.trim().endsWith('*/')) comment = true;
      continue;
    }
    const match = /^ {2}([A-Za-z_$][\w$]*)\s*[:(<]/.exec(line);
    if (match?.[1]) keys.push(match[1]);
  }
  return keys.sort();
}

/** Every `beecode:` channel a given pattern matches across the files. */
function channels(files: string[], pattern: RegExp): string[] {
  const found: string[] = [];
  for (const file of files) {
    for (const match of readFileSync(file, 'utf8').matchAll(pattern)) {
      if (match[1]) found.push(match[1]);
    }
  }
  return found;
}

test('every BeeCodeBridge member is exposed by the preload, and nothing else is', () => {
  const declared = interfaceMembers('src/shared/bridge.ts', 'BeeCodeBridge');
  const exposed = objectKeys('src/preload/preload.ts', 'const bridge: BeeCodeBridge = {');

  assert.deepEqual(exposed, declared);
});

test('every channel the preload invokes has a handler in the main process', () => {
  const invoked = [
    ...new Set(
      channels(walk('src/preload'), /\.invoke\(\s*['"](beecode:[^'"]+)['"]/g),
    ),
  ].sort();
  const handled = [
    ...new Set(
      channels(walk('src/main'), /ipcMain\.handle\(\s*['"](beecode:[^'"]+)['"]/g),
    ),
  ].sort();

  assert.deepEqual(
    invoked.filter((channel) => !handled.includes(channel)),
    [],
    'a channel is invoked from the preload but never handled',
  );
  assert.deepEqual(
    handled.filter((channel) => !invoked.includes(channel)),
    [],
    'a channel is handled but nothing in the preload reaches it',
  );
});

test('no channel is handled twice — Electron throws on the second registration', () => {
  const handled = channels(walk('src/main'), /ipcMain\.handle\(\s*['"](beecode:[^'"]+)['"]/g);

  assert.deepEqual(
    [...new Set(handled.filter((channel, index) => handled.indexOf(channel) !== index))],
    [],
  );
});
