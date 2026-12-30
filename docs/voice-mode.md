# Voice mode: talk to the agent

beeCode can hold a **spoken** conversation: press the microphone, say what you want, and the
transcript goes out as an ordinary prompt — then the agent's reply is read back to you. Both
halves ship **off**, riding the same per-capability switches as the media tools
([docs/media.md](./media.md)):

| Half | Needs | What it calls |
| --- | --- | --- |
| Listen | `media.asr.enabled` | `media.transcribe` → `POST /audio/transcriptions` |
| Speak | `media.tts.enabled` | `media.speak` → `POST /audio/speech` |

Both capabilities can also point at **Local (this machine)**: `presetId: "local"` runs
whisper.cpp and piper out of the media toolchain, with no endpoint and no key at all — see
[media-playback.md](media-playback.md). Speaking has a second engine, so
`media.tts.localEngine` picks between `piper` and `kokoro` while the preset stays `local`. Such
a capability registers only while the
toolchain has what that engine runs on *and* its weights on disk. Local clips are written
behind 250 ms of silence (`SPEECH_LEAD_MS`), so an output device that was asleep cannot
swallow the opening word. There is no separate voice key: otherwise the
capability rows in **Settings → Media** point at a model preset, and
that preset is what voice mode spends. A capability that is off (or whose provider cannot be
resolved) leaves its button **hidden** rather than present-but-failing, so the composer only
ever offers a control the service would honour.

## Using it

- **Microphone** (`#mic`, left of the send button). The first press asks for microphone
  permission and starts recording; the second stops, uploads the clip and puts the transcript
  in the composer, which then leaves through the ordinary send path. Every guard a typed
  prompt meets — workspace, model, attachments, mode — applies to a spoken one unchanged,
  because it *is* the same path.
