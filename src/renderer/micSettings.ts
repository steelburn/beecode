/**
 * Settings → Voice: what the microphone hears, and how loud a voice has to be before
 * conversation mode takes it for one.
 *
 * Neither switch needs a Save button — both are read when a recording starts (`voice.ts`), so
 * a change lands on the next utterance — and neither touches the service config, so the card
 * paints straight from the stored preferences, the way Settings → Appearance does.
 */
import { clear, h } from './dom';
import {
  MIC_SENSITIVITIES,
  readMicSensitivity,
  readNoiseCancellation,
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

export interface MicSettingsOptions {
  /** Whether speech to text is configured; the card explains itself when it is not. */
  speechToText?: boolean;
}

/**
 * One row of the card: the control, its name, and the sentence that explains it.
 *
 * A switch row is a `<label>`, so clicking the name flips the box. A picker row is a `<div>` that
 * ties the name to the select with `for` instead — clicking the explanation must not pop the menu
 * open — and it carries `tool-switch-picker` because a `<select>` does not fit the 16px column a
 * checkbox sits in (13-panel.css).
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
}
