# Media playback and the local media toolchain

beeCode produces a lot of media: a reply read aloud, a transcribed clip, a generated image, a
short video, a screen recording. All of it should be **viewable, listenable and playable in
the app**, and the executables needed to *make* speech and video locally should arrive with
the app instead of being a scavenger hunt.

Two separate concerns, deliberately solved separately:

| Concern | Solved by | Dependency |
| --- | --- | --- |
| Viewing, playing, seeking | `<audio>` / `<video>` elements in the renderer | **none** — Chromium decodes the container |
| Transcribing / speaking / converting | local executables in `resources/media` or `~/.beecode/toolchain` | a toolchain component |

Playback therefore works on a brand-new install with nothing downloaded. The toolchain only
matters when a capability should run on this machine rather than against a paid endpoint
(see [experimental-media.md](experimental-media.md), [voice-mode.md](voice-mode.md)).

## Where media shows up

Four surfaces, one player look (`src/renderer/styles/38-media.css`):

1. **A fence in a message.** ```` ```audio ````, ```` ```mp3 ````, ```` ```video ````, ```` ```mp4 ````,
   ```` ```webm ```` … (`src/renderer/media.ts`). The body is either a path — served from the
   same origin, so the strict CSP still holds — or a base64 / `data:` payload, capped at
   `MAX_INLINE_MEDIA_CHARS` (1.5 M characters) with a refusal that says why.
2. **The document pane.** Opening a media file in the Files tab mounts the same element
   (`src/renderer/fileView.ts`, viewer kinds `audio` and `video`). It shows duration and
   size once metadata arrives and explains itself when a file will not decode.
3. **The Media tab.** One list of everything the app produced or collected
   (`src/renderer/mediaLibrary.ts`, RPC `media.library`): `<home>/media`, the configured
   `media.outputDir`, and a bounded walk of the open workspace(s). Each row shows a thumbnail
   or a player, the size and the timestamp, plus **Reveal** and **Remove**. The row answers
   to the width of its list (a container query, `src/renderer/styles/38-media.css`): past
   ~600px the three columns sit side by side, below it they stack — player, name and meta, buttons —
   so a narrow panel never squeezes the meta to a character per line.
4. **A tool card that generated media.** `media_image`, `media_video` and `media_speak`
   answer with the path of the file they wrote; the card shows the picture, the clip or the
   recording where it stands instead of only that path (`src/renderer/toolMedia.ts`, called
   by `src/renderer/toolCard.ts`, where the card itself is built). The
   card opens itself when there is a preview, the figure is the same `media-block` a fence
   renders, and the bytes stay on disk — the result JSON stays underneath. A path outside
   the viewer roots fails to load and leaves that JSON standing.

Nothing autoplays — a transcript with a dozen clips stays quiet — and every player is
paused until the user clicks it.

## Serving a clip: byte ranges

`app://beecode/file?path=…` used to serve a whole file in one piece, which is right for a
PNG and wrong for an MP4: a `<video>` seeks by asking for byte ranges, and some containers
will not play at all without them.

`src/main/mediaRange.ts` owns the two things the route needed:

- `MEDIA_TYPES` — audio and video MIME types, merged into the route's table.
- `parseRange(header, size)` — `bytes=a-b`, `bytes=a-`, `bytes=-n`; an end past the file is
  clamped, a start at or past the end is `'invalid'` (answered `416`), and a header that
  cannot be sliced at all (another unit, a multi-range request, nothing after the `=`) is
  ignored, so the client gets the whole file as `200`.

A ranged answer is `206` with `Content-Range` and `Accept-Ranges: bytes`, streamed with
`createReadStream(file, { start, end })` — `net.fetch` on a `file:` URL cannot hand back a
slice of the body.

`viewerRoots()` (`src/main/main.ts`) is the allowlist for that route, so it covers every
folder a list can show: the two the Media tab lists (`<home>/media` and a configured
`media.outputDir`) and the folder each session was opened in, which the Files tab follows.
Those come from the RPC `workspace.browseRoots` — the service owns the session store, so the
host asks it rather than trusting a path the renderer sends. A list that shows a file the
player then refuses to open would be worse than no list.

