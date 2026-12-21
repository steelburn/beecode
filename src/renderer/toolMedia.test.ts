import assert from 'node:assert/strict';
import test from 'node:test';
import { toolMediaHtml, toolMediaOf } from './toolMedia';

const image = JSON.stringify({
  file: 'D:\\Brainstorming-Workspace\\cat-chicken-cosplay.png',
  bytes: 102400,
  model: 'gpt-image-1',
  revisedPrompt: 'a tabby in a plush chicken suit',
});

test('tool media: a generated image becomes an <img> on the file route', () => {
  const media = toolMediaOf(image);
  assert.equal(media?.kind, 'image');
  assert.equal(media?.name, 'cat-chicken-cosplay.png');
  assert.equal(media?.bytes, 102400);

  const html = toolMediaHtml(image) ?? '';
  assert.match(html, /class="media-block media-image tool-media"/);
  assert.match(html, /<img class="media-img" src="\/file\?path=D%3A%5CBrainstorming-Workspace%5Ccat-chicken-cosplay\.png"/);
  assert.match(html, /<figcaption class="media-caption">cat-chicken-cosplay\.png · 100 kB<\/figcaption>/);
  // the bytes stay on disk: nothing is embedded in the transcript
  assert.equal(html.includes('base64'), false);
});

test('tool media: a clip and a recording get their own players', () => {
  const video = toolMediaHtml(JSON.stringify({ file: '/out/take.mp4', bytes: 3_145_728 })) ?? '';
  assert.match(video, /class="media-block media-video tool-media"/);
  assert.match(video, /<video class="media-player" src="\/file\?path=%2Fout%2Ftake\.mp4" controls preload="metadata"/);
  assert.match(video, />take\.mp4 · 3\.0 MB</);

  const audio = toolMediaHtml(JSON.stringify({ file: 'C:\\out\\line.mp3' })) ?? '';
  assert.match(audio, /class="media-block media-audio tool-media"/);
  assert.match(audio, /<audio class="media-player" src="\/file\?path=C%3A%5Cout%5Cline\.mp3" controls/);
  assert.match(audio, />line\.mp3</);
});

test('tool media: anything that is not a media path in a result is left alone', () => {
  assert.equal(toolMediaHtml(undefined), undefined);
  assert.equal(toolMediaHtml(''), undefined);
  assert.equal(toolMediaHtml('Saved to D:\\out\\cat.png (1024x1024, 100 KB)'), undefined);
  assert.equal(toolMediaHtml('{"file":"D:\\\\out\\\\notes.txt"}'), undefined);
  assert.equal(toolMediaHtml('{"ok":true}'), undefined);
  assert.equal(toolMediaHtml('{"file":42}'), undefined);
  assert.equal(toolMediaHtml('[{"file":"D:\\\\out\\\\cat.png"}]'), undefined);
  assert.equal(toolMediaHtml('{"file":"D:\\\\out\\\\cat.png"'), undefined);
});

test('tool media: a name with markup in it is escaped, not pasted', () => {
  const html =
    toolMediaHtml(JSON.stringify({ file: 'C:\\out\\<img src=x onerror=alert(1)>".png' })) ?? '';
  assert.equal(html.includes('<img src=x'), false);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});
