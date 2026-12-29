import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { renderMicSettings, stopMicTest } from './micSettings';
import { FakeElement, installFakeDocument } from './testDom';

/**
 * Settings → Voice (`renderMicSettings`) is one `.card` of three rows: the noise-cancellation
 * switch, the sensitivity picker and the microphone test.
 *
 * Two things are pinned here. The shape of the rows: how a picker row differs from a switch row —
 * it carries `tool-switch-picker` instead of borrowing the 16px checkbox gutter, it is a plain
 * `<div>` (a `<label>` around a `<select>` would pop the menu open when the explanation is
 * clicked) and it ties its name to the control with `for` — while `.sub` keeps spanning
 * underneath. And the behaviour of the test row, which is the only part of the card that does
 * something: it records a clip and plays back what the microphone picked up.
 */

installFakeDocument();

const CSS = readFileSync('src/renderer/styles/13-panel.css', 'utf8').replace(/\r\n/g, '\n');
const SOURCE = readFileSync('src/renderer/micSettings.ts', 'utf8').replace(/\r\n/g, '\n');

/* ------------------------------------------------------------ the fake browser */

type Handler = (event: unknown) => void;
const handlers = new WeakMap<FakeElement, Record<string, Handler>>();
const proto = FakeElement.prototype as unknown as {
  addEventListener(type: string, handler?: Handler): void;
};
// The shim records event types only; this keeps the handler so a test can click the button.
proto.addEventListener = function (this: FakeElement, type: string, handler?: Handler): void {
  this.listeners.push(type);
  if (!handler) return;
  const map = handlers.get(this) ?? {};
  map[type] = handler;
  handlers.set(this, map);
};

function click(node: FakeElement): void {
  handlers.get(node)?.click?.({});
}

/** A stand-in for the audio element the clip is played on. */
class FakeAudio {
  static created: FakeAudio[] = [];
  paused = false;
  private readonly listeners = new Map<string, Handler[]>();

  constructor(readonly src: string) {
    FakeAudio.created.push(this);
  }

  play(): Promise<void> {
    this.paused = false;
    return Promise.resolve();
  }

  pause(): void {
    this.paused = true;
  }

  addEventListener(type: string, handler: Handler): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), handler]);
  }

  fire(type: string): void {
    for (const handler of this.listeners.get(type) ?? []) handler({});
  }
}

/** A stand-in for MediaRecorder: one chunk of audio, handed over when the capture stops. */
class FakeRecorder extends EventTarget {
  static isTypeSupported(): boolean {
    return true;
  }
  state: 'inactive' | 'recording' = 'inactive';
  mimeType = 'audio/webm;codecs=opus';

  start(): void {
    this.state = 'recording';
  }

  stop(): void {
    this.state = 'inactive';
    this.dispatchEvent(Object.assign(new Event('dataavailable'), { data: new Blob(['clip']) }));
    this.dispatchEvent(new Event('stop'));
  }
}

/** Let the capture's promises settle. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Put a microphone, a recorder, an audio element and object URLs in front of the card, so a test
 * can click the row and watch a clip go out and come back.
 */
function setUpBrowser(): { urls: string[]; revoked: string[]; restore: () => void } {
  const scope = globalThis as unknown as { Audio?: unknown; MediaRecorder?: unknown };
  const audio = scope.Audio;
  const recorder = scope.MediaRecorder;
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const realCreate = URL.createObjectURL;
  const realRevoke = URL.revokeObjectURL;
  const urls: string[] = [];
  const revoked: string[] = [];
  FakeAudio.created = [];
  stopMicTest();

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => ({ getTracks: () => [{ stop: () => undefined }] }),
      },
    },
  });
  scope.MediaRecorder = FakeRecorder;
  scope.Audio = FakeAudio;
  URL.createObjectURL = () => {
    const url = `blob:mic-test/${urls.length + 1}`;
    urls.push(url);
    return url;
  };
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url);
  };

  return {
    urls,
    revoked,
    restore: () => {
      stopMicTest();
      scope.Audio = audio;
      scope.MediaRecorder = recorder;
      if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator);
      URL.createObjectURL = realCreate;
      URL.revokeObjectURL = realRevoke;
    },
  };
}

interface Card {
  host: FakeElement;
  button: FakeElement;
  status: FakeElement;
}

/** Paint the card into a fresh host and find the two controls the test row is made of. */
function paintCard(): Card {
  const host = new FakeElement('div');
  renderMicSettings(host as unknown as HTMLElement);
  const button = host.querySelectorAll('button')[0];
  assert.ok(button, 'the card carries a test button');
  const paragraphs = host.querySelectorAll('p');
  const status = paragraphs[paragraphs.length - 1];
  assert.ok(status, 'and a status line under the rows');
  return { host, button, status };
}

/** Click the test button once to record and again to end the capture, so the clip plays. */
async function recordAndPlay(card: Card): Promise<FakeAudio> {
  click(card.button);
  click(card.button);
  await settle();
  const audio = FakeAudio.created[FakeAudio.created.length - 1];
  assert.ok(audio, 'the clip reached an audio element');
  return audio;
}

/* --------------------------------------------------------------- the row shapes */

