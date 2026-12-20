/**
 * Inline SVG and raster images for assistant messages.
 *
 * Two fenced forms carry a picture the model did not write as text:
 *
 *   ```svg                    ```png / ```jpg / ```jpeg / ```gif
 *   <svg viewBox="0 0 …">     iVBORw0KGgo…            (raw base64)
 *   …                         data:image/png;base64,… (a data URL is accepted too)
 *   </svg>
 *
 * Both are rendered as an `<img>` with a `data:` URL rather than as inline markup. That is
 * the whole security design: an SVG loaded through `<img>` runs in an inert document — its
 * scripts never execute, it cannot read the page, and it cannot fetch anything — so the
 * model's SVG needs no sanitiser and no allowlist. It also inherits no page CSS for free,
 * which is why the frame (border, size, caption) is ours and the drawing is theirs.
 *
 * Everything here is pure (no DOM, no Buffer): the renderer is sandboxed, so base64 and the
 * few header reads an image size needs are implemented on top of `atob` and `Uint8Array`.
 * `media.test.ts` runs it from node.
 */

/** Everything the model wrote is text first: nothing reaches the markup unescaped. */
import { assetUrl } from './assetUrl';

/** `&<>"'` -> entities for any value interpolated into the HTML this module returns. */
function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Fence language → the mime type its payload is. `image` reads the mime from the data URL. */
export const RASTER_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  avif: 'image/avif',
  image: '',
};

/** Fence language check (own properties only — `constructor` is not an image type). */
export function isRasterLanguage(language: string): boolean {
  return Object.hasOwn(RASTER_MIME, language.toLowerCase());
}

/** A data URL bigger than this is not something to paste into a transcript. */
const MAX_RASTER_BYTES = 2 * 1024 * 1024;
const MAX_SVG_CHARS = 300_000;

export type RasterPayload = {
  mime: string;
  base64: string;
  width: number | null;
  height: number | null;
};

export type ParsedRaster = { ok: true; payload: RasterPayload } | { ok: false; error: string };

