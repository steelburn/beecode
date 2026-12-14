import assert from 'node:assert/strict';
import test from 'node:test';
import {
  VERBOSITY_DEFAULT,
  VERBOSITY_LABELS,
  VERBOSITY_MAX,
  VERBOSITY_MIN,
  clampVerbosity,
  verbosityDirective,
  verbosityLabel,
} from './verbosity';

test('clampVerbosity keeps levels in range and defaults invalid values', () => {
  assert.equal(clampVerbosity(1), 1);
  assert.equal(clampVerbosity(5), 5);
  assert.equal(clampVerbosity(0), VERBOSITY_MIN);
  assert.equal(clampVerbosity(99), VERBOSITY_MAX);
  assert.equal(clampVerbosity('4'), 4);
  assert.equal(clampVerbosity('nonsense'), VERBOSITY_DEFAULT);
  assert.equal(clampVerbosity(undefined), VERBOSITY_DEFAULT);
});

test('verbosityLabel names every level', () => {
  for (let level = VERBOSITY_MIN; level <= VERBOSITY_MAX; level += 1) {
    const typed = level as 1 | 2 | 3 | 4 | 5;
    assert.ok(VERBOSITY_LABELS[typed]);
    assert.equal(verbosityLabel(level), VERBOSITY_LABELS[typed]);
  }
});

test('verbosityDirective changes with the level', () => {
  const terse = verbosityDirective(1);
  const verbose = verbosityDirective(5);
  assert.notEqual(terse, verbose);
  assert.match(terse, /terse/i);
  assert.match(verbose, /verbose/i);
  assert.equal(verbosityDirective(99), verbosityDirective(5), 'out-of-range clamps to the top');
});
