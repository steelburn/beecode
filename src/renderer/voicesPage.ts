/**
 * The Voice Gallery page (docs/voice-mode.md).
 *
 * piper speaks with one voice file at a time, so its voices are downloads like any other
 * weight — and picking one from a bare list of names is guesswork. This page is where a
 * voice can be heard *before* it is fetched: piper publishes a sample per voice, the service
 * checks it against the pinned digest and hands back the bytes, and the page plays them
 * through an ordinary blob URL. Get then adds that one voice — its weight file and the
 * `.onnx.json` beside it — and Use makes it the voice replies are spoken in.
 *
 * Laid out like the Skills & MCP gallery: a header that stays put so the filter is always in
 * reach while the catalogue scrolls under it, a card per language with a heading that counts
 * its voices, and one row per voice carrying its quality, its size and the verbs that apply
 * to it. A voice the pinned engine would refuse to load is listed, flagged and given no Hear
 * button; a python pack that keeps its voices inside one file — kokoro — or a hosted provider
 * has no local voices at all, and the page says so rather than showing an empty list.
 */
import type {
  MediaToolchainInstallResult,
  MediaVoiceGallery,
  MediaVoiceOffer,
  MediaVoicePreviewResult,
} from '../shared/protocol';
import { clear, h, svgIcon } from './dom';

/** What the Voice Gallery needs from the host, all of it one RPC away. */
export interface VoiceGalleryCallbacks {
  voiceGallery?(): Promise<MediaVoiceGallery>;
  voicePreview?(voice: string): Promise<MediaVoicePreviewResult>;
  voiceInstall?(voice: string): Promise<MediaToolchainInstallResult>;
  voicePick?(voice: string): void;
  /** The voice the composer speaks with right now, so the row can say so. */
  voiceInUse?(): string | undefined;
}

/* The crest and the topbar button draw the same waveform, so the page a click opens is
   recognisable from the button that opened it. */
const WAVE_GLYPH = {
  paths: ['M4 10V14', 'M8 7V17', 'M12 4.5V19.5', 'M16 7.5V16.5', 'M20 10V14'],
};
const PLAY_GLYPH = { paths: ['M9 6.6 17.4 12 9 17.4Z'] };
const STOP_GLYPH = { paths: ['M8 8H16V16H8Z'] };
const CHECK_GLYPH = { paths: ['M6.8 12.4 10.2 15.8 17.2 8.2'] };
const SEARCH_GLYPH = {
  paths: ['M10.8 4.8a6 6 0 1 0 0 12 6 6 0 0 0 0-12Z', 'M15.2 15.2 19.4 19.4'],
};

/** The one-line legend under the header, and the tooltip behind it. */
export const TIER_LEGEND = 'kHz is the rate that voice speaks at · higher tier sounds fuller, lower tier is faster';
export const TIER_TOOLTIP =
  'A voice is a trained checkpoint. x_low and low are small (20–67 MB) and usually 16 kHz — quickest to synthesise, thinner and more robotic. medium and high are larger (60–130 MB) and usually 22.05 kHz, with fuller prosody and more CPU per sentence. Not every speaker ships in every tier, and a few depart from the rule (fr_FR-tom-medium speaks at 44.1 kHz, es_MX-ald-x_low at 22.05 kHz), so the kHz chip on a row is that voice’s own rate rather than the tier’s.';
const TIERS = ["x_low", "low", "medium", "high"];

