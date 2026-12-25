import type { MediaCapability } from './protocol';

/**
 * Which listed model ids can drive the agentic chat — and which ones can drive a media row.
 *
 * `models.list` reports every model an endpoint serves: chat models, embeddings, speech
 * recognition (ASR), speech synthesis (TTS), image and video generation. Only the chat models
 * belong in the chat model picker and the preset model dropdown. A model whose id names one of
 * the dedicated non-chat families is therefore filtered out. The media rows in Settings keep
 * their own per-capability patterns (`MEDIA_CAPABILITIES`), but that is not the only signal:
 * OpenRouter names its audio models like chat models (`google/gemini-2.5-flash-lite`,
 * `openai/gpt-audio`), so a pattern of ours would find none of them.
 *
 * The chat check is by name, because most list endpoints do not say what a model can do. It
 * is a suggestion filter, not a whitelist: the free-text model box still accepts any id. The
 * media rows have a second signal the chat picker has no use for, the modalities a catalogue
 * entry declares (`declaresMediaCapability`): audio in for ASR, audio out for TTS.
 */
const NON_CHAT_MODEL = new RegExp(
  [
    // speech recognition
    /whisper|transcrib|asr\b|speech[-_ ]?to[-_ ]?text|parakeet|voxtral|sensevoice/,
    // speech synthesis
    /\btts\b|[-_.]tts\b|text[-_ ]?to[-_ ]?speech|^speech|voice|kokoro|orpheus|bark|playai/,
    // image generation
    /dall[-_ ]?e|image|flux|stable[-_ ]?diffusion|sdxl|imagen|midjourney|ideogram|recraft/,
    // video generation
    /video|\bsora\b|veo\b|\bkling|runway|luma|pika|hailuo|seedance|mochi|\bwan[-_.\d]/,
    // embeddings, rerankers and moderation
    /embed|rerank|moderation/,
  ]
    .map((pattern) => pattern.source)
    .join('|'),
  'i',
);

/** True when a listed model id can be used for agentic chat (not ASR/TTS/image/video/embedding). */
export function isChatModel(id: string): boolean {
  const trimmed = id.trim();
  return trimmed.length > 0 && !NON_CHAT_MODEL.test(trimmed);
}

/** A modality a catalogue entry can declare (`text`, `image`, `video`, `audio`, `file`). */
export type MediaModality = 'text' | 'image' | 'video' | 'audio' | 'file';

/** The three modalities that make a model a media model: `text` and `file` do not. */
const MEDIA_MODALITIES: ReadonlySet<MediaModality> = new Set<MediaModality>(['image', 'video', 'audio']);

/** What a catalogue entry declares about one model: what it takes in and what it gives back. */
export interface ModelModalities {
  input: MediaModality[];
  output: MediaModality[];
}

/**
 * The modality each media capability needs, and on which side of the call: speech to text
 * sends audio a model *accepts*, text to speech asks for audio a model *produces*, and image
 * and video generation need a model that *returns* one.
 */
const MEDIA_MODALITY: Record<
  MediaCapability,
  { side: 'input' | 'output'; modality: MediaModality }
> = {
  asr: { side: 'input', modality: 'audio' },
  tts: { side: 'output', modality: 'audio' },
  image: { side: 'output', modality: 'image' },
  video: { side: 'output', modality: 'video' },
};

/**
 * True when a catalogue entry declares the modality a media capability needs.
 *
 * This is what finds a media model whose id says nothing about it. OpenRouter names its audio
 * models like chat models — `google/gemini-2.5-flash-lite`, `openai/gpt-audio`,
 * `google/lyria-3-clip-preview` — so a name pattern of ours matches none of them, while
 * `architecture.input_modalities` / `architecture.output_modalities` say which audio a model
 * takes in or produces.
 */
export function declaresMediaCapability(
  capability: MediaCapability,
  modalities: ModelModalities | undefined,
): boolean {
  if (!modalities) return false;
  const needed = MEDIA_MODALITY[capability];
  return (modalities[needed.side] ?? []).includes(needed.modality);
}

/**
 * True when the entry declares media, but not the media this row drives.
 *
 * A name pattern is a guess; a declared modality is the provider saying what the model does,
 * and it wins: `black-forest-labs/flux-3-1-video` declares video output, so `flux` must not
 * offer it as an image model. An entry that declares no media at all — a gateway that reports
 * `text` only, or no architecture at all — contradicts nothing and leaves the name in charge,
 * which is what keeps a locally served `whisper-large` in the speech-to-text row.
 */
export function refutesMediaCapability(
  capability: MediaCapability,
  modalities: ModelModalities | undefined,
): boolean {
  if (!modalities) return false;
  const needed = MEDIA_MODALITY[capability];
  if ((modalities[needed.side] ?? []).includes(needed.modality)) return false;
  return [...(modalities.input ?? []), ...(modalities.output ?? [])].some((modality) =>
    MEDIA_MODALITIES.has(modality),
  );
}
