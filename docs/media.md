# Media: speech, images and video

> Listening to and playing what this produces — and the executables that let speech run on
> this machine — is described in [media-playback.md](media-playback.md).

beeCode can transcribe audio, speak text, and generate images and video — four capabilities
that each name a provider endpoint and are billed by it. Every one of them ships off,
because a media call spends money, so an unticked capability registers no tool at all.
Speech is the exception: pointed at `local` it runs whisper.cpp and piper on this
machine, with no endpoint, no key and no bill ([media-playback.md](media-playback.md)), and
a second speaker — Kokoro — is picked with `media.tts.localEngine`.

| Capability | `media.*` key | Tool | Provider endpoint |
| --- | --- | --- | --- |
| Speech to text | `asr` | `media_transcribe` | `POST /audio/transcriptions` |
| Text to speech | `tts` | `media_speak` | `POST /audio/speech` |
| Image generation and edit | `image` | `media_image` | `POST /images/generations`, or `POST /images/edits` with a `reference` |
| Video generation, image-to-video and video-to-video | `video` | `media_video` | `POST /videos` (multipart `input_reference` with a `reference`), then poll and download |

The protocol assumed is the OpenAI-compatible one — the same one every model preset whose
`baseUrl` ends in `/v1` speaks. Nothing here is provider-locked: a preset pointed at an
OpenAI-compatible gateway works the same way.

## Turning it on

Two things must be true before a tool exists:

1. **`media.<capability>.enabled`** — the capability's own tick box in
   **Settings → Media**, the section of its own the card has in the dialog's left nav, beside
   the local media toolchain card. Off by default, unlike every other feature switch, because
   this is the one that spends money.
2. **`media.<capability>.presetId`** — an id that is present in `models`. The **preset**
   supplies both the endpoint and the credential, so no media key is stored anywhere new; a
   capability whose preset was deleted registers nothing until it is pointed at a live one.
   The one other id allowed is the reserved `local`: it names this machine's own whisper.cpp
   and piper (or Kokoro — see the next item), so it needs nothing in `models`, and it registers
   only once the toolchain has what that engine runs on *and* its weights on disk. An `image`
   or `video` capability set to it is refused — those two always need an endpoint.
3. **`media.tts.localEngine`** — `piper` (the default) or `kokoro`, honoured only while `tts`
   is on the `local` preset. It is the *Local engine* switch beside the Voice field, so changing
   the speaker never rewrites the preset; a `local:kokoro` preset id is migrated to this pair
   when the configuration is loaded, and an engine nobody ships is dropped.

`media.<capability>.model` is the model id sent to the provider (empty falls back to the
preset's chat model, which is rarely right for media — say `whisper-1`, `tts-1`,
`gpt-image-1`, `sora-2`). The Settings dropdown is the list the selected preset's endpoint
advertises (`models.list`, the same probe the Models page uses), narrowed to the kind of
model the capability sends — an endpoint serves chat, embedding and media models from one
`/models` answer, so the filter is what turns it into one row's options.

The filter reads two signals and either one is enough: the id spelling of a dedicated family
(`whisper`, `transcrib`, `tts`, `dall-e`, `sora`, …) or the modalities the catalogue
declares for that id (`architecture.input_modalities` / `output_modalities`, read the same
way `media_image` and `media_video` read them to refuse a reference they cannot take) —
`asr` wants audio **in**, `tts` wants audio **out**, `image` and `video` want that
modality on the way out. The second signal is what finds OpenRouter's audio models: it names
them like its chat models (`google/gemini-2.5-flash-lite`, `openai/gpt-audio`,
`google/lyria-3-clip-preview`), so no pattern of ours matched a single one of them.