export function voiceGalleryPage(cb: VoiceGalleryCallbacks): HTMLElement {
  const list = h('div', { class: 'voice-gallery-rows', hidden: true });
  const note = h('p', { class: 'sub voice-gallery-note', text: 'Looking for voices…' });
  const count = h('span', { class: 'voice-gallery-count' });
  const filter = h('input', {
    class: 'voice-gallery-filter',
    type: 'search',
    placeholder: 'Filter by name or language',
    'aria-label': 'Filter the voices by name or language',
  });
  const clearFilter = h('button', {
    class: 'voice-gallery-clear',
    type: 'button',
    text: '×',
    title: 'Clear the filter',
    'aria-label': 'Clear the filter',
    hidden: true,
  });
  const emptyText = h('p', { class: 'voice-gallery-empty-text' });
  const empty = h(
    'div',
    { class: 'voice-gallery-empty', hidden: true },
    h('span', { class: 'voice-gallery-empty-crest' }, svgIcon(WAVE_GLYPH)),
    emptyText,
  );
  const legend = h(
    'p',
    { class: 'voice-gallery-legend', title: TIER_TOOLTIP },
    h('span', { class: 'voice-gallery-legend-label', text: 'Tiers' }),
    ...TIERS.map((tier) =>
      h('span', { class: 'voice-gallery-legend-tier', text: tier, title: TIER_TOOLTIP }),
    ),
    h('span', { class: 'voice-gallery-legend-note', text: TIER_LEGEND }),
  );
  const page = h(
    'div',
    { class: 'voice-gallery-page' },
    h(
      'header',
      { class: 'voice-gallery-head' },
      h(
        'div',
        { class: 'voice-gallery-brand' },
        h('span', { class: 'voice-gallery-crest' }, svgIcon(WAVE_GLYPH)),
        h(
          'div',
          { class: 'voice-gallery-headings' },
          h('h2', { class: 'voice-gallery-title', text: 'Voice Gallery' }),
          h('p', {
            class: 'sub voice-gallery-lede',
            text:
              'Hear a voice before you download it. Get adds it to this machine; Use makes replies ' +
              'speak in it.',
          }),
        ),
      ),
      h(
        'div',
        { class: 'voice-gallery-toolbar' },
        h('div', { class: 'voice-gallery-search' }, svgIcon(SEARCH_GLYPH), filter, clearFilter),
        count,
      ),
      legend,
    ),
    list,
    empty,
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
    let failure = '';
    try {
      const outcome = await cb.voiceInstall(offer.voice);
      if (!outcome.ok) failure = outcome.error ?? 'the download failed';
    } catch (error) {
      failure = errorText(error);
    }
    busy.delete(offer.voice);
    await reload();
    // The reloaded catalogue is the authority on what is on disk: an `ok` that left nothing
    // behind is a failure, and saying "installed" would send the user looking for a voice
    // that is not there.
    const landed = gallery?.voices.some((entry) => entry.voice === offer.voice && entry.installed);
    note.textContent = failure
      ? `Could not install ${offer.name}: ${failure}`
      : landed === true
        ? `${offer.name} is installed — press Use, or pick it in the composer.`
        : `${offer.name} did not install — nothing was written to the toolchain.`;
  };

  const row = (offer: MediaVoiceOffer): HTMLElement => {
    const installed = offer.installed;
    const working = busy.has(offer.voice);
    const inUse = cb.voiceInUse?.() === offer.voice;
    const playingThis = playingVoice === offer.voice;
    // Nothing to hear from a voice the pinned engine would refuse to load, so the row says
    // so and offers no button rather than one that fails.
    const hearButton = offer.audible
      ? h(
          'button',
          {
            class: `btn small voice-gallery-hear${playingThis ? ' playing' : ''}`,
            title: playingThis ? `Stop ${offer.name}` : `Play piper’s sample for ${offer.name}`,
            disabled: working,
            on: { click: () => void hear(offer) },
          },
          svgIcon(playingThis ? STOP_GLYPH : PLAY_GLYPH),
          h('span', { text: playingThis ? 'Stop' : 'Hear' }),
        )
      : null;
    // Installed is a state of the voice, not something to do to it, so it sits beside the
    // name with the other chips and the actions stay verbs.
    const installedTag = installed
      ? h(
          'span',
          { class: 'voice-gallery-have' },
          svgIcon(CHECK_GLYPH),
          h('span', { text: 'Installed' }),
        )
      : null;
    const getButton = installed
      ? null
      : h('button', {
          class: 'btn small voice-gallery-get',
          text: working ? '…' : 'Get',
          title: `Download ${offer.name} (~${megabytes(offer.bytes)})`,
          disabled: working,
          on: { click: () => void get(offer) },
        });
    const useButton =
      installed && cb.voicePick
        ? h('button', {
            class: `btn small voice-gallery-use${inUse ? ' in-use' : ''}`,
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
      {
        class: [
          'voice-gallery-row',
          installed ? 'installed' : '',
          inUse ? 'current' : '',
          playingThis ? 'playing' : '',
          offer.audible ? '' : 'locked',
        ]
          .filter(Boolean)
          .join(' '),
      },
      h(
        'div',
        { class: 'voice-gallery-what' },
        h(
          'span',
          { class: 'voice-gallery-name-row' },
          h('span', { class: 'voice-gallery-name', text: offer.name }),
          h('span', { class: 'voice-gallery-tag', text: offer.quality }),
          h('span', {
            class: 'voice-gallery-tag voice-gallery-tag-rate',
            text: kilohertz(offer.sampleRate),
            title: `Synthesises at ${offer.sampleRate} Hz`,
          }),
          offer.isDefault
            ? h('span', { class: 'voice-gallery-tag voice-gallery-tag-default', text: 'default' })
            : null,
          offer.audible
            ? null
            : h('span', { class: 'voice-gallery-tag voice-gallery-tag-warn', text: 'not loadable' }),
          installedTag,
        ),
        h('span', {
          class: 'voice-gallery-meta',
          text: `~${megabytes(offer.bytes)} · ${offer.voice}`,
        }),
      ),
      h(
        'div',
        { class: 'voice-gallery-actions' },
        ...(hearButton ? [hearButton] : []),
        ...(useButton ? [useButton] : []),
        ...(getButton ? [getButton] : []),
      ),
    );
  };

  const paint = (): void => {
    const voices = gallery?.voices ?? [];
    if (voices.length === 0) {
      clear(list);
      list.hidden = true;
      count.textContent = '';
      // The whole content of the page when there is nothing to list — a pack, an endpoint or
      // a failure — and the reason is the engine's own sentence, not the page's.
      empty.hidden = gallery === undefined;
      if (gallery !== undefined) emptyText.textContent = gallery.reason ?? 'No voices to list.';
      return;
    }
    empty.hidden = true;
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
    if (wanted) count.textContent += ` · ${shown.length} shown`;
    for (const language of [...new Set(shown.map((offer) => offer.language))]) {
      const inLanguage = shown.filter((offer) => offer.language === language);
      list.append(
        h(
          'section',
          { class: 'voice-gallery-group' },
          h(
            'header',
            { class: 'voice-gallery-lang' },
            h('span', { class: 'voice-gallery-lang-name', text: language }),
            h('span', { class: 'voice-gallery-lang-count', text: `${inLanguage.length}` }),
          ),
          ...inLanguage.map(row),
        ),
      );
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
    clearFilter.hidden = filter.value.trim() === '';
    paint();
  });

  clearFilter.addEventListener('click', () => {
    filter.value = '';
    clearFilter.hidden = true;
    note.textContent = '';
    filter.focus?.();
    paint();
  });

  void reload();
  return page;
}

/** Bytes as whole megabytes — a voice is ~63 MB, so a decimal would only be noise. */
function megabytes(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/** `16000` → `16 kHz`, `22050` → `22.05 kHz`, `44100` → `44.1 kHz`. */
export function kilohertz(rate: number): string {
  const kilo = rate / 1000;
  const shown = Number.isInteger(kilo) ? String(kilo) : kilo.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  return `${shown} kHz`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
