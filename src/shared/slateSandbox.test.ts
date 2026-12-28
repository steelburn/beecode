import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SLATE_LIVE_FILE_SESSION,
  SLATE_LIVE_FILE_VERSION,
  SLATE_LIVE_LIMITS,
  canSlateGoLive,
  isSlateOriginAllowed,
  normaliseSlateOrigin,
  normaliseSlateOrigins,
  parseSlateLiveRuntimeUrl,
  parseSlateLiveSubmitUrl,
  parseSlateLiveUrl,
  slateLiveCsp,
  slateLiveUrl,
} from './slateSandbox';

test('an origin keeps scheme, host and port and drops a trailing slash', () => {
  assert.equal(normaliseSlateOrigin('https://api.example.com'), 'https://api.example.com');
  assert.equal(normaliseSlateOrigin('  https://api.example.com/  '), 'https://api.example.com');
  assert.equal(normaliseSlateOrigin('http://localhost:3000'), 'http://localhost:3000');
  assert.equal(normaliseSlateOrigin('HTTPS://API.Example.COM'), 'https://api.example.com');
});

test('a wildcard is refused by name, not silently tightened', () => {
  assert.throws(() => normaliseSlateOrigin('*'), /wildcard/);
  assert.throws(() => normaliseSlateOrigin('https://*.example.com'), /wildcard/);
});

test('only http(s) origins are accepted', () => {
  assert.throws(() => normaliseSlateOrigin('file:///c:/secrets'), /not http\(s\)/);
  assert.throws(() => normaliseSlateOrigin('ws://example.com'), /not http\(s\)/);
  assert.throws(() => normaliseSlateOrigin('javascript:alert(1)'), /not http\(s\)/);
});

test('a path, query or hash is more than an origin and is refused', () => {
  assert.throws(() => normaliseSlateOrigin('https://api.example.com/v1/data'), /more than an origin/);
  assert.throws(() => normaliseSlateOrigin('https://api.example.com/?key=1'), /more than an origin/);
});

test('credentials in the URL are refused rather than stored', () => {
  assert.throws(() => normaliseSlateOrigin('https://user:pass@api.example.com'), /credentials/);
});

test('a bare host or garbage is refused with a fix', () => {
  assert.throws(() => normaliseSlateOrigin('api.example.com'), /name an origin/);
  assert.throws(() => normaliseSlateOrigin(''), /cannot be empty/);
});

test('the allowlist deduplicates, keeps order and allows an empty list', () => {
  assert.deepEqual(normaliseSlateOrigins(undefined), []);
  assert.deepEqual(
    normaliseSlateOrigins(['https://b.example.com', 'https://a.example.com/', 'https://b.example.com']),
    ['https://b.example.com', 'https://a.example.com'],
  );
});

test('the allowlist is capped so the approval card stays readable', () => {
  const tooMany = Array.from({ length: SLATE_LIVE_LIMITS.origins + 1 }, (_, i) => `https://h${i}.example.com`);
  assert.throws(() => normaliseSlateOrigins(tooMany), /at most 8 origins/);
  assert.equal(normaliseSlateOrigins(tooMany.slice(0, SLATE_LIVE_LIMITS.origins)).length, 8);
});

test('only an html slate can go live', () => {
  assert.equal(canSlateGoLive('html'), true);
  assert.equal(canSlateGoLive('markdown'), false);
  assert.equal(canSlateGoLive('csv'), false);
});

test('the CSP names the allowlist and never a wildcard', () => {
  const csp = slateLiveCsp(['https://api.example.com', 'http://localhost:3000']);
  assert.match(csp, /connect-src https:\/\/api\.example\.com http:\/\/localhost:3000/);
  assert.match(csp, /default-src 'none'/);
  assert.equal(csp.includes('*'), false);
});

test('an empty allowlist closes the network completely', () => {
  assert.match(slateLiveCsp([]), /connect-src 'none'/);
});

test('a live URL round-trips through the parser', () => {
  const url = slateLiveUrl('sess-1', 'sales-q3', 3);
  assert.equal(url, 'slate://live/sess-1/sales-q3/v3');
  assert.deepEqual(parseSlateLiveUrl(url), { sessionId: 'sess-1', id: 'sales-q3', version: 3 });
});