## The toolchain: what ships, what installs itself

`src/shared/mediaToolchain.ts` is the manifest — components, licences, delivery, downloads.
`src/service/media/toolchain.ts` resolves and installs them.

| Component | Purpose | Licence | Delivery |
| --- | --- | --- | --- |
| whisper.cpp (`whisper-cli`, `main`) | speech to text | MIT | **bundled** — in the installer |
| piper | text to speech | MIT, but links **espeak-ng (GPL-3.0)** | **first-run** |
| ffmpeg | format conversion | LGPL, but **H.264/AAC** sit under MPEG-LA patent pools | **first-run** |
| kokoro | text to speech (the alternative to piper) | MIT (kokoro-onnx), but phonemises through **espeak-ng (GPL-3.0)** | **first-run**, pip-installed — see below |

### The legal rule the manifest encodes

It is **not** safe to put everything in the installer. `delivery: 'bundled'` is only allowed
when `license.redistributable` is true; anything copyleft or patent-encumbered is
`first-run`, and the app fetches it on demand into the user's own folder:

- **espeak-ng is GPL-3.0.** Distributing a binary that links it inside an MIT-licensed
  installer would drag copyleft obligations onto the distribution. The user downloading it
  for themselves is a different act, and that is what `first-run` means.
- **H.264 and AAC are covered by the MPEG-LA pools.** An LGPL ffmpeg build is only free to
  redistribute as far as its *code* goes; the codecs need a patent licence from the pool for
  a redistributor. Not shipping it avoids needing one.

`scripts/fetch-media.mjs` refuses to run if the manifest stops calling a component
`bundled`, so a build cannot silently contradict the licence decision. The test
`src/shared/mediaToolchain.test.ts` pins the same rule from the other side: every component
marked `bundled` must declare `redistributable: true`.

### One asset per platform

Each release row names the platform, the architecture, the archive's `format` and the
SHA-256 the download is held to; `releaseFor()` picks the row for the running machine.
Windows assets are `zip`; the Linux ones are `tar.gz` (whisper.cpp, piper) or `tar.xz`
(ffmpeg). `installComponent` reads a zip in-process (`readZip`), and hands a tarball to the
host `tar` — Node carries neither a tar reader nor an xz decoder. Either way the execute bit
is set on the resolved binary afterwards: no archive format keeps one on the way in, and Unix
will not start a binary that lacks it.

`scripts/fetch-media.mjs` and `scripts/fetch-python.mjs` both vendor for the host they run
on, so the same checkout produces the Windows payload on Windows and the Linux payload (glibc
x86_64 CPython from python-build-standalone, `whisper-bin-ubuntu-x64`) inside WSL.

### A component that runs on the shipped interpreter

Kokoro is not a binary and has no release archive to verify: it is a Python package, so its
component carries `python: { packages, voices, defaultVoice }` instead of `release` rows and
`installComponent` takes a different branch (`installPythonComponent`).

- **Why pip and not an archive.** The wheel set is resolved per platform by pip, and the
  espeak-ng it phonemises through is GPL-3.0 — the same copyleft reason piper is not in the
  installer. Nothing is added to `resources/media`; the package lands in the user's own
  `~/.beecode/toolchain/<component>` folder on first use, which also makes deleting that
  folder a complete uninstall.
- **Pinned, both ways.** `packages` are `name==version` strings and `pinned` (what the
  installer checks before running anything) reads them rather than an archive digest. The
  two weight files stay hash-pinned in `models`, downloaded by the same `installModels` the
  other components use.
- **Readiness is pip's own metadata.** `pythonReady` wants a `<dist>-<version>.dist-info`
  folder **and** its `RECORD` file for every requirement, so a killed pip run does not read
  as installed; the weights must be on disk too. `pythonInstallArgs` is exported for the
  tests, and a failure surfaces pip's last lines in Settings.
