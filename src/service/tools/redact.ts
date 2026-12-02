/**
 * Masking parts of a screenshot before anyone can read them.
 *
 * A screenshot of a real window is full of things that must not travel: an email address in a
 * title bar, a token in a terminal, a customer name in a list. Redaction is therefore applied
 * to the **pixels**, before the PNG is attached to the conversation and before it is written to
 * disk — masking only the saved copy would still hand the model the original.
 *
 * This module owns the argument shape the model fills in (rectangles, resolved either in pixels
 * or as fractions of the image) and the decode → paint → encode round trip; `shared/png.ts` owns
 * the codec. Rectangles are clipped, never dropped: a mask that is partly outside the image still
 * covers the part that is visible, and one that misses entirely is reported so the model can fix
 * its numbers instead of believing it masked something.
 */
import { decodePng, encodePng, fillRects, parseColor, PngError } from '../../shared/png';
import type { PixelRect } from '../../shared/png';

export interface RedactionSpec {
  rects: PixelRect[];
  /** True when the numbers are fractions of the image (0..1) rather than pixels. */
  relative: boolean;
  color: string;
  /** Colour already parsed, so a bad value fails at argument time rather than mid-capture. */
  rgb: [number, number, number];
}

export interface RedactionArgs {
  redact?: unknown;
  redactRelative?: unknown;
  redactColor?: unknown;
}

export type ParsedRedaction = { ok: true; spec?: RedactionSpec } | { ok: false; error: string };

function number(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

/** One rectangle, from either `{x,y,width,height}` or the shorthand `[x,y,width,height]`. */
function rect(value: unknown, index: number): PixelRect | string {
  let parts: unknown[];
  if (Array.isArray(value)) {
    parts = value;
  } else if (value && typeof value === 'object') {
    const raw = value as Record<string, unknown>;
    parts = [raw.x ?? raw.left, raw.y ?? raw.top, raw.width ?? raw.w, raw.height ?? raw.h];
  } else {
    return `redact[${index}] must be {x, y, width, height}`;
  }
  const [x, y, width, height] = parts.map(number);
  if (x === undefined || y === undefined || width === undefined || height === undefined) {
    return `redact[${index}] needs four numbers: x, y, width, height`;
  }
  if (width <= 0 || height <= 0) return `redact[${index}] has no area (width and height must be positive)`;
  return { x, y, width, height };
}

/**
 * Read the masking arguments. No `redact` means no masking at all — the caller keeps the shot
 * exactly as captured — so an absent list is not an error; a malformed one is.
 */
export function parseRedaction(args: RedactionArgs): ParsedRedaction {
  if (args.redact === undefined || args.redact === null) return { ok: true };
  if (!Array.isArray(args.redact)) {
    return { ok: false, error: 'redact must be a list of {x, y, width, height} rectangles' };
  }
  if (!args.redact.length) return { ok: true };
  const rects: PixelRect[] = [];
  for (const [index, entry] of args.redact.entries()) {
    const parsed = rect(entry, index);
    if (typeof parsed === 'string') return { ok: false, error: parsed };
    rects.push(parsed);
  }
  const relative = args.redactRelative === true;
  if (relative && rects.some((r) => r.x + r.width > 1.0001 || r.y + r.height > 1.0001 || r.x < 0 || r.y < 0)) {
    return { ok: false, error: 'with redactRelative the numbers are fractions of the image and must sit between 0 and 1' };
  }
  const color = typeof args.redactColor === 'string' ? args.redactColor : '';
  try {
    return { ok: true, spec: { rects, relative, color, rgb: parseColor(color) } };
  } catch (err) {
    return { ok: false, error: err instanceof PngError ? err.message : String(err) };
  }
}

/** Strip a `data:image/png;base64,` prefix; the dock hands its captures over as data URLs. */
export function stripDataUrl(data: string): string {
  if (!data.startsWith('data:')) return data;
  const comma = data.indexOf(',');
  return comma < 0 ? data : data.slice(comma + 1);
}

export interface RedactedImage {
  /** Re-encoded PNG, base64 without the data URL prefix. */
  base64: string;
  width: number;
  height: number;
  /** Rectangles that actually covered pixels. */
  painted: number;
  /** Rectangles that fell outside the image entirely — the caller reports them. */
  missed: number;
}

/**
 * Paint the spec onto a PNG. Throws `PngError` for a file the codec cannot read, which the
 * tools turn into an ordinary tool error rather than a crash.
 */
export function redactPng(base64: string, spec: RedactionSpec): RedactedImage {
  const image = decodePng(Buffer.from(stripDataUrl(base64), 'base64'));
  const rects: PixelRect[] = spec.rects.map((r) =>
    spec.relative
      ? { x: r.x * image.width, y: r.y * image.height, width: r.width * image.width, height: r.height * image.height }
      : r,
  );
  const painted = fillRects(image, rects, spec.rgb);
  return {
    base64: encodePng(image).toString('base64'),
    width: image.width,
    height: image.height,
    painted,
    missed: rects.length - painted,
  };
}

/** The rectangle shape both screenshot tools and the edit tool advertise. */
export const REDACT_SCHEMA = {
  type: 'array',
  description:
    'Areas to mask before the shot is saved or shown, as {x, y, width, height} in pixels (or fractions of 0-1 with ' +
    'redactRelative). Use it for anything private in the capture — names, addresses, tokens, account numbers. ' +
    'Coordinates are measured from the top-left corner of the image.',
  items: {
    type: 'object',
    properties: {
      x: { type: 'number' },
      y: { type: 'number' },
      width: { type: 'number' },
      height: { type: 'number' },
    },
    required: ['x', 'y', 'width', 'height'],
  },
} as const;

export const REDACT_RELATIVE_SCHEMA = {
  type: 'boolean',
  description: 'Treat the redact rectangles as fractions of the image (0-1) instead of pixels.',
} as const;

export const REDACT_COLOR_SCHEMA = {
  type: 'string',
  description: 'Mask colour: #rgb, #rrggbb or black/white/grey/red (default black, fully opaque).',
} as const;