test('the parser refuses anything that is not a live slate URL', () => {
  assert.equal(parseSlateLiveUrl('https://example.com'), undefined);
  assert.equal(parseSlateLiveUrl('slate://live/sess/v1'), undefined);
  assert.equal(parseSlateLiveUrl('slate://live/sess/id/v0'), undefined);
  assert.equal(parseSlateLiveUrl('slate://live/sess/id/id.html'), undefined);
  assert.equal(parseSlateLiveUrl('slate://other/sess/id/v1'), undefined);
  assert.equal(parseSlateLiveUrl('not a url'), undefined);
});

test('origin matching is exact on origin, not on prefix', () => {
  const origins = ['https://api.example.com'];
  assert.equal(isSlateOriginAllowed('https://api.example.com/v1/x', origins), true);
  assert.equal(isSlateOriginAllowed('https://api.example.com.evil.com/', origins), false);
  assert.equal(isSlateOriginAllowed('http://api.example.com/', origins), false);
  assert.equal(isSlateOriginAllowed('nonsense', origins), false);
  assert.equal(isSlateOriginAllowed('https://api.example.com/', []), false);
});

test('a form adds the page own origin to connect-src and nothing else', () => {
  const csp = slateLiveCsp(['https://api.example.com'], { submit: true });
  assert.match(csp, /connect-src https:\/\/api\.example\.com 'self'/);
  assert.match(csp, /form-action 'none'/);
  assert.match(csp, /default-src 'none'/);
});

test('a form-only slate reaches its own origin and no other', () => {
  assert.equal(slateLiveCsp([], { submit: true }).includes("connect-src 'self'"), true);
  assert.equal(slateLiveCsp([], { submit: true }).includes("connect-src 'none'"), false);
  assert.match(slateLiveCsp([]), /connect-src 'none'/);
});

test('only a form-bearing page may load a script from its own origin', () => {
  // The submit runtime is a file, not markup, so the page needs 'self' for scripts — and a
  // page that declared no form keeps inline-only.
  assert.match(slateLiveCsp([], { submit: true }), /script-src 'unsafe-inline' 'self'/);
  assert.match(slateLiveCsp([]), /script-src 'unsafe-inline';/);
});

test('the runtime URL is the page that asked, one path up from its version', () => {
  const url = slateLiveUrl('session-1', 'sales q3', 2);
  // A relative src="ui-runtime.js" resolves against the version URL, which is the parent.
  assert.deepEqual(parseSlateLiveRuntimeUrl(new URL('ui-runtime.js', url).toString()), {
    sessionId: 'session-1',
    id: 'sales q3',
  });
  assert.equal(parseSlateLiveRuntimeUrl('slate://live/s/i/v1'), undefined);
  assert.equal(parseSlateLiveRuntimeUrl('slate://live/s/i/other.js'), undefined);
  assert.equal(parseSlateLiveRuntimeUrl('slate://live/s/ui-runtime.js'), undefined);
  assert.equal(parseSlateLiveRuntimeUrl('https://live/s/ui-runtime.js'), undefined);
});

test('the submit URL is the served URL one path deeper', () => {
  const url = slateLiveUrl('session-1', 'sales q3', 2);
  assert.deepEqual(parseSlateLiveUrl(url), {
    sessionId: 'session-1',
    id: 'sales q3',
    version: 2,
  });
  assert.deepEqual(parseSlateLiveSubmitUrl(url + '/submit'), {
    sessionId: 'session-1',
    id: 'sales q3',
    version: 2,
  });
});

test('anything that is not <hosted>/v<N>/submit is not a submit URL', () => {
  assert.equal(parseSlateLiveSubmitUrl('slate://live/s/i/v1'), undefined);
  assert.equal(parseSlateLiveSubmitUrl('slate://live/s/i/v1/submit/x'), undefined);
  assert.equal(parseSlateLiveSubmitUrl('slate://live/s/i/v0/submit'), undefined);
  assert.equal(parseSlateLiveSubmitUrl('slate://live/s/i/submit'), undefined);
  assert.equal(parseSlateLiveSubmitUrl('slate://elsewhere/s/i/v1/submit'), undefined);
  assert.equal(parseSlateLiveSubmitUrl('https://live/s/i/v1/submit'), undefined);
});

test('the URL a plain file page is served under parses back to its target', () => {
  // The host matches a request by parsing it and comparing session, id and version with what it
  // was asked to show. A file page reuses that route, so the synthetic session must survive the
  // round trip: if it did not, every request would be a 404 and the document would go blank.
  const id = 'a'.repeat(32);
  const url = slateLiveUrl(SLATE_LIVE_FILE_SESSION, id, SLATE_LIVE_FILE_VERSION);
  assert.deepEqual(parseSlateLiveUrl(url), {
    sessionId: 'file',
    id,
    version: 1,
  });
});