- **Called through `resources/python`.** `speak` runs the shipped `python.exe` with
  `PYTHONPATH` set to the component folder, on a small entry script written next to the
  output at call time, with the text on **stdin** — no quoting, no argv length limit.

### Resolving without the network

`toolchainState(component)` looks in `<bundled roots>` → `~/.beecode/toolchain` → `PATH` and
reports `bundled` / `installed` / `system` with the resolved path. It never touches the
network, so Settings can always say what this machine has. `BEECODE_MEDIA_HOME` overrides
the bundled root (used by the tests and by a checkout).

A candidate counts only when it is a **file**: `binaryIn` stats it, because a directory
that happens to be named `piper` is not an executable and accepting one turns every
utterance into a failed spawn. It also tries one folder down, so an install an older build
left nested — `…/toolchain/piper/piper/piper.exe` — resolves without a re-download.

### Installing on first run

`installComponent(id, onProgress)`:

1. Streams the release for this platform with progress (`media.toolchain.progress` events).
2. Verifies **SHA-256 when the manifest pins one** (`releaseIsPinned`); an unpinned release
   installs *unverified* and says so — the answer to "did we check this?" is "no", not a
   silent pass. The bundled whisper.cpp v1.7.6 asset is pinned
   (`0d2eca299c248f965bd0341bcb219db4b433c7f0c0ce2200d4df85765e8156a9`); piper and ffmpeg still ship with `sha256: ''` because their
   release hashes have not been pinned yet, so installing either reports itself
   unverified.
3. Unpacks into a staging folder and rejects any entry that would escape the component
   folder — `../evil` fails the whole install, and the previous folder is only replaced once
   the archive has validated, so a bad download cannot leave a half-installed binary behind.
4. Strips a wrapper folder when the archive carries one. `piper_windows_amd64.zip` holds
   everything inside a `piper/` directory of its own, so writing the entry names literally
   put the executable at `toolchain/piper/piper/piper.exe` — a level below where the lookup
   looks, with a directory sitting where the binary should be. `archiveWrapper` removes the
   single common top-level folder before the entries are written, and the escape check runs
   on the stripped names. An archive with files at its top level, or with more than one
   top-level folder, is unpacked as it is.

Settings → General → *Media toolchain* (`src/renderer/mediaToolchainPanel.ts`) is the only
place that starts an install: one row per component with its licence, its delivery, its
resolved path and an **Install** / **Reinstall** / **Remove** button plus a live percentage.
Nothing is fetched without a click.

### Model weights: fetched by the same Install

A binary on its own transcribes and speaks nothing. A component in the manifest may list
`models` — the weight files it loads — and `installComponent` fetches those too
(`src/service/media/models.ts`, `installModels`):

| Component | Weight | Bytes | SHA-256 |
| --- | --- | --- | --- |
| whisper.cpp | `ggml-base.en.bin` | 147,964,211 | pinned |
| piper | `en_US-lessac-medium.onnx` — the voice it speaks with by default | 63,201,294 | pinned |
| piper | `en_US-kristin-medium.onnx` | 63,531,379 | pinned |
| piper | `en_US-john-medium.onnx` | 63,531,379 | pinned |
| piper | 74 more catalogue voices, `optional` | 20,628,813 – 136,673,811 | pinned |
| piper | one `*.onnx.json` per voice — its sample rate and phoneme set | a few KB each | pinned |

