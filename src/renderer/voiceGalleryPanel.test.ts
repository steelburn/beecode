import assert from 'node:assert/strict';
import test from 'node:test';
import type { MediaVoiceGallery, MediaVoiceOffer } from '../shared/protocol';
import { installFakeDocument, type FakeElement } from './testDom';
import { voiceGalleryCard } from './voiceGalleryPanel';

installFakeDocument();

function offer(over: Partial<MediaVoiceOffer> & { voice: string }): MediaVoiceOffer {
  return {
    name: 'Lessac',
    language: 'English (US)',
    quality: 'medium',
    bytes: 63 * 1024 * 1024,
    installed: false,
    isDefault: false,
    audible: true,
    ...over,
  };
}

/** The card loads its gallery on the next turn, so give the promise a turn to settle. */
async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

test('the gallery lists every voice the service offers, grouped by language', async () => {
  const gallery: MediaVoiceGallery = {
    engine: 'piper',
    voices: [
      offer({ voice: 'en_US-lessac-medium', name: 'Lessac', installed: true, isDefault: true }),
      offer({ voice: 'en_US-kristin-medium', name: 'Kristin' }),
      offer({ voice: 'en_GB-alba-medium', name: 'Alba', language: 'English (GB)', quality: 'low' }),
    ],
  };
  const card = voiceGalleryCard({ voiceGallery: async () => gallery });
  await settle();

  const languages = card.querySelectorAll('.voice-gallery-lang') as unknown as FakeElement[];
  assert.deepEqual(
    languages.map((node) => node.textContent),
    ['English (GB)', 'English (US)'],
  );

  const rows = card.querySelectorAll('.voice-gallery-row') as unknown as FakeElement[];
  assert.equal(rows.length, 3, 'one row per voice, installed or not');

  // An installed voice says so and offers nothing to download; the rest offer Get, which
  // names what it would cost so nobody clicks for a 63 MB surprise.
  const installed = rows[0].textContent;
  assert.match(installed, /Alba/);
  assert.match(installed, /low · 63 MB/);
  const lessac = rows.find((node) => /Lessac/.test(node.textContent));
  assert.match(lessac?.textContent ?? '', /Installed · default/);
  const kristin = rows.find((node) => /Kristin/.test(node.textContent));
  assert.match(kristin?.textContent ?? '', /Get/);

  // Hear is on every row: that is the whole point of the gallery.
  const hear = rows.map((node) =>
    (node.querySelectorAll('.btn') as unknown as FakeElement[]).map((b) => b.textContent),
  );
  assert.ok(hear.every((buttons) => buttons.includes('Hear')));
});

test('a voice that cannot be loaded offers no Hear button and says why', async () => {
  const gallery: MediaVoiceGallery = {
    engine: 'piper',
    voices: [offer({ voice: 'en_US-amy-medium', name: 'Amy', audible: false })],
  };
  const card = voiceGalleryCard({ voiceGallery: async () => gallery });
  await settle();
  const row = (card.querySelectorAll('.voice-gallery-row') as unknown as FakeElement[])[0];
  assert.match(row.textContent, /not loadable/);
  const buttons = row.querySelectorAll('.btn') as unknown as FakeElement[];
  assert.ok(
    !buttons.some((button) => button.textContent === 'Hear'),
    'a voice the engine refuses to load gets no Hear button',
  );
});

test('an engine with no gallery says why instead of showing an empty list', async () => {
  const card = voiceGalleryCard({
    voiceGallery: async () => ({
      engine: '',
      voices: [],
      reason: 'The kokoro pack carries its voices inside one file — pick one from the pack list.',
    }),
  });
  await settle();
  assert.equal((card.querySelectorAll('.voice-gallery-row') as unknown as FakeElement[]).length, 0);
  assert.match(card.textContent, /kokoro pack carries its voices inside one file/);
});
