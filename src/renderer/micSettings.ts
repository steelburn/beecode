/**
 * Settings → Voice: what the microphone hears, how loud a voice has to be before conversation
 * mode takes it for one, and a way to hear the result before trusting it.
 *
 * Nothing here needs a Save button — every control is read when a recording starts (`voice.ts`),
 * so a change lands on the next utterance — and nothing here touches the service config, so the
 * card paints straight from the stored preferences, the way Settings → Appearance does.
 */
import { clear, h } from './dom';
import {
  MIC_SENSITIVITIES,
  MIC_TEST_SECONDS,
  readMicSensitivity,
  readNoiseCancellation,
  recordMicTest,
  writeMicSensitivity,
  writeNoiseCancellation,
} from './voice';
import type { MicSensitivity } from './voice';

/** What the picker calls each step, with the voice it means to catch. */
const SENSITIVITY_LABELS: Readonly<Record<MicSensitivity, string>> = {
  low: 'Low — a clear, loud voice',
  normal: 'Normal — the default',
  high: 'High — a quiet voice is enough',
};

/** The label the test button carries while no test is running. */
const TEST_LABEL = `Record ${MIC_TEST_SECONDS} seconds`;

export interface MicSettingsOptions {
  /** Whether speech to text is configured; the card explains itself when it is not. */
  speechToText?: boolean;
}

/** What the microphone test is doing: nothing, capturing, or playing the clip back. */
type MicTestPhase = 'idle' | 'recording' | 'playing';

/** The button and the status line of the test row that is on screen. */
interface MicTestControl {
  button: HTMLButtonElement;
  status: HTMLElement;
  phase: MicTestPhase;
}

/**
 * Every run is numbered and everything that ends a test bumps the number, so a capture or a
 * playback that resolves afterwards is stale and must neither paint nor play: leaving Settings
 * while four seconds are still recording must not start the clip on a page that is gone.
 */
let runId = 0;
let abort: AbortController | undefined;
let player: HTMLAudioElement | undefined;
let playerUrl: string | undefined;

/** The card that is on screen, so a repaint of the same section does not rebuild it mid-test. */
let painted: { host: HTMLElement; card: HTMLElement; speechToText?: boolean } | undefined;

/** Let go of the audio element a finished or stopped test was playing. */
function releaseAudio(): void {
  player?.pause();
  player = undefined;
  if (playerUrl) URL.revokeObjectURL(playerUrl);
  playerUrl = undefined;
}

/**
 * Silence a test: abort a capture that is still running, stop the clip that is playing and drop
 * its blob. Called when the card is rebuilt and when Settings → Voice goes away (`main.ts`) —
 * the clip outlives the row that started it, so somebody has to end it.
 */
export function stopMicTest(): void {
  runId += 1;
  abort?.abort();
  abort = undefined;
  releaseAudio();
}

/** Put the button in the shape of one phase, and remember that phase. */
function paintTest(active: MicTestControl, phase: MicTestPhase): void {
  active.phase = phase;
  active.button.disabled = false;
  active.button.textContent =
    phase === 'recording'
      ? 'Stop recording'
      : phase === 'playing'
        ? 'Stop playback'
        : TEST_LABEL;
}

/**
 * One test: capture a clip with the settings the card shows — the same constraints a real
 * recording uses — and play back exactly what the microphone picked up. Nothing is sent
 * anywhere; the clip lives and dies as an object URL inside this window.
 */
async function runMicTest(active: MicTestControl): Promise<void> {
  const id = ++runId;
  const controls = new AbortController();
  abort = controls;
  paintTest(active, 'recording');
  active.status.hidden = false;
  active.status.textContent =
    `Recording ${MIC_TEST_SECONDS} seconds — speak normally, or press Stop to end it early.`;

  let clip: Blob;
  try {
    clip = await recordMicTest(MIC_TEST_SECONDS, controls.signal);
  } catch (error) {
    if (id !== runId) return;
    abort = undefined;
    paintTest(active, 'idle');
    active.status.textContent = `Could not record: ${(error as Error).message}`;
    return;
  }
  if (id !== runId) return; // stopped while recording, or the card went away
  abort = undefined;

  releaseAudio();
  const url = URL.createObjectURL(clip);
  playerUrl = url;
  const audio = new Audio(url);
  player = audio;
  paintTest(active, 'playing');
  active.status.textContent = 'Playing back what the app heard.';
  audio.addEventListener('ended', () => {
    if (id !== runId) return;
    releaseAudio();
    paintTest(active, 'idle');
    active.status.textContent = 'That is the clip a recording would send.';
  });
  try {
    await audio.play();
  } catch {
    if (id !== runId) return;
    releaseAudio();
    paintTest(active, 'idle');
    active.status.textContent = 'The clip was recorded, but this window would not play it.';
  }
}