Piper publishes hundreds of voices and each is its own pair of files, so the manifest pins
**the catalogue the pinned build can load** — 77 voices across 30 languages,
`src/shared/piperVoices.ts`, each
with its weights, its config and piper's own sample — and marks three of them `required`
(`en_US-lessac-medium`, `en_US-kristin-medium`, `en_US-john-medium`). One Install therefore
fetches ~190 MB; the other 74 are `optional` and are added one at a time from the Voice
Gallery, which is also where a voice is heard before it is downloaded (docs/voice-mode.md).
Naming files narrows an install to those — except that the required weights always come
along when they are missing, so a voice fetched on its own never leaves the engine unable
to run.
The order is the default order — the default voice is listed first, so the picker's *Default*
option and its first row are the same voice. `piperVoiceModels()` turns one catalogue entry
into its two manifest models, so the catalogue is the only place a voice is declared:
`LocalMedia.voices()` reports whatever of it is on disk, and the composer picker, the
Settings rows and the gallery all read that one list.

Voices whose phoneme map gives a diphthong two codepoints are left out: the piper build the
manifest pins refuses them at load time, which is 116 of rhasspy's 193 published voices.

Each weight is streamed into the component's own folder under its file name, aborted if the
server sends more bytes than the manifest allows, and **discarded unless its SHA-256 matches
the pinned value** — the manifest is the one authority on what a weight is. A file already on
disk at the right size is skipped, so a second Install costs no bandwidth and needs no
network. **Remove** deletes the weights with the binary.

`toolchainState()` gained `models: { total, present, bytes }`; a component whose binary is
there but whose weights are not reports `ready: false` with *"model weights not fetched yet
(2 of 3) — press Install"*, and `downloadBytes` / `pinned` count the weights so the progress
bar does not promise less than an Install really fetches. An install that finds the binary
already in place fetches only the weights it is missing.

### Speaking and listening on this machine

Speech to text and text to speech have a provider that is not a model preset at all:
`local` (`LOCAL_MEDIA_PRESET`, `src/shared/mediaToolchain.ts` → `isLocalMediaPreset`). It has
no entry in `models`, no base URL and no API key — the local check runs before any endpoint
lookup, so a capability pointed at it resolves no preset and opens no socket.

`src/service/media/local.ts` is the runner:

- **whisper** — `whisper-cli -m <ggml> -f <clip> -otxt -of <prefix> -np`, plus `-l <language>`
  when the capability names one; the transcript is read back from `<prefix>.txt`, and `-np`
  keeps the progress banner out of it.
- **piper** — `piper -m <onnx> -f <out.wav>`, the sentence on stdin. The `-m` file is the
  chosen voice (`voiceFile()`: the requested name, else the first voice on disk), so a voice
  picked in the composer is the one that speaks.
- **kokoro** — `python.exe <entry.py> <pip target> <model.onnx> <voices.bin> <voice> <out.wav>`,
  the sentence on stdin: the entry script loads `Kokoro(model, voices).create(text, voice,
  speed, lang)` and writes a 16-bit mono WAV. A voice that is not in the component's list falls
  back to `defaultVoice` (`af_heart`) instead of failing the utterance.
- **ffmpeg** — when it is installed, the clip is converted to 16 kHz mono PCM WAV first,
  because that is what whisper wants and a recording off a microphone is an m4a or an mp3.

`MediaClient` sends a capability whose `presetId` is `local` to that runner (`usesLocal`), and
`enabled()` now asks `LocalMedia.available()` — so a `local` capability is only advertised
while the binary *and* its weights are on disk, and the tools are not registered before then.
`local` serves `asr` and `tts` only: an image or video capability pointed at it is refused
with *"the local provider, which serves speech only"*. When a half is missing, the call says
which one and which button installs it instead of failing with a spawn error. Settings →
Models offers one choice, *Local (this machine — no endpoint, no key)*, in the speech
dropdowns, and the toolchain card shows *weights n/m on disk*.

