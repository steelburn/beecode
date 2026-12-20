# Bundled media toolchain

The half of the local media toolchain that is allowed to travel inside the installer.
The payload is not committed — `scripts/fetch-media.mjs` vendors it:

```bash
npm run media:fetch           # downloads the bundled component (whisper.cpp)
npm run media:fetch -- --force
```

`src/shared/mediaToolchain.ts` is the source of truth for what lives here and why.

| Component | Purpose | Licence | Delivery |
| --- | --- | --- | --- |
| `whisper/` (`whisper-cli`, `main`) | speech to text, on this machine | MIT | **bundled** — vendored into this folder |

## What is deliberately *not* here

Two components beeCode uses are fetched by the app itself, on a click, into
`~/.beecode/toolchain` — not into the installer. This is a legal decision, not an
oversight:

| Component | Purpose | Why it cannot ship |
| --- | --- | --- |
| `piper` | text to speech | MIT itself, but it links **espeak-ng (GPL-3.0)**. A copyleft binary may not be redistributed inside this installer. |
| `ffmpeg` | format conversion | LGPL build, but **H.264/AAC** sit under the MPEG-LA patent pools, which a redistributor needs a licence for. |

Playback — the part that makes generated audio, video and images viewable and playable —
needs **none** of them: an `<audio>`/`<video>` element decodes the file with Chromium's own
codecs.

The script refuses to vendor a component the manifest no longer marks `bundled`, so
flipping `piper` to `first-run` cannot be silently contradicted by a build.

See `docs/media-playback.md`.
