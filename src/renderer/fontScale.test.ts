import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FONT_SCALE_DEFAULT,
  FONT_SCALE_MAX,
  FONT_SCALE_MIN,
  FONT_SCALE_STEP,
  FONT_SCALE_STORAGE_KEY,
  clampFontScale,
  fontScalePercent,
  readFontScale,
  writeFontScale,
} from './fontScale';

/**
 * Text size is one number held inside a range and stored: the pure half is tested here, and
 * the DOM half — writing `--font-scale` onto <html> and the slider that does it — is covered
 * by the smoke run.
 */

/** A storage that keeps its map where the assertions can read it. */
function memoryStorage(seed: Record<string, string> = {}) {
  const map = new Map(Object.entries(seed));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    dump: () => Object.fromEntries(map),
  };
}

test('the design size is the default', () => {
  assert.equal(FONT_SCALE_DEFAULT, 1);
  assert.equal(readFontScale(memoryStorage()), 1);
});

test('a value is held inside the range and snapped onto the slider stops', () => {
  assert.equal(clampFontScale(0.5), FONT_SCALE_MIN, 'a size below the floor keeps the floor');
  assert.equal(clampFontScale(-1), FONT_SCALE_DEFAULT, 'a negative is no size at all, not the floor');
  assert.equal(clampFontScale(FONT_SCALE_MAX + 1), FONT_SCALE_MAX);
  assert.equal(clampFontScale(1.03), 1.05, 'a half-step rounds up, so the stored value is reachable');
  assert.equal(clampFontScale(1.037), 1.05);
  // Float dust from the steps themselves must not survive into the readout.
  assert.equal(clampFontScale(1.0500000000000003), 1.05);
  assert.equal(clampFontScale(1.15 + 0.05), 1.2);
  assert.equal(Number.isFinite(clampFontScale(undefined)), true);
});

test('a value no slider can reach is snapped when it is read back', () => {
  const storage = memoryStorage({ [FONT_SCALE_STORAGE_KEY]: '1.037' });
  assert.equal(readFontScale(storage), 1.05);
});

test('an unreadable store is the design size, not a crash', () => {
  assert.equal(readFontScale(memoryStorage({ [FONT_SCALE_STORAGE_KEY]: 'big' })), 1);
  assert.equal(readFontScale(memoryStorage({ [FONT_SCALE_STORAGE_KEY]: '' })), 1);
  // A zero is junk, not "as small as the slider goes": the slider's floor is 85%.
  assert.equal(readFontScale(memoryStorage({ [FONT_SCALE_STORAGE_KEY]: '0' })), 1);
  const broken = {
    getItem: () => {
      throw new Error('storage is off');
    },
    setItem: () => undefined,
  };
  assert.equal(readFontScale(broken), 1);
});

test('writing stores what was kept, and a drag past the end keeps the end', () => {
  const storage = memoryStorage();
  assert.equal(writeFontScale(1.25, storage), 1.25);
  assert.deepEqual(storage.dump(), { [FONT_SCALE_STORAGE_KEY]: '1.25' });
  assert.equal(writeFontScale(9, storage), FONT_SCALE_MAX);
  assert.equal(readFontScale(storage), FONT_SCALE_MAX);
  assert.equal(writeFontScale(0.01, storage), FONT_SCALE_MIN);
});

test('the readout is a whole percentage', () => {
  assert.equal(fontScalePercent(1), 100);
  assert.equal(fontScalePercent(FONT_SCALE_MAX), 160);
  assert.equal(fontScalePercent(FONT_SCALE_MIN), 85);
  assert.equal(fontScalePercent(1.15), 115);
});
