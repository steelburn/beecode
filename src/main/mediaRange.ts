/**
 * Byte ranges and media types for the `app://beecode/file` route.
 *
 * A picture can be handed to an `<img>` in one piece; a clip cannot. Chromium plays an
 * `<audio>` or `<video>` element by asking for byte ranges — without them it can play from
 * the start but never seek, and for some containers it refuses to play at all. So the same
 * route that serves PNGs and PDFs learns two more things: the media types, and `Range`.
 *
 * Kept out of `main.ts` so the header parsing is testable without an Electron process.
 */

/** Extensions a player may load straight from disk, with the type it must be served as. */
export const MEDIA_TYPES: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.opus': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
};

/** A range a response can be sliced to, both ends inclusive. */
export interface ByteRange {
  start: number;
  end: number;
}

/**
 * Parse one `Range` request header against a file of `size` bytes.
 *
 * Returns the slice to serve, `undefined` when the whole file should be sent (no header, or
 * a form that cannot be sliced), and `'invalid'` when the header asks for something outside
 * the file — which RFC 9110 wants answered with a 416 rather than a silent full body.
 *
 * Only the forms a media element sends are supported: `bytes=a-b`, `bytes=a-` and
 * `bytes=-n`. A multi-range request is answered with the whole file, which is legal.
 */
export function parseRange(header: string | null, size: number): ByteRange | 'invalid' | undefined {
  if (!header) return undefined;
  const match = /^\s*bytes\s*=\s*(.+)$/i.exec(header);
  if (!match) return undefined;
  const spec = (match[1] ?? '').trim();
  if (spec.includes(',')) return undefined;
  const parts = /^(\d*)\s*-\s*(\d*)$/.exec(spec);
  if (!parts) return 'invalid';
  const [, rawStart = '', rawEnd = ''] = parts;
  if (!rawStart && !rawEnd) return 'invalid';
  if (size <= 0) return 'invalid';

  if (!rawStart) {
    // `bytes=-n`: the last n bytes.
    const wanted = Number(rawEnd);
    if (!Number.isFinite(wanted) || wanted <= 0) return 'invalid';
    return { start: Math.max(0, size - wanted), end: size - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isFinite(start) || start >= size) return 'invalid';
  const end = rawEnd ? Number(rawEnd) : size - 1;
  if (!Number.isFinite(end) || end < start) return 'invalid';
  return { start, end: Math.min(end, size - 1) };
}

/** The `Content-Range` header value for a slice. */
export function contentRange(range: ByteRange, size: number): string {
  return `bytes ${range.start}-${range.end}/${size}`;
}
