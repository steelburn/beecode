import { strict as assert } from 'node:assert';
import { describe, test } from 'node:test';
import { cookiesToImport, findInstalledBrowser, signInDomains, startExternalSignIn, type CdpCookie } from './externalSignin';

const cookie = (domain: string, extra: Partial<CdpCookie> = {}): CdpCookie => ({
  name: 'sid',
  value: 'v',
  domain,
  path: '/',
  expires: 2_000_000_000,
  secure: true,
  httpOnly: true,
  session: false,
  ...extra,
});

describe('external sign-in', () => {
  test('a Google app takes the Google domain, any other site only its own', () => {
    assert.deepEqual(signInDomains('https://mail.google.com/mail'), ['google.com']);
    assert.deepEqual(signInDomains('https://www.example.com/login'), ['example.com']);
    assert.deepEqual(signInDomains('https://google.com.example.net/'), ['google.com.example.net']);
  });

  test('copies only the site cookies that can survive', () => {
    const domains = cookiesToImport(
      [
        cookie('.example.com'),
        cookie('auth.example.com'),
        cookie('.google.com'),
        cookie('badexample.com'),
        cookie('example.com', { session: true, expires: -1 }),
        cookie('example.com', { expires: 1 }),
        cookie('example.com', { partitionKey: {} }),
      ],
      'https://example.com/',
    ).map((c) => c.url);
    assert.deepEqual(domains, ['https://example.com/', 'https://auth.example.com/']);
  });

  test('takes a shared parent cookie but not a parent host-only one', () => {
    const kept = cookiesToImport([cookie('.example.com'), cookie('example.com')], 'https://app.example.com/');
    assert.deepEqual(kept.map((c) => c.domain), ['.example.com']);
  });

  test('keeps host-only cookies host-only and maps SameSite', () => {
    const [hostOnly] = cookiesToImport([cookie('example.com', { sameSite: 'None' })], 'https://example.com/');
    assert.equal(hostOnly!.domain, undefined);
    assert.equal(hostOnly!.sameSite, 'no_restriction');
  });

  test('prefers Chrome, falls back to Edge, else nothing', () => {
    assert.equal(findInstalledBrowser('linux', {}, () => true)?.name, 'Chrome');
    assert.equal(findInstalledBrowser('linux', {}, (p) => p.includes('edge'))?.name, 'Edge');
    assert.equal(findInstalledBrowser('linux', {}, () => false), undefined);
  });

  test('refuses to hand the browser anything but a web address', () => {
    assert.throws(() => startExternalSignIn({ name: 'Chrome', path: 'x' }, '--remote-debugging-port=1', '.'));
  });
});