A name only ever proposes. When the catalogue does declare media and the row contradicts it,
the declaration wins: `black-forest-labs/flux-3-1-video` declares video output, so `flux` no
longer offers it as an image model, and `\bkling` no longer reaches into
`thinkingmachines/inkling`. An entry that declares no media at all — a gateway that reports
`text` only, or no architecture whatsoever — contradicts nothing and leaves the name in
charge, which is what keeps a locally served `whisper-large` in the speech-to-text row.

OpenRouter also lists its generation models apart from the text catalogue: the plain
`GET /models` is the text list, while the Image, Video and Audio tabs on openrouter.ai/models
count `?output_modalities=image|video|audio` answers that name models the plain response never
mentions. For that endpoint `models.list` fetches those three listings and merges them by id
(591 ids instead of 490 on the live catalogue — the 37 video and 81 image models the plain
answer lacks), taking the union of the modalities any of the four listings declares. A
filtered listing that fails costs nothing: the text catalogue is already a usable answer.

The row says how many of the advertised ids it matched, and why when it matched none; a value
the endpoint does not list is kept as the override instead of being blanked. Refresh asks the
endpoint again, and the answer is remembered per preset shape — another base URL, another
key env var or a sign-in the preset did not have before asks again, so a provider added to
Models later reaches these dropdowns without a repaint trick. The dropdown's empty choice
names the model the preset would use; the text input
beside it takes anything else and wins over the dropdown while it is non-empty.
`media.tts.voice` sets the default voice, and the composer's voice select overrides it for
replies read out loud ([docs/voice-mode.md](./voice-mode.md)) while the tools keep it.

Because registration itself is the gate, the model never sees a media tool it cannot run:
with every capability off the catalogue is byte-for-byte what it was before.

Saving the Settings card takes effect immediately: a `config.set` that changes a capability
or the preset list rebuilds the tool registry, so the tools appear — and
disappear — without a restart. The card draws one row per capability (`mediaSettingsRows` in
`src/renderer/panels.ts`), and marks a row `live` only when
the service would really register it: switched on, and its preset still in `models`. A
capability whose preset was deleted stays switched on in the card but registers no tool.

The same row is where the reserved `local` choice comes from, and it is offered once: `asr`
and `tts` name the built-in local provider (`localPresetChoices`), which never appears in
`models`, so the dropdown appends its `<id> (missing)` option only for an id that is
neither configured nor local. A working local provider therefore reads *Local (this machine
— no endpoint, no key)* and not a missing entry.

This pipeline used to sit behind a `features.experimentalMedia` master switch. The switch is
gone: a config that still carries it is read as usual, it enables no capability on its own, and
the next save writes the config without it.

## Configuration reference

| Key | Default | Meaning |
| --- | --- | --- |
| `media.asr` | `{ enabled: false }` | Speech to text — `media_transcribe`. |
| `media.tts` | `{ enabled: false }` | Text to speech — `media_speak`. |
| `media.image` | `{ enabled: false }` | Image generation — `media_image`. |
| `media.video` | `{ enabled: false }` | Video generation — `media_video`. |
| `media.<cap>.presetId` | — | Preset id in `models` that supplies the endpoint and key. |
| `media.<cap>.model` | preset's chat model | Model id sent to the provider. |
| `media.tts.voice` | `alloy` | Voice name for `media_speak`. |
| `media.outputDir` | `''` | Where generated files go. Empty keeps `<home>/media`. |
| `media.videoPollSeconds` | `5` | Seconds between video render polls (1–120). |
| `media.videoTimeoutSeconds` | `600` | Longest wait for a video render (5–3600). |

A minimal `config.json` snippet:

```json
{
  "media": {
    "asr": { "enabled": true, "presetId": "openai", "model": "whisper-1" },
    "tts": { "enabled": true, "presetId": "openai", "model": "tts-1", "voice": "nova" },
    "image": { "enabled": true, "presetId": "openai", "model": "gpt-image-1" },
    "video": { "enabled": false },
    "outputDir": "",
    "videoPollSeconds": 5,
    "videoTimeoutSeconds": 600
  }
}
```

