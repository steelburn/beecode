/**
 * Media a tool just wrote, shown where the tool card stands.
 *
 * `media_image`, `media_video` and `media_speak` answer with the path of the file they
 * wrote (`{ "file": "D:\\…\\cat.png", "bytes": …, "model": … }`). Printed as JSON that is a
 * receipt for a picture the reader then has to go and open; a result that names an image,
 * a clip or a recording gets a preview inside its card instead.
 *
 * Only the path travels. Nothing is read here and nothing is base64'd into the transcript:
 * the figure points at the same `app://beecode/file` route — and the same allow-list of
 * roots — the Media tab and the document pane already read from, so a file outside those
 * roots simply fails to load and the card still shows the result text.
 *
 * Pure string work, like `media.ts`: `toolMedia.test.ts` runs it from node.
 */

import { assetUrl } from './assetUrl';

export type ToolMediaKind = 'image' | 'video' | 'audio';

/** What a tool result names, when it names a media file. */
export interface ToolMediaRef {
  kind: ToolMediaKind;
  /** The absolute path the tool reported. */
  path: string;
  /** The file name, for the caption and the alt text. */
  name: string;
  /** Byte count when the result reported one. */
  bytes?: number;
}

/** Extensions worth a preview: the types the `file` route serves to a player. */
const MEDIA_KINDS: Record<string, ToolMediaKind> = {
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  bmp: 'image',
  avif: 'image',
  svg: 'image',
  ico: 'image',
  mp4: 'video',
  webm: 'video',
  mov: 'video',
  m4v: 'video',
  mkv: 'video',
  mp3: 'audio',
  wav: 'audio',
  m4a: 'audio',
  ogg: 'audio',
  oga: 'audio',
  flac: 'audio',
  aac: 'audio',
};

/** `&<>"'` -> entities for any value interpolated into the markup this module returns. */
function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function kindOf(path: string): ToolMediaKind | undefined {
  const dot = path.lastIndexOf('.');
  if (dot < 1) return undefined;
  const extension = path.slice(dot + 1).toLowerCase();
  return Object.prototype.hasOwnProperty.call(MEDIA_KINDS, extension) ? MEDIA_KINDS[extension] : undefined;
}

function nameOf(path: string): string {
  const at = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'));
  return at >= 0 ? path.slice(at + 1) : path;
}

/** `100 kB`, `1.4 MB` — the size of the file, when the result reported one. */
function sizeLabel(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} kB`;
}

/**
 * The media file a tool result names, if it names one.
 *
 * A result is JSON only when the tool called `jsonResult`; anything else (a plain sentence,
 * a truncated log, an error) is not ours to read a path out of, and a `file` that is not a
 * media type is left to the JSON view.
 */
export function toolMediaOf(result: string | undefined): ToolMediaRef | undefined {
  const text = (result ?? '').trim();
  if (!text.startsWith('{') || !text.endsWith('}')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const record = parsed as { file?: unknown; bytes?: unknown };
  if (typeof record.file !== 'string') return undefined;
  const path = record.file.trim();
  const kind = kindOf(path);
  if (!kind) return undefined;
  const bytes =
    typeof record.bytes === 'number' && Number.isFinite(record.bytes) && record.bytes > 0
      ? Math.round(record.bytes)
      : undefined;
  return { kind, path, name: nameOf(path), bytes };
}

/**
 * The figure that stands in for the path a tool reported: an `<img>` for a picture,
 * `<video>`/`<audio>` otherwise. Undefined when the result names no media file, so the
 * caller can leave the card exactly as it was.
 */
export function toolMediaHtml(result: string | undefined): string | undefined {
  const media = toolMediaOf(result);
  if (!media) return undefined;
  const src = esc(assetUrl(media.path));
  const caption = media.bytes === undefined ? media.name : `${media.name} · ${sizeLabel(media.bytes)}`;
  const body =
    media.kind === 'image'
      ? `<img class="media-img" src="${src}" alt="${esc(media.name)}" loading="lazy">`
      : media.kind === 'video'
        ? `<video class="media-player" src="${src}" controls preload="metadata" playsinline></video>`
        : `<audio class="media-player" src="${src}" controls preload="metadata"></audio>`;
  return (
    `<figure class="media-block media-${media.kind} tool-media">` +
    body +
    `<figcaption class="media-caption">${esc(caption)}</figcaption>` +
    `</figure>`
  );
}
