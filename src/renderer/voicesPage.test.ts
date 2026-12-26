import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  MediaToolchainInstallResult,
  MediaVoiceGallery,
  MediaVoiceOffer,
  MediaVoicePreviewResult,
} from '../shared/protocol';
import { FakeElement, installFakeDocument } from './testDom';
import { TIER_LEGEND, TIER_TOOLTIP, kilohertz, voiceGalleryPage } from './voicesPage';

installFakeDocument();

type ClickHandler = (event: unknown) => void;

/**
 * The fake DOM records the event *types* `h` attaches but not the handlers, so a click
 * cannot be simulated on it. Patching the prototype keeps the handler as well: a test then
 * clicks the way a user does instead of reaching into the module.
 */
const handlers = new WeakMap<FakeElement, Record<string, ClickHandler>>();
const proto = FakeElement.prototype as unknown as {
  addEventListener(type: string, handler?: ClickHandler): void;
};
proto.addEventListener = function (this: FakeElement, type: string, handler?: ClickHandler): void {
  this.listeners.push(type);
  if (!handler) return;
  const map = handlers.get(this) ?? {};
  map[type] = handler;
  handlers.set(this, map);
};

function click(node: FakeElement): void {
  handlers.get(node)?.click?.({});
}

function as<T>(node: unknown): T {
  assert.ok(node, 'expected an element');
  return node as T;
}

/** A stand-in for `new Audio(url)`: enough of it to see what was asked to play, and to stop. */
class FakeAudio {
  static created: FakeAudio[] = [];
  listeners: Record<string, () => void> = {};
  played = 0;
  paused = false;
  constructor(public src: string) {
    FakeAudio.created.push(this);
  }
  addEventListener(type: string, handler: () => void): void {
    this.listeners[type] = handler;
  }
  play(): Promise<void> {
    this.played += 1;
    return Promise.resolve();
  }
  pause(): void {
    this.paused = true;
  }
}