- **Voice picker** (`#voice-pick`, inside the voice popup). A select holding the provider
  default, the voice `media.tts.voice` configures and the common OpenAI-compatible names
  (`alloy`, `nova`, …). The choice lives per window as `beecode.voice.name` and travels
  with every `media.speak` call as its `voice` argument, so the next spoken sentence
  already uses it — no restart, and no write to `config.json`, which means the media tools
  keep speaking in the configured voice. See [Choosing the voice](#choosing-the-voice).
- **Speaker** (`#speak`). A toggle, stored per window as `beecode.voice.speak` in
  `localStorage`, so it is remembered across restarts and reads as off in a window without
  storage instead of throwing. While it is on, **every** assistant message is spoken: a
  mid-turn update is read out as it arrives, the answer starts speaking sentence by sentence
  while it is still being written, and the two queue instead of replacing each other — so a
  task that takes several steps is not silent while it works. A new user turn hushes
  whatever is still playing and drops what was queued, and so does pressing the microphone.
- **Voice popup** (`#voice-more`, the chevron beside the microphone). Everything that only
  shapes the reply voice — *speak replies*, the voice picker, *hear this voice* and
  conversation mode — opens in one popup instead of sitting in the tool row beside the
  microphone: a narrow chat column is otherwise eight controls wide, and the widest of them
  (the picker) had to shorten a voice name to fit.
- The microphone and the voice button sit in the composer's tool row and follow the composer
  theming. The button carries the state of the popup's two switches, so "speak replies" —
  the louder one — still reads as on without opening it. Ready, busy and "speak on" are
  three distinct states, with the recording pulse dropped under
  `prefers-reduced-motion`.

The capability is re-asked with every reload (`media.voice`) and again whenever a
`config.set` lands, so flipping a media switch in Settings takes effect without a restart.

## What the microphone hears

Two preferences under **Settings → Voice** shape the input side. Neither writes config and
neither has a save button: both are read every time a recording starts — `readNoiseCancellation()`
and `readMicSensitivity()` in `src/renderer/voice.ts` — so a change applies from the next
utterance, and in conversation mode from the next time the microphone is armed.

- **Noise cancellation** (`beecode.voice.noise`, on unless it is switched off). On, the
  microphone is opened with `audioConstraints(true)`: `noiseSuppression`, `echoCancellation`
  and `autoGainControl` all true — the browser's voice processing, which filters steady
  background noise, cancels the reply being played while the microphone is open, and lifts a
  quiet microphone. Off, all three are false and the raw signal is recorded, which is what a
  headset with its own filtering wants.
- **Sensitivity** (`beecode.voice.sensitivity`: `low`, `normal`, `high`; `normal` until one
  is picked). It scales the level a frame has to reach to count as speech in conversation mode
  — `speechRmsFor()` multiplies `VAD_SPEECH_RMS` (0.02) by 2, 1 or 0.5 — so `low` waits for a
  loud, clear voice in a noisy room and `high` takes a soft one. It never touches the clip: a
  recording goes out at the level the microphone produced, and a one-shot press ends when the
  user stops it rather than when a threshold is crossed.
- The room floor inside `createSilenceDetector()` still sits above both: a fan lifts the bar
  past the setting instead of being taken for a voice.

**Test microphone** in the same card is the only way to hear the result. It calls
`recordMicTest(seconds, signal)` in `src/renderer/voice.ts`, which opens the microphone with the
very same `audioConstraints(readNoiseCancellation())` a real recording uses, records
`MIC_TEST_SECONDS` (4) seconds, always stops the stream, and hands back the WebM/Opus clip.
`micSettings.ts` plays it through an `HTMLAudioElement` on an object URL it revokes once the clip
ends — no service call, no transcription, nothing leaves the window.

The button is the way out of all three phases: **Record 4 seconds** starts a capture, **Stop
recording** ends it early and plays what was picked up so far (the `AbortSignal` cuts the capture
window short), and **Stop playback** silences the clip and drops its blob. Leaving Settings →
Voice or closing the dialog calls `stopMicTest()` from `main.ts`, so the clip cannot go on playing
behind another section. A repaint of the page — the panel redraws on every state change — leaves
the card alone while a test is on it, because rebuilding it would take the microphone away
mid-capture.

## Choosing the voice

`media.tts.voice` in Settings is the default. The composer picker overrides it for spoken
replies alone — the media tools keep the configured voice, because nothing is written back
to the config.

- The options come from `voiceChoices(configured, chosen, pack)`: `Default (…)` first, then the
  offered names, the configured one and the remembered one — each exactly once, so a preset
  that already names a voice shows in the default label instead of hiding behind it.
- Picking a name stores it under `beecode.voice.name` and hands it to the controller
  (`voice.setVoice`); `media.speak` carries it as the optional `voice` argument and
  `MediaClient.speak` lets the argument win over the configured value. Picking *Default*
  deletes the key, so the next line follows Settings again.
- The service validates the name **before** the gate, like the other payloads: at most
  `VOICE_MAX_NAME_CHARS` (40) letters, digits, dot, dash or underscore. Anything else is
  refused with a message naming the offending value and never reaches a paid endpoint.
- There is no voice-list endpoint to ask, so a hosted provider is offered the
  OpenAI-compatible set; one that answers to other names is configured in Settings →
  Experimental → Media, and that name then appears in the picker as well.
- An installed voice pack replaces that guess. `media.voice` reports it as
  `MediaVoiceState.pack` (`{ engine, voices, defaultVoice }`) and `voiceChoices` takes it as
  a third argument and prefers it: a pack is a closed set of weights already on disk, so the
  OpenAI-compatible names would offer names the engine cannot say. `Default (…)` then names
  `pack.defaultVoice`.

### The installed voice pack

- **Kokoro** reads its names out of the pack's manifest (`python.voices`, `defaultVoice`) —
  the same list the engine loads.
- **piper** has one weight file per voice, so the names are the `*.onnx` files that are
  actually on disk. The manifest pins the whole catalogue the engine can load — 77 voices
  across 30 languages, `src/shared/piperVoices.ts` — and marks three `required`:
  `en_US-lessac-medium` (the default), `en_US-kristin-medium` and `en_US-john-medium`.
  The other 74 are `optional`, so one Install stays ~190 MB instead of ~5 GB; the Voice
  Gallery adds one voice afterwards. The manifest lists the default first, which is why
  the picker's *Default* option and its first row are the same voice.
- A voice that is pinned but not on disk is not offered at all, and 116 of rhasspy's 193
  published voices are not in the catalogue: their phoneme map gives a diphthong two
  codepoints, which the piper build the manifest pins refuses at load time. The catalogue
  is what a loadable voice *is* — which is also what lets the gallery mark a voice
  `audible: false` instead of offering a Hear button that fails.
- Nothing is reported while the component the pack belongs to is unavailable (`undefined`,
  not an empty list): a name offered then would silently fall back to the engine default,
  which is worse than not offering it.
- A hosted provider has no pack (`pack` absent) — its voice list is the fixed set above.

### Hearing the difference

A voice is a sound, so every place that offers one also speaks it:

- `#voice-hear` under the composer picker calls `voice.audition(pick.value || undefined)`.
- The *Voice* row in Settings → Experimental → Media lists the pack's voices as a radio row,
  each with a **Hear** button, replacing the free-text voice box while a pack exists; its
  help text names the engine and the pack default.
- `VoiceController.audition(voice?)` clears the queue, cuts off whatever is speaking and
  speaks `VOICE_SAMPLE` in the named voice. It never queues behind a reply in flight and
  never stores the pick — hearing a voice is not choosing it, so the remembered name stays
  until the picker or the radio row changes it.


### The Voice Gallery page

A voice that is already on disk is heard through the pack picker. A voice that has not
been downloaded yet needs something to hear *first* — that is the Voice Gallery, a page of
its own on the main area beside the Skills & MCP gallery (`VOICES_TAB`), opened from the
**Voices** button in the topbar — a waveform, echoed by the crest in the page header.
It exists for piper, whose voices are separate downloads:

- The button and the page appear only when the service reports a gallery — a local piper
  engine with a catalogue. A kokoro pack (all 54 voices in one file) and a hosted endpoint
  report none, so nothing in the topbar changes and a page already open is taken away when
  the engine stops qualifying: there is nothing to browse for an engine with nothing to
  download. When it reports none it also reports a `reason`, which the page shows centred
  in the place the list would have been.
- `media.voiceGallery` returns every catalogue voice with its language, quality, `sampleRate`,
  size, `installed`, `isDefault` and `audible`. The header stays put while the catalogue scrolls
  under it — crest, title, the filter and the count of voices, languages and installed —
  and the list is one card per language, its heading counting the voices under it. A row
  carries the name with its quality, `default`, `Installed` and `not loadable` chips, the
  size and the voice id on a dim monospaced line, and the verbs on the right. The filter
  narrows by name, language or voice id, adds the number kept to the count, and gains a
  clear (×) button once it holds text.
- **The rate is the voice's own, not the tier's.** `sampleRate` is read out of the pinned
  `.onnx.json` and shown as its own chip on the row (`16 kHz`, `22.05 kHz`, `44.1 kHz`),
  because the tier only *implies* it: `fr_FR-tom-medium` is 44.1 kHz while
  `es_MX-ald-x_low` is 22.05 kHz. A one-line legend at the foot of the header names the
  four tiers and explains the chip; its tooltip says what each tier costs — `x_low` and
  `low` are 20–67 MB and usually 16 kHz, `medium` and `high` 60–130 MB and usually
  22.05 kHz, fuller prosody and more CPU per sentence — and names the two voices that
  depart from the rule.
- `media.voicePreview` returns piper's own published sample for one voice as base64 mp3.
  The sample is pinned like the weights (`sample.bytes` + `sample.sha256`), fetched once
  and kept in memory: it is ~90 KB and is never written into the models folder, because it
  is not a weight file. One clip plays at a time; a second press on the same voice stops
  it.
- **Hear** is painted only for a voice the pinned engine can load. One it would refuse is
  labelled `not loadable` rather than given a button that fails. While its clip plays the
  button reads **Stop** and takes the accent tint, and the row is marked, so the one voice
  being auditioned is obvious among 77.
- **Get** installs exactly one voice: `media.toolchain.install` with `{ id: 'piper', voice }`
  fetches that voice's `.onnx` and the `.onnx.json` naming its sample rate and phoneme set,
  plus — on a machine that has none yet — the required starter weights the engine cannot run
  without; no other voice of the catalogue is dragged in. The page reloads afterwards, so the
  row flips to `Installed` and the composer picker lists the voice without a restart, and the
  note is decided by that reload rather than by the call's own answer: an install that reports
  success while leaving the voice off disk says so instead of claiming it is installed.
- **Use** speaks replies with an installed voice — the same pick the composer's dropdown
  makes, so the two surfaces cannot disagree. The voice in use reads `In use` and its row
  is accented down the left edge; the others offer `Use`.
- **The rows are restated where they stand.** `paint()` runs every time the page's state
  moves — the sample being fetched, the clip starting and ending, a voice being picked or
  installed — and the rows for the voices already on screen are updated in place instead of
  being rebuilt. Clearing the list under the reader dropped their scroll offset each time,
  which on a 77-row catalogue means finding your place again; the Hear button they pressed
  is also the same element afterwards, so the keyboard stays on it. Only a different set of
  voices — a filter typed, a catalogue loaded — rebuilds.

#### Where the page is wired

`voiceGalleryPage(cb)` in `src/renderer/voicesPage.ts` builds the page; everything it can do
arrives as a `VoiceGalleryCallbacks` member — `voiceGallery`, `voicePreview`, `voiceInstall`,
`voicePick`, `voiceInUse`. `src/renderer/main.ts` mounts it as `renderVoices` on the main area
beside the Skills & MCP gallery and supplies those callbacks **inline at that mount**. Whether
the tab exists at all is `voiceCatalogue`, set by `refreshVoiceCatalogue` from the answer
`media.voiceGallery` gave last, and `paintVoicesToggle` paints the topbar button from it;
`src/renderer/voicesTab.ts` remembers whether the tab was open.

Every member of that interface is `optional`, and an unsupplied one fails silently: the click
runs `cb.voicePick?.()`, nothing leaves the renderer, and the row it was meant to change stays
exactly as it was. So add or move a callback where the page is mounted, and read a "missing"
callback with that in mind — one that is absent from the Settings `callbacks` object is not
necessarily absent from the app. The ASR row of Settings → Media is the member that does come
from that object (`mediaAsr`), rather than from the `window.beeCode` reach-in
`src/renderer/asrModelPanel.ts` keeps as its fallback.

## Conversation mode

The third voice control (`#converse`, a row of the voice popup) turns the two halves into a
loop: the microphone
stays open, a pause in the speaking sends what was said, and the answer is read back short
before it listens again. No button press per turn.

- **It needs both halves.** The button appears only when `media.voice` reports `asr` *and*
  `tts`, and switching it on also switches *speak replies* on — a conversation that answers
  in silence is not one. It is remembered as `beecode.voice.converse` and picked up again
  after a restart, but only where both gates still pass.
- **A pause ends the utterance.** `createSilenceDetector` in `src/renderer/voice.ts` is fed
  the microphone's RMS level every 60 ms (`VAD_FRAME_MS`) and decides when the user started
  talking and when a pause of `VAD_SILENCE_MS` (1100 ms) means they are done. A blip shorter
  than `VAD_MIN_SPEECH_MS` (250 ms) is ignored — a chair creaking is not a sentence — and the
  noise floor follows the room, so a fan or an air conditioner raises the bar instead of
  being taken for a voice. It is a plain loudness gate: no model, no partial transcript. The
  detector is pure (level in, verdict out), which is why `voice.test.ts` can drive it frame
  by frame without an audio device.
- **Short answers, on purpose.** Two things keep a reply listenable: the prompt carries
  `CONVERSE_PROMPT_SUFFIX`, asking the agent for at most two short sentences, and what is
  read aloud is cut to `CONVERSE_SPEECH_MAX_CHARS` (260) instead of the 1400 used elsewhere.
  The suffix rides along in what is sent, not in the composer, so the message in the
  transcript stays exactly what was said.
- **It never listens over itself.** The microphone is closed while a turn runs and while a
  reply is still being played, and re-opens a moment after the answer ends. A turn that
  starts while it listens — the user typed over it — makes it drop the clip rather than talk
  across the agent.
- **A microphone that cannot open ends the mode.** If `getUserMedia` is refused the mode
  switches itself off, says so, and forgets the preference, instead of coming back on at the
  next start.

Still missing, beyond echo cancellation that only closes the microphone: no barge-in (talking
over a reply does not interrupt it) and no speaker identification — a television in the room
counts as a speaker. One utterance still stops at the 90-second ceiling, and the loop rides
the same `media.transcribe` / `media.speak` RPCs as the manual path, so it costs the same per
utterance.

The transcript keeps following the tail while the loop runs. The hint line under the composer
appears and disappears on every phase change, which makes the composer a line taller and the
transcript a line shorter; a scroll event that leaves `scrollTop` untouched is therefore read
as that resize rather than as the reader scrolling up, and the view is pinned back to the
tail instead of freezing with the answer still arriving.

## What actually gets spoken

A reply is markdown, and reading `**bold**`, pipes and fenced diffs out loud is worse than
useless — the audio is billed. `speechText()` (in `src/renderer/voice.ts`) therefore reduces a
reply to its spoken words before anything is sent:

- fenced code blocks (and an unterminated fence) are dropped entirely, as are images,
  horizontal rules, table rules and HTML tags;
- a link keeps its label, headings and emphasis keep their words, a table row is read as its
  cells joined by commas, and list markers, quotes and heading hashes disappear;
- `snake_case`, `v2.1` and numbers survive intact — the reducer strips markup, not punctuation;
- the result is cut at a **sentence end** near 1400 characters (`SPEECH_MAX_CHARS`), never
  mid-word, so a long answer is summarised by time rather than truncated in the ear;
- nothing to say stays nothing: the speak call is skipped, and an entry is remembered by its
  **id** once it has been read, so a step re-emitted with the same id is never said twice;
- lines queue rather than interrupt (`drainSpeech`): a mid-turn update and the final answer
  are both heard, in the order the agent said them, and only `hush()` empties the queue.

### Speaking while the answer is still being written

A message is only announced once its stream has ended, so an answer that takes a minute to
write would be a minute of silence. `takeSpeakableSentences()` therefore runs on every
streamed chunk instead: the sentences that are finished go out now, and the half-written tail
rides along to the next chunk and is flushed when the message is announced. Two rules keep
that honest — a sentence is never cut in half (a full stop with nothing behind it proves
nothing, since `3.` may still become `3.14`), and a code fence is never read out, closed or
still open. Sentences shorter than `SPEECH_STREAM_MIN_CHARS` (40) are grouped until they are
worth a request, and a run with no full stop in it at all is cut at a word boundary near
`SPEECH_STREAM_MAX_CHARS` (240) rather than leave the listener waiting on a paragraph.

## What the two paid payloads may cost

Both calls are billed by the preset's provider — by nobody when the capability is set to
`local`, which costs time and nothing else — so both payloads have a ceiling, and both
ends enforce it (`VOICE_MAX_CLIP_SECONDS`, `VOICE_MAX_AUDIO_BASE64`,
`VOICE_MAX_SPEAK_CHARS` in `src/shared/protocol.ts`):

| Payload | Limit | Enforced by |
| --- | --- | --- |
| A recorded clip (16 kHz mono WAV, 32 kB/s) | 90 s / 4 MiB of base64 | the recorder stops itself; the service refuses the rest |
| Text to speak | 4000 characters | the service (the renderer already cuts at 1400) |

The renderer's cut is deliberately well inside the service's, and a test pins that ordering:
if the reducer's limit ever overtook the service's, every long reply would be sent and then
refused. A refusal is cheap by construction — the clip's ceiling is measured on the encoded
string *before* it is decoded, so an oversized clip is never even buffered into memory, and
neither refusal reaches a provider.

## The voice RPCs

| Method | Params | Result |
| --- | --- | --- |
| `media.voice` | none | `{ asr, tts, reason? }` — what may be offered right now |
| `media.transcribe` | `{ dataBase64, mime, filename?, language? }` | `{ text, model }` |
| `media.speak` | `{ text, format?, voice? }` | `{ audioBase64, mime, voice, model }` |
| `media.voiceGallery` | none | `{ engine, voices[], reason? }` — every voice piper could install |
| `media.voicePreview` | `{ voice }` | `{ audioBase64, mime, voice, cached }` — one pinned sample |

All five are renderer-allowlisted in `src/shared/bridge.ts`, so the host can call them and a
sandboxed document cannot. A closed gate is a `MediaError`, the same shape a provider failure
takes, so the renderer shows one hint either way — and an empty `text` is refused **before**
the gate, without a provider call.

## Privacy and permissions

- The renderer records **only while the microphone button is armed** (`MediaRecorder`,
  preferring `audio/webm;codecs=opus`), and the clip exists only as a `Blob` until it is sent.
  It is re-encoded to 16-bit PCM WAV (16 kHz mono) in the renderer just before upload, because
  Chrome records only WebM/Opus and endpoints such as Gemini through LiteLLM refuse that
  container with a 400; the clip goes out as recorded if WebAudio cannot decode it.
- The spoken reply is requested as MP3 and, if the TTS backend refuses that container
  (DeepSeek TTS: "response_format 'mp3' is not supported … Use 'wav' or 'pcm'"), retried
  **once** in a container the refusal itself names — WAV preferred, since PCM is raw samples
  a browser cannot play. Only the container changes: same text, same voice.
  It is uploaded once to the configured provider; nothing is written to disk locally.
- The main process grants the `media` permission **only to the `app://beecode` origin**
  (`setPermissionRequestHandler` in `src/main/main.ts`). The browser dock and slate views keep
  their own deny-all partitions, so a web page inside beeCode can never reach the microphone.
- The renderer CSP gains `media-src 'self' blob:` for the audio element that plays the reply;
  `connect-src` stays `none`, so audio is played from a `blob:` URL the renderer creates and
  revokes, never fetched directly.
- Pressing the microphone or the speaker stops playback immediately; a hushed reply can never
  start speaking later, because each answer carries a generation counter that a hush bumps.
- Clearing the audio element on the way out makes Chromium report an `error` event
  (`MEDIA_ELEMENT_ERROR: Empty src attribute`) *after* a reply has finished playing, so both
  listeners also check that the element is still the current one. "The spoken reply could not
  be played" therefore means a real decode failure, never the teardown of a finished reply.

## Limits

- **No streaming and no barge-in.** A press records, a second press transcribes: latency is
  the provider's round trip, and there is no partial transcript. Conversation mode adds a
  loudness gate that ends the clip on a pause — not streaming recognition, and speaking over
  a reply does not cut it short.
- **The microphone stops itself at 90 seconds.** `VOICE_MAX_CLIP_SECONDS` ends the clip and
  sends what was said rather than discarding it, so a microphone nobody stopped cannot run
  up a bill. That is a ceiling, not voice-activity detection — it knows nothing about
  silence; the gate in conversation mode is the only thing that does.
- Only the agent's own words are spoken — twice as many messages as before, since a
  mid-turn update counts, but tool output, hints and errors stay silent.
- The reply must fit the speech model's limits; the 1400-character cut is the renderer's
  guard, not the provider's.
- Whisper-compatible endpoints are assumed for upload (multipart, `file` + `model`) and
  OpenAI-compatible ones for speech; an endpoint that differs in either will need its own
  handling in the service, not the renderer.

## Where it lives

| Concern | File |
| --- | --- |
| RPC shapes and `MediaVoiceState` | `src/shared/protocol.ts` |
| Renderer allowlist | `src/shared/bridge.ts` (`media.voice`, `media.transcribe`, `media.speak`) |
| The three handlers | `src/service/service.ts` (`mediaClient`, `voiceClient`, `mediaVoiceState`) |
| Microphone, playback, `speechText` | `src/renderer/voice.ts` |
| Microphone preferences: keys, constraints, speech bar | `readNoiseCancellation` / `readMicSensitivity` / `audioConstraints` / `speechRmsFor` in `src/renderer/voice.ts` |
| Settings → Voice card | `src/renderer/micSettings.ts`, rendered from `src/renderer/main.ts` |
| Silence detector, conversation loop | `src/renderer/voice.ts` (`createSilenceDetector`, `startVad`, `scheduleArm`) |
| Spoken-message queue | `src/renderer/voice.ts` (`playLine`, `drainSpeech`) and `speakEntry` in `src/renderer/main.ts` |
| Sentence-at-a-time speech while streaming | `takeSpeakableSentences` in `src/renderer/voice.ts` and `speakStream` in `src/renderer/main.ts` |
| Composer wiring, speak-on-turn-end, conversation switch | `src/renderer/main.ts`, `src/renderer/index.html` |
| Voice picker: options, stored choice, override | `voiceChoices` / `readVoiceName` / `writeVoiceName` in `src/renderer/voice.ts`, `voiceName` in `src/service/service.ts` |
| Recording / busy / speak-on / conversation-on states | `src/renderer/styles/11-composer.css` |
| Microphone permission | `src/main/main.ts` (`setPermissionRequestHandler`) |
| The Voice Gallery page: list, filter, Hear, Install, Remove | `src/renderer/voicesPage.ts` (`voiceGalleryPage`, `VoiceGalleryCallbacks`) |
| Its tab, its remembered open state, the topbar button | `src/renderer/voicesTab.ts` and `VOICES_TAB` in `src/renderer/docTabs.ts`; `renderVoices` / `paintVoicesToggle` in `src/renderer/main.ts` |
| Tests of the gallery page | `src/renderer/voicesPage.test.ts`, `src/renderer/voicesTab.test.ts` |
| Tests | `src/service/voice.test.ts`, `src/renderer/voice.test.ts`, `src/renderer/micSettings.test.ts`, `src/renderer/settingsNav.test.ts` |
| Live proof of the pack | `scripts/probes/probe-voice-pack.mjs` (+ `.main.ts`): boots the real app twice — TTS on, then off — against a scratch home whose `toolchain` is a junction onto the installed one, and judges the picker options, the Settings rows and the measured WAV that Hear produces. Needs `npm run media:fetch` first |
| User-facing manual | the `voice` topic in `src/shared/helpTopics.ts` |

The recorder path itself cannot be covered by unit tests — `MediaRecorder` and an audio
device are the test's only missing pieces — so a change here wants a manual pass in the
window: arm the microphone, speak a sentence, and check the transcript lands and the reply is
read back.

Playing back the audio and video beeCode produces — inline players, the **Media** tab, and the
toolchain that ships with the installer or installs on first run — is described in
[media-playback.md](media-playback.md).