// ---------------------------------------------------------------- base64

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Sandboxed renderer: no `Buffer`, so decoding is a few lines over `atob`-free arithmetic. */
export function decodeBase64(text: string): Uint8Array | null {
  const clean = text.replace(/\s+/g, '');
  if (clean.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return null;
  if (clean.length % 4 === 1) return null;
  const padded = clean.length % 4 === 0 ? clean : clean + '='.repeat(4 - (clean.length % 4));
  const bytes: number[] = [];
  for (let i = 0; i < padded.length; i += 4) {
    const chunk = [0, 1, 2, 3].map((offset) => {
      const ch = padded[i + offset] ?? '=';
      return ch === '=' ? 0 : B64_CHARS.indexOf(ch);
    });
    const value = (chunk[0]! << 18) | (chunk[1]! << 12) | (chunk[2]! << 6) | chunk[3]!;
    bytes.push((value >> 16) & 0xff);
    if ((padded[i + 2] ?? '=') !== '=') bytes.push((value >> 8) & 0xff);
    if ((padded[i + 3] ?? '=') !== '=') bytes.push(value & 0xff);
  }
  return Uint8Array.from(bytes);
}

/** Percent-encoding, not base64, is used for SVG: `#` in a colour must survive the URL. */
function svgDataUrl(svg: string): string {
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

// ---------------------------------------------------------------- raster

const MAGIC: Array<{ mime: string; test: (bytes: Uint8Array) => boolean }> = [
  { mime: 'image/png', test: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { mime: 'image/jpeg', test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/gif', test: (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 },
  {
    mime: 'image/webp',
    test: (b) =>
      b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50,
  },
  { mime: 'image/bmp', test: (b) => b[0] === 0x42 && b[1] === 0x4d },
];

function sniffMime(bytes: Uint8Array): string | null {
  for (const entry of MAGIC) if (entry.test(bytes)) return entry.mime;
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return 'image/avif';
  return null;
}

function u32be(bytes: Uint8Array, at: number): number {
  return ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;
}

function u16le(bytes: Uint8Array, at: number): number {
  return bytes[at]! | (bytes[at + 1]! << 8);
}

function u32le(bytes: Uint8Array, at: number): number {
  return (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0;
}

function dimensions(mime: string, bytes: Uint8Array): { width: number | null; height: number | null } {
  const unknown = { width: null, height: null };
  if (mime === 'image/png' && bytes.length >= 24) {
    return { width: u32be(bytes, 16), height: u32be(bytes, 20) };
  }
  if (mime === 'image/gif' && bytes.length >= 10) {
    return { width: u16le(bytes, 6), height: u16le(bytes, 8) };
  }
  if (mime === 'image/bmp' && bytes.length >= 26) {
    return { width: u32le(bytes, 18), height: Math.abs(u32le(bytes, 22) | 0) };
  }
  if (mime === 'image/jpeg') {
    let at = 2;
    while (at + 9 < bytes.length) {
      if (bytes[at] !== 0xff) {
        at += 1;
        continue;
      }
      const marker = bytes[at + 1]!;
      const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        return { width: (bytes[at + 7]! << 8) | bytes[at + 8]!, height: (bytes[at + 5]! << 8) | bytes[at + 6]! };
      }
      if (length <= 0) break;
      at += 2 + length;
    }
  }
  return unknown;
}

/**
 * Accepts raw base64 or a `data:` URL, checks that the bytes really are the declared
 * format (so a mislabelled block fails loudly instead of rendering a broken image icon)
 * and reads the pixel size for the caption.
 */
export function parseRaster(source: string, language: string): ParsedRaster {
  const trimmed = source.trim();
  if (!trimmed) return { ok: false, error: 'the image block is empty' };

  let mime = RASTER_MIME[language.toLowerCase()] ?? '';
  let payload = trimmed;
  const dataUrl = /^data:([\w.+/-]+)((?:;[^,]*)?),([\s\S]*)$/i.exec(trimmed);
  if (dataUrl) {
    const declared = (dataUrl[1] ?? '').toLowerCase();
    if (!declared.startsWith('image/')) {
      return { ok: false, error: `a \`${language}\` block must hold image bytes, not ${declared}` };
    }
    mime = declared;
    const params = dataUrl[2] ?? '';
    payload = dataUrl[3] ?? '';
    if (!/;base64/i.test(params)) {
      // Percent-encoded text payload: decode it to bytes, then hand on the base64 form.
      const bytes = new TextEncoder().encode(decodeURIComponent(payload));
      payload = bytesToBase64(bytes);
    }
  }
  if (!mime) {
    return {
      ok: false,
      error: 'no image type given — tag the fence png, jpg, gif or webp, or put a data: URL in it',
    };
  }

  const bytes = decodeBase64(payload);
  if (!bytes) return { ok: false, error: 'the block does not hold base64 data' };
  if (bytes.length > MAX_RASTER_BYTES) {
    return { ok: false, error: `the image is ${Math.round(bytes.length / 1024)} kB — too large for the transcript` };
  }
  const sniffed = sniffMime(bytes);
  if (!sniffed) return { ok: false, error: `the bytes are not a recognised image (expected ${mime})` };
  if (sniffed !== mime) {
    return { ok: false, error: `the block says ${mime} but the bytes are ${sniffed}` };
  }
  const { width, height } = dimensions(sniffed, bytes);
  return {
    ok: true,
    payload: { mime: sniffed, base64: payload.replace(/\s+/g, ''), width, height },
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    out += B64_CHARS[a >> 2];
    out += B64_CHARS[((a & 0x03) << 4) | ((b ?? 0) >> 4)];
    out += b === undefined ? '=' : B64_CHARS[((b & 0x0f) << 2) | ((c ?? 0) >> 6)];
    out += c === undefined ? '=' : B64_CHARS[c & 0x3f];
  }
  return out;
}

function captionFor(mime: string, width: number | null, height: number | null): string {
  const kind = mime.replace(/^image\//, '').replace('+xml', '').toUpperCase();
  return width && height ? `${kind} · ${width}×${height}` : kind;
}

// ---------------------------------------------------------------- frames

/** ```` ```png ````-style fence → a figure with the image (or a card saying why not). */
export function renderRasterFrame(source: string, language: string): string {
  const parsed = parseRaster(source, language);
  if (!parsed.ok) {
    return (
      `<figure class="media-block media-error">` +
      `<figcaption class="media-error-title">Image not rendered</figcaption>` +
      `<p class="media-error-reason">${esc(parsed.error)}</p>` +
      `<pre>${esc(truncateSource(source))}</pre></figure>`
    );
  }
  const { mime, base64, width, height } = parsed.payload;
  const size = width && height ? ` width="${width}" height="${height}"` : '';
  return (
    `<figure class="media-block media-raster">` +
    `<figcaption>${esc(captionFor(mime, width, height))}</figcaption>` +
    `<img class="media-img" alt="${esc(captionFor(mime, width, height))}" loading="lazy" ` +
    `src="data:${mime};base64,${base64}"${size} /></figure>`
  );
}

/** ```` ```svg ````-style fence → a figure with the drawing rendered through `<img>`. */
export function renderSvgFrame(source: string): string {
  const svg = extractSvg(source);
  if (!svg.ok) {
    return (
      `<figure class="media-block media-error">` +
      `<figcaption class="media-error-title">SVG not rendered</figcaption>` +
      `<p class="media-error-reason">${esc(svg.error)}</p>` +
      `<pre>${esc(truncateSource(source))}</pre></figure>`
    );
  }
  if (svg.markup.length > MAX_SVG_CHARS) {
    return (
      `<figure class="media-block media-error">` +
      `<figcaption class="media-error-title">SVG not rendered</figcaption>` +
      `<p class="media-error-reason">the drawing is ${Math.round(svg.markup.length / 1024)} kB — too large to inline</p>` +
      `<pre>${esc(truncateSource(source))}</pre></figure>`
    );
  }
  const size = svg.width && svg.height ? `${svg.width}×${svg.height}` : 'SVG';
  return (
    `<figure class="media-block media-svg">` +
    `<figcaption>SVG${svg.width && svg.height ? ` · ${size}` : ''}</figcaption>` +
    `<img class="media-img" alt="SVG drawing" src="${svgDataUrl(svg.markup)}"` +
    `${svg.width ? ` width="${svg.width}"` : ''}${svg.height ? ` height="${svg.height}"` : ''} /></figure>`
  );
}

export type ExtractedSvg =
  | { ok: true; markup: string; width: number | null; height: number | null }
  | { ok: false; error: string };

/** Pulls the `<svg>…</svg>` out of a fence, dropping a prolog, DOCTYPE and comments. */
export function extractSvg(source: string): ExtractedSvg {
  let text = source.replace(/^\uFEFF/, '').trim();
  if (!text) return { ok: false, error: 'the svg block is empty' };
  if (/<\s*(?:script|foreignObject)\b/i.test(text)) {
    // Harmless inside `<img>`, but it means the model is writing a page, not a drawing.
    return { ok: false, error: 'the markup contains script or foreignObject — a drawing, not a page' };
  }
  text = text
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
  const start = text.search(/<svg[\s>]/i);
  if (start < 0) return { ok: false, error: 'no <svg> element found in the block' };
  const end = text.toLowerCase().lastIndexOf('</svg>');
  if (end < start) return { ok: false, error: 'the <svg> element is not closed' };
  const markup = text.slice(start, end + '</svg>'.length).trim();
  const broken = wellFormed(markup);
  if (broken) return { ok: false, error: `the drawing is not well-formed XML — ${broken}` };
  const tag = /^<svg[^>]*>/i.exec(markup)?.[0] ?? '';
  return { ok: true, markup, width: attrNumber(tag, 'width'), height: attrNumber(tag, 'height') };
}

/**
 * One pass of tag balance, because `<img>` hands the bytes to an XML parser: an unbalanced
 * drawing is a broken-image icon, so catch it here where the reason can still be shown.
 * `<path d="M0 0 L1 1">` is self-closed or has a matching close tag; `<path ... />` is neither.
 */
function wellFormed(markup: string): string | null {
  const stack: string[] = [];
  for (let i = 0; i < markup.length; i += 1) {
    if (markup[i] !== '<') continue;
    let j = i + 1;
    let quote = '';
    while (j < markup.length) {
      const ch = markup[j];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') break;
      j += 1;
    }
    if (j >= markup.length) return 'a tag never closes with ">"';
    const inner = markup.slice(i + 1, j);
    const name = /^\/?\s*([A-Za-z][\w:.-]*)/.exec(inner)?.[1] ?? '';
    if (name && inner.startsWith('/')) {
      const open = stack.pop();
      if (open !== name) return `</${name}> closes <${open ?? 'nothing'}>`;
    } else if (name && !inner.trimEnd().endsWith('/')) {
      stack.push(name);
    }
    i = j;
  }
  if (stack.length > 0) return `<${stack[stack.length - 1]}> is not closed`;
  return null;
}

function attrNumber(tag: string, name: string): number | null {
  const match = new RegExp(`\\b${name}\\s*=\\s*["']?\\s*([\\d.]+)`, 'i').exec(tag);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : null;
}

function truncateSource(source: string): string {
  const text = source.trim();
  return text.length > 600 ? `${text.slice(0, 600)}\n…` : text;
}

// ---------------------------------------------------------------- markdown images

/**
 * `![alt](data:image/png;base64,…)` written inline. Only base64 raster data URLs qualify:
 * a remote URL would be blocked by the renderer CSP anyway (`img-src 'self' data: blob:`),
 * and an SVG data URL goes through `renderSvgFrame` in a fence instead — its characters do
 * not survive the markdown escaper unmangled.
 */
export function inlineImage(alt: string, href: string): string | null {
  if (!/^data:image\/(?:png|jpe?g|gif|webp|bmp|avif);base64,[A-Za-z0-9+/=\s]+$/i.test(href)) return null;
  const parsed = parseRaster(href, 'image');
  if (!parsed.ok) return null;
  const { mime, base64, width, height } = parsed.payload;
  // The markdown escaper ran before us, so the alt text arrives entity-encoded.
  const plain = alt
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
  const label = plain || captionFor(mime, width, height);
  const size = width && height ? ` width="${width}" height="${height}"` : '';
  return (
    `<img class="media-img media-img-inline" alt="${esc(label)}" title="${esc(label)}" loading="lazy" ` +
    `src="data:${mime};base64,${base64}"${size} />`
  );
}

// ---------------------------------------------------------------- audio and video

/**
 * Audio and video in a message (docs/media-playback.md).
 *
 *   ```audio                           ```video
 *   C:\\Users\\me\\media\\take.mp3         C:\\Users\\me\\media\\take.mp4
 *   ```                                ```
 *
 * The payload is a *reference*, never markup: a path becomes the same-origin
 * `app://beecode/file` URL the document pane already uses, and the main process serves it
 * with `Range` support — without byte ranges an `<audio>` element plays from the start but
 * cannot seek, and some containers refuse to start at all. The route still only serves
 * paths inside a root the viewer may already read, so a fence cannot name
 * `C:\\Windows\\win.ini` and get bytes back.
 *
 * A second form carries small bytes the model produced itself, either as a data URL or as
 * bare base64 under a language that names the format (```` ```mp3 ````).
 *
 * Inline bytes are capped hard: a transcript is not a media store, and a megabyte of base64
 * in the DOM is re-parsed every time the message re-renders. Anything longer belongs on
 * disk, referenced by its path.
 *
 * No dependency is needed to play these back — Chromium decodes every format it ships
 * with. The toolchain in Settings -> Experimental is for speech in and out, not for playback.
 */

/** Fence language -> mime, for the languages that each name one playable format. */
export const AUDIO_FENCE_MIME: Record<string, string> = {
  audio: '',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/opus',
  flac: 'audio/flac',
  aac: 'audio/aac',
};

export const VIDEO_FENCE_MIME: Record<string, string> = {
  video: '',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
};

/** Longest inline payload (characters, not bytes) the players will accept. */
export const MAX_INLINE_MEDIA_CHARS = 1_500_000;

/** Which kind of player a fence language asks for, or null when it is not a media fence. */
export function mediaLanguage(language: string): 'audio' | 'video' | null {
  // hasOwn, not `in`: a fence language comes from the document, so a fence named
  // "toString" must not reach Object.prototype and be read as a format this table lists.
  if (Object.hasOwn(AUDIO_FENCE_MIME, language)) return 'audio';
  if (Object.hasOwn(VIDEO_FENCE_MIME, language)) return 'video';
  return null;
}

type MediaSource = { ok: true; url: string; inline: boolean } | { ok: false; error: string };

function tooLarge(chars: number): MediaSource {
  const kb = Math.round(chars / 1024);
  return {
    ok: false,
    error: `the inline payload is ${kb} kB — too large to embed; save the file and reference its path instead`,
  };
}

/**
 * Turn a block body into something an `<audio>`/`<video>` can load: a same-origin file URL
 * for a path, or a data URL for base64. Anything else is refused with a reason the reader
 * can act on — an empty player with no explanation is worse than no player.
 */
function resolveMediaSource(body: string, mime: string): MediaSource {
  const text = body.trim();
  if (!text) return { ok: false, error: 'the block is empty' };

  if (/^data:/i.test(text)) {
    const url = text.replace(/\s+/g, '');
    if (!/^data:(?:audio|video)\/[a-z0-9.+-]{1,40};base64,[A-Za-z0-9+/]+=*$/i.test(url)) {
      return { ok: false, error: 'only a base64 audio or video data URL is playable here' };
    }
    if (url.length > MAX_INLINE_MEDIA_CHARS) return tooLarge(url.length);
    return { ok: true, url, inline: true };
  }

  // Bare base64 is only unambiguous when the fence language names the format.
  if (mime && !/\s/.test(text) && text.length >= 16 && /^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    if (text.length > MAX_INLINE_MEDIA_CHARS) return tooLarge(text.length);
    return { ok: true, url: `data:${mime};base64,${text}`, inline: true };
  }

  if (/\s/.test(text)) {
    return { ok: false, error: 'expected one file path or a base64 payload, got several lines' };
  }
  return { ok: true, url: assetUrl(text), inline: false };
}

/** ```` ```audio ```` / ```` ```video ```` -> a figure with a native player. */
export function renderMediaFrame(body: string, language: string): string {
  const kind = mediaLanguage(language) ?? 'audio';
  const mime = (kind === 'audio' ? AUDIO_FENCE_MIME : VIDEO_FENCE_MIME)[language] ?? '';
  const title = kind === 'audio' ? 'Audio' : 'Video';
  const resolved = resolveMediaSource(body, mime);
  if (!resolved.ok) {
    return (
      `<figure class="media-block media-error">` +
      `<figcaption class="media-error-title">${title} not played</figcaption>` +
      `<p class="media-error-reason">${esc(resolved.error)}</p>` +
      `</figure>`
    );
  }
  const path = body.trim();
  const name = resolved.inline ? `inline ${kind}` : path.split(/[\\/]/).pop() || path;
  // `preload="metadata"` only: nothing is downloaded until the reader presses play, and the
  // caption can still show a duration. No autoplay and no loop — a transcript is a quiet page.
  const player =
    kind === 'audio'
      ? `<audio class="media-player" controls preload="metadata" src="${esc(resolved.url)}"></audio>`
      : `<video class="media-player" controls preload="metadata" playsinline src="${esc(resolved.url)}"></video>`;
  return (
    `<figure class="media-block media-${kind}">` +
    player +
    `<figcaption class="media-caption">${esc(name)}</figcaption>` +
    `</figure>`
  );
}
