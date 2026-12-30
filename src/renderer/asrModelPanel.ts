/**
 * The local transcription row in Settings → Media (docs/asr-tiering.md).
 *
 * One row that says what the capability probe detected on this machine and which whisper model
 * the tier table picked from it, and lets the user override that pick. The recommendation is a
 * default, not a lock: someone who knows their machine picks `large-v3`, and someone speaking
 * Malay pins Malay so auto-detection never has to guess.
 *
 * Nothing here saves by itself — the controls write into the draft capability, the way the rest
 * of Settings → Media does, and the Save button persists it.
 */
import type { AsrCapabilityReport, MediaCapabilityConfig } from '../shared/protocol';
import { clear, h } from './dom';

/** Whisper languages the picker offers, in the order a user would look for them. */
export const PINNED_LANGUAGES: ReadonlyArray<{ value: string; label: string }> = [
  { value: '', label: 'auto-detect' },
  { value: 'en', label: 'English' },
  { value: 'ms', label: 'Malay' },
  { value: 'id', label: 'Indonesian' },
  { value: 'zh', label: 'Chinese' },
  { value: 'ta', label: 'Tamil' },
  { value: 'tr', label: 'Turkish' },
  { value: 'ar', label: 'Arabic' },
  { value: 'th', label: 'Thai' },
  { value: 'de', label: 'German' },
  { value: 'fr', label: 'French' },
  { value: 'es', label: 'Spanish' },
];

/** Reads the ASR capability probe from the service. Optional: Settings renders without it. */
export interface AsrModelCallbacks {
  mediaAsr?(): Promise<AsrCapabilityReport>;
}

export interface AsrModelFieldOptions {
  /** The draft capability, mutated in place on every change. */
  capability: MediaCapabilityConfig;
  /** Reads the probe from the service. Absent means the row shows nothing rather than a lie. */
  probe?: () => Promise<AsrCapabilityReport>;
  /** Marks the draft dirty, exactly like the other Settings → Media rows. */
  onChange: () => void;
}

/** The row: the detected line, the model picker, the accuracy toggle and the pinned language. */
export function asrModelField(options: AsrModelFieldOptions): HTMLElement {
  const host = h('div', { class: 'settings-field asr-model' });
  const line = h('div', { class: 'sub', text: 'Reading this machine…' });
  // In from the start, so a probe that is missing or throws still says so instead of leaving
  // an empty row behind.
  host.append(line);

  const probe: (() => Promise<AsrCapabilityReport>) | undefined =
    options.probe ??
    (typeof window !== 'undefined' && window.beeCode
      ? () => window.beeCode.invoke('media.asr', {})
      : undefined);

  if (!probe) {
    line.textContent = 'the transcription probe is not reachable from this window';
    return host;
  }

  const paint = async (): Promise<void> => {
    let report: AsrCapabilityReport;
    try {
      report = await probe();
    } catch (error) {
      line.textContent = `the transcription probe could not be read: ${(error as Error).message}`;
      return;
    }
    clear(host);

    line.textContent = report.note ? `${report.detected} — ${report.note}` : report.detected;

    // The detected line on top, the controls in a wrapping row beneath it and the
    // pinned-language note last. They used to be siblings inside one .settings-row, which
    // drew the note, the picker, the checkbox and the language select over each other.
    const controls = h('div', { class: 'asr-model-controls' });
    const caption = (text: string): HTMLElement =>
      h('span', { class: 'asr-model-caption', text });
    host.append(line, controls);

    const picker = h('select', { class: 'settings-input' });
    const auto = document.createElement('option');
    auto.value = '';
    auto.textContent = `recommended — ${report.selectedModel} ${report.selectedQuant} (~${report.peakRamGB} GB)`;
    picker.append(auto);
    for (const model of report.models) {
      const option = document.createElement('option');
      option.value = model.value;
      option.textContent = model.label;
      picker.append(option);
    }
    picker.value = options.capability.whisperModel ?? '';
    picker.addEventListener('change', () => {
      if (picker.value) options.capability.whisperModel = picker.value;
      else delete options.capability.whisperModel;
      options.onChange();
    });

    controls.append(h('label', { class: 'settings-label' }, caption('Whisper model'), picker));

    if (report.accuracyAvailable) {
      const toggle = h('input', { type: 'checkbox', class: 'checkbox' });
      toggle.checked = options.capability.whisperAccuracy === true;
      toggle.addEventListener('change', () => {
        if (toggle.checked) options.capability.whisperAccuracy = true;
        else delete options.capability.whisperAccuracy;
        options.onChange();
      });
      controls.append(
        h(
          'label',
          { class: 'settings-label asr-model-toggle' },
          caption('Accuracy over speed (large-v3 — about twice the memory)'),
          toggle,
        ),
      );
    }

    const language = h('select', { class: 'settings-input' });
    for (const entry of PINNED_LANGUAGES) {
      const option = document.createElement('option');
      option.value = entry.value;
      option.textContent = entry.label;
      language.append(option);
    }
    language.value = options.capability.language ?? '';
    language.addEventListener('change', () => {
      if (language.value) options.capability.language = language.value;
      else delete options.capability.language;
      options.onChange();
    });
    controls.append(
      h('label', { class: 'settings-label' }, caption('Spoken language'), language),
    );
    host.append(
      h('p', {
        class: 'sub',
        text:
          'A pinned language is handed to the decoder on every transcription and auto-detection ' +
          'never overrides it — the single most effective accuracy setting.',
      }),
    );
  };

  void paint();
  return host;
}
