/**
 * Reads a model's input and output modalities from a catalogue entry, so the media tools know
 * which reference inputs (an image to edit, a video to restyle) a model can take.
 *
 * Two shapes are understood, both from `GET /v1/models` style catalogues:
 *  - OpenRouter: `architecture.input_modalities` / `architecture.output_modalities`.
 *  - Flat (LiteLLM and other gateways): top-level `input_modalities` / `output_modalities`,
 *    or `supported_input_modalities` / `supported_output_modalities`.
 * A model that exports neither is reported as `undefined`, not as text-only.
 */

export type MediaModality = 'text' | 'image' | 'video' | 'audio' | 'file';

export interface ModelModalities {
  input: MediaModality[];
  output: MediaModality[];
}

const KNOWN: ReadonlySet<string> = new Set(['text', 'image', 'video', 'audio', 'file']);

function modalityList(value: unknown): MediaModality[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: MediaModality[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const name = item.trim().toLowerCase();
    if (KNOWN.has(name) && !out.includes(name as MediaModality)) out.push(name as MediaModality);
  }
  return out;
}

export function readModelModalities(entry: unknown): ModelModalities | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const record = entry as Record<string, unknown>;
  const architecture =
    record.architecture && typeof record.architecture === 'object'
      ? (record.architecture as Record<string, unknown>)
      : {};
  const input =
    modalityList(architecture.input_modalities) ??
    modalityList(record.input_modalities) ??
    modalityList(record.supported_input_modalities);
  const output =
    modalityList(architecture.output_modalities) ??
    modalityList(record.output_modalities) ??
    modalityList(record.supported_output_modalities);
  if (input === undefined && output === undefined) return undefined;
  return { input: input ?? [], output: output ?? [] };
}

/** An image in, an image out: an image-edit model (e.g. Gemini image, GPT image). */
export function canEditImage(m: ModelModalities | undefined): boolean {
  return !!m && m.input.includes('image') && m.output.includes('image');
}

/** An image in, a video out: image-to-video. */
export function canImageToVideo(m: ModelModalities | undefined): boolean {
  return !!m && m.input.includes('image') && m.output.includes('video');
}

/** A video in, a video out: video-to-video. */
export function canVideoToVideo(m: ModelModalities | undefined): boolean {
  return !!m && m.input.includes('video') && m.output.includes('video');
}