/** The button means three things in turn: record, end the capture early, stop the playback. */
function clickTest(active: MicTestControl): void {
  if (active.phase === 'recording') {
    // Ending the capture early still plays what was picked up: hearing the clip is the point.
    abort?.abort();
    return;
  }
  if (active.phase === 'playing') {
    stopMicTest();
    paintTest(active, 'idle');
    active.status.textContent = 'Stopped.';
    return;
  }
  void runMicTest(active);
}

/**
 * One row of the card: the control, its name, and the sentence that explains it.
 *
 * A switch row is a `<label>`, so clicking the name flips the box. A picker row is a `<div>` that
 * ties the name to the control with `for` instead — clicking the explanation must not pop the
 * menu open — and it carries `tool-switch-picker` because a `<select>` does not fit the 16px
 * column a checkbox sits in (13-panel.css).
 */
function row(
  control: HTMLElement,
  name: string,
  sub: string,
  kind: 'switch' | 'picker' = 'switch',
): HTMLElement {
  const picker = kind === 'picker';
  return h(
    picker ? 'div' : 'label',
    { class: picker ? 'tool-switch tool-switch-picker' : 'tool-switch' },
    control,
    h(picker ? 'label' : 'span', {
      class: 'tool-switch-name',
      htmlFor: picker ? control.id : undefined,
      text: name,
    }),
    h('span', { class: 'sub', text: sub }),
  );
}

export function renderMicSettings(host: HTMLElement, options: MicSettingsOptions = {}): void {
  // The panel repaints on every state change, so a card already sitting on this host is left
  // alone: rebuilding it would stop a running test and lose the clip being recorded.
  if (
    painted &&
    painted.host === host &&
    painted.card.parentNode === host &&
    painted.speechToText === options.speechToText
  ) {
    return;
  }
  stopMicTest();

  const noise = h('input', { type: 'checkbox', id: 'mic-noise' });
  noise.checked = readNoiseCancellation();
  noise.addEventListener('change', () => writeNoiseCancellation(noise.checked));

  const sensitivity = h('select', { class: 'settings-input', id: 'mic-sensitivity' });
  for (const level of MIC_SENSITIVITIES) {
    sensitivity.append(h('option', { value: level, text: SENSITIVITY_LABELS[level] }));
  }
  sensitivity.value = readMicSensitivity();
  sensitivity.addEventListener('change', () =>
    writeMicSensitivity(sensitivity.value as MicSensitivity),
  );

  const testButton = h('button', {
    class: 'btn small',
    type: 'button',
    id: 'mic-test',
    text: TEST_LABEL,
  });
  const testStatus = h('p', { class: 'sub', id: 'mic-test-status' });
  testStatus.hidden = true;
  const test: MicTestControl = { button: testButton, status: testStatus, phase: 'idle' };
  testButton.addEventListener('click', () => clickTest(test));

  const card = h(
    'div',
    { class: 'card' },
    h('h4', { text: 'Microphone' }),
    h('p', {
      class: 'sub',
      text: 'Both are read when a recording starts, so a change applies from the next one.',
    }),
    row(
      noise,
      'Noise cancellation',
      'Lets the app filter steady background noise, cancel the reply it is playing and lift a' +
        ' quiet microphone. Switch it off for a headset that filters on its own.',
    ),
    row(
      sensitivity,
      'Sensitivity',
      'How loud a voice has to be before conversation mode starts listening to it. Lower it in' +
        ' a noisy room, raise it when you speak softly.',
      'picker',
    ),
    row(
      testButton,
      'Test microphone',
      `Records ${MIC_TEST_SECONDS} seconds with these settings and plays them straight back, so` +
        ' you hear exactly what a recording would send.',
      'picker',
    ),
    testStatus,
  );

  if (options.speechToText === false) {
    card.append(
      h('p', {
        class: 'sub',
        text: 'Speech to text is off, so nothing records yet — turn it on under Desktop.',
      }),
    );
  }

  clear(host);
  host.append(card);
  painted = { host, card, speechToText: options.speechToText };
}