/** The page loads its gallery on creation, so give the promise a few turns to settle. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) await Promise.resolve();
}

function offer(over: Partial<MediaVoiceOffer> & { voice: string }): MediaVoiceOffer {
  return {
    name: 'Lessac',
    language: 'English (US)',
    quality: 'medium',
    sampleRate: 22050,
    bytes: 63 * 1024 * 1024,
    installed: false,
    isDefault: false,
    audible: true,
    ...over,
  };
}

function install(over: Partial<MediaToolchainInstallResult> = {}): MediaToolchainInstallResult {
  return { id: 'piper', ok: true, files: 2, verified: true, ...over };
}

const SAMPLE: MediaVoicePreviewResult = {
  audioBase64: Buffer.from('ID3-sample').toString('base64'),
  mime: 'audio/mpeg',
  voice: 'en_US-lessac-medium',
  cached: false,
};

const GALLERY: MediaVoiceGallery = {
  engine: 'piper',
  voices: [
    offer({ voice: 'en_US-lessac-medium', name: 'Lessac', installed: true, isDefault: true }),
    offer({ voice: 'en_US-kristin-medium', name: 'Kristin', language: 'German (DE)' }),
    offer({ voice: 'en_GB-alba-medium', name: 'Alba', language: 'English (GB)', quality: 'low' }),
  ],
};

function rows(page: HTMLElement): FakeElement[] {
  return page.querySelectorAll('.voice-gallery-row') as unknown as FakeElement[];
}

test('the page lists every voice piper can speak, grouped by language', async () => {
  const page = voiceGalleryPage({ voiceGallery: async () => GALLERY });
  await settle();

  const headings = page.querySelectorAll('.voice-gallery-lang') as unknown as FakeElement[];
  assert.deepEqual(
    headings.map((node) => (node.children[0] as unknown as FakeElement).textContent),
    ['English (US)', 'German (DE)', 'English (GB)'],
    'a heading per language, in the order the catalogue lists them',
  );
  assert.deepEqual(
    headings.map((node) => node.textContent),
    ['English (US)1', 'German (DE)1', 'English (GB)1'],
    'each heading counts the voices under it',
  );
  assert.equal(rows(page).length, 3, 'one row per voice, installed or not');
  assert.match(
    page.querySelector('.voice-gallery-count')?.textContent ?? '',
    /3 voices · 3 languages · 1 installed/,
  );
  const alba = rows(page)[2];
  assert.equal(alba?.querySelector('.voice-gallery-tag')?.textContent, 'low', 'the quality is a tag');
  assert.equal(
    alba?.querySelector('.voice-gallery-meta')?.textContent,
    '~63 MB · en_GB-alba-medium',
    'the size and the voice id sit on one dim line',
  );
  assert.doesNotMatch(page.textContent, /Looking for voices/, 'the loading placeholder is gone');
});

test('an installed voice says so — the default is called out — and offers Use', async () => {
  const picked: string[] = [];
  const page = voiceGalleryPage({
    voiceGallery: async () => GALLERY,
    voicePick: (voice) => picked.push(voice),
  });
  await settle();

  const [lessac, kristin] = rows(page);
  assert.equal(lessac?.querySelector('.voice-gallery-have')?.textContent, 'Installed');
  assert.equal(
    lessac?.querySelector('.voice-gallery-tag-default')?.textContent,
    'default',
    'the pack’s default voice is marked beside its name',
  );
  assert.equal(kristin?.querySelector('.voice-gallery-tag-default'), null);
  assert.equal(kristin?.querySelector('.voice-gallery-have'), null);
  assert.equal(kristin?.querySelector('.voice-gallery-get')?.textContent, 'Get');

  click(as<FakeElement>(lessac?.querySelector('.voice-gallery-use')));
  assert.deepEqual(picked, ['en_US-lessac-medium']);
  assert.match(page.textContent, /Lessac is now the voice the composer speaks with/);
});

test('Hear plays piper’s own sample for that voice, without downloading the voice', async () => {
  const asked: string[] = [];
  const installed: string[] = [];
  const scope = globalThis as unknown as { Audio?: unknown };
  const previous = scope.Audio;
  scope.Audio = FakeAudio;
  FakeAudio.created = [];
  try {
    const page = voiceGalleryPage({
      voiceGallery: async () => GALLERY,
      voicePreview: async (voice) => {
        asked.push(voice);
        return SAMPLE;
      },
      voiceInstall: async (voice) => {
        installed.push(voice);
        return install();
      },
    });
    await settle();

    click(as<FakeElement>(rows(page)[1]?.querySelector('.voice-gallery-hear')));
    await settle();

    assert.deepEqual(asked, ['en_US-kristin-medium'], 'the sample is fetched for the row clicked');
    assert.deepEqual(installed, [], 'hearing a voice never fetches its weights');
    const audio = FakeAudio.created.at(-1);
    assert.ok(audio, 'an audio element was created');
    assert.match(audio.src, /^blob:/);
    assert.equal(audio.played, 1);
    assert.match(page.textContent, /Playing Kristin/);

    // The same click again stops the clip rather than starting a second one.
    click(as<FakeElement>(rows(page)[1]?.querySelector('.voice-gallery-hear')));
    await settle();
    assert.equal(audio.paused, true);
    assert.equal(FakeAudio.created.length, 1, 'no second clip: the cached sample is reused');
    assert.deepEqual(asked, ['en_US-kristin-medium'], 'and it is not fetched twice');
  } finally {
    scope.Audio = previous;
  }
});

test('Get downloads that one voice, then repaints the list from the service', async () => {
  const asked: string[] = [];
  let galleries = 0;
  const page = voiceGalleryPage({
    voiceGallery: async () => {
      galleries += 1;
      return galleries === 1
        ? GALLERY
        : {
            engine: 'piper',
            voices: GALLERY.voices.map((voice) =>
              voice.voice === 'en_US-kristin-medium' ? { ...voice, installed: true } : voice,
            ),
          };
    },
    voiceInstall: async (voice) => {
      asked.push(voice);
      return install();
    },
  });
  await settle();

  click(as<FakeElement>(rows(page)[1]?.querySelector('.voice-gallery-get')));
  await settle();

  assert.deepEqual(asked, ['en_US-kristin-medium'], 'only the clicked voice is fetched');
  assert.equal(galleries, 2, 'the list is reloaded, so the row flips to Installed');
  const after = rows(page);
  assert.equal(after[1]?.querySelector('.voice-gallery-have')?.textContent, 'Installed');
  assert.equal(after[1]?.querySelector('.voice-gallery-get'), null);
  assert.match(page.textContent, /Kristin is installed/);
});

test('an ok download that leaves the voice off disk is not reported as installed', async () => {
  // The service once answered ok with zero files fetched, and the page repeated it as
  // "installed" — the row stayed Get and the picker never gained the voice.
  const page = voiceGalleryPage({
    voiceGallery: async () => GALLERY,
    voiceInstall: async () => install(),
  });
  await settle();

  click(as<FakeElement>(rows(page)[1]?.querySelector('.voice-gallery-get')));
  await settle();

  assert.doesNotMatch(page.textContent, /is installed/);
  assert.match(page.textContent, /Kristin did not install — nothing was written to the toolchain\./);
  assert.equal(rows(page)[1]?.querySelector('.voice-gallery-have'), null, 'the row stays a Get');
});

test('a voice the pinned engine would refuse offers nothing to hear and says why', async () => {
  const gallery: MediaVoiceGallery = {
    engine: 'piper',
    voices: [offer({ voice: 'en_US-amy-medium', name: 'Amy', audible: false })],
  };
  const page = voiceGalleryPage({ voiceGallery: async () => gallery });
  await settle();

  const row = rows(page)[0];
  assert.equal(row?.querySelector('.voice-gallery-hear'), null);
  assert.match(row?.textContent ?? '', /not loadable/);
});

test('an engine with no gallery says why instead of showing an empty list', async () => {
  const page = voiceGalleryPage({
    voiceGallery: async () => ({
      engine: '',
      voices: [],
      reason: 'The kokoro pack carries its voices inside one file.',
    }),
  });
  await settle();

  assert.equal(rows(page).length, 0);
  assert.match(page.textContent, /kokoro pack carries its voices inside one file/);
});

test('the filter narrows the rows by name, language or voice id', async () => {
  const page = voiceGalleryPage({ voiceGallery: async () => GALLERY });
  await settle();

  const filter = page.querySelector('.voice-gallery-filter') as unknown as FakeElement & {
    value: string;
  };
  filter.value = 'gb';
  handlers.get(filter)?.input?.({});
  assert.equal(rows(page).length, 1);
  assert.match(rows(page)[0]?.textContent ?? '', /Alba/);

  filter.value = 'zzz';
  handlers.get(filter)?.input?.({});
  assert.match(page.textContent, /No voice matches/);
});

test('a gallery that cannot be read is reported, not shown as an empty list', async () => {
  const page = voiceGalleryPage({
    voiceGallery: async () => {
      throw new Error('the media service is not running');
    },
  });
  await settle();

  assert.match(page.textContent, /Could not read/);
  assert.match(page.textContent, /the media service is not running/);
});

test('a failed download is reported and the row stays actionable', async () => {
  const page = voiceGalleryPage({
    voiceGallery: async () => GALLERY,
    voiceInstall: async () => install({ ok: false, error: 'the digest does not match' }),
  });
  await settle();

  click(as<FakeElement>(rows(page)[1]?.querySelector('.voice-gallery-get')));
  await settle();

  assert.match(page.textContent, /Could not install Kristin: the digest does not match/);
  assert.ok(rows(page)[1]?.querySelector('.voice-gallery-get'), 'Get is offered again');
});

test('Use is disabled on the voice already in use', async () => {
  const page = voiceGalleryPage({
    voiceGallery: async () => GALLERY,
    voicePick: () => undefined,
    voiceInUse: () => 'en_US-lessac-medium',
  });
  await settle();

  const use = as<FakeElement>(rows(page)[0]?.querySelector('.voice-gallery-use'));
  assert.equal(use.textContent, 'In use');
  assert.equal(use.getAttribute('disabled'), 'true');
});

test('a host without the callbacks still renders, with fewer buttons', async () => {
  const page = voiceGalleryPage({ voiceGallery: async () => GALLERY });
  await settle();

  assert.equal(rows(page)[0]?.querySelector('.voice-gallery-use'), null, 'no Use without a picker');
  assert.doesNotThrow(() =>
    click(as<FakeElement>(rows(page)[1]?.querySelector('.voice-gallery-get'))),
  );
});

test('the filter has a clear button, and the count says how many voices it kept', async () => {
  const page = voiceGalleryPage({ voiceGallery: async () => GALLERY });
  await settle();
  const filter = as<FakeElement>(page.querySelector('.voice-gallery-filter'));
  const clear = as<FakeElement>(page.querySelector('.voice-gallery-clear'));
  assert.equal(clear.hidden, true, 'nothing to clear before anything is typed');

  filter.value = 'german';
  handlers.get(filter)?.input?.({});
  assert.equal(clear.hidden, false, 'the clear button appears with the text');
  assert.match(page.querySelector('.voice-gallery-count')?.textContent ?? '', /1 shown/);
  assert.equal(rows(page).length, 1);

  click(clear);
  assert.equal(filter.value, '', 'the filter is emptied');
  assert.equal(clear.hidden, true);
  assert.equal(rows(page).length, 3, 'every voice is back');
  assert.doesNotMatch(page.querySelector('.voice-gallery-count')?.textContent ?? '', /shown/);
});

test('the voices sit in one card per language, each heading counting its own', async () => {
  const page = voiceGalleryPage({ voiceGallery: async () => GALLERY });
  await settle();

  assert.equal(page.querySelectorAll('.voice-gallery-group').length, 3, 'one card per language');
  const counts = page.querySelectorAll('.voice-gallery-lang-count') as unknown as FakeElement[];
  assert.deepEqual(counts.map((node) => node.textContent), ['1', '1', '1']);
});

test('the auditioned row marks itself and its button says Stop', async () => {
  const scope = globalThis as unknown as { Audio: unknown };
  const was = scope.Audio;
  scope.Audio = FakeAudio;
  FakeAudio.created = [];
  try {
    const page = voiceGalleryPage({
      voiceGallery: async () => GALLERY,
      voicePreview: async () => SAMPLE,
    });
    await settle();

    click(as<FakeElement>(rows(page)[1]?.querySelector('.voice-gallery-hear')));
    await settle();

    const playing = as<FakeElement>(page.querySelector('.voice-gallery-row.playing'));
    assert.equal(playing.querySelector('.voice-gallery-hear')?.textContent, 'Stop');
    assert.equal(rows(page)[0]?.className.includes('playing'), false, 'only the one row');
  } finally {
    scope.Audio = was;
  }
});

test('pressing Hear restates the row where it stands, without rebuilding the list', async () => {
  const scope = globalThis as unknown as { Audio?: unknown };
  const was = scope.Audio;
  scope.Audio = FakeAudio;
  FakeAudio.created = [];
  try {
    const page = voiceGalleryPage({
      voiceGallery: async () => GALLERY,
      voicePreview: async () => SAMPLE,
    });
    await settle();

    const list = as<FakeElement>(page.querySelector(".voice-gallery-rows"));
    const groupBefore = list.children[0];
    const rowBefore = rows(page)[1];
    const hearBefore = as<FakeElement>(rowBefore?.querySelector(".voice-gallery-hear"));

    click(hearBefore);
    await settle();

    // The same nodes, restated: a rebuild under the reader is what threw their scroll
    // offset up the catalogue, and 77 rows are a long way to scroll back.
    assert.equal(rows(page)[1], rowBefore, "the row itself is the one that was there");
    assert.equal(
      as<FakeElement>(rowBefore?.querySelector(".voice-gallery-hear")),
      hearBefore,
      "and so is the button they pressed",
    );
    assert.equal(as<FakeElement>(page.querySelector(".voice-gallery-rows")).children[0], groupBefore);
    assert.equal(rowBefore?.className.includes("playing"), true, "while still wearing the new state");
    assert.match(hearBefore.textContent, /Stop/);
  } finally {
    scope.Audio = was;
  }
});

test('an engine with no gallery shows its reason in the place of the list', async () => {
  const page = voiceGalleryPage({
    voiceGallery: async () => ({
      engine: '',
      voices: [],
      reason: 'The kokoro pack carries its voices inside one file.',
    }),
  });
  await settle();

  assert.equal(as<FakeElement>(page.querySelector('.voice-gallery-rows')).hidden, true);
  assert.equal(as<FakeElement>(page.querySelector('.voice-gallery-empty')).hidden, false);
  assert.match(
    as<FakeElement>(page.querySelector('.voice-gallery-empty-text')).textContent ?? '',
    /kokoro pack carries its voices inside one file/,
  );
});


test('the header carries a one-line legend for the tiers, with the detail in its tooltip', async () => {
  const page = voiceGalleryPage({ voiceGallery: async () => GALLERY });
  await settle();

  const legend = as<FakeElement>(page.querySelector('.voice-gallery-legend'));
  assert.deepEqual(
    (legend.querySelectorAll('.voice-gallery-legend-tier') as unknown as FakeElement[]).map(
      (node) => node.textContent,
    ),
    ['x_low', 'low', 'medium', 'high'],
    'the four tiers a row can wear',
  );
  assert.equal(legend.title, TIER_TOOLTIP, 'the line carries the explanation as a tooltip');
  assert.match(TIER_TOOLTIP, /16 kHz/, 'the tooltip names the usual rate per tier');
  assert.match(TIER_TOOLTIP, /22\.05 kHz/);
  assert.match(TIER_TOOLTIP, /fr_FR-tom-medium/, 'and admits the voices that break the rule');
  assert.equal(
    as<FakeElement>(legend.querySelector('.voice-gallery-legend-note')).textContent,
    TIER_LEGEND,
  );
  assert.match(TIER_LEGEND, /kHz is the rate that voice speaks at/, 'the kHz chip is explained too');
  assert.ok(
    as<FakeElement>(page.querySelector('.voice-gallery-head')).children.includes(legend),
    'the legend sits in the fixed header, not in the scrolling list',
  );
});

test('each row wears the rate its voice speaks at, as its own chip', async () => {
  const page = voiceGalleryPage({
    voiceGallery: async () => ({
      engine: 'piper',
      voices: [
        offer({ voice: 'en_US-lessac-medium', name: 'Lessac', sampleRate: 22050 }),
        offer({
          voice: 'en_GB-alan-low',
          name: 'Alan',
          language: 'English (GB)',
          quality: 'low',
          sampleRate: 16000,
        }),
        offer({
          voice: 'fr_FR-tom-medium',
          name: 'Tom',
          language: 'French (FR)',
          sampleRate: 44100,
        }),
      ],
    }),
  });
  await settle();

  const chips = rows(page).map((row) =>
    as<FakeElement>(row.querySelector('.voice-gallery-tag-rate')));
  assert.deepEqual(
    chips.map((chip) => chip.textContent),
    ['22.05 kHz', '16 kHz', '44.1 kHz'],
    'the rate from the voice config, not a guess from the tier',
  );
  assert.equal(chips[2]?.title, 'Synthesises at 44100 Hz');
  // The tier keeps its own chip: a medium voice can be 22.05 kHz or 44.1 kHz, and an
  // x_low one 16 kHz or 22.05 kHz — which is the whole reason the rate is shown.
  assert.deepEqual(
    rows(page).map((row) => as<FakeElement>(row.querySelector('.voice-gallery-tag')).textContent),
    ['medium', 'low', 'medium'],
  );
});

test('kilohertz trims the number it prints', () => {
  assert.equal(kilohertz(16000), '16 kHz');
  assert.equal(kilohertz(22050), '22.05 kHz');
  assert.equal(kilohertz(44100), '44.1 kHz');
  assert.equal(kilohertz(24000), '24 kHz');
});
