import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { isIdentityProviderStep } from './browser';

describe('isIdentityProviderStep', () => {
  it('covers provider sign-in pages', () => {
    for (const url of [
      'https://accounts.google.com/v3/signin/identifier',
      'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
      'https://login.live.com/oauth20_authorize.srf',
      'https://github.com/login/oauth/authorize?client_id=x',
      'https://github.com/login?client_id=x&return_to=y',
      'https://github.com/sessions/two-factor/app',
    ]) assert.equal(isIdentityProviderStep(url), true, url);
  });

  it('leaves ordinary sites, including GitHub itself, alone', () => {
    for (const url of ['https://github.com/login', 'https://github.com/steelburn', 'https://example.com/login', 'nonsense']) {
      assert.equal(isIdentityProviderStep(url), false, url);
    }
  });
});
