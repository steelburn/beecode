import assert from 'node:assert/strict';
import test from 'node:test';
import type { TranscriptEntry } from '../shared/protocol';
import { buildToolResultCard, toolEntryHasMedia } from './toolCard';

/**
 * The card a tool result renders as, exercised end to end: a `media_image` result in, a
 * preview in the card out.
 *
 * `buildToolResultCard` builds real elements through `h`, which needs a `document`. This is
 * as much of one as the card touches — tags, children, attributes and the four properties
 * `h` assigns. Not a browser and not meant to be: the assertions are about *what the card
 * was given*, which is the wiring that can silently break. Everything after the fake
 * document below runs through `h` for real, so the preview the card holds is the preview
 * `toolMediaHtml` built.
 */
interface FakeElement {
  tagName: string;
  className: string;
  textContent: string;
  innerHTML: string;
  open: boolean;
  dataset: Record<string, string>;
  attributes: Record<string, string>;
  children: Array<FakeElement | { text: string }>;
  setAttribute(name: string, value: string): void;
  addEventListener(): void;
  append(child: FakeElement | { text: string }): void;
}

function fakeElement(tag: string): FakeElement {
  const el: FakeElement = {
    tagName: tag.toUpperCase(),
    className: '',
    textContent: '',
    innerHTML: '',
    open: false,
    dataset: {},
    attributes: {},
    children: [],
    setAttribute(name, value) {
      el.attributes[name] = value;
    },
    addEventListener() {
      // the card attaches no listeners; nothing to record
    },
    append(child) {
      el.children.push(child);
    },
  };
  return el;
}

(globalThis as unknown as { document: unknown }).document = {
  createElement: (tag: string) => fakeElement(tag),
  createTextNode: (text: string) => ({ text }),
};

const imageResult = JSON.stringify({
  file: 'D:\\Brainstorming-Workspace\\cat-chicken-cosplay.png',
  bytes: 102400,
  model: 'gpt-image-1',
});

function entryOf(overrides: Partial<TranscriptEntry> = {}): TranscriptEntry {
  return {
    id: 'tool_1',
    role: 'tool',
    text: '',
    at: new Date().toISOString(),
    toolName: 'media_image',
    toolResult: imageResult,
    ...overrides,
  } as TranscriptEntry;
}

function childOf(el: FakeElement, className: string): FakeElement | undefined {
  return el.children.find(
    (child): child is FakeElement => 'className' in child && child.className === className,
  );
}

test('a media_image result renders the picture in the card, and opens the card for it', () => {
  const card = buildToolResultCard(entryOf()) as unknown as FakeElement;

  assert.equal(card.tagName, 'DETAILS');
  assert.equal(card.className, 'tool-card');
  assert.equal(card.dataset.entryId, 'tool_1');
  assert.equal(card.open, true, 'a card holding a preview must not hide it behind a click');

  const summary = childOf(card, '') ?? (card.children[0] as FakeElement);
  assert.equal(summary.tagName, 'SUMMARY');

  const tbody = card.children[1] as FakeElement;
  assert.equal(tbody.className, 'tbody');

  const preview = childOf(tbody, 'tool-media');
  assert.ok(preview, 'the card must carry the media figure');
  assert.equal(preview.tagName, 'DIV');
  assert.match(preview.innerHTML, /class="media-block media-image tool-media"/);
  assert.match(preview.innerHTML, /<img class="media-img" src="\/file\?path=D%3A%5CBrainstorming-Workspace%5Ccat-chicken-cosplay\.png"/);
  // the result itself stays underneath, so the path is still readable
  const result = tbody.children[2] as FakeElement;
  assert.equal(result.tagName, 'PRE');
  assert.match(result.textContent, /cat-chicken-cosplay\.png/);
});

test('a generated clip and a recording get their players, not an <img>', () => {
  const video = buildToolResultCard(
    entryOf({ toolName: 'media_video', toolResult: JSON.stringify({ file: 'C:\\out\\take.mp4', bytes: 2_097_152 }) }),
  ) as unknown as FakeElement;
  const videoPreview = childOf(video.children[1] as FakeElement, 'tool-media');
  assert.match(videoPreview?.innerHTML ?? '', /<video class="media-player" src="\/file\?path=C%3A%5Cout%5Ctake\.mp4"/);

  const audio = buildToolResultCard(
    entryOf({ toolName: 'media_speak', toolResult: JSON.stringify({ file: '/tmp/line.mp3' }) }),
  ) as unknown as FakeElement;
  const audioPreview = childOf(audio.children[1] as FakeElement, 'tool-media');
  assert.match(audioPreview?.innerHTML ?? '', /<audio class="media-player" src="\/file\?path=%2Ftmp%2Fline\.mp3"/);
});

test('a result naming no media file leaves the card as it was', () => {
  const card = buildToolResultCard(
    entryOf({ toolName: 'read_file', toolResult: JSON.stringify({ file: 'C:\\out\\notes.txt' }) }),
  ) as unknown as FakeElement;

  assert.equal(card.open, false);
  assert.equal(childOf(card.children[1] as FakeElement, 'tool-media'), undefined);
  const tbody = card.children[1] as FakeElement;
  assert.equal(tbody.children.length, 2, 'label + result, no preview in between');
  assert.equal((tbody.children[1] as FakeElement).textContent.includes('notes.txt'), true);
});

test('the detailed chat verbosity opens a card that carries no preview', () => {
  const card = buildToolResultCard(
    entryOf({ toolName: 'read_file', toolResult: JSON.stringify({ file: 'C:\\out\\notes.txt' }) }),
    'detailed',
  ) as unknown as FakeElement;

  assert.equal(card.open, true, 'detailed means the arguments and result are in the flow');
});

test('the normal chat verbosity leaves a card without a preview closed', () => {
  const card = buildToolResultCard(
    entryOf({ toolName: 'read_file', toolResult: JSON.stringify({ file: 'C:\\out\\notes.txt' }) }),
    'normal',
  ) as unknown as FakeElement;

  assert.equal(card.open, false);
});

test('a failed media tool shows its arguments and no preview', () => {
  const card = buildToolResultCard(
    entryOf({ failed: true, toolArgs: { prompt: 'a cat as a chicken' } }),
  ) as unknown as FakeElement;

  assert.equal(card.className, 'tool-card failed');
  assert.equal(card.open, false);
  const tbody = card.children[1] as FakeElement;
  assert.equal(childOf(tbody, 'tool-media'), undefined, 'an error card previews nothing');
  assert.match((tbody.children[1] as FakeElement).textContent, /a cat as a chicken/);
});

test('a quiet chat keeps the media card and shows its preview open', () => {
  const card = buildToolResultCard(entryOf(), 'quiet') as unknown as FakeElement;

  assert.equal(card.open, true, 'the preview is the answer, so quiet opens the card for it');
  const tbody = card.children[1] as FakeElement;
  assert.ok(childOf(tbody, 'tool-media'), 'quiet does not swallow what the tool just made');
  assert.equal(tbody.children.length, 1, 'quiet shows the preview, not the JSON receipt behind it');
});

test('toolEntryHasMedia picks the entries quiet must keep', () => {
  assert.equal(toolEntryHasMedia(entryOf()), true);
  assert.equal(
    toolEntryHasMedia(entryOf({ toolName: 'read_file', toolResult: JSON.stringify({ file: '/tmp/notes.txt' }) })),
    false,
    'a result naming no media file keeps no card in a quiet chat',
  );
  assert.equal(toolEntryHasMedia(entryOf({ failed: true })), false, 'a failed call previews nothing');
});