test('the picker row gets its own grid instead of the 16px checkbox gutter', () => {
  assert.match(
    CSS,
    /\.card \.tool-switch\.tool-switch-picker\s*\{[^}]*grid-template-columns:\s*auto 1fr;/,
  );
  assert.match(
    CSS,
    /\.card \.tool-switch\.tool-switch-picker \.tool-switch-name\s*\{[^}]*grid-column:\s*1;/,
  );
  assert.match(
    CSS,
    /\.card \.tool-switch\.tool-switch-picker select\s*\{[^}]*grid-column:\s*2;[^}]*width:\s*auto;/,
  );
  // The microphone-test button is the second control to sit in that column.
  assert.match(
    CSS,
    /\.card \.tool-switch\.tool-switch-picker button\s*\{[^}]*grid-column:\s*2;[^}]*width:\s*auto;/,
  );
});

test('the picker row keeps the separator the switch row has, without the pointer cursor', () => {
  assert.match(
    CSS,
    /\.card \.tool-switch\.tool-switch-picker\s*\{[^}]*cursor:\s*default;[^}]*border-top:\s*1px solid var\(--line\);/,
  );
});

test('the explanation still runs under both columns of the picker row', () => {
  assert.match(CSS, /\.card \.tool-switch \.sub\s*\{[^}]*grid-column:\s*2 \/ -1;/);
});

test('the picker row drops the label wrapper and ties its name to the control', () => {
  assert.match(SOURCE, /picker \? 'div' : 'label'/);
  assert.match(SOURCE, /htmlFor: picker \? control\.id : undefined/);
});

test('the picker rows take the picker layout and the noise switch keeps the checkbox one', () => {
  assert.match(SOURCE, /row\(\s*sensitivity,\s*'Sensitivity',[\s\S]*?'picker',\s*\)/);
  assert.match(SOURCE, /row\(\s*testButton,\s*'Test microphone',[\s\S]*?'picker',\s*\)/);
  // Everything between the two row names is the switch row: it takes the default layout.
  const switchRow = SOURCE.slice(
    SOURCE.indexOf("'Noise cancellation'"),
    SOURCE.indexOf('row(\n      sensitivity,'),
  );
  assert.ok(switchRow.length > 0, 'the noise switch row was found');
  assert.ok(!switchRow.includes("'picker'"), 'the switch row keeps the checkbox layout');
});

/* ------------------------------------------------------------ the test row's behaviour */

test('the test row records, then plays back what the microphone picked up', async () => {
  const browser = setUpBrowser();
  try {
    const card = paintCard();
    assert.equal(card.button.textContent, 'Record 4 seconds', 'the row offers to record');
    assert.equal(card.status.hidden, true, 'and says nothing until it is used');

    click(card.button);
    assert.equal(card.button.textContent, 'Stop recording', 'the click starts a capture');
    assert.equal(card.status.hidden, false, 'the status line opens');
    assert.match(card.status.textContent, /Recording 4 seconds/);

    click(card.button); // Stop: the capture ends now and the clip plays
    await settle();
    assert.equal(card.button.textContent, 'Stop playback', 'the button becomes the way out');
    assert.match(card.status.textContent, /Playing back what the app heard/);
    assert.equal(FakeAudio.created.length, 1, 'the clip is played through an audio element');
    assert.equal(FakeAudio.created[0].src, browser.urls[0], 'off an object URL of that clip');

    FakeAudio.created[0].fire('ended');
    assert.equal(card.button.textContent, 'Record 4 seconds', 'the row is ready for another test');
    assert.match(card.status.textContent, /That is the clip a recording would send/);
    assert.deepEqual(browser.revoked, [browser.urls[0]], 'and the blob is released');
  } finally {
    browser.restore();
  }
});

test('Stop during playback silences the clip and lets the blob go', async () => {
  const browser = setUpBrowser();
  try {
    const card = paintCard();
    const audio = await recordAndPlay(card);
    assert.equal(audio.paused, false);

    click(card.button);
    assert.equal(audio.paused, true, 'the clip stops where it was');
    assert.equal(card.button.textContent, 'Record 4 seconds');
    assert.equal(card.status.textContent, 'Stopped.');
    assert.deepEqual(browser.revoked, [browser.urls[0]], 'the object URL is not left behind');
  } finally {
    browser.restore();
  }
});

test('a repaint of the page leaves a running test alone', async () => {
  const browser = setUpBrowser();
  try {
    const card = paintCard();
    click(card.button);
    assert.equal(card.button.textContent, 'Stop recording');

    // The panel repaints on every state change, and rebuilding the card mid-capture would take
    // the microphone away with it.
    renderMicSettings(card.host as unknown as HTMLElement);
    const buttons = card.host.querySelectorAll('button');
    assert.equal(buttons.length, 1, 'the card was not rebuilt on top of itself');
    assert.equal(buttons[0], card.button, 'the same button is still on screen');
    assert.equal(card.button.textContent, 'Stop recording', 'and the capture is still running');
    assert.equal(FakeAudio.created.length, 0, 'nothing was played or torn down');

    click(card.button);
    await settle();
    assert.equal(card.button.textContent, 'Stop playback', 'and it still ends where it should');
  } finally {
    browser.restore();
  }
});

test('leaving Settings silences a test that is playing', async () => {
  const browser = setUpBrowser();
  try {
    const card = paintCard();
    const audio = await recordAndPlay(card);
    assert.equal(audio.paused, false);

    // main.ts calls this when Settings → Voice stops being the page on screen, or when the
    // dialog closes: the clip must not follow the user into another section.
    stopMicTest();
    assert.equal(audio.paused, true);
    assert.deepEqual(browser.revoked, [browser.urls[0]]);
  } finally {
    browser.restore();
  }
});
