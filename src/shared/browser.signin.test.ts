import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isGoogleSignInRefused } from './browser';

describe('isGoogleSignInRefused', () => {
  it('matches Google’s rejection page', () => {
    assert.equal(isGoogleSignInRefused('https://accounts.google.com/v3/signin/rejected?rrk=46'), true);
    assert.equal(isGoogleSignInRefused('https://accounts.google.com/signin/rejected'), true);
  });

  it('ignores ordinary sign-in pages, lookalikes and junk', () => {
    for (const url of [
      'https://accounts.google.com/v3/signin/identifier',
      'https://accounts.google.com.example.net/v3/signin/rejected',
      'https://github.com/login',
      'not a url',
      undefined,
    ]) {
      assert.equal(isGoogleSignInRefused(url), false, String(url));
    }
  });
});
