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
}

/**
 * The Voice Gallery in Settings → Experimental → TTS (docs/voice-mode.md).
 *
 * A file-per-voice engine keeps its voices as separate downloads, so this is the one place
 * where a voice can be heard *before* it is fetched: piper publishes a sample per voice,
 * the service checks it against the pinned digest and hands back the bytes, and the
 * browser plays them through an ordinary blob URL. Get then adds that one voice — its
 * weight file and the config beside it — without re-downloading anything else.
 *
 * A python pack (kokoro) has no gallery: all 54 of its voices arrive in one file and are
 * listed by the pack picker above, which is why the card reports the reason instead of
 * showing an empty list.
 */
export function voiceGalleryCard(cb: VoiceGalleryCallbacks): HTMLElement {
  const list = h('div', { class: 'voice-gallery-rows' });
  const note = h('p', { class: 'sub', text: 'Looking for voices…' });
  const card = h(
    'div',
    { class: 'card voice-gallery' },
    h('h4', { text: 'Voice Gallery' }),
    h('p', {
      class: 'sub',
      text:
        'Every voice piper can speak with. Press Hear to listen to a sample before ' +
        'downloading anything, then Get to add that voice to this machine.',
    }),
    list,
    note,
  );

  let gallery: MediaVoiceGallery | undefined;
  /** The sample per voice, as a blob URL — one fetch per voice, kept until reload. */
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
    if (!cb.voiceInstall) return;
    busy.add(offer.voice);
    note.textContent = `Downloading ${offer.name} (${megabytes(offer.bytes)})…`;
    paint();
    try {
      const outcome = await cb.voiceInstall(offer.voice);
      note.textContent = outcome.ok
        ? `${offer.name} is ready — pick it above to speak with it.`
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
    // Nothing to hear from a voice the pinned engine would refuse to load, so the row says
    // so and offers no button rather than one that fails.
    const hearButton = offer.audible
      ? h('button', {
          class: 'btn small',
          text: playingVoice === offer.voice ? 'Stop' : 'Hear',
          title: `Play piper's sample for ${offer.name}`,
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
          class: 'btn small',
          text: working ? '…' : 'Get',
          title: `Download ${offer.name} (${megabytes(offer.bytes)})`,
          disabled: working,
          on: { click: () => void get(offer) },
        });
    return h(
      'div',
      { class: 'voice-gallery-row' },
      h(
        'div',
        { class: 'voice-gallery-what' },
        h('span', { class: 'voice-gallery-name', text: offer.name }),
        h('span', {
          class: 'voice-gallery-meta',
          text: `${offer.quality} · ${megabytes(offer.bytes)}${offer.audible ? '' : ' · not loadable'}`,
        }),
      ),
      ...(hearButton ? [hearButton] : []),
      getButton,
    );
  };

  const paint = (): void => {
    const voices = gallery?.voices ?? [];
    if (voices.length === 0) {
      clear(list);
      list.hidden = true;
      if (!note.textContent || note.textContent === 'Looking for voices…') {
        note.textContent = gallery?.reason ?? 'No voices to list.';
      }
      return;
    }
    list.hidden = false;
    clear(list);
    // Grouped by language: 18 rows read as a list when the languages are headings, and as
    // a wall of names when they are not.
    const languages = [...new Set(voices.map((offer) => offer.language))].sort();
    for (const language of languages) {
      list.append(h('div', { class: 'voice-gallery-lang', text: language }));
      for (const offer of voices.filter((voice) => voice.language === language)) {
        list.append(row(offer));
      }
    }
  };

  const reload = async (): Promise<void> => {
    if (!cb.voiceGallery) return;
    try {
      gallery = await cb.voiceGallery();
      note.textContent = gallery.voices.length ? '' : gallery.reason ?? 'No voices to list.';
    } catch (error) {
      note.textContent = `Could not list the voices: ${errorText(error)}`;
    }
    paint();
  };

  void reload();
  return card;
}

/** Bytes as whole megabytes — a voice is ~63 MB, so a decimal would only be noise. */
function megabytes(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
