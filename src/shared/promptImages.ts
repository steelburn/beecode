/**
 * An image the user sends along with a prompt.
 *
 * The only producer today is the internal browser's marked-area feedback: the user drags a
 * rectangle over the page, writes a comment, and the crop travels to the model as an image
 * part beside the text. Base64 without a `data:` prefix is what the LLM client needs and
 * what survives JSON-RPC unchanged.
 */

export interface PromptImage {
  /** Wire mime (`image/png`), not a file extension. */
  mime: string;
  /** Raw base64, no `data:` prefix. */
  data: string;
}

/** The mimes a vision model accepts and a page crop can produce. */
export const PROMPT_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp'] as const;

/**
 * Per-image cap on the *encoded* payload. A full-page 4K crop compresses far below this;
 * a file the user picked by accident does not. The decoded size is ~75% of it.
 */
export const PROMPT_IMAGE_MAX_CHARS = 8 * 1024 * 1024;

/** More marks than this in one prompt is a flow error, not a use case. */
export const PROMPT_IMAGE_MAX_COUNT = 6;

const BASE64 = /^[A-Za-z0-9+/\r\n]+={0,2}$/;

export function isPromptImage(value: unknown): value is PromptImage {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { mime?: unknown; data?: unknown };
  if (typeof candidate.mime !== 'string' || typeof candidate.data !== 'string') return false;
  if (!(PROMPT_IMAGE_MIMES as readonly string[]).includes(candidate.mime)) return false;
  const data = candidate.data;
  if (!data.length || data.length > PROMPT_IMAGE_MAX_CHARS) return false;
  return BASE64.test(data);
}

/**
 * Keep the images a caller sent and drop the rest.
 *
 * Unparseable payloads are dropped rather than thrown: a prompt with a broken image is
 * still a prompt the user meant to send, and refusing it would lose the text with it.
 */
export function normalizePromptImages(value: unknown): PromptImage[] {
  if (!Array.isArray(value)) return [];
  const out: PromptImage[] = [];
  for (const candidate of value) {
    if (!isPromptImage(candidate)) continue;
    out.push({ mime: candidate.mime, data: candidate.data.replace(/[\r\n]/g, '') });
    if (out.length >= PROMPT_IMAGE_MAX_COUNT) break;
  }
  return out;
}
