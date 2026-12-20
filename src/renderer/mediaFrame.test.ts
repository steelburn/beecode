import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_INLINE_MEDIA_CHARS, mediaLanguage, renderMediaFrame } from './media';

test('media fences are audio or video and nothing else', () => {
  assert.equal(mediaLanguage('audio'), 'audio');
  assert.equal(mediaLanguage('mp3'), 'audio');
  assert.equal(mediaLanguage('wav'), 'audio');
  assert.equal(mediaLanguage('video'), 'video');
  assert.equal(mediaLanguage('mp4'), 'video');
  assert.equal(mediaLanguage('webm'), 'video');
  assert.equal(mediaLanguage('ts'), null);
  assert.equal(mediaLanguage('json'), null);
  assert.equal(mediaLanguage('toString'), null);
});

test('a fence holding a path becomes a native player on the app file route', () => {
  const html = renderMediaFrame('C:\\out\\take.mp3', 'audio');
  assert.match(html, /<audio class="media-player" controls preload="metadata" src="/);
  assert.match(html, /\/file\?path=/);
  // The caption is the file name, not the whole path.
  assert.match(html, /<figcaption class="media-caption">take\.mp3<\/figcaption>/);
  // Nothing plays on its own: a transcript is a quiet page.
  assert.equal(html.includes('autoplay'), false);
  assert.equal(html.includes('loop'), false);
});

test('a video fence renders a video element and keeps inline playback', () => {
  const html = renderMediaFrame('/tmp/clip.mp4', 'video');
  assert.match(html, /<video class="media-player" controls preload="metadata" playsinline src="/);
  assert.match(html, /class="media-block media-video"/);
  assert.match(html, /clip\.mp4/);
});

test('a base64 data URL is embedded as it is', () => {
  const url = 'data:audio/mpeg;base64,AAAA';
  const html = renderMediaFrame(url, 'audio');
  assert.match(html, /src="data:audio\/mpeg;base64,AAAA"/);
  assert.match(html, /inline audio/);
});

test('bare base64 is only read as audio when the fence names the format', () => {
  const base64 = 'A'.repeat(64);
  const named = renderMediaFrame(base64, 'mp3');
  assert.match(named, /src="data:audio\/mpeg;base64,A{64}"/);
  // A generic ```audio fence has no mime to attach, so the body is treated as a path.
  const generic = renderMediaFrame(base64, 'audio');
  assert.match(generic, /\/file\?path=/);
});

test('an empty block explains itself instead of rendering an empty player', () => {
  const html = renderMediaFrame('   \n  ', 'audio');
  assert.match(html, /media-error/);
  assert.match(html, /the block is empty/);
  assert.equal(html.includes('<audio'), false);
});

test('several lines are refused with a reason the reader can act on', () => {
  const html = renderMediaFrame('a.mp3\nb.mp3', 'audio');
  assert.match(html, /media-error/);
  assert.match(html, /several lines/);
});

test('a non-media data URL is not embedded', () => {
  const html = renderMediaFrame('data:text/html;base64,AAAA', 'audio');
  assert.match(html, /media-error/);
  assert.match(html, /base64 audio or video data URL/);
});

test('an oversized inline payload is refused rather than pasted into the DOM', () => {
  const huge = `data:audio/mpeg;base64,${'A'.repeat(MAX_INLINE_MEDIA_CHARS)}`;
  const html = renderMediaFrame(huge, 'audio');
  assert.match(html, /too large to embed/);
  assert.equal(html.includes('<audio'), false);
});
