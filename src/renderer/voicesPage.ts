/**
 * The Voice Gallery page (docs/voice-mode.md).
 *
 * piper speaks with one voice file at a time, so its voices are downloads like any other
 * weight — and picking one from a bare list of names is guesswork. This page is where a
 * voice can be heard *before* it is fetched: piper publishes a sample per voice, the service
 * checks it against the pinned digest and hands back the bytes, and the page plays them
 * through an ordinary blob URL. Get then adds that one voice — its weight file and the config
 * beside it — and Use makes it the voice replies are spoken in.
 *
 * It is a page of the main area, like the Skills & MCP gallery, and the topbar button that
 * opens it only exists while the TTS engine is one with a catalogue to browse: a python pack
 * (kokoro) carries every voice in one file and lists them in the pack picker instead, and a
 * hosted provider has no local voices at all. The page says so rather than showing nothing.
 */
import type {
  MediaToolchainInstallResult,
  MediaVoiceGallery,
  MediaVoiceOffer,
  MediaVoicePreviewResult,
} from '../shared/protocol';
import { clear, h } from './dom';

/** What the Voice Gallery needs from the host, all of it one RPC away. */
export interface VoiceGalleryCallbacks {
  voiceGallery?(): Promise<MediaVoiceGallery>;
  voicePreview?(voice: string): Promise<MediaVoicePreviewResult>;
  voiceInstall?(voice: string): Promise<MediaToolchainInstallResult>;
  /** Speak replies with an installed voice: the same choice the composer's picker makes. */
  voicePick?(voice: string): void;
  /** The voice the composer speaks with right now, so the row can say so. */
  voiceInUse?(): string | undefined;
}

