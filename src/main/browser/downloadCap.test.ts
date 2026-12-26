import assert from 'node:assert/strict';
import { test } from 'node:test';
import { downloadCapBytes, downloadCapReason, exceedsDownloadCap } from './downloads';

test('the ceiling comes from the configured megabytes, and 0 means no ceiling', () => {
  assert.equal(downloadCapBytes(50), 50 * 1024 * 1024);
  assert.equal(downloadCapBytes(1.5), 2 * 1024 * 1024, 'rounded to whole megabytes');
  assert.equal(downloadCapBytes(0), 0);
  assert.equal(downloadCapBytes(undefined), 0);
  assert.equal(downloadCapBytes(-5), 0);
  assert.equal(downloadCapBytes(Number.NaN), 0);
});

test('a download crosses the ceiling only after it is over it', () => {
  const cap = downloadCapBytes(10);
  assert.equal(exceedsDownloadCap(cap, cap), false, 'exactly at the ceiling is allowed');
  assert.equal(exceedsDownloadCap(cap + 1, cap), true);
  assert.equal(exceedsDownloadCap(0, cap), false);
});

test('no ceiling means nothing is refused, however big the file is', () => {
  assert.equal(exceedsDownloadCap(500 * 1024 * 1024, 0), false);
});

test('the refusal reason names the ceiling in megabytes', () => {
  assert.equal(downloadCapReason(downloadCapBytes(50)), 'larger than the 50 MB download ceiling');
  assert.equal(downloadCapReason(downloadCapBytes(10)), 'larger than the 10 MB download ceiling');
});