## What the tools do

* **`media_transcribe`** — `path` to an audio or video file the session can read. Returns the
  transcript as text; writes nothing. The file is checked against the file policy first.
* **`media_speak`** — `text` (plus optional `voice`, `format`, `save`). Writes the audio and
  returns its path.
* **`media_image`** — `prompt` (plus optional `size`, `reference`, `save`). Writes the image and
  returns its path, with the provider's `revisedPrompt` when it rewrote ours. With `reference`
  set to a png, jpeg or webp file it is an edit: the file is sent as the source image to
  `POST /images/edits`.
* **`media_video`** — `prompt` (plus optional `seconds`, `size`, `reference`, `save`). Starts the
  render, polls until it completes, writes the clip and returns its path, the render id and how
  long it waited. With `reference` set to an image (png, jpeg, webp) it is image-to-video; set to
  a video (mp4, webm) it is video-to-video. The reference is sent as the multipart `input_reference`.

A `reference` is read through the same file policy as `media_transcribe`, and an unsupported
extension is refused before any bytes leave the machine.

Which models accept a reference is read from the catalogue, not guessed. Both OpenRouter's
`architecture.input_modalities` / `output_modalities` and the flat `input_modalities` /
`output_modalities` keys (LiteLLM and other gateways) are understood. An image-in,
image-out model can edit an image; an image-in, video-out model can do image-to-video; a
video-in, video-out model can do video-to-video. A model that exports no modalities is
left unclassified, not treated as text-only.

Every tool is a `media` group member and `mutating` except `media_transcribe`, so the usual
approval rules apply: a hosted preset always asks, and the card says what will be sent and
that the call is billed by the provider. `autonomous` mode does not skip that card: the
desktop app puts it to the user like any other mode and waits, and the headless service — no
window to ask in — refuses the call.

A **local** preset is the exception, and the *policy* makes it, not the mode: with the
capability listed in `media.autoRunLocal` (Settings → Permissions → Media; the default is
`["asr", "tts"]`) a whisper.cpp transcribe or a local-engine speak runs without a card and is
not refused in an unattended session either. Image and video are hosted only, so they always
ask. A path the model chose is judged by the file
policy like any other write; the file beeCode names itself (in `<home>/media` or the
configured `outputDir`) needs no permission, exactly like `screenshots/`.

Generated files are named `<timestamp>-<capability>-<slug>.<ext>`, so they sort
chronologically and stay legal on Windows.

## Deliberate limits

* **Not for subagents.** The `media` group is absent from `SUBAGENT_CAPABILITIES`, so a
  delegated child session cannot spend money.
* **No streaming.** Audio and video arrive as complete files; the four *tools* have no live
  microphone or speaker path and nothing here records the user. The desktop app's voice mode
  ([docs/voice-mode.md](./voice-mode.md)) is the one live path: the renderer captures a clip
  only while the microphone button is armed and uploads it through `media.transcribe`, on the
  same capability switches described above — so voice mode can never be on while these are off.
* **No retries.** A failed provider call returns the provider's own message; the agent can
  decide whether to try again.
* **One image per call.** `n` is fixed at 1: batching hides the cost.

## Where it lives

| Concern | File |
| --- | --- |
| Config types | `src/shared/protocol.ts` |
| Defaults and normalization | `src/shared/defaults.ts` |
| Provider calls (transport only) | `src/service/media/client.ts` |
| The four tools and the registration gate | `src/service/tools/media.ts` |
| Wiring and the per-capability gate | `src/service/service.ts` (`mediaToolDeps`) |
| Settings nav item and section dispatch | `src/renderer/index.html` (`data-settings="media"`), `src/renderer/main.ts` (`SettingsSection`) |
| Settings card | `src/renderer/panels.ts` (`Media`, `ConfigTab` = `media`) |
| Local toolchain card on the same section | `src/renderer/mediaToolchainPanel.ts` |