Speaking has two local engines, so the preset says *where* and a switch says *which*:
`media.tts.localEngine` (`LOCAL_TTS_ENGINES`, from `src/shared/mediaToolchain.ts`) is `piper`
or `kokoro`, and `presetId` stays `local` for both — so trying Kokoro never costs the local
preset. Settings → Models renders the switch as a **Local engine** dropdown beside the Voice
field, shown only while that capability is on the local preset. `localTtsEngine(presetId,
engine)` resolves the pair: the switch wins, an unknown name falls back to piper rather than
failing a call, and a `local:kokoro` preset id — the id the first build of this used — is
still honoured while the switch is unset. `normalizeMediaCapability` folds that legacy id
into `presetId: 'local'` + `localEngine: 'kokoro'` on load (the switch beats the id, so Kokoro
can be turned back off) and drops an engine nobody ships. `LocalMedia.state()` /
`available()` / `speak()` take the capability's settings as an optional argument, so any
caller with none keeps piper. Transcription has one engine, so `asr` has no switch. The
client passes `media.tts` through to the provider, which is where the engine is chosen.

### The lead of silence in front of a clip

Both local engines start speaking almost at once: the first audible sample lands 31–60 ms
into a piper clip and 43–160 ms into a Kokoro one, so neither clip has the headroom to
survive a cold output endpoint. Windows powers an idle WASAPI sink down and Bluetooth
re-acquires in about half a second; a clip that arrives while the endpoint is asleep pays
that wake-up out of its first word, which is the "it swallowed the opening word, but only
when nothing had played for a while" report. `SPEECH_LEAD_MS` (250 ms) is written in
front of every local clip in `LocalMedia.clip()` — the one place both engines read their
audio back through — by `prependSilence()` in `src/service/media/wav.ts`, which rewrites
the 16-bit PCM WAV the engine wrote: zero frames at the clip's own rate, with the data
chunk size and the RIFF size corrected so it is still a valid WAV. Measured on the real
engines after the change, the first audible sample is at 317 ms for piper and 312 ms for
Kokoro, against 60 ms and 62 ms before. A clip that is not 16-bit PCM is returned
untouched rather than spoiled, and the lead costs that much start latency on every line.

## What the installer carries

`scripts/fetch-media.mjs` vendors the bundled component into `resources/media`, and
`electron-builder.yml` copies that folder next to the asar (`extraResources`), because an
executable cannot run from inside `app.asar` — the same treatment `resources/python` gets.

```bash
npm run media:fetch            # vendor the bundled component
npm run media:fetch -- --force # re-download it
```

Both `prepackage` and `predist` run it after `fetch-python.mjs`. Skip it and the app falls
back to a binary on `PATH`, or reports the component as not installed — playback is
unaffected either way.

## Verify

```bash
npm run typecheck
npm run styles                       # guards the layered stylesheet (38-media.css)
npm test -- mediaRange library toolchain models local mediaFrame fileView client
```

| Test | What it pins |
| --- | --- |
| `src/main/mediaRange.test.ts` | range parsing, clamping, `416`, `Content-Range` |
| `src/service/media/library.test.ts` | the three sources, de-duplication, the directory caps, remove refusing anything outside a scanned folder |
| `src/service/media/toolchain.test.ts` | bundle/first-run resolution, install, a path-escaping archive, a failed download keeping the previous install, a component that is installed but has no weights yet |
| `src/shared/mediaToolchain.test.ts` | manifest shape, the bundle/licence rule, the pinned weights (name, size, checksum) |
| `src/service/media/models.test.ts` | weight download: size cap, SHA-256 mismatch kept out, resume-free skip of a file already on disk, remove |
| `src/service/media/local.test.ts` | whisper and piper argument lines, the ffmpeg conversion, a missing half naming the button that installs it, and both engines handing their clip back behind the lead of silence |
| `src/service/media/wav.test.ts` | the WAV rewrite behind that lead: frame count per channel, the size fields, and a clip that is not 16-bit PCM left alone |
| `src/service/media/client.test.ts` | a `local` capability routing to the runner with no fetch and no key, image/video refused there, and the `localEngine` switch (or a legacy `local:kokoro` preset id) reaching the provider |
| `src/renderer/mediaFrame.test.ts` | fence → player markup, data URLs, the size cap, refusals |
| `src/renderer/fileView.test.ts` | the audio/video viewer kinds and duration formatting |