export function voiceGalleryPage(cb: VoiceGalleryCallbacks): HTMLElement {
  const list = h('div', { class: 'voice-gallery-rows' });
  const note = h('p', { class: 'sub voice-gallery-note', text: 'Looking for voices…' });
  const count = h('span', { class: 'sub voice-gallery-count' });
  const filter = h('input', {
    class: 'voice-gallery-filter',
    type: 'search',
    placeholder: 'Filter by name or language',
    'aria-label': 'Filter the voices by name or language',
  });
  const page = h(
    'div',
    { class: 'voice-gallery-page' },
    h(
      'header',
      { class: 'voice-gallery-head' },
      h('h2', { class: 'voice-gallery-title', text: 'Voice Gallery' }),
      h('p', {
        class: 'sub',
        text:
          'Every voice piper can speak with. Press Hear to listen to the publisher’s sample ' +
          'before downloading anything, Get to add that voice to this machine, then Use to ' +
          'speak replies with it.',
      }),
      h('div', { class: 'voice-gallery-toolbar' }, filter, count),
    ),
    list,
    note,
  );

  let gallery: MediaVoiceGallery | undefined;
  /** The sample per voice, as a blob URL — one fetch per voice, kept until the page closes. */
  const samples = new Map<string, string>();
  /** Voices with a fetch or an install in flight, so a row cannot be asked twice. */
  const busy = new Set<string>();
  /** The one clip allowed to be heard at a time. */
  let playing: HTMLAudioElement | undefined;
  let playingVoice = '';

  const stop = (): void => {
    if (playing) playing.pause();
    playing = undefined;
    playingVoice = '';
    paint();
  };

  const hear = async (offer: MediaVoiceOffer): Promise<void> => {
    if (playingVoice === offer.voice) {
      stop();
      return;
    }
    stop();
    if (!cb.voicePreview) return;
    let url = samples.get(offer.voice);
    if (!url) {
      busy.add(offer.voice);
      note.textContent = `Fetching the sample for ${offer.name}…`;
      paint();
      try {
        const preview = await cb.voicePreview(offer.voice);
        const bytes = Uint8Array.from(atob(preview.audioBase64), (char) => char.charCodeAt(0));
        url = URL.createObjectURL(new Blob([bytes], { type: preview.mime }));
        samples.set(offer.voice, url);
        note.textContent = '';
      } catch (error) {
        busy.delete(offer.voice);
        note.textContent = `Could not play ${offer.name}: ${errorText(error)}`;
        paint();
        return;
      }
      busy.delete(offer.voice);
    }
    const audio = new Audio(url);
    playing = audio;
    playingVoice = offer.voice;
    audio.addEventListener('ended', () => stop());
    audio.addEventListener('error', () => {
      note.textContent = `Could not play ${offer.name}.`;
      stop();
    });
    note.textContent = `Playing ${offer.name}.`;
    paint();
    void audio.play().catch(() => undefined);
  };

  const get = async (offer: MediaVoiceOffer): Promise<void> => {
    if (!cb.voiceInstall || busy.has(offer.voice)) return;
    busy.add(offer.voice);
    note.textContent = `Downloading ${offer.name}…`;
    paint();
    try {
      const outcome = await cb.voiceInstall(offer.voice);
      note.textContent = outcome.ok
        ? `${offer.name} is installed — press Use, or pick it in the composer.`
        : `Could not install ${offer.name}: ${outcome.error ?? 'the download failed'}`;
    } catch (error) {
      note.textContent = `Could not install ${offer.name}: ${errorText(error)}`;
    }
    busy.delete(offer.voice);
    await reload();
  };

  const row = (offer: MediaVoiceOffer): HTMLElement => {
    const installed = offer.installed;
    const working = busy.has(offer.voice);
    const inUse = cb.voiceInUse?.() === offer.voice;
    // Nothing to hear from a voice the pinned engine would refuse to load, so the row says
    // so and offers no button rather than one that fails.
    const hearButton = offer.audible
      ? h('button', {
          class: 'btn small voice-gallery-hear',
          text: playingVoice === offer.voice ? 'Stop' : 'Hear',
          title: `Play piper’s sample for ${offer.name}`,
          disabled: working,
          on: { click: () => void hear(offer) },
        })
      : null;
    const getButton = installed
      ? h('span', {
          class: 'voice-gallery-have',
          text: offer.isDefault ? 'Installed · default' : 'Installed',
        })
      : h('button', {
          class: 'btn small voice-gallery-get',
          text: working ? '…' : 'Get',
          title: `Download ${offer.name} (${megabytes(offer.bytes)})`,
          disabled: working,
          on: { click: () => void get(offer) },
        });
    const useButton =
      installed && cb.voicePick
        ? h('button', {
            class: 'btn small voice-gallery-use',
            text: inUse ? 'In use' : 'Use',
            title: inUse
              ? `${offer.name} is the voice replies are spoken in`
              : `Speak replies with ${offer.name}`,
            disabled: inUse,
            on: {
              click: () => {
                cb.voicePick?.(offer.voice);
                note.textContent = `${offer.name} is now the voice the composer speaks with.`;
                paint();
              },
            },
          })
        : null;
    return h(
      'div',
      { class: 'voice-gallery-row' },
      h(
        'div',
        { class: 'voice-gallery-what' },
        h('span', { class: 'voice-gallery-name', text: offer.name }),
        h('span', {
          class: 'sub',
          text: `${offer.quality} · ~${megabytes(offer.bytes)} · ${offer.voice}${
            offer.audible ? '' : ' · not loadable'
          }`,
        }),
      ),
      ...(hearButton ? [hearButton] : []),
      ...(useButton ? [useButton] : []),
      getButton,
    );
  };

  const paint = (): void => {
    const voices = gallery?.voices ?? [];
    if (voices.length === 0) {
      clear(list);
      list.hidden = true;
      count.textContent = '';
      if (!note.textContent || note.textContent === 'Looking for voices…') {
        note.textContent = gallery?.reason ?? 'No voices to list.';
      }
      return;
    }
    list.hidden = false;
    clear(list);
    const wanted = filter.value.trim().toLowerCase();
    const languages = [...new Set(voices.map((offer) => offer.language))].sort();
    const installed = voices.filter((offer) => offer.installed).length;
    count.textContent = `${voices.length} voices · ${languages.length} languages · ${installed} installed`;
    // Grouped by language: a catalogue of 77 rows reads as a list when the languages are
    // headings, and as a wall of names when they are not.
    const shown = wanted
      ? voices.filter((offer) =>
          `${offer.name} ${offer.language} ${offer.voice}`.toLowerCase().includes(wanted),
        )
      : voices;
    if (shown.length === 0) {
      note.textContent = `No voice matches “${filter.value.trim()}”.`;
      return;
    }
    for (const language of [...new Set(shown.map((offer) => offer.language))]) {
      const inLanguage = shown.filter((offer) => offer.language === language);
      list.append(
        h(
          'div',
          { class: 'voice-gallery-lang' },
          h('span', { text: language }),
          h('span', { class: 'sub', text: `${inLanguage.length}` }),
        ),
      );
      for (const offer of inLanguage) list.append(row(offer));
    }
  };

  const reload = async (): Promise<void> => {
    if (!cb.voiceGallery) {
      note.textContent = 'This window cannot reach the voice gallery.';
      return;
    }
    try {
      gallery = await cb.voiceGallery();
    } catch (error) {
      gallery = undefined;
      note.textContent = `Could not read the voice gallery: ${errorText(error)}`;
      return;
    }
    if (note.textContent === 'Looking for voices…' || note.textContent.startsWith('Could not read'))
      note.textContent = '';
    paint();
  };

  filter.addEventListener('input', () => {
    note.textContent = '';
    paint();
  });

  void reload();
  return page;
}

/** Bytes as whole megabytes — a voice is ~63 MB, so a decimal would only be noise. */
function megabytes(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
