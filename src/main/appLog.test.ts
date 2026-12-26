import assert from 'node:assert/strict';
import { Console } from 'node:console';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { installLogTimestamps, stamp, type LogTarget } from './appLog';

const ISO_STAMP = /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\]$/;
/** A line whose text starts with a stamp, then the caller's own message. */
const LEADING_STAMP = /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] /;
const ALL_STAMPS = /\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\]/g;

/** Records what the wrapper hands to the underlying console method, arg by arg. */
function recorder(): { target: LogTarget; lines: unknown[][] } {
  const lines: unknown[][] = [];
  const push = (...args: unknown[]) => {
    lines.push(args);
  };
  return { target: { log: push, info: push, warn: push, error: push, debug: push }, lines };
}

/** A real Console over a capture stream, so printf substitution actually happens. */
function capturingConsole(): { sink: Console; written: () => string } {
  const chunks: string[] = [];
  const out = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(String(chunk));
      done();
    },
  });
  return { sink: new Console({ stdout: out, stderr: out }), written: () => chunks.join('') };
}

test('a stamp is a bracketed ISO instant in the same shape the service logger writes', () => {
  const at = new Date('2024-05-06T09:08:07.123Z');
  assert.equal(stamp(at), '[2024-05-06T09:08:07.123Z]');
  assert.match(stamp(), ISO_STAMP);
});

test('the stamp is merged into a string first argument, the remaining arguments untouched', () => {
  const { target, lines } = recorder();
  installLogTimestamps(target);
  target.log('[info]', '[browser] the agent drives again');
  target.warn('careful', { tabs: 3 });
  assert.equal(lines.length, 2);
  assert.match(String(lines[0][0]), LEADING_STAMP);
  assert.ok(String(lines[0][0]).endsWith(' [info]'), 'the caller text must survive the merge');
  assert.deepEqual(lines[0].slice(1), ['[browser] the agent drives again']);
  assert.match(String(lines[1][0]), LEADING_STAMP);
  assert.deepEqual(lines[1].slice(1), [{ tabs: 3 }]);
});

test('a printf format string stays in first place, so its placeholders keep their arguments', () => {
  const { target, lines } = recorder();
  installLogTimestamps(target);
  target.info('tabs=%d host=%s', 4, 'example.com');
  const [head, ...rest] = lines[0];
  assert.match(String(head), LEADING_STAMP);
  assert.ok(String(head).endsWith(' tabs=%d host=%s'), 'the format string must be argument 0');
  assert.deepEqual(rest, [4, 'example.com'], 'the values must still travel as arguments');
});

test('through a real console, %s and %d are substituted after the stamp', () => {
  const { sink, written } = capturingConsole();
  installLogTimestamps(sink as unknown as LogTarget);
  sink.log('tabs=%d host=%s', 4, 'example.com');
  sink.warn('hibernated %d tab(s) of %s', 8, '95af54ddce1d8abd');
  const text = written();
  const lines = text.split('\n').filter((line) => line.length > 0);
  assert.equal(lines.length, 2);
  for (const line of lines) assert.match(line, LEADING_STAMP);
  assert.ok(lines[0].includes('tabs=4 host=example.com'), `placeholders not substituted: ${lines[0]}`);
  assert.ok(lines[1].includes('hibernated 8 tab(s) of 95af54ddce1d8abd'), `placeholders not substituted: ${lines[1]}`);
  assert.ok(!text.includes('%s') && !text.includes('%d'), `unsubstituted placeholder left: ${text}`);
});

test('a non-string first argument is passed through untouched with the stamp in front', () => {
  const { target, lines } = recorder();
  installLogTimestamps(target);
  const error = new Error('boom');
  target.error(error);
  target.log({ tabs: 3 });
  assert.equal(lines[0].length, 2);
  assert.match(String(lines[0][0]), ISO_STAMP);
  assert.equal(lines[0][1], error);
  assert.equal(lines[1].length, 2);
  assert.match(String(lines[1][0]), ISO_STAMP);
  assert.deepEqual(lines[1][1], { tabs: 3 });
});

test('an empty console.log() stays empty instead of becoming a bare timestamp', () => {
  const { target, lines } = recorder();
  installLogTimestamps(target);
  target.log();
  assert.deepEqual(lines, [[]]);
});

test('a line that already carries a stamp is not dated twice', () => {
  const { target, lines } = recorder();
  installLogTimestamps(target);
  const already = stamp(new Date('2024-05-06T09:08:07.123Z'));
  target.info(already, 'forwarded verbatim');
  assert.deepEqual(lines[0], [already, 'forwarded verbatim']);
});

test('installing twice stamps once', () => {
  const { sink, written } = capturingConsole();
  installLogTimestamps(sink as unknown as LogTarget);
  installLogTimestamps(sink as unknown as LogTarget);
  sink.log('one line');
  const text = written();
  assert.equal((text.match(ALL_STAMPS) ?? []).length, 1, `stamped more than once: ${text}`);
  assert.match(text, LEADING_STAMP);
  assert.ok(text.includes('one line'));
});

test('a target without a debug method is stamped everywhere else and left alone there', () => {
  const lines: unknown[][] = [];
  const push = (...args: unknown[]) => {
    lines.push(args);
  };
  const target: LogTarget = { log: push, info: push, warn: push, error: push };
  installLogTimestamps(target);
  assert.equal(target.debug, undefined);
  target.warn('still stamped');
  assert.match(String(lines[0][0]), LEADING_STAMP);
  assert.ok(String(lines[0][0]).endsWith(' still stamped'));
});
