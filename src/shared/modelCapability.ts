/**
 * Which listed model ids can drive the agentic chat.
 *
 * `models.list` reports every model an endpoint serves: chat models, embeddings, speech
 * recognition (ASR), speech synthesis (TTS), image and video generation. Only the chat models
 * belong in the chat model picker and the preset model dropdown. A model whose id names one of
 * the dedicated non-chat families is therefore filtered out. The media rows in Settings keep
 * their own per-capability patterns (`MEDIA_CAPABILITIES`) and are not affected.
 *
 * The check is by name, because the list endpoint does not say what a model can do. It is a
 * suggestion filter, not a whitelist: the free-text model box still accepts any id.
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
    /video|\bsora\b|veo\b|kling|runway|luma|pika|hailuo|seedance|mochi|\bwan[-_.\d]/,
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
